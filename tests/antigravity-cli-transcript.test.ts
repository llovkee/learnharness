import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { normalizeContext, type Message, type Tool } from "@earendil-works/pi-ai";
import { toAgyInput } from "../src/agent/antigravity-cli/transcript.ts";

const PROBE_TOOL: Tool = {
	name: "probe",
	description: "Pose a diagnostic question",
	parameters: Type.Object({ question: Type.String() }),
};

function makeMessages(systemPrompt: string, tools: Tool[], messages: Message[]): Message[] {
	return normalizeContext({ systemPrompt, tools, messages }).messages;
}

test("single user text and multimodal messages stay unlabelled while system prompt gets bridge preamble", () => {
	const input = toAgyInput(makeMessages("You are a patient tutor.", [PROBE_TOOL], [
		{
			role: "user",
			timestamp: 2,
			content: [
				{ type: "text", text: "What is this curve?" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			],
		},
	]));

	assert.match(input.systemPrompt, /\[LearnHarness Host Bridge\]/);
	assert.match(input.systemPrompt, /probe/);
	assert.match(input.systemPrompt, /You are a patient tutor\./);
	assert.deepEqual(input.promptBlocks, [
		{ type: "text", text: "What is this curve?" },
		{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
	]);
});

test("empty conversation or empty user content falls back to non-empty Continue prompt", () => {
	const emptyConv = toAgyInput(makeMessages("System only", [], []));
	assert.deepEqual(emptyConv.promptBlocks, [{ type: "text", text: "Continue." }]);

	const emptyUser = toAgyInput(makeMessages("System", [], [
		{ role: "user", timestamp: 2, content: [] },
	]));
	assert.deepEqual(emptyUser.promptBlocks, [{ type: "text", text: "Continue." }]);
});

test("multi-turn replay labels user, assistant, tool calls, tool results, errors, and preserves images while omitting thinking", () => {
	const input = toAgyInput(makeMessages("Tutor instructions", [PROBE_TOOL], [
		{ role: "user", timestamp: 1, content: "Teach me gradients" },
		{
			role: "assistant",
			api: "antigravity-cli",
			provider: "antigravity-cli",
			model: "gemini-4-neon",
			stopReason: "toolUse",
			timestamp: 2,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: "thinking", thinking: "Internal secret reasoning" },
				{ type: "text", text: "Let me check your intuition." },
				{ type: "toolCall", id: "c1", name: "probe", arguments: { question: "Slope of x^2?" } },
			],
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "probe",
			isError: false,
			timestamp: 3,
			content: [
				{ type: "text", text: "2x" },
				{ type: "image", data: "AQID", mimeType: "image/jpeg" },
			],
		},
		{
			role: "toolResult",
			toolCallId: "c2",
			toolName: "read_file",
			isError: true,
			timestamp: 4,
			content: [{ type: "text", text: "ENOENT" }],
		},
	]));

	assert.equal(input.promptBlocks.length, 3);
	const firstText = input.promptBlocks[0]!;
	assert.equal(firstText.type, "text");
	assert.match(firstText.text, /\[user\]\nTeach me gradients/);
	assert.match(firstText.text, /\[assistant\]\nLet me check your intuition\./);
	assert.match(firstText.text, /\[tool call probe\] \{"question":"Slope of x\^2\?"\}/);
	assert.match(firstText.text, /\[tool result probe\]\n2x/);
	assert(!firstText.text.includes("Internal secret reasoning"), "thinking blocks must not be replayed as text");

	assert.deepEqual(input.promptBlocks[1], { type: "image", data: "AQID", mimeType: "image/jpeg" });
	assert.deepEqual(input.promptBlocks[2], { type: "text", text: "[tool result read_file error]\nENOENT" });
});
