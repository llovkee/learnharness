import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";

import type { ImageContent, JsonObject, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

import { AGY_BRIDGE_SERVER_NAME } from "./permissions.ts";

const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;
const DEFAULT_REGISTRATION_GRACE_MS = 2_000;
const DEFAULT_PROGRESS_HEARTBEAT_MS = 25_000;

export type PendingAgyToolCall = { id: string; name: string; arguments: JsonObject };

export interface AcpHttpMcpServerConfig {
	type: "http";
	name: string;
	url: string;
	headers: Array<{ name: string; value: string }>;
}

type BridgeCallbacks = {
	onCall(): void;
	onError(error: Error): void;
	onCancel?(call: PendingAgyToolCall): void;
};

export type AgyToolBridgeOptions = {
	/** Max ms an MCP call waits for its concurrent ACP `tool_call` notification on stdout. */
	registrationGraceMs?: number;
	/** Interval ms for MCP `notifications/progress` heartbeats on held calls (0 disables). */
	progressHeartbeatMs?: number;
};

export interface AgyToolBridge {
	mcpServerConfig: AcpHttpMcpServerConfig;
	/** Register (or update args of) a harness tool call observed via ACP before/during MCP admission. */
	registerExpectedCall(call: PendingAgyToolCall): void;
	resolveToolCall(call: PendingAgyToolCall, result: ToolResultMessage): void;
	getPendingToolCalls(): PendingAgyToolCall[];
	close(): Promise<void>;
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };

		case "image":
			return { type: "image", data: block.data, mimeType: block.mimeType };
	}
}

function toCallToolResult(result: ToolResultMessage): CallToolResult {
	return { content: result.content.map(toMcpContent), isError: result.isError };
}

function toMcpTool(tool: Tool): McpTool {
	return { name: tool.name, description: tool.description, inputSchema: tool.parameters as McpTool["inputSchema"] };
}

function stripUndefinedKeys(obj: JsonObject): JsonObject {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (value !== undefined) out[key] = value;
	}
	return out as JsonObject;
}

export function argsMatchAcpCall(expected: JsonObject, actual: JsonObject): boolean {
	const cleanExpected = stripUndefinedKeys(expected);
	const cleanActual = stripUndefinedKeys(actual);
	if (isDeepStrictEqual(cleanExpected, cleanActual)) return true;
	if ("toolSummary" in cleanExpected && !("toolSummary" in cleanActual)) {
		const { toolSummary: _ignored, ...rest } = cleanExpected;
		return isDeepStrictEqual(rest, cleanActual);
	}
	return false;
}

class ToolCallQueue {
	private readonly results = new Map<PendingAgyToolCall, (result: CallToolResult) => void>();

	add(
		call: PendingAgyToolCall,
		signal: AbortSignal,
		onCancel?: (call: PendingAgyToolCall) => void,
		onFinalize?: () => void,
	): Promise<CallToolResult> {
		return new Promise<CallToolResult>((resolve) => {
			const finish = (result: CallToolResult) => {
				if (!this.results.has(call)) return;
				this.results.delete(call);
				signal.removeEventListener("abort", cancel);
				onFinalize?.();
				resolve(result);
			};
			const cancel = () => {
				if (!this.results.has(call)) return;
				finish({ content: [{ type: "text", text: "MCP request cancelled" }], isError: true });
				onCancel?.(call);
			};
			this.results.set(call, finish);
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
		});
	}

	resolve(call: PendingAgyToolCall, result: ToolResultMessage): void {
		this.results.get(call)?.(toCallToolResult(result));
	}

	list(): PendingAgyToolCall[] {
		return [...this.results.keys()];
	}

