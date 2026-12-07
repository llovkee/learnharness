import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, test } from "node:test";
import { Type } from "typebox";
import { normalizeContext, type Api, type AssistantMessage, type Message, type Model, type Tool } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import { ANTIGRAVITY_CLI_API, ANTIGRAVITY_CLI_PROVIDER, AntigravityCliError } from "../src/agent/antigravity-cli/constants.ts";
import { clearAgyCatalogCache, getAgyModels, parseAgyModelsOutput, setAgyCatalogEntries } from "../src/agent/antigravity-cli/catalog.ts";
import { AGY_ACP_APP_DATA_DIR, clearIdleAgyProcesses, createAntigravityCliStreamFunction, toAgyAcpArgs } from "../src/agent/antigravity-cli/stream.ts";
import { liveProcessIdleTimeoutMs } from "../src/agent/claude-code/live-processes.ts";

afterEach(() => {
	clearIdleAgyProcesses();
});

const TEST_MODEL: Model<Api> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: ANTIGRAVITY_CLI_API,
	provider: ANTIGRAVITY_CLI_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

const ASK_TOOL: Tool = {
	name: "ask_question",
	description: "Ask the learner a question",
	parameters: Type.Object({ prompt: Type.String() }),
};

const SEND_TOOL: Tool = {
	name: "send_to_user",
	description: "Send prose to the learner",
	parameters: Type.Object({ text: Type.String() }),
};

const MCP_CLIENT_URL = import.meta.resolve("@modelcontextprotocol/sdk/client/index.js");
const MCP_HTTP_URL = import.meta.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js");

/**
 * Synthetic Node ACP server that speaks the same JSON-RPC 2.0 protocol as `agy acp`
 * and connects back to LearnHarness's real loopback MCP server over Streamable HTTP.
 */
