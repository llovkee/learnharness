import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { externalCliEnv } from "../../core/auth-env.ts";
import { ANTIGRAVITY_CLI_API, ANTIGRAVITY_CLI_PROVIDER } from "./constants.ts";
import { getAgyBinary } from "./binary.ts";

export type AgyEffort = "low" | "medium" | "high" | "xhigh" | "max";

const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/;
const DISPLAY_EFFORT_SUFFIX_RE = /\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const EFFORT_ORDER: readonly AgyEffort[] = ["low", "medium", "high", "xhigh", "max"];

const CATALOG_TTL_MS = 60_000;
const CATALOG_KEY = Symbol.for("lh.agy-cli-catalog");

export interface AgyCatalogEntry {
	model: Model<Api>;
	/** Exact agy model slug per supported effort (empty map for single-slug models). */
	slugByEffort: ReadonlyMap<AgyEffort, string>;
	defaultSlug: string;
}

interface AgyCatalogState {
	entries: readonly AgyCatalogEntry[];
	fetchedAt: number;
	inflight?: Promise<readonly AgyCatalogEntry[]>;
}

const catalogGlobal = globalThis as typeof globalThis & { [CATALOG_KEY]?: AgyCatalogState };

function getCatalogState(): AgyCatalogState {
	if (!catalogGlobal[CATALOG_KEY]) {
		catalogGlobal[CATALOG_KEY] = { entries: [], fetchedAt: 0 };
	}
	return catalogGlobal[CATALOG_KEY];
}

export type ReadAgyModelsOutput = (binary: string) => Promise<string>;