	clear(): void {
		for (const settle of [...this.results.values()]) {
			settle({ content: [{ type: "text", text: "MCP bridge closed" }], isError: true });
		}
		this.results.clear();
	}
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function createHttpServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
	authorization: string,
): http.Server {
	const expected = Buffer.from(authorization);

	const server = http.createServer((req, res) => {
		if (!isAuthorized(req.headers.authorization, expected)) {
			res.writeHead(401).end();
			return;
		}

		handler(req, res).catch((error: unknown) => {
			console.error("antigravity-cli tool bridge request failed", error);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
	// Held MCP tool calls stay open while waiting for learner answers (up to 10m idle timeout).
	// Node's default requestTimeout (300s) would otherwise sever the socket at 5 minutes.
	server.requestTimeout = 0;
	server.timeout = 0;
	return server;
}

function listen(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

type ExpectedWaiter = {
	name: string;
	args: JsonObject;
	resolve: (call: PendingAgyToolCall | null) => void;
};

export async function createAgyToolBridge(
	tools: Tool[],
	callbacks?: BridgeCallbacks,
	options?: AgyToolBridgeOptions,
): Promise<AgyToolBridge> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	const registrationGraceMs = options?.registrationGraceMs ?? DEFAULT_REGISTRATION_GRACE_MS;
	const progressHeartbeatMs = options?.progressHeartbeatMs ?? DEFAULT_PROGRESS_HEARTBEAT_MS;

	const queue = new ToolCallQueue();
	const expectedQueue: PendingAgyToolCall[] = [];
	const seenExpectedIds = new Set<string>();
	const claimedIds = new Set<string>();
	const waiters = new Set<ExpectedWaiter>();
	let closed = false;

	const claimExpected = (name: string, args: JsonObject): PendingAgyToolCall | null => {
		const matchIndex = expectedQueue.findIndex((candidate) => candidate.name === name && argsMatchAcpCall(candidate.arguments, args));
		if (matchIndex === -1) return null;
		const [matched] = expectedQueue.splice(matchIndex, 1);
		if (!matched || claimedIds.has(matched.id)) return null;
		claimedIds.add(matched.id);
		return matched;
	};

	const wakeWaiters = (): void => {
		for (const waiter of [...waiters]) {
			const matched = claimExpected(waiter.name, waiter.args);
			if (matched) waiter.resolve(matched);
		}
	};

	const waitForExpected = (name: string, args: JsonObject, signal: AbortSignal): Promise<PendingAgyToolCall | null> => {
		const immediate = claimExpected(name, args);
		if (immediate) return Promise.resolve(immediate);
		if (closed || signal.aborted || registrationGraceMs <= 0) return Promise.resolve(null);

		return new Promise<PendingAgyToolCall | null>((resolve) => {
			const finish = (call: PendingAgyToolCall | null) => {
				if (!waiters.has(waiter)) return;
				waiters.delete(waiter);
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				resolve(call);
			};
			const onAbort = () => finish(null);
			const waiter: ExpectedWaiter = { name, args, resolve: finish };
			const timer = setTimeout(() => finish(null), registrationGraceMs);
			timer.unref();
			waiters.add(waiter);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	};

	const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>();

	const createSession = async () => {
		const mcpServer = new Server({ name: AGY_BRIDGE_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
		mcpServer.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(toMcpTool) }));

		mcpServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
			const name = request.params.name;
			if (!tools.some((tool) => tool.name === name)) {
				const error = new McpError(ErrorCode.InvalidParams, "agy CLI requested an undeclared harness tool");
				callbacks?.onError(error);
				throw error;
			}
			const args = (request.params.arguments ?? {}) as JsonObject;
			const matched = await waitForExpected(name, args, extra.signal);
			if (!matched) {
				if (closed || extra.signal.aborted) {
					return { content: [{ type: "text", text: "MCP request cancelled" }], isError: true };
				}
				const error = new McpError(ErrorCode.InvalidParams, "agy CLI compatibility error: MCP call did not match an observed ACP tool call");
				callbacks?.onError(error);
				throw error;
			}

			// Periodically send MCP progress notifications when agy provides a progressToken
			// so client-side MCP tool timeouts reset while waiting for learner input.
			const progressToken = request.params._meta?.progressToken;
			let heartbeatTimer: NodeJS.Timeout | undefined;
			if (progressHeartbeatMs > 0 && (typeof progressToken === "string" || typeof progressToken === "number")) {
				let tick = 0;
				heartbeatTimer = setInterval(() => {
					if (closed || extra.signal.aborted) return;
					tick++;
					void extra.sendNotification({
						method: "notifications/progress",
						params: { progressToken, progress: tick },
					}).catch(() => {});
				}, progressHeartbeatMs);
				heartbeatTimer.unref();
			}

			const admittedCall: PendingAgyToolCall = { id: matched.id, name, arguments: args };
			const result = queue.add(
				admittedCall,
				extra.signal,
				callbacks?.onCancel,
				() => { if (heartbeatTimer) clearInterval(heartbeatTimer); },
			);
			callbacks?.onCall();
			return result;
		});

		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			onsessioninitialized: (sessionId) => {
				sessions.set(sessionId, { server: mcpServer, transport });
			},
			onsessionclosed: (sessionId) => {
				sessions.delete(sessionId);
			},
		});
		await mcpServer.connect(transport);
		return { server: mcpServer, transport };
	};

	const httpServer = createHttpServer(async (req, res) => {
		const rawSessionId = req.headers["mcp-session-id"];
		const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;
		if (sessionId) {
			const existing = sessions.get(sessionId);
			if (!existing) {
				res.writeHead(404).end();
				return;
			}
			await existing.transport.handleRequest(req, res);
			return;
		}
		// New MCP client initialization (initial connection or reconnect across multi-turn session).
		const fresh = await createSession();
		await fresh.transport.handleRequest(req, res);
	}, authorization);
	let port: number;
	try {
		({ port } = await listen(httpServer));
	} catch (error) {
		await Promise.all([...sessions.values()].map((s) => s.server.close()));
		throw error;
	}

	return {
		mcpServerConfig: {
			type: "http",
			name: AGY_BRIDGE_SERVER_NAME,
			url: `http://${LOOPBACK_HOST}:${port}/mcp`,
			headers: [{ name: "Authorization", value: authorization }],
		},
		registerExpectedCall(call) {
			if (closed || claimedIds.has(call.id)) return;
			if (seenExpectedIds.has(call.id)) {
				// Update args if a later `tool_call_update` populated fields missing on initial `tool_call`.
				const existing = expectedQueue.find((candidate) => candidate.id === call.id);
				if (existing) {
					existing.arguments = call.arguments;
					wakeWaiters();
				}
				return;
			}
			seenExpectedIds.add(call.id);
			expectedQueue.push(call);
			wakeWaiters();
		},
		resolveToolCall: (call, result) => queue.resolve(call, result),
		getPendingToolCalls: () => queue.list(),
		close: async () => {
			closed = true;
			for (const waiter of [...waiters]) {
				waiter.resolve(null);
			}
			waiters.clear();
			queue.clear();
			expectedQueue.length = 0;
			const activeSessions = [...sessions.values()];
			sessions.clear();
			await Promise.all(activeSessions.map((s) => s.server.close().catch(() => {})));
			await closeHttpServer(httpServer);
		},
	};
}