const FAKE_ACP_SCRIPT = `
import { createInterface } from "node:readline";
import { Client } from ${JSON.stringify(MCP_CLIENT_URL)};
import { StreamableHTTPClientTransport } from ${JSON.stringify(MCP_HTTP_URL)};

const mode = process.env.FAKE_ACP_MODE || "text";
let mcpConfig = null;
let selectedModel = null;
let receivedPrompt = null;
let nextReqId = 100;
const pending = new Map();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reqClient = (method, params) => new Promise((resolve) => {
  const id = nextReqId++;
  pending.set(id, resolve);
  send({ jsonrpc: "2.0", id, method, params });
});
async function openMcp() {
  const headers = Object.fromEntries((mcpConfig.headers || []).map(h => [h.name, h.value]));
  const client = new Client({ name: "fake-agy", version: "1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpConfig.url), { requestInit: { headers } }));
  return client;
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && pending.has(msg.id)) {
    const res = pending.get(msg.id);
    pending.delete(msg.id);
    res(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    mcpConfig = msg.params?.mcpServers?.[0] ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-1" } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "usage_update", used: 4200, size: 1048576 } } });
    return;
  }
  if (msg.method === "session/set_model") {
    if (mode === "invalid-model") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "model gemini-4-neon-high is not recognized" } });
      return;
    }
    selectedModel = msg.params?.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel" || msg.method === "session/close") {
    return;
  }
  if (msg.method === "session/prompt") {
    receivedPrompt = msg.params?.prompt;
    if (mode === "auth-error") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    if (mode === "stderr-auth-crash") {
      process.stderr.write("fatal: authentication required; run agy to sign in\\n");
      process.exit(1);
    }
    if (mode === "stderr-crash") {
      process.stderr.write("line 1\\nupstream quota exceeded\\n");
      process.exit(2);
    }
    if (mode === "malformed-json") {
      process.stdout.write("not valid json line\\n");
      return;
    }
    if (mode === "max-tokens") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Truncated..." } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "max_tokens", usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } } });
      return;
    }
    if (mode === "hang") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Waiting..." } } } });
      return;
    }
    if (mode === "text") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking carefully." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Model=" + selectedModel + " images=" + receivedPrompt.filter(b => b.type === "image").length + " text=" + (receivedPrompt.find(b => b.type === "text")?.text ?? "") } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 50, cachedWriteTokens: 0, totalTokens: 270 } } });
      return;
    }
    if (mode === "multi-turn-memory") {
      const turnNum = (globalThis.__turnNum = (globalThis.__turnNum || 0) + 1);
      const text = receivedPrompt.filter(b => b.type === "text").map(b => b.text).join("|");
      const imgs = receivedPrompt.filter(b => b.type === "image").length;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "usage_update", used: 1000 * turnNum, size: 1048576 } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn=" + turnNum + " imgs=" + imgs + " delta=" + text } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: turnNum > 1 ? 900 : 0, cachedWriteTokens: 0, totalTokens: 110 + (turnNum > 1 ? 900 : 0) } } });
      return;
    }
    if (mode === "multi-turn-with-tools") {
      const turnNum = (globalThis.__toolTurn = (globalThis.__toolTurn || 0) + 1);
      const callId = "mt_call_" + turnNum;
      const promptText = receivedPrompt.filter(b => b.type === "text").map(b => b.text).join("|");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: callId, name: "mcp_learnharness_ask_question", args: { prompt: "Q" + turnNum } } } });
      const client = await openMcp();
      const mcpRes = await client.callTool({ name: "ask_question", arguments: { prompt: "Q" + turnNum } });
      await client.close();
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t" + turnNum + ":" + promptText + ":" + (mcpRes.content?.[0]?.text ?? "") } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 } } });
      return;
    }
    if (mode === "hybrid-and-mcp") {
      const readPerm = await reqClient("session/request_permission", {
        sessionId: "acp-sess-1",
        toolCall: { toolCallId: "builtin_1", name: "search_web", kind: "search", args: { query: "gauss" } },
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
      });
      const shellPerm = await reqClient("session/request_permission", {
        sessionId: "acp-sess-1",
        toolCall: { toolCallId: "builtin_2", name: "run_command", kind: "execute", args: { CommandLine: "rm -rf /" } },
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
      });
      const mcpToolCall = { toolCallId: "mcp_call_1", name: "mcp_learnharness_ask_question", kind: "execute", args: { prompt: "What is 2+2?", toolSummary: "Ask math question" } };
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", ...mcpToolCall } } });
      const mcpPerm = await reqClient("session/request_permission", {
        sessionId: "acp-sess-1",
        toolCall: mcpToolCall,
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
      });
      const client = await openMcp();
      const mcpRes = await client.callTool({ name: "ask_question", arguments: { prompt: "What is 2+2?" } });
      await client.close();
      const answerText = mcpRes.content?.[0]?.text ?? "";
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "read=" + readPerm.outcome.optionId + " shell=" + shellPerm.outcome.optionId + " mcp=" + mcpPerm.outcome.optionId + " ans=" + answerText } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 300, outputTokens: 40, cachedReadTokens: 100, cachedWriteTokens: 0, totalTokens: 440 } } });
      return;
    }
    if (mode === "call-mcp-wrapper") {
      const wrapCall = { toolCallId: "wrap_1", name: "call_mcp_tool", kind: "execute", args: { ServerName: "learnharness", ToolName: "ask_question", Arguments: { prompt: "Wrapped?" } } };
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", ...wrapCall } } });
      await reqClient("session/request_permission", {
        sessionId: "acp-sess-1",
        toolCall: wrapCall,
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
      });
      const client = await openMcp();
      const mcpRes = await client.callTool({ name: "ask_question", arguments: { prompt: "Wrapped?" } });
      await client.close();
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrapped:" + (mcpRes.content?.[0]?.text ?? "") } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 15, totalTokens: 135 } } });
      return;
    }
    if (mode === "tcp-before-stdout-race") {
      // Simulate real agy concurrency: POST /mcp arrives 50ms BEFORE stdout tool_call notification.
      const client = await openMcp();
      const callPromise = client.callTool({ name: "ask_question", arguments: { prompt: "Raced?" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "race_1", name: "mcp_learnharness_ask_question", args: { prompt: "Raced?", toolSummary: "Raced call" } } } });
      }, 50);
      const mcpRes = await callPromise;
      await client.close();
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "race-ok:" + (mcpRes.content?.[0]?.text ?? "") } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } });
      return;
    }
    if (mode === "tool-call-update-args") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "upd_1", name: "mcp_learnharness_ask_question", args: {}, status: "in_progress" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "upd_1", name: "mcp_learnharness_ask_question", args: { prompt: "Updated?" }, status: "in_progress" } } });
      const client = await openMcp();
      const mcpRes = await client.callTool({ name: "ask_question", arguments: { prompt: "Updated?" } });
      await client.close();
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "upd-ok:" + (mcpRes.content?.[0]?.text ?? "") } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } });
      return;
    }
    if (mode === "parallel-two-tools") {
      // Model invokes send_to_user and ask_question concurrently in one step.
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "p_send", name: "mcp_learnharness_send_to_user", args: { text: "Intro" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "p_ask", name: "mcp_learnharness_ask_question", args: { prompt: "Next?" } } } });
      const client = await openMcp();
      const [r1, r2] = await Promise.all([
        client.callTool({ name: "send_to_user", arguments: { text: "Intro" } }),
        client.callTool({ name: "ask_question", arguments: { prompt: "Next?" } }),
      ]);
      await client.close();
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "both:" + (r1.content?.[0]?.text ?? "") + "+" + (r2.content?.[0]?.text ?? "") } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 30, totalTokens: 280 } } });
      return;
    }
    if (mode === "parked-timeout-then-replay") {
      const promptText = receivedPrompt.map(b => b.text || "").join("\\n");
      if (promptText.includes("[tool result ask_question]")) {
        // Second (replayed) process sees the learner's answer and finishes cleanly.
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed-success" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 310, outputTokens: 20, totalTokens: 330 } } });
        return;
      }
      // First process calls ask_question, then times out its own MCP call after 80ms and ends session/prompt early!
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "park_1", name: "mcp_learnharness_ask_question", args: { prompt: "Take your time" } } } });
      const client = await openMcp();
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      try {
        await client.callTool({ name: "ask_question", arguments: { prompt: "Take your time" } }, undefined, { signal: ac.signal });
      } catch {}
      await client.close();
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 10, totalTokens: 160 } } });
      return;
    }
    if (mode === "parked-crash-then-replay") {
      const promptText = receivedPrompt.map(b => b.text || "").join("\\n");
      if (promptText.includes("[tool result ask_question]")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "crash-replayed-success" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 15, totalTokens: 215 } } });
        return;
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "crash_1", name: "mcp_learnharness_ask_question", args: { prompt: "Wait" } } } });
      const client = await openMcp();
      void client.callTool({ name: "ask_question", arguments: { prompt: "Wait" } }).catch(() => {});
      setTimeout(() => process.exit(1), 80);
      return;
    }
  }
});
`;

