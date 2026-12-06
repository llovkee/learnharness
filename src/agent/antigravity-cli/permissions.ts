import type { JsonObject } from "@earendil-works/pi-ai";

export const AGY_BRIDGE_SERVER_NAME = "learnharness";
export const AGY_MCP_TOOL_PREFIX = `mcp_${AGY_BRIDGE_SERVER_NAME}_`;

/**
 * Explicit allowlist of built-in agy read/search tools permitted in hybrid mode.
 * Mutating, shell execution, browser, subagent, scheduling, and foreign MCP tools
 * are never included here and are always rejected.
 */
export const ALLOWED_AGY_READ_TOOLS: ReadonlySet<string> = new Set([
	"read_file",
	"view_file",
	"list_dir",
	"find_by_name",
	"grep_search",
	"search_web",
	"read_url_content",
	"list_resources",
	"read_resource",
]);

const ALLOWED_READ_KINDS: ReadonlySet<string> = new Set(["read", "search", "fetch"]);

export interface AcpPermissionToolCall {
	toolCallId?: string;
	name?: string;
	kind?: string;
	args?: unknown;
	rawInput?: unknown;
}

export type AgyToolDecision =
	| { kind: "harness-mcp"; id: string; name: string; arguments: JsonObject }
	| { kind: "builtin-read-allow" }
	| { kind: "deny" };

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/**
 * Decide how LearnHarness responds to an `agy acp` `session/request_permission` prompt.
 * - Declared LearnHarness MCP tools (`mcp_learnharness_<name>` or `call_mcp_tool`
 *   targeting `ServerName: "learnharness"`) are approved and routed through our MCP bridge.
 * - Allowlisted built-in read/search tools are approved for internal execution by `agy`.
 * - Everything else (shell commands, file writes/edits, foreign MCP servers, undeclared tools)
 *   is denied.
 */
export function classifyAgyToolRequest(
	toolCall: AcpPermissionToolCall | undefined,
	declaredHarnessTools: ReadonlySet<string>,
): AgyToolDecision {
	if (!toolCall || typeof toolCall.name !== "string" || !toolCall.name.trim()) {
		return { kind: "deny" };
	}

	const name = toolCall.name;
	const rawArgs = asRecord(toolCall.args) ?? asRecord(toolCall.rawInput) ?? {};

	// Direct MCP tool invocation exposed by agy ACP: `mcp_learnharness_<toolName>`.
	if (name.startsWith(AGY_MCP_TOOL_PREFIX)) {
		const harnessToolName = name.slice(AGY_MCP_TOOL_PREFIX.length);
		const id = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId.trim() : "";
		if (!id || !declaredHarnessTools.has(harnessToolName)) {
			return { kind: "deny" };
		}
		return {
			kind: "harness-mcp",
			id,
			name: harnessToolName,
			arguments: rawArgs as JsonObject,
		};
	}

	// Generic MCP wrapper invocation: `call_mcp_tool({ ServerName, ToolName, Arguments })`.
	if (name === "call_mcp_tool") {
		const serverName = rawArgs.ServerName;
		const toolName = rawArgs.ToolName;
		const innerArgs = asRecord(rawArgs.Arguments) ?? {};
		const id = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId.trim() : "";
		if (
			serverName === AGY_BRIDGE_SERVER_NAME
			&& typeof toolName === "string"
			&& declaredHarnessTools.has(toolName)
			&& id
		) {
			return {
				kind: "harness-mcp",
				id,
				name: toolName,
				arguments: innerArgs as JsonObject,
			};
		}
		return { kind: "deny" };
	}

	// Hybrid mode: allow explicitly allowlisted built-in read/search tools.
	if (ALLOWED_AGY_READ_TOOLS.has(name)) {
		if (toolCall.kind !== undefined && !ALLOWED_READ_KINDS.has(toolCall.kind)) {
			return { kind: "deny" };
		}
		return { kind: "builtin-read-allow" };
	}

	return { kind: "deny" };
}
