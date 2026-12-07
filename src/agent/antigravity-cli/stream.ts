import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

import { externalCliEnv } from "../../core/auth-env.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import {
	addLiveProcess,
	getLiveProcess,
	liveProcessIdleTimeoutMs,
	removeLiveProcess,
	type LiveProcess,
} from "../claude-code/live-processes.ts";
import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { AcpClient, AcpRpcError } from "./acp-client.ts";
import { clearAgyCatalogCache, resolveAgyModelSlug, toAgyEffort } from "./catalog.ts";
import { AntigravityCliError } from "./constants.ts";
import { AgyLaunchError, createAgyLauncher, type RunAgy } from "./launch.ts";
import { classifyAgyToolRequest, type AcpPermissionToolCall } from "./permissions.ts";
import { createAgyToolBridge, type AgyToolBridge, type AgyToolBridgeOptions, type PendingAgyToolCall } from "./tool-bridge.ts";
import { toAgyInput, toAgyPromptBlocks, type AcpContentBlock } from "./transcript.ts";

const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "agy CLI failed to start";
const AUTH_ERROR_CODE = -32000;
const STDERR_SNIPPET_LIMIT = 200;

/** Separate agy app-data subdirectory so LearnHarness sessions never clutter interactive `agy /resume`. */
export const AGY_ACP_APP_DATA_DIR = "learnharness-acp";

/** Cap concurrent parked idle chat sessions to keep memory bounded across chat switches. */
const MAX_IDLE_SESSIONS = 4;

export function toAgyAcpArgs(): string[] {
	return ["acp", "--include-default-customizations=false", "--app-data-dir", AGY_ACP_APP_DATA_DIR];
}

// Idle multi-turn ACP sessions parked after `end_turn`, keyed by insertion order for LRU eviction.
const idleProcesses = new Map<AgyProcess, NodeJS.Timeout>();

function removeIdleProcess(proc: AgyProcess): void {
	const timer = idleProcesses.get(proc);
	if (timer !== undefined) {
		clearTimeout(timer);
		idleProcesses.delete(proc);
	}
}

function addIdleProcess(proc: AgyProcess): void {
	removeIdleProcess(proc);
	// Replace any older idle process for the same (owner, sessionId).
	for (const existing of [...idleProcesses.keys()]) {
		if (existing.owner === proc.owner && existing.sessionId === proc.sessionId) {
			removeIdleProcess(existing);
			existing.kill();
		}
	}
	// Evict least-recently-used idle sessions when over cap.
	while (idleProcesses.size >= MAX_IDLE_SESSIONS) {
		const oldest = idleProcesses.keys().next().value as AgyProcess | undefined;
		if (!oldest) break;
		removeIdleProcess(oldest);
		oldest.kill();
	}
	const timer = setTimeout(() => {
		removeIdleProcess(proc);
		proc.kill();
	}, liveProcessIdleTimeoutMs.current);
	timer.unref();
	idleProcesses.set(proc, timer);
}

function takeIdleProcess(owner: symbol, sessionId: string | undefined): AgyProcess | null {
	if (!sessionId) return null;
	for (const proc of idleProcesses.keys()) {
		if (proc.owner === owner && proc.sessionId === sessionId) {
			removeIdleProcess(proc);
			return proc;
		}
	}
	return null;
}