function spawnFakeAcp(mode: string, spawnedCwds?: string[]) {
	return (_args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
		spawnedCwds?.push(options.cwd);
		return spawn(process.execPath, ["--input-type=module", "-e", FAKE_ACP_SCRIPT], {
			cwd: options.cwd,
			env: { ...process.env, ...options.env, FAKE_ACP_MODE: mode },
			stdio: "pipe",
		});
	};
}

test("streams thinking, text, images, usage, and cliContextWindow from agy acp", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-xhigh   Gemini 4 Neon (XHigh)\ngemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	const cwds: string[] = [];
	const streamFn = createAntigravityCliStreamFunction(spawnFakeAcp("text", cwds));
	const events: string[] = [];
	const s = streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Teach clearly.",
		tools: [],
		messages: [{
			role: "user",
			timestamp: Date.now(),
			content: [
				{ type: "text", text: "Explain this diagram." },
				{ type: "image", data: "AA==", mimeType: "image/png" },
			],
		}],
	}), { reasoning: "xhigh" });

	for await (const ev of s) events.push(ev.type);
	const msg = (await s.result()) as AssistantMessage & Pick<LhMessage, "cliContextWindow">;

	assert.equal(msg.stopReason, "stop");
	assert.equal(msg.cliContextWindow, 1_048_576);
	assert.deepEqual(msg.content, [
		{ type: "thinking", thinking: "Thinking carefully." },
		{ type: "text", text: "Model=gemini-4-neon-xhigh images=1 text=Explain this diagram." },
	]);
	assert.equal(msg.usage.input, 200);
	assert.equal(msg.usage.output, 20);
	assert.equal(msg.usage.cacheRead, 50);
	assert.equal(msg.usage.totalTokens, 270);
	assert(events.includes("thinking_delta"));
	assert(events.includes("text_delta"));

	await new Promise((r) => setTimeout(r, 100));
	assert.equal(existsSync(cwds[0]!), false, "temp cwd must be cleaned up");
});

