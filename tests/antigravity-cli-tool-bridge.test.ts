import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import { argsMatchAcpCall, createAgyToolBridge, type PendingAgyToolCall } from "../src/agent/antigravity-cli/tool-bridge.ts";

const ECHO_TOOL: Tool = {
	name: "lh_echo",
	description: "Echo input",
	parameters: Type.Object({ msg: Type.Optional(Type.String()) }),
};

async function connectClient(bridge: Awaited<ReturnType<typeof createAgyToolBridge>>) {
	const authHeader = bridge.mcpServerConfig.headers[0]!;
	const client = new Client({ name: "test-acp", version: "1.0.0" });
	const transport = new StreamableHTTPClientTransport(new URL(bridge.mcpServerConfig.url), {
		requestInit: { headers: { [authHeader.name]: authHeader.value } },
	});
	await client.connect(transport);
	return client;
}

test("argsMatchAcpCall strips synthetic toolSummary and undefined keys without relaxing real mismatches", () => {
	assert.equal(argsMatchAcpCall({ msg: "hi", toolSummary: "Say hi" }, { msg: "hi" }), true);
	assert.equal(argsMatchAcpCall({ toolSummary: "Empty call" }, {}), true);
	assert.equal(argsMatchAcpCall({ msg: "hi", extra: undefined } as unknown as JsonObject, { msg: "hi" }), true);
	assert.equal(argsMatchAcpCall({ msg: "hi" }, { msg: "bye" }), false);
	assert.equal(argsMatchAcpCall({ msg: "hi", toolSummary: "a" }, { msg: "hi", toolSummary: "b" }), false);
});