/** Test/shutdown seam: cleanly close and kill all parked idle ACP sessions. */
export function clearIdleAgyProcesses(): void {
	for (const proc of [...idleProcesses.keys()]) {
		removeIdleProcess(proc);
		proc.kill();
	}
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

interface AcpUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

interface AcpPromptResult {
	stopReason?: string;
	usage?: AcpUsage;
}

interface AcpPermissionOption {
	optionId?: string;
	kind?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function pickPermissionOption(options: unknown, allow: boolean): string | null {
	if (!Array.isArray(options)) return null;
	const parsed = options.filter((o): o is AcpPermissionOption => typeof o === "object" && o !== null);
	if (allow) {
		return parsed.find((o) => o.kind === "allow_once")?.optionId
			?? parsed.find((o) => o.kind === "allow_always")?.optionId
			?? parsed.find((o) => o.optionId === "allow")?.optionId
			?? null;
	}
	return parsed.find((o) => o.kind === "reject_once")?.optionId
		?? parsed.find((o) => o.kind === "reject_always")?.optionId
		?? parsed.find((o) => o.optionId === "deny")?.optionId
		?? null;
}

function mapStopReason(raw: string | undefined): "stop" | "length" | "aborted" | "error" {
	switch (raw) {
		case "end_turn":
		case "stop_sequence":
		case undefined:
			return "stop";
		case "max_tokens":
			return "length";
		case "cancelled":
			return "aborted";
		default:
			return "error";
	}
}

function formatCloseError(baseMessage: string, stderr: string): string {
	const trimmed = stderr.trim();
	if (!trimmed) return baseMessage;
	if (/authentication required|not signed in|unauthenticated/i.test(trimmed)) {
		return AntigravityCliError.NotSignedIn;
	}
	const lastLine = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
	if (!lastLine) return baseMessage;
	return `${baseMessage}: ${lastLine.slice(0, STDERR_SNIPPET_LIMIT)}`;
}

class AgyTurn {
	private readonly output: AssistantMessage & Pick<LhMessage, "cliContextWindow">;
	private openBlock: { type: "text" | "thinking"; contentIndex: number } | null = null;
	private usedTokens: number | undefined;
	started = false;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
	) {
		this.output = createOutput(model);
	}

	getMessage(): AssistantMessage {
		return this.output;
	}

	setContextWindow(tokens: number | undefined): void {
		if (!this.finished && tokens !== undefined && Number.isFinite(tokens) && tokens > 0) {
			this.output.cliContextWindow = tokens;
		}
	}

	setUsedTokens(tokens: number | undefined): void {
		if (!this.finished && tokens !== undefined && Number.isFinite(tokens) && tokens > 0) {
			this.usedTokens = tokens;
		}
	}

	appendText(delta: string): void {
		if (this.finished || !delta) return;
		this.start();
		if (this.openBlock?.type !== "text") {
			this.closeOpenBlock();
			const contentIndex = this.output.content.length;
			this.output.content.push({ type: "text", text: "" });
			this.openBlock = { type: "text", contentIndex };
			this.stream.push({ type: "text_start", contentIndex, partial: this.output });
		}
		const block = this.output.content[this.openBlock.contentIndex];
		if (block?.type === "text") {
			block.text += delta;
			this.stream.push({ type: "text_delta", contentIndex: this.openBlock.contentIndex, delta, partial: this.output });
		}
	}

	appendThinking(delta: string): void {
		if (this.finished || !delta) return;
		this.start();
		if (this.openBlock?.type !== "thinking") {
			this.closeOpenBlock();
			const contentIndex = this.output.content.length;
			this.output.content.push({ type: "thinking", thinking: "" });
			this.openBlock = { type: "thinking", contentIndex };
			this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
		}
		const block = this.output.content[this.openBlock.contentIndex];
		if (block?.type === "thinking") {
			block.thinking += delta;
			this.stream.push({ type: "thinking_delta", contentIndex: this.openBlock.contentIndex, delta, partial: this.output });
		}
	}

	updateUsage(usage: AcpUsage | undefined): void {
		if (!usage) return;
		if (typeof usage.inputTokens === "number") this.output.usage.input = usage.inputTokens;
		if (typeof usage.outputTokens === "number") this.output.usage.output = usage.outputTokens;
		if (typeof usage.cachedReadTokens === "number") this.output.usage.cacheRead = usage.cachedReadTokens;
		if (typeof usage.cachedWriteTokens === "number") this.output.usage.cacheWrite = usage.cachedWriteTokens;
		const { input, output, cacheRead, cacheWrite } = this.output.usage;
		this.output.usage.totalTokens = typeof usage.totalTokens === "number"
			? usage.totalTokens
			: input + output + cacheRead + cacheWrite;
	}

	admit(calls: ToolCall[]): void {
		if (this.finished) return;
		this.start();
		this.closeOpenBlock();
		// Intermediate `toolUse` turns do not have a final `session/prompt` usage envelope yet.
		// Populate context size from ACP's latest `usage_update.used` so the context bar and
		// compaction gates observe real token counts on multi-tool lessons.
		if (this.output.usage.totalTokens === 0 && this.usedTokens !== undefined && this.usedTokens > 0) {
			this.output.usage.input = this.usedTokens;
			this.output.usage.totalTokens = this.usedTokens;
		}
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.output.stopReason = "toolUse";
		this.finished = true;
		this.stream.push({ type: "done", reason: "toolUse", message: this.output });
		this.stream.end();
	}

	complete(result: AcpPromptResult | undefined): void {
		if (this.finished) return;
		this.start();
		this.closeOpenBlock();
		this.updateUsage(result?.usage);
		if (this.output.usage.totalTokens === 0 && this.usedTokens !== undefined && this.usedTokens > 0) {
			this.output.usage.input = this.usedTokens;
			this.output.usage.totalTokens = this.usedTokens;
		}
		const reason = mapStopReason(result?.stopReason);
		if (reason === "aborted") {
			this.fail(ABORT_MESSAGE, "aborted");
			return;
		}
		if (reason === "error") {
			this.fail(`agy CLI ended with stop reason: ${result?.stopReason ?? "unknown"}`, "error");
			return;
		}
		this.output.stopReason = reason;
		this.finished = true;
		this.stream.push({ type: "done", reason, message: this.output });
		this.stream.end();
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.closeOpenBlock();
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private closeOpenBlock(): void {
		if (!this.openBlock) return;
		const { type, contentIndex } = this.openBlock;
		this.openBlock = null;
		const block = this.output.content[contentIndex];
		if (type === "text" && block?.type === "text") {
			this.stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
		} else if (type === "thinking" && block?.type === "thinking") {
			this.stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
		}
	}
}

async function removeTurnResources(bridge: AgyToolBridge, cwd: string): Promise<void> {
	await Promise.all([
		bridge.close(),
		rm(cwd, { recursive: true, force: true }),
	]);
}

class AgyProcess implements LiveProcess {
	toolCallIds: string[] = [];
	private readonly rpc: AcpClient;
	private stderr = "";
	private closed = false;
	private stopping = false;
	private parkedKind: "tool-wait" | "turn-idle" | null = null;
	private killTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	private acpSessionId: string | undefined;
	private admitted: PendingAgyToolCall[] = [];
	private contextWindow: number | undefined;
	private usedTokens: number | undefined;
	private readonly declaredTools: ReadonlySet<string>;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: AgyToolBridge,
		private readonly cwd: string,
		private turn: AgyTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
		declaredToolNames: Iterable<string>,
	) {
		this.declaredTools = new Set(declaredToolNames);
		this.rpc = new AcpClient(this.child, {
			onNotification: (method, params) => this.handleNotification(method, params),
			onRequest: (id, method, params) => this.handleRequest(id, method, params),
			onParseError: () => this.fail("agy CLI emitted malformed ACP output"),
		});
	}

	async start(input: { systemPrompt: string; promptBlocks: AcpContentBlock[]; modelSlug: string }, signal: AbortSignal | undefined): Promise<void> {
		this.child.once("close", (code: number | null) => this.handleClose(`agy CLI exited with code ${code}`));
		this.child.once("error", (error) => {
			console.error("agy CLI process failed:", error);
			this.turn.fail(START_FAILED_MESSAGE, "error");
			this.handleClose(START_FAILED_MESSAGE);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-65_536); });
		this.child.stdin.on("error", (error) => console.error("agy CLI stdin closed early:", error));

		this.setSignal(signal);
		if (this.stopping) return;

		try {
			await this.rpc.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: "learnharness", version: "1.0.0" },
			});
			if (this.stopping) return;

			const sessionResult = await this.rpc.request<{ sessionId?: string }>("session/new", {
				cwd: this.cwd,
				mcpServers: [this.bridge.mcpServerConfig],
				_meta: {
					antigravity: {
						systemPrompt: { append: input.systemPrompt },
					},
				},
			});
			if (this.stopping) return;
			if (!sessionResult?.sessionId) {
				this.fail("agy CLI did not return a sessionId");
				return;
			}
			this.acpSessionId = sessionResult.sessionId;

			try {
				await this.rpc.request("session/set_model", {
					sessionId: this.acpSessionId,
					modelId: input.modelSlug,
				});
			} catch (error) {
				if (error instanceof Error && /model|not recognized|unknown|invalid/i.test(error.message)) {
					clearAgyCatalogCache();
				}
				throw error;
			}
			if (this.stopping) return;
		} catch (error) {
			this.handleRpcFailure(error);
			return;
		}

		await this.runPrompt(input.promptBlocks);
	}

	canContinueToolWait(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopping && !this.closed && this.parkedKind === "tool-wait"
			&& owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + this.admitted.length
			&& results.length === this.admitted.length
			&& new Set(results.map((result) => result.toolCallId)).size === results.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueToolTurn(turn: AgyTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeLiveProcess(this);
		this.parkedKind = null;
		const admitted = this.admitted;
		this.admitted = [];
		this.conversation = structuredClone(conversationForReuse(messages));
		this.turn = turn;
		this.turn.setContextWindow(this.contextWindow);
		this.turn.setUsedTokens(this.usedTokens);
		this.workerOwner = undefined;
		this.setSignal(signal);
		if (this.stopping) return;
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id)!;
			this.bridge.resolveToolCall(call, result);
		}
		this.flushAdmissions();
	}

	canContinueNextPrompt(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[]): boolean {
		if (this.stopping || this.closed || this.parkedKind !== "turn-idle") return false;
		if (owner !== this.owner || !sessionId || sessionId !== this.sessionId) return false;
		if (!isDeepStrictEqual(configuration, this.configuration)) return false;
		const conversation = conversationForReuse(messages);
		if (conversation.length <= this.conversation.length) return false;
		if (!isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)) return false;
		const nonSystem = messages.filter((message) => message.role !== "system");
		const delta = nonSystem.slice(this.conversation.length);
		return delta.length > 0 && delta.every((message) => message.role === "user");
	}

	continueNextPrompt(turn: AgyTurn, messages: Message[], signal: AbortSignal | undefined): void {
		removeIdleProcess(this);
		this.parkedKind = null;
		const nonSystem = messages.filter((message) => message.role !== "system");
		const delta = nonSystem.slice(this.conversation.length);
		this.conversation = structuredClone(conversationForReuse(messages));
		this.turn = turn;
		this.turn.setContextWindow(this.contextWindow);
		this.turn.setUsedTokens(this.usedTokens);
		this.workerOwner = undefined;
		this.setSignal(signal);
		if (this.stopping) return;
		void this.runPrompt(toAgyPromptBlocks(delta));
	}

	handleBridgeCancel(): void {
		if (this.stopping || this.closed) return;
		if (this.turn.finished) {
			// The CLI aborted a held MCP call while we were parked waiting for learner/tool results.
			// Retire this process cleanly so the next turn starts fresh with replay instead of failing.
			this.kill();
		}
	}

	kill(): void {
		this.parkedKind = null;
		this.workerOwner = undefined;
		this.setSignal(undefined);
		this.stopChild();
	}

	fail(message: string): void {
		if (this.stopping || this.closed) return;
		if (this.turn.finished) {
			// Never poison a parked continuation; retire cleanly for fresh replay.
			this.kill();
			return;
		}
		this.turn.fail(message, "error");
		this.kill();
	}

	flushAdmissions(): void {
		if (this.stopping || this.turn.finished) return;
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;

		const calls: ToolCall[] = pending.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.arguments,
		}));
		this.admitted = pending;
		this.toolCallIds = pending.map((call) => call.id);
		this.turn.admit(calls);
		this.conversation.push(...structuredClone(conversationForReuse([this.turn.getMessage()])));

		if (this.sessionId) {
			this.parkedKind = "tool-wait";
			addLiveProcess(this);
			const parkedTurn = this.turn;
			const request = this.signal;
			offerWorkerContinuation(request, {
				message: parkedTurn.getMessage(),
				handoff: (owner) => {
					if (this.turn !== parkedTurn || this.signal !== request || this.stopping || this.closed) return;
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => { if (this.turn === parkedTurn && this.workerOwner === owner) this.kill(); };
				},
			});
		} else {
			this.kill();
		}
	}

	private async runPrompt(promptBlocks: AcpContentBlock[]): Promise<void> {
		if (this.stopping || !this.acpSessionId) return;
		try {
			const promptResult = await this.rpc.request<AcpPromptResult>("session/prompt", {
				sessionId: this.acpSessionId,
				prompt: promptBlocks,
			});
			if (this.stopping) return;
			if (this.turn.finished) {
				// Parked process finished while waiting for learner/tool results (e.g. CLI-side MCP timeout).
				// Retire silently without poisoning the next turn so continuation falls back to clean replay.
				this.kill();
				return;
			}
			this.turn.complete(promptResult);
			const completed = this.turn.getMessage();
			if (completed.stopReason === "stop" && this.sessionId && !this.stopping && !this.closed) {
				// Keep the warmed-up ACP session alive for the next user turn in this chat so
				// follow-ups skip process startup and hit native KV prompt caching.
				this.conversation.push(...structuredClone(conversationForReuse([completed])));
				this.parkedKind = "turn-idle";
				this.workerOwner = undefined;
				this.setSignal(undefined);
				addIdleProcess(this);
				return;
			}
			this.kill();
		} catch (error) {
			this.handleRpcFailure(error);
		}
	}

	private handleRpcFailure(error: unknown): void {
		if (this.stopping || this.closed) return;
		if (this.turn.finished) {
			// Parked process failed/disconnected while idle; retire cleanly for replay on next turn.
			this.kill();
			return;
		}
		if (error instanceof AcpRpcError && (error.code === AUTH_ERROR_CODE || /authentication required/i.test(error.message))) {
			this.fail(AntigravityCliError.NotSignedIn);
			return;
		}
		const message = error instanceof Error ? error.message : START_FAILED_MESSAGE;
		this.fail(message);
	}

	private readonly abort = () => {
		if (this.acpSessionId) {
			this.rpc.notify("session/cancel", { sessionId: this.acpSessionId });
		}
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	private stopChild(): void {
		removeLiveProcess(this);
		removeIdleProcess(this);
		if (this.stopping || this.closed) return;
		this.stopping = true;
		if (this.acpSessionId) {
			this.rpc.notify("session/close", { sessionId: this.acpSessionId });
		}
		this.rpc.close("agy CLI stopped");
		this.child.kill();
		this.killTimer = setTimeout(() => this.child.kill("SIGKILL"), 1000);
		this.killTimer.unref();
	}

	private handleNotification(method: string, params: unknown): void {
		if (this.stopping || method !== "session/update") return;
		const record = asRecord(params);
		const update = asRecord(record?.update);
		if (!update) return;
		const kind = update.sessionUpdate;

		if (kind === "usage_update") {
			const size = update.size;
			if (typeof size === "number" && Number.isFinite(size) && size > 0) {
				this.contextWindow = size;
				this.turn.setContextWindow(size);
			}
			const used = update.used;
			if (typeof used === "number" && Number.isFinite(used) && used > 0) {
				this.usedTokens = used;
				this.turn.setUsedTokens(used);
			}
			return;
		}

		if (kind === "agent_thought_chunk") {
			const content = asRecord(update.content);
			if (content?.type === "text" && typeof content.text === "string") {
				this.turn.appendThinking(content.text);
			}
			return;
		}

		if (kind === "agent_message_chunk") {
			const content = asRecord(update.content);
			if (content?.type === "text" && typeof content.text === "string") {
				this.turn.appendText(content.text);
			}
			return;
		}

		if (kind === "tool_call" || (kind === "tool_call_update" && update.status !== "completed" && update.status !== "failed")) {
			const decision = classifyAgyToolRequest(update as AcpPermissionToolCall, this.declaredTools);
			if (decision.kind === "harness-mcp") {
				this.bridge.registerExpectedCall({
					id: decision.id,
					name: decision.name,
					arguments: decision.arguments,
				});
			}
		}
	}

	private handleRequest(id: string | number, method: string, params: unknown): void {
		if (this.stopping) return;
		if (method !== "session/request_permission") {
			this.rpc.respondError(id, -32601, `Unsupported client method: ${method}`);
			return;
		}
		const record = asRecord(params);
		const toolCall = asRecord(record?.toolCall) as AcpPermissionToolCall | null;
		const decision = classifyAgyToolRequest(toolCall ?? undefined, this.declaredTools);

		if (decision.kind === "harness-mcp") {
			this.bridge.registerExpectedCall({
				id: decision.id,
				name: decision.name,
				arguments: decision.arguments,
			});
			const optionId = pickPermissionOption(record?.options, true);
			this.rpc.respond(id, optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
			return;
		}

		if (decision.kind === "builtin-read-allow") {
			const optionId = pickPermissionOption(record?.options, true);
			this.rpc.respond(id, optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
			return;
		}

		const denyOptionId = pickPermissionOption(record?.options, false);
		this.rpc.respond(id, denyOptionId ? { outcome: { outcome: "selected", optionId: denyOptionId } } : { outcome: { outcome: "cancelled" } });
	}

	private handleClose(message: string): void {
		if (this.closed) return;
		this.closed = true;
		this.parkedKind = null;
		this.rpc.close(message);
		clearTimeout(this.killTimer);
		removeLiveProcess(this);
		removeIdleProcess(this);
		this.setSignal(undefined);
		if (this.stderr.trim()) console.error("agy CLI stderr:", this.stderr.trim());
		this.turn.fail(formatCloseError(message, this.stderr), "error");
		removeTurnResources(this.bridge, this.cwd).catch((error: unknown) => {
			console.error("agy CLI cleanup failed:", error);
		});
	}
}

function continueToolWaitProcess(
	turn: AgyTurn,
	owner: symbol,
	sessionId: string | undefined,
	configuration: unknown,
	messages: Message[],
	signal: AbortSignal | undefined,
): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
	const process = getLiveProcess(ids, owner, sessionId);
	if (!(process instanceof AgyProcess)) return false;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message) => message.role === "toolResult");
	if (trailing.length !== results.length || !process.canContinueToolWait(owner, sessionId, configuration, messages, results)) {
		process.kill();
		return false;
	}
	process.continueToolTurn(turn, messages, results, signal);
	return true;
}