test("enforces hybrid permissions, populates usage_update.used on toolUse, and resumes parked process", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	let spawns = 0;
	const streamFn = createAntigravityCliStreamFunction((args, options) => {
		spawns++;
		return spawnFakeAcp("hybrid-and-mcp")(args, options);
	});

	const firstMessages: Message[] = [{ role: "user", timestamp: Date.now(), content: "Quiz me." }];
	const s1 = streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Ask a question.",
		tools: [ASK_TOOL],
		messages: firstMessages,
	}), { sessionId: "chat-1", reasoning: "high" });
	const m1 = await s1.result();

	assert.equal(spawns, 1);
	assert.equal(m1.stopReason, "toolUse");
	// Live usage_update.used (4200) must be recorded on intermediate toolUse turns.
	assert.equal(m1.usage.input, 4200);
	assert.equal(m1.usage.totalTokens, 4200);
	assert.deepEqual(m1.content, [{
		type: "toolCall",
		id: "mcp_call_1",
		name: "ask_question",
		arguments: { prompt: "What is 2+2?" },
	}]);

	const s2 = streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Ask a question.",
		tools: [ASK_TOOL],
		messages: [
			...firstMessages,
			m1,
			{
				role: "toolResult",
				toolCallId: "mcp_call_1",
				toolName: "ask_question",
				isError: false,
				timestamp: Date.now(),
				content: [{ type: "text", text: "4" }],
			},
		],
	}), { sessionId: "chat-1", reasoning: "high" });
	const m2 = await s2.result();

	assert.equal(spawns, 1, "must reuse parked agy acp process without respawning");
	assert.equal(m2.stopReason, "stop");
	assert.deepEqual(m2.content, [{ type: "text", text: "read=allow shell=deny mcp=allow ans=4" }]);
	assert.equal(m2.usage.totalTokens, 440);
});

test("supports call_mcp_tool wrapper, TCP-before-stdout race, and tool_call_update args refinement", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	for (const [mode, expectedPrefix] of [
		["call-mcp-wrapper", "wrapped:ok"],
		["tcp-before-stdout-race", "race-ok:ok"],
		["tool-call-update-args", "upd-ok:ok"],
	] as const) {
		const streamFn = createAntigravityCliStreamFunction(spawnFakeAcp(mode));
		const firstMessages: Message[] = [{ role: "user", timestamp: Date.now(), content: "Go" }];
		const m1 = await streamFn(TEST_MODEL, normalizeContext({
			systemPrompt: "Prompt",
			tools: [ASK_TOOL],
			messages: firstMessages,
		}), { sessionId: `sess-${mode}`, reasoning: "high" }).result();
		assert.equal(m1.stopReason, "toolUse", `mode ${mode} step 1`);
		const tc = m1.content.find((b) => b.type === "toolCall")!;
		const m2 = await streamFn(TEST_MODEL, normalizeContext({
			systemPrompt: "Prompt",
			tools: [ASK_TOOL],
			messages: [
				...firstMessages,
				m1,
				{ role: "toolResult", toolCallId: tc.id, toolName: tc.name, isError: false, timestamp: Date.now(), content: [{ type: "text", text: "ok" }] },
			],
		}), { sessionId: `sess-${mode}`, reasoning: "high" }).result();
		assert.equal(m2.stopReason, "stop", `mode ${mode} step 2`);
		assert.deepEqual(m2.content, [{ type: "text", text: expectedPrefix }], `mode ${mode} text`);
	}
});

