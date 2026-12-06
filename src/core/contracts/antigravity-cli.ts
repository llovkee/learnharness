export const ANTIGRAVITY_CLI_PROVIDER = "antigravity-cli";

/** Installation/version only. Never an authentication, quota, or billing verdict. */
export interface AntigravityCliStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
}

// Minimum version supporting `agy acp`, `--include-default-customizations`, `mcpServers`, and `systemPrompt.append`.
export const ANTIGRAVITY_CLI_MINIMUM_VERSION = "1.5.0";