function continueIdleSessionProcess(
	turn: AgyTurn,
	owner: symbol,
	sessionId: string | undefined,
	configuration: unknown,
	messages: Message[],
	signal: AbortSignal | undefined,
): boolean {
	const process = takeIdleProcess(owner, sessionId);
	if (!process) return false;
	if (!process.canContinueNextPrompt(owner, sessionId, configuration, messages)) {
		process.kill();
		return false;
	}
	process.continueNextPrompt(turn, messages, signal);
	return true;
}

async function startProcess(
	runAgy: RunAgy,
	turn: AgyTurn,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	env: NodeJS.ProcessEnv,
	bridgeOptions?: AgyToolBridgeOptions,
): Promise<void> {
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		return;
	}
	const input = toAgyInput(context.messages);
	let cliProcess: AgyProcess | undefined;
	const bridge = await createAgyToolBridge(input.tools, {
		onCall: () => cliProcess?.flushAdmissions(),
		onError: (error) => cliProcess?.fail(error.message),
		onCancel: () => cliProcess?.handleBridgeCancel(),
	}, bridgeOptions);
	let cwd: string;
	try {
		cwd = await mkdtemp(join(tmpdir(), "antigravity-cli-cwd-"));
	} catch (error) {
		await bridge.close();
		throw error;
	}
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await removeTurnResources(bridge, cwd);
		return;
	}

	let child: ChildProcessWithoutNullStreams | null;
	try {
		child = await runAgy(toAgyAcpArgs(), { cwd, env, signal: options?.signal });
	} catch (error) {
		await removeTurnResources(bridge, cwd);
		throw error;
	}

	if (!child) {
		turn.fail(AntigravityCliError.CliNotFound, "error");
		await removeTurnResources(bridge, cwd);
		return;
	}

	const modelSlug = resolveAgyModelSlug(model.id, options?.reasoning);
	cliProcess = new AgyProcess(
		child,
		bridge,
		cwd,
		turn,
		owner,
		options?.sessionId,
		configuration,
		structuredClone(conversationForReuse(context.messages)),
		input.tools.map((tool) => tool.name),
	);
	await cliProcess.start({
		systemPrompt: input.systemPrompt,
		promptBlocks: input.promptBlocks,
		modelSlug,
	}, options?.signal);
}

export function createAntigravityCliStreamFunction(
	runAgy: RunAgy,
	bridgeOptions?: AgyToolBridgeOptions,
): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("antigravity-cli stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new AgyTurn(stream, model);
		const env = externalCliEnv();
		const effort = toAgyEffort(options?.reasoning) ?? "default";
		const configuration = { request: configurationForReuse(model, context, effort), env };

		if (continueToolWaitProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) {
			return stream;
		}
		if (continueIdleSessionProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) {
			return stream;
		}

		startProcess(runAgy, turn, model, context, options, owner, configuration, env, bridgeOptions).catch((error: unknown) => {
			console.error("agy CLI turn failed:", error);
			turn.fail(
				options?.signal?.aborted
					? ABORT_MESSAGE
					: error instanceof AgyLaunchError
						? error.message
						: START_FAILED_MESSAGE,
				options?.signal?.aborted ? "aborted" : "error",
			);
		});

		return stream;
	};
}

export const streamAntigravityCli = createAntigravityCliStreamFunction(createAgyLauncher());