test("handles 2 parallel MCP tool calls on a single live agy acp process without deadlock", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	let spawns = 0;
	const streamFn = createAntigravityCliStreamFunction((args, options) => {
		spawns++;
		return spawnFakeAcp("parallel-two-tools")(args, options);
	});

	const history: Message[] = [{ role: "user", timestamp: Date.now(), content: "Teach and ask" }];
	const tools = [SEND_TOOL, ASK_TOOL];

	let finalMsg: AssistantMessage | undefined;
	for (let step = 0; step < 4; step++) {
		const msg = await streamFn(TEST_MODEL, normalizeContext({
			systemPrompt: "Teach",
			tools,
			messages: history,
		}), { sessionId: "parallel-sess", reasoning: "high" }).result();
		history.push(msg);
		if (msg.stopReason === "stop") {
			finalMsg = msg;
			break;
		}
		assert.equal(msg.stopReason, "toolUse");
		for (const block of msg.content) {
			if (block.type === "toolCall") {
				history.push({
					role: "toolResult",
					toolCallId: block.id,
					toolName: block.name,
					isError: false,
					timestamp: Date.now(),
					content: [{ type: "text", text: block.name === "send_to_user" ? "delivered" : "learner-42" }],
				});
			}
		}
	}

	assert.equal(spawns, 1, "parallel tool calls must complete on one live process");
	assert(finalMsg, "must reach terminal stop");
	assert.deepEqual(finalMsg.content, [{ type: "text", text: "both:delivered+learner-42" }]);
});

test("parked process MCP timeout or child crash retires silently and falls back to clean replay without error", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	for (const [mode, expectedText] of [
		["parked-timeout-then-replay", "replayed-success"],
		["parked-crash-then-replay", "crash-replayed-success"],
	] as const) {
		let spawns = 0;
		const streamFn = createAntigravityCliStreamFunction((args, options) => {
			spawns++;
			return spawnFakeAcp(mode)(args, options);
		});

		const firstMessages: Message[] = [{ role: "user", timestamp: Date.now(), content: "Ask me" }];
		const m1 = await streamFn(TEST_MODEL, normalizeContext({
			systemPrompt: "Ask",
			tools: [ASK_TOOL],
			messages: firstMessages,
		}), { sessionId: `sess-${mode}`, reasoning: "high" }).result();
		assert.equal(m1.stopReason, "toolUse");
		assert.equal(spawns, 1);

		// Wait for the parked process to time out its MCP call / crash while learner is "thinking".
		await new Promise((r) => setTimeout(r, 200));

		const tc = m1.content.find((b) => b.type === "toolCall")!;
		const m2 = await streamFn(TEST_MODEL, normalizeContext({
			systemPrompt: "Ask",
			tools: [ASK_TOOL],
			messages: [
				...firstMessages,
				m1,
				{ role: "toolResult", toolCallId: tc.id, toolName: tc.name, isError: false, timestamp: Date.now(), content: [{ type: "text", text: "My answer" }] },
			],
		}), { sessionId: `sess-${mode}`, reasoning: "high" }).result();

		assert.equal(spawns, 2, `${mode}: must seamlessly spawn fresh process for replay`);
		assert.equal(m2.stopReason, "stop", `${mode}: must not surface parked failure error`);
		assert.deepEqual(m2.content, [{ type: "text", text: expectedText }]);
	}
});