export const readAgyModelsOutput: ReadAgyModelsOutput = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["models"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 65_536,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

function buildThinkingLevelMap(efforts: ReadonlySet<AgyEffort>): NonNullable<Model<Api>["thinkingLevelMap"]> {
	return {
		off: null,
		minimal: null,
		low: efforts.has("low") ? "low" : null,
		medium: efforts.has("medium") ? "medium" : null,
		high: efforts.has("high") ? "high" : null,
		xhigh: efforts.has("xhigh") ? "xhigh" : null,
		max: efforts.has("max") ? "max" : null,
	};
}

function pickDefaultSlug(baseId: string, slugByEffort: ReadonlyMap<AgyEffort, string>): string {
	for (const preferred of ["high", "medium", "low", "xhigh", "max"] as const) {
		const slug = slugByEffort.get(preferred);
		if (slug) return slug;
	}
	return baseId;
}

function stripTerminalControl(line: string): string {
	const cleaned = line.replace(ANSI_ESCAPE_RE, "");
	// Spinners overwrite lines with CR (`\r`); keep only the final segment on each line.
	const lastCr = cleaned.lastIndexOf("\r");
	return (lastCr >= 0 ? cleaned.slice(lastCr + 1) : cleaned).trim();
}

/**
 * Parse `agy models` stdout into grouped Gemini-only LearnHarness models.
 * Variants like `gemini-4-neon-low/medium/high/xhigh` fold into one model entry
 * (`gemini-4-neon`) with exact supported thinking levels and slug resolution.
 */
export function parseAgyModelsOutput(stdout: string): AgyCatalogEntry[] {
	const grouped = new Map<string, { name: string; slugByEffort: Map<AgyEffort, string>; standaloneSlug?: string }>();
	const order: string[] = [];

	for (const rawLine of stdout.split("\n")) {
		const line = stripTerminalControl(rawLine);
		if (!line) continue;
		const match = /^([a-z0-9][a-z0-9._-]*)(?:\t+|\s{2,})(.+)$/.exec(line);
		if (!match) continue;
		const slug = match[1]!;
		const rawName = match[2]!.trim();
		// Filter strictly to Gemini models exposed by local agy.
		if (!slug.startsWith("gemini-")) continue;

		const effortMatch = EFFORT_SUFFIX_RE.exec(slug);
		if (effortMatch) {
			const baseId = effortMatch[1]!;
			const effort = effortMatch[2] as AgyEffort;
			const cleanName = rawName.replace(DISPLAY_EFFORT_SUFFIX_RE, "").trim() || baseId;
			let group = grouped.get(baseId);
			if (!group) {
				group = { name: cleanName, slugByEffort: new Map() };
				grouped.set(baseId, group);
				order.push(baseId);
			}
			group.slugByEffort.set(effort, slug);
		} else {
			let group = grouped.get(slug);
			if (!group) {
				group = { name: rawName, slugByEffort: new Map(), standaloneSlug: slug };
				grouped.set(slug, group);
				order.push(slug);
			} else {
				group.standaloneSlug = slug;
			}
		}
	}

	const entries: AgyCatalogEntry[] = [];
	for (const baseId of order) {
		const group = grouped.get(baseId)!;
		const hasEfforts = group.slugByEffort.size > 0;
		const efforts = new Set(group.slugByEffort.keys());
		const model: Model<Api> = {
			id: baseId,
			name: group.name,
			api: ANTIGRAVITY_CLI_API,
			provider: ANTIGRAVITY_CLI_PROVIDER,
			baseUrl: "",
			input: ["text", "image"],
			// CLI billing: adapter zero-rate placeholders are never treated as $0 estimates.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: hasEfforts,
			...(hasEfforts ? { thinkingLevelMap: buildThinkingLevelMap(efforts) } : {}),
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		};
		entries.push({
			model,
			slugByEffort: group.slugByEffort,
			defaultSlug: hasEfforts ? pickDefaultSlug(baseId, group.slugByEffort) : (group.standaloneSlug ?? baseId),
		});
	}

	return entries;
}

export async function refreshAgyModels({
	force = false,
	findBinary = getAgyBinary,
	readModels = readAgyModelsOutput,
}: {
	force?: boolean;
	findBinary?: () => string | null;
	readModels?: ReadAgyModelsOutput;
} = {}): Promise<readonly AgyCatalogEntry[]> {
	const state = getCatalogState();
	if (!force && state.entries.length > 0 && Date.now() - state.fetchedAt < CATALOG_TTL_MS) {
		return state.entries;
	}
	if (!force && state.inflight) return state.inflight;

	const binary = findBinary();
	if (!binary) {
		state.entries = [];
		state.fetchedAt = Date.now();
		return state.entries;
	}

	let task: Promise<readonly AgyCatalogEntry[]> | undefined;
	task = (async () => {
		try {
			const output = await readModels(binary);
			const parsed = parseAgyModelsOutput(output);
			state.entries = parsed;
			state.fetchedAt = Date.now();
			return parsed;
		} catch (error) {
			console.error("[antigravity-cli] failed to query agy models:", error);
			return state.entries;
		} finally {
			if (state.inflight === task) state.inflight = undefined;
		}
	})();
	state.inflight = task;
	return task;
}

export function setAgyCatalogEntries(entries: readonly AgyCatalogEntry[]): void {
	const state = getCatalogState();
	state.entries = entries;
	state.fetchedAt = Date.now();
}

export function clearAgyCatalogCache(): void {
	const state = getCatalogState();
	state.entries = [];
	state.fetchedAt = 0;
	state.inflight = undefined;
}

export function getAgyModels(): readonly Model<Api>[] {
	return getCatalogState().entries.map((entry) => entry.model);
}

export function getAgyCatalogEntry(id: string): AgyCatalogEntry | undefined {
	return getCatalogState().entries.find((entry) => entry.model.id === id);
}

export function getAgyModel(id: string): Model<Api> | undefined {
	return getAgyCatalogEntry(id)?.model;
}

export function toAgyEffort(level: ThinkingLevel | undefined): AgyEffort | undefined {
	if (!level) return undefined;
	if (level === "minimal") return "low";
	return EFFORT_ORDER.includes(level as AgyEffort) ? (level as AgyEffort) : undefined;
}

/** Resolve the exact `agy` model slug to pass to `session/set_model`. */
export function resolveAgyModelSlug(modelId: string, level: ThinkingLevel | undefined): string {
	const entry = getAgyCatalogEntry(modelId);
	const effort = toAgyEffort(level);
	if (!entry) return effort ? `${modelId}-${effort}` : modelId;
	if (entry.slugByEffort.size === 0) return entry.defaultSlug;
	if (effort) {
		const exact = entry.slugByEffort.get(effort);
		if (exact) return exact;
		// Nearest supported effort fallback.
		const targetIdx = EFFORT_ORDER.indexOf(effort);
		for (let offset = 1; offset < EFFORT_ORDER.length; offset++) {
			const higher = EFFORT_ORDER[targetIdx + offset];
			if (higher && entry.slugByEffort.has(higher)) return entry.slugByEffort.get(higher)!;
			const lower = EFFORT_ORDER[targetIdx - offset];
			if (lower && entry.slugByEffort.has(lower)) return entry.slugByEffort.get(lower)!;
		}
	}
	return entry.defaultSlug;
}