test("AgyToolBridge enforces Bearer auth, rejects undeclared/unregistered calls, and resolves text+image results", async (t) => {
	const errors: Error[] = [];
	let callsNotified = 0;
	const bridge = await createAgyToolBridge([ECHO_TOOL], {
		onCall: () => { callsNotified++; },
		onError: (err) => { errors.push(err); },
	}, { registrationGraceMs: 80, progressHeartbeatMs: 0 });
	t.after(() => bridge.close());

	const unauth = await fetch(bridge.mcpServerConfig.url, { method: "POST", body: "{}" });
	assert.equal(unauth.status, 401);

	const wrongAuth = await fetch(bridge.mcpServerConfig.url, {
		method: "POST",
		headers: { Authorization: "Bearer wrong-token" },
		body: "{}",
	});
	assert.equal(wrongAuth.status, 401);

	const client = await connectClient(bridge);
	t.after(() => client.close());

	const listed = await client.listTools();
	assert.deepEqual(listed.tools.map((tool) => tool.name), ["lh_echo"]);

	// Undeclared tool fails immediately.
	await assert.rejects(() => client.callTool({ name: "not_declared", arguments: {} }));

	// Unregistered call fails closed after registrationGraceMs.
	await assert.rejects(() => client.callTool({ name: "lh_echo", arguments: { msg: "unregistered" } }));
	assert.equal(errors.length, 2);

	// Register observed ACP call with synthetic toolSummary; resolve with text + image.
	bridge.registerExpectedCall({ id: "call_abc", name: "lh_echo", arguments: { msg: "hello", toolSummary: "Echo hello" } });
	const callPromise = client.callTool({ name: "lh_echo", arguments: { msg: "hello" } });

	for (let i = 0; i < 50 && bridge.getPendingToolCalls().length === 0; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.equal(callsNotified, 1);
	const [pending] = bridge.getPendingToolCalls();
	assert.deepEqual(pending, { id: "call_abc", name: "lh_echo", arguments: { msg: "hello" } });

	bridge.resolveToolCall(pending!, {
		role: "toolResult",
		toolCallId: "call_abc",
		toolName: "lh_echo",
		isError: false,
		timestamp: Date.now(),
		content: [
			{ type: "text", text: "echoed: hello" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
		],
	});

	const result = await callPromise;
	assert.equal(result.isError, false);
	assert.deepEqual(result.content, [
		{ type: "text", text: "echoed: hello" },
		{ type: "image", data: "AA==", mimeType: "image/png" },
	]);
});

test("AgyToolBridge handles TCP-before-stdout race, tool_call_update arg refinement, and duplicate identical calls", async (t) => {
	const bridge = await createAgyToolBridge([ECHO_TOOL], {
		onCall: () => {},
		onError: (err) => assert.fail(`unexpected error: ${err.message}`),
	}, { registrationGraceMs: 1_000, progressHeartbeatMs: 0 });
	t.after(() => bridge.close());

	const client = await connectClient(bridge);
	t.after(() => client.close());

	// 1. HTTP POST arrives 40ms BEFORE ACP stdout registers the expected call.
	const racedCall = client.callTool({ name: "lh_echo", arguments: { msg: "raced" } });
	await new Promise((r) => setTimeout(r, 40));
	bridge.registerExpectedCall({ id: "call_race", name: "lh_echo", arguments: { msg: "raced", toolSummary: "Late stdout" } });

	for (let i = 0; i < 50 && bridge.getPendingToolCalls().length === 0; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	const [p1] = bridge.getPendingToolCalls();
	assert.equal(p1?.id, "call_race");
	bridge.resolveToolCall(p1!, {
		role: "toolResult", toolCallId: "call_race", toolName: "lh_echo", isError: false, timestamp: Date.now(),
		content: [{ type: "text", text: "raced-ok" }],
	});
	const res1 = await racedCall;
	assert.deepEqual(res1.content, [{ type: "text", text: "raced-ok" }]);

	// 2. Initial tool_call had empty args `{}` and a subsequent tool_call_update filled `{ msg: "refined" }`.
	bridge.registerExpectedCall({ id: "call_upd", name: "lh_echo", arguments: {} });
	const refinedCall = client.callTool({ name: "lh_echo", arguments: { msg: "refined" } });
	await new Promise((r) => setTimeout(r, 25));
	bridge.registerExpectedCall({ id: "call_upd", name: "lh_echo", arguments: { msg: "refined" } });

	for (let i = 0; i < 50 && bridge.getPendingToolCalls().length === 0; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	const [p2] = bridge.getPendingToolCalls();
	assert.equal(p2?.id, "call_upd");
	bridge.resolveToolCall(p2!, {
		role: "toolResult", toolCallId: "call_upd", toolName: "lh_echo", isError: false, timestamp: Date.now(),
		content: [{ type: "text", text: "refined-ok" }],
	});
	assert.deepEqual((await refinedCall).content, [{ type: "text", text: "refined-ok" }]);

	// 3. Two identical calls with distinct IDs match FIFO without colliding.
	bridge.registerExpectedCall({ id: "dup_1", name: "lh_echo", arguments: { msg: "same" } });
	bridge.registerExpectedCall({ id: "dup_2", name: "lh_echo", arguments: { msg: "same" } });
	const d1 = client.callTool({ name: "lh_echo", arguments: { msg: "same" } });
	const d2 = client.callTool({ name: "lh_echo", arguments: { msg: "same" } });
	for (let i = 0; i < 50 && bridge.getPendingToolCalls().length < 2; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	const pendingDups = bridge.getPendingToolCalls();
	assert.deepEqual(pendingDups.map((c) => c.id), ["dup_1", "dup_2"]);
	for (const call of pendingDups) {
		bridge.resolveToolCall(call, {
			role: "toolResult", toolCallId: call.id, toolName: "lh_echo", isError: false, timestamp: Date.now(),
			content: [{ type: "text", text: `ok-${call.id}` }],
		});
	}
	assert.deepEqual((await d1).content, [{ type: "text", text: "ok-dup_1" }]);
	assert.deepEqual((await d2).content, [{ type: "text", text: "ok-dup_2" }]);
});

test("AgyToolBridge emits MCP progress heartbeats on held calls and invokes onCancel on client abort", async (t) => {
	const cancelled: PendingAgyToolCall[] = [];
	const bridge = await createAgyToolBridge([ECHO_TOOL], {
		onCall: () => {},
		onError: () => {},
		onCancel: (call) => { cancelled.push(call); },
	}, { registrationGraceMs: 500, progressHeartbeatMs: 30 });
	t.after(() => bridge.close());

	const client = await connectClient(bridge);
	t.after(() => client.close());

	const progressTicks: number[] = [];
	bridge.registerExpectedCall({ id: "call_hb", name: "lh_echo", arguments: { msg: "slow" } });
	const controller = new AbortController();
	const callPromise = client.callTool(
		{ name: "lh_echo", arguments: { msg: "slow" } },
		undefined,
		{
			signal: controller.signal,
			onprogress: (p) => { progressTicks.push(p.progress); },
		},
	);

	// Wait long enough for at least 2 heartbeats at 30ms interval.
	await new Promise((r) => setTimeout(r, 110));
	assert(progressTicks.length >= 2, `expected >= 2 progress heartbeats, got ${progressTicks.length}`);

	// Abort from client side; bridge should cancel and notify onCancel.
	controller.abort();
	await assert.rejects(() => callPromise);
	for (let i = 0; i < 40 && cancelled.length === 0; i++) {
		await new Promise((r) => setTimeout(r, 15));
	}
	assert.equal(cancelled.length, 1);
	assert.equal(cancelled[0]!.id, "call_hb");
});