test("steering message while parked invalidates reuse and replays cleanly on a fresh process", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	let spawns = 0;
	const streamFn = createAntigravityCliStreamFunction((args, options) => {
		spawns++;
		return spawnFakeAcp(spawns === 1 ? "hybrid-and-mcp" : "text")(args, options);
	});

	const firstMessages: Message[] = [{ role: "user", timestamp: Date.now(), content: "Start" }];
	const m1 = await streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Ask",
		tools: [ASK_TOOL],
		messages: firstMessages,
	}), { sessionId: "steer-sess", reasoning: "high" }).result();
	assert.equal(m1.stopReason, "toolUse");
	assert.equal(spawns, 1);

	const tc = m1.content.find((b) => b.type === "toolCall")!;
	const m2 = await streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Ask",
		tools: [ASK_TOOL],
		messages: [
			...firstMessages,
			m1,
			{ role: "toolResult", toolCallId: tc.id, toolName: tc.name, isError: false, timestamp: Date.now(), content: [{ type: "text", text: "4" }] },
			{ role: "user", timestamp: Date.now(), content: "Actually explain vectors instead" },
		],
	}), { sessionId: "steer-sess", reasoning: "high" }).result();

	assert.equal(spawns, 2, "extra user steer must kill parked process and replay");
	assert.equal(m2.stopReason, "stop");
	const reply = m2.content.find((b) => b.type === "text");
	assert(reply?.type === "text" && reply.text.includes("Actually explain vectors instead"));
});

test("maps auth errors, stderr crashes, malformed JSON, invalid model, max_tokens, missing binary, and aborts", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	const runOne = (mode: string, signal?: AbortSignal) => createAntigravityCliStreamFunction(spawnFakeAcp(mode))(
		TEST_MODEL,
		normalizeContext({ systemPrompt: "", tools: [], messages: [{ role: "user", timestamp: Date.now(), content: "Hi" }] }),
		{ reasoning: "high", signal },
	).result();

	// 1. JSON-RPC -32000 auth error
	const authErr = await runOne("auth-error");
	assert.equal(authErr.stopReason, "error");
	assert.equal(authErr.errorMessage, AntigravityCliError.NotSignedIn);

	// 2. Non-zero exit with auth stderr
	const stderrAuth = await runOne("stderr-auth-crash");
	assert.equal(stderrAuth.stopReason, "error");
	assert.equal(stderrAuth.errorMessage, AntigravityCliError.NotSignedIn);

	// 3. Non-zero exit with generic stderr snippet
	const stderrCrash = await runOne("stderr-crash");
	assert.equal(stderrCrash.stopReason, "error");
	assert.match(stderrCrash.errorMessage ?? "", /upstream quota exceeded/);

	// 4. Malformed JSON line
	const badJson = await runOne("malformed-json");
	assert.equal(badJson.stopReason, "error");
	assert.match(badJson.errorMessage ?? "", /malformed ACP output/);

	// 5. max_tokens stopReason -> "length"
	const maxTok = await runOne("max-tokens");
	assert.equal(maxTok.stopReason, "length");

	// 6. Invalid model clears catalog cache
	assert.equal(getAgyModels().length, 1);
	const invalidModel = await runOne("invalid-model");
	assert.equal(invalidModel.stopReason, "error");
	assert.equal(getAgyModels().length, 0, "invalid model error must clear stale catalog cache");

	// 7. Missing binary -> CliNotFound
	const missing = await createAntigravityCliStreamFunction(() => null)(
		TEST_MODEL,
		normalizeContext({ systemPrompt: "", tools: [], messages: [{ role: "user", timestamp: Date.now(), content: "Hi" }] }),
	).result();
	assert.equal(missing.stopReason, "error");
	assert.equal(missing.errorMessage, AntigravityCliError.CliNotFound);

	// 8. Abort signal cleans up temp dir
	const cwds: string[] = [];
	const controller = new AbortController();
	const s = createAntigravityCliStreamFunction(spawnFakeAcp("hang", cwds))(
		TEST_MODEL,
		normalizeContext({ systemPrompt: "", tools: [], messages: [{ role: "user", timestamp: Date.now(), content: "Wait" }] }),
		{ signal: controller.signal },
	);
	setTimeout(() => controller.abort(), 120);
	const aborted = await s.result();
	assert.equal(aborted.stopReason, "aborted");
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(existsSync(cwds[0]!), false, "aborted turn must remove temp cwd");
});

test("toAgyAcpArgs isolates app-data-dir so LearnHarness never clutters interactive agy /resume", () => {
	const args = toAgyAcpArgs();
	assert.equal(args[0], "acp");
	assert(args.includes("--include-default-customizations=false"));
	const dirFlagIndex = args.indexOf("--app-data-dir");
	assert(dirFlagIndex > 0, "must pass --app-data-dir");
	assert.equal(args[dirFlagIndex + 1], AGY_ACP_APP_DATA_DIR);
});

