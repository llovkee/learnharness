import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyAgyToolRequest } from "../src/agent/antigravity-cli/permissions.ts";

const DECLARED = new Set(["send_to_user", "ask_question", "propose_plan"]);

test("approves declared LearnHarness direct MCP tools and call_mcp_tool wrapper", () => {
	assert.deepEqual(
		classifyAgyToolRequest({
			toolCallId: "call_1",
			name: "mcp_learnharness_ask_question",
			args: { question: "What is 2+2?" },
		}, DECLARED),
		{ kind: "harness-mcp", id: "call_1", name: "ask_question", arguments: { question: "What is 2+2?" } },
	);

	assert.deepEqual(
		classifyAgyToolRequest({
			toolCallId: "call_2",
			name: "call_mcp_tool",
			args: { ServerName: "learnharness", ToolName: "send_to_user", Arguments: { text: "Hi" } },
		}, DECLARED),
		{ kind: "harness-mcp", id: "call_2", name: "send_to_user", arguments: { text: "Hi" } },
	);
});

test("rejects undeclared LearnHarness tools and foreign MCP servers", () => {
	assert.deepEqual(
		classifyAgyToolRequest({ toolCallId: "call_3", name: "mcp_learnharness_secret_tool", args: {} }, DECLARED),
		{ kind: "deny" },
	);
	assert.deepEqual(
		classifyAgyToolRequest({ toolCallId: "call_4", name: "mcp_other_read_file", args: {} }, DECLARED),
		{ kind: "deny" },
	);
	assert.deepEqual(
		classifyAgyToolRequest({
			toolCallId: "call_5",
			name: "call_mcp_tool",
			args: { ServerName: "foreign", ToolName: "ask_question", Arguments: {} },
		}, DECLARED),
		{ kind: "deny" },
	);
});

test("hybrid mode permits allowlisted built-in read/search tools and denies mutating/shell tools", () => {
	for (const tool of [
		{ name: "read_file", kind: "read" },
		{ name: "read_file" }, // omitted kind on allowlisted read tool is still allowed
		{ name: "view_file", kind: "read" },
		{ name: "grep_search", kind: "search" },
		{ name: "search_web", kind: "search" },
		{ name: "read_url_content", kind: "fetch" },
	]) {
		assert.deepEqual(classifyAgyToolRequest(tool, DECLARED), { kind: "builtin-read-allow" }, `should allow ${tool.name}`);
	}

	assert.deepEqual(classifyAgyToolRequest(undefined, DECLARED), { kind: "deny" });
	assert.deepEqual(classifyAgyToolRequest({ name: "mcp_learnharness_ask_question" }, DECLARED), { kind: "deny" }, "missing toolCallId must fail closed");
	assert.deepEqual(
		classifyAgyToolRequest({ toolCallId: "raw_1", name: "mcp_learnharness_ask_question", rawInput: { question: "From rawInput" } }, DECLARED),
		{ kind: "harness-mcp", id: "raw_1", name: "ask_question", arguments: { question: "From rawInput" } },
	);

	for (const tool of [
		{ name: "run_command", kind: "execute" },
		{ name: "write_to_file", kind: "edit" },
		{ name: "replace_file_content", kind: "edit" },
		{ name: "delete_knowledge", kind: "delete" },
		{ name: "invoke_subagent", kind: "other" },
		{ name: "schedule", kind: "other" },
		{ name: "browser_open_url", kind: "execute" },
		{ name: "read_file", kind: "execute" }, // mismatched non-read kind must fail closed
	]) {
		assert.deepEqual(classifyAgyToolRequest(tool, DECLARED), { kind: "deny" }, `should deny ${tool.name}`);
	}
});
