import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AGY_BRIDGE_SERVER_NAME } from "./permissions.ts";

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export type AgyInput = {
	systemPrompt: string;
	tools: Tool[];
	promptBlocks: AcpContentBlock[];
};

type ReplayPart = string | ImageContent;

function buildBridgePreamble(tools: readonly Tool[]): string {
	const toolList = tools.length > 0
		? `Declared LearnHarness MCP tools (on MCP server "${AGY_BRIDGE_SERVER_NAME}"): ${tools.map((tool) => tool.name).join(", ")}.`
		: "No LearnHarness MCP tools are declared for this turn.";
	return [
		"[LearnHarness Host Bridge]",
		"You are running inside LearnHarness. Follow the LearnHarness instructions below as your primary role and behavior.",
		toolList,
		"Whenever LearnHarness instructions ask you to call a LearnHarness tool, invoke the corresponding MCP tool from the \"learnharness\" MCP server.",
		"Never run shell commands, edit or write files, or spawn external subagents; only LearnHarness MCP tools and read-only search/file inspection tools are permitted.",
	].join("\n");
}

function toImageBlock(image: ImageContent): AcpContentBlock {
	return { type: "image", data: image.data, mimeType: image.mimeType };
}

function getLabelledParts(label: string, content: string | (TextContent | ImageContent)[]): ReplayPart[] {
	if (typeof content === "string") return [`${label}\n${content}`];

	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = content.filter((block) => block.type === "image");

	return [text ? `${label}\n${text}` : label, ...images];
}

function getReplayParts(message: Message): ReplayPart[] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return getLabelledParts("[user]", message.content);

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});

		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return getLabelledParts(label, message.content);
		}
	}
}

function toContentBlocks(parts: ReplayPart[]): AcpContentBlock[] {
	const blocks: AcpContentBlock[] = [];
	let pendingText: string[] = [];

	const flushText = () => {
		if (pendingText.length > 0) blocks.push({ type: "text", text: pendingText.join("\n\n") });
		pendingText = [];
	};

	for (const part of parts) {
		if (typeof part === "string") {
			pendingText.push(part);
		} else {
			flushText();
			blocks.push(toImageBlock(part));
		}
	}

	flushText();
	return blocks;
}

function toUnlabelledBlocks(content: string | (TextContent | ImageContent)[]): AcpContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map((block) => (block.type === "text" ? { type: "text", text: block.text } : toImageBlock(block)));
}

export function toAgyPromptBlocks(conversation: Message[]): AcpContentBlock[] {
	const [first] = conversation;
	const blocks = conversation.length === 1 && first?.role === "user"
		? toUnlabelledBlocks(first.content)
		: toContentBlocks(conversation.flatMap(getReplayParts));
	return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

export function toAgyInput(messages: Message[]): AgyInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const baseSystemPrompt = getCurrentSystemPrompt(messages);
	const tools = getCurrentTools(messages);
	const preamble = buildBridgePreamble(tools);
	const systemPrompt = baseSystemPrompt ? `${preamble}\n\n${baseSystemPrompt}` : preamble;

	return {
		systemPrompt,
		tools,
		promptBlocks: toAgyPromptBlocks(conversation),
	};
}