test("reuses one live agy acp session across user follow-up turns (sending only new delta) and falls back cleanly on retry/model change", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)\ngemini-4-neon-low   Gemini 4 Neon (Low)"));
	t.after(() => clearAgyCatalogCache());

	let spawns = 0;
	const streamFn = createAntigravityCliStreamFunction((args, options) => {
		spawns++;
		return spawnFakeAcp("multi-turn-memory")(args, options);
	});

	const u1: Message = { role: "user", timestamp: 1, content: "First message" };
	const a1 = await streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Tutor",
		tools: [],
		messages: [u1],
	}), { sessionId: "mt-chat", reasoning: "high" }).result();
	assert.equal(spawns, 1);
	assert.equal(a1.stopReason, "stop");
	assert.deepEqual(a1.content, [{ type: "text", text: "turn=1 imgs=0 delta=First message" }]);

	// Turn 2: follow-up user message with image — must reuse the SAME live process and send ONLY u2!
	const u2: Message = {
		role: "user",
		timestamp: 2,
		content: [
			{ type: "text", text: "Second message" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
		],
	};
	const a2 = await streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Tutor",
		tools: [],
		messages: [u1, a1, u2],
	}), { sessionId: "mt-chat", reasoning: "high" }).result();
	assert.equal(spawns, 1, "follow-up turn must reuse parked idle agy acp process");
	assert.equal(a2.stopReason, "stop");
	assert.equal(a2.usage.cacheRead, 900);
	assert.deepEqual(a2.content, [{ type: "text", text: "turn=2 imgs=1 delta=Second message" }]);

	// Turn 3 with changed effort ("low") -> invalidates idle session, spawns fresh with full replay.
	const u3: Message = { role: "user", timestamp: 3, content: "Third message" };
	const a3 = await streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Tutor",
		tools: [],
		messages: [u1, a1, u2, a2, u3],
	}), { sessionId: "mt-chat", reasoning: "low" }).result();
	assert.equal(spawns, 2, "effort change must spawn a fresh process");
	assert.equal(a3.stopReason, "stop");
	const a3Text = a3.content[0];
	assert(a3Text?.type === "text" && a3Text.text.startsWith("turn=1") && a3Text.text.includes("[user]\nFirst message") && a3Text.text.includes("Third message"));

	// Retry (shorter history `[u1]`) -> invalidates idle session, spawns fresh.
	const aRetry = await streamFn(TEST_MODEL, normalizeContext({
		systemPrompt: "Tutor",
		tools: [],
		messages: [u1],
	}), { sessionId: "mt-chat", reasoning: "low" }).result();
	assert.equal(spawns, 3, "retry with shorter history must spawn a fresh process");
	assert.equal(aRetry.stopReason, "stop");
});

test("reuses one live agy acp session across multi-turn user messages combined with MCP tool calls", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	t.after(() => clearAgyCatalogCache());

	let spawns = 0;
	const streamFn = createAntigravityCliStreamFunction((args, options) => {
		spawns++;
		return spawnFakeAcp("multi-turn-with-tools")(args, options);
	});

	const u1: Message = { role: "user", timestamp: 1, content: "Topic 1" };
	const t1Call = await streamFn(TEST_MODEL, normalizeContext({ systemPrompt: "Tutor", tools: [ASK_TOOL], messages: [u1] }), { sessionId: "mt-tools", reasoning: "high" }).result();
	assert.equal(t1Call.stopReason, "toolUse");
	const tc1 = t1Call.content.find((b) => b.type === "toolCall")!;
	const tr1: Message = { role: "toolResult", toolCallId: tc1.id, toolName: tc1.name, isError: false, timestamp: 2, content: [{ type: "text", text: "Ans1" }] };
	const t1Done = await streamFn(TEST_MODEL, normalizeContext({ systemPrompt: "Tutor", tools: [ASK_TOOL], messages: [u1, t1Call, tr1] }), { sessionId: "mt-tools", reasoning: "high" }).result();
	assert.equal(t1Done.stopReason, "stop");
	assert.deepEqual(t1Done.content, [{ type: "text", text: "t1:Topic 1:Ans1" }]);

	// User sends a brand-new message in the same chat; Turn 2 also calls an MCP tool on the SAME process!
	const u2: Message = { role: "user", timestamp: 3, content: "Topic 2" };
	const t2Call = await streamFn(TEST_MODEL, normalizeContext({ systemPrompt: "Tutor", tools: [ASK_TOOL], messages: [u1, t1Call, tr1, t1Done, u2] }), { sessionId: "mt-tools", reasoning: "high" }).result();
	assert.equal(t2Call.stopReason, "toolUse");
	const tc2 = t2Call.content.find((b) => b.type === "toolCall")!;
	const tr2: Message = { role: "toolResult", toolCallId: tc2.id, toolName: tc2.name, isError: false, timestamp: 4, content: [{ type: "text", text: "Ans2" }] };
	const t2Done = await streamFn(TEST_MODEL, normalizeContext({ systemPrompt: "Tutor", tools: [ASK_TOOL], messages: [u1, t1Call, tr1, t1Done, u2, t2Call, tr2] }), { sessionId: "mt-tools", reasoning: "high" }).result();
	assert.equal(spawns, 1, "entire 2-turn conversation with MCP tools in each turn must stay on 1 live process");
	assert.equal(t2Done.stopReason, "stop");
	assert.deepEqual(t2Done.content, [{ type: "text", text: "t2:Topic 2:Ans2" }]);
});

test("idle parked sessions expire cleanly after idle timeout and LRU-evict past 4 concurrent chats", async (t) => {
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)"));
	const prevTimeout = liveProcessIdleTimeoutMs.current;
	t.after(() => {
		liveProcessIdleTimeoutMs.current = prevTimeout;
		clearAgyCatalogCache();
	});

	// 1. Idle timeout expiry
	liveProcessIdleTimeoutMs.current = 80;
	const cwds: string[] = [];
	let spawns = 0;
	const streamFn = createAntigravityCliStreamFunction((args, options) => {
		spawns++;
		return spawnFakeAcp("multi-turn-memory", cwds)(args, options);
	});
	const u1: Message = { role: "user", timestamp: 1, content: "Hello" };
	const a1 = await streamFn(TEST_MODEL, normalizeContext({ systemPrompt: "Tutor", tools: [], messages: [u1] }), { sessionId: "expire-chat", reasoning: "high" }).result();
	assert.equal(a1.stopReason, "stop");
	assert.equal(spawns, 1);

	await new Promise((r) => setTimeout(r, 220));
	assert.equal(existsSync(cwds[0]!), false, "expired idle session must remove temp cwd");

	const u2: Message = { role: "user", timestamp: 2, content: "Back later" };
	const a2 = await streamFn(TEST_MODEL, normalizeContext({ systemPrompt: "Tutor", tools: [], messages: [u1, a1, u2] }), { sessionId: "expire-chat", reasoning: "high" }).result();
	assert.equal(spawns, 2, "follow-up after idle expiry must cleanly spawn fresh process");
	assert.equal(a2.stopReason, "stop");

	// 2. LRU eviction when 5 distinct chats park idle (cap = 4)
	liveProcessIdleTimeoutMs.current = 60_000;
	const lruCwds: string[] = [];
	const lruStream = createAntigravityCliStreamFunction(spawnFakeAcp("multi-turn-memory", lruCwds));
	for (let i = 1; i <= 5; i++) {
		const res = await lruStream(TEST_MODEL, normalizeContext({
			systemPrompt: "Tutor",
			tools: [],
			messages: [{ role: "user", timestamp: i, content: `Chat ${i}` }],
		}), { sessionId: `lru-chat-${i}`, reasoning: "high" }).result();
		assert.equal(res.stopReason, "stop");
	}
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(existsSync(lruCwds[0]!), false, "oldest idle session must be LRU-evicted and cleaned up");
});
