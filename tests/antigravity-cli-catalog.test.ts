import assert from "node:assert/strict";
import { test } from "node:test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	clearAgyCatalogCache,
	getAgyModels,
	parseAgyModelsOutput,
	refreshAgyModels,
	resolveAgyModelSlug,
} from "../src/agent/antigravity-cli/catalog.ts";

const SAMPLE_AGY_MODELS = [
	"\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)",
	"gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
	"gemini-4-neon-medium           Gemini 4 Neon (Medium)",
	"gemini-4-neon-low              Gemini 4 Neon (Low)",
	"gemini-4-carbon-medium         Gemini 4 Carbon (Medium)",
	"gemini-4-carbon-high           Gemini 4 Carbon (High)",
	"gemini-4-carbon-low            Gemini 4 Carbon (Low)",
	"gemini-pro-orchestrator-neon   Orchestrator (Neon)",
	"claude-opus-5-5-high           Claude Opus 5.5 (High)",
	"claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)",
].join("\n");

test("parseAgyModelsOutput filters strictly to Gemini models and groups thinking effort variants", () => {
	const entries = parseAgyModelsOutput(SAMPLE_AGY_MODELS);
	assert.deepEqual(entries.map((e) => e.model.id), [
		"gemini-4-neon",
		"gemini-4-carbon",
		"gemini-pro-orchestrator-neon",
	]);

	const neon = entries[0]!;
	assert.equal(neon.model.name, "Gemini 4 Neon");
	assert.equal(neon.model.reasoning, true);
	assert.deepEqual(getSupportedThinkingLevels(neon.model), ["low", "medium", "high", "xhigh"]);
	assert.equal(neon.defaultSlug, "gemini-4-neon-high");

	const carbon = entries[1]!;
	assert.equal(carbon.model.name, "Gemini 4 Carbon");
	assert.deepEqual(getSupportedThinkingLevels(carbon.model), ["low", "medium", "high"]);

	const orchestrator = entries[2]!;
	assert.equal(orchestrator.model.name, "Orchestrator (Neon)");
	assert.equal(orchestrator.model.reasoning, false);
	assert.deepEqual(getSupportedThinkingLevels(orchestrator.model), ["off"]);
	assert.equal(orchestrator.defaultSlug, "gemini-pro-orchestrator-neon");

	// Non-TTY `agy models` separates slug and display name with a single tab (`\t`).
	const tabEntries = parseAgyModelsOutput("gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n");
	assert.deepEqual(tabEntries.map((e) => e.model.id), ["gemini-4-hydrogen"]);
	assert.deepEqual(getSupportedThinkingLevels(tabEntries[0]!.model), ["low", "high"]);
});

test("refreshAgyModels caches discovered models and resolves exact model slugs per effort", async (t) => {
	clearAgyCatalogCache();
	t.after(() => clearAgyCatalogCache());

	let calls = 0;
	await refreshAgyModels({
		force: true,
		findBinary: () => "/usr/local/bin/agy",
		readModels: async () => { calls++; return SAMPLE_AGY_MODELS; },
	});
	assert.equal(calls, 1);
	assert.equal(getAgyModels().length, 3);

	// Subsequent non-forced refresh hits TTL cache.
	await refreshAgyModels({
		findBinary: () => "/usr/local/bin/agy",
		readModels: async () => { calls++; return SAMPLE_AGY_MODELS; },
	});
	assert.equal(calls, 1);

	assert.equal(resolveAgyModelSlug("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
	assert.equal(resolveAgyModelSlug("gemini-4-neon", "low"), "gemini-4-neon-low");
	assert.equal(resolveAgyModelSlug("gemini-4-carbon", "xhigh"), "gemini-4-carbon-high");
	assert.equal(resolveAgyModelSlug("gemini-pro-orchestrator-neon", undefined), "gemini-pro-orchestrator-neon");

	// Forced refresh failure preserves previously cached entries rather than wiping them.
	await refreshAgyModels({
		force: true,
		findBinary: () => "/usr/local/bin/agy",
		readModels: async () => { throw new Error("transient network error"); },
	});
	assert.equal(getAgyModels().length, 3);

	// Missing binary clears cached entries cleanly.
	await refreshAgyModels({ force: true, findBinary: () => null });
	assert.equal(getAgyModels().length, 0);
});

test("parseAgyModelsOutput handles ANSI codes, empty output, and non-Gemini-only lists", () => {
	assert.deepEqual(parseAgyModelsOutput(""), []);
	assert.deepEqual(parseAgyModelsOutput("claude-opus-5-5-high\tClaude Opus 5.5 (High)\n"), []);
	const ansi = parseAgyModelsOutput("\x1B[32mgemini-4-neon-max\x1B[0m\tGemini 4 Neon (Max)\n");
	assert.equal(ansi.length, 1);
	assert.deepEqual(getSupportedThinkingLevels(ansi[0]!.model), ["max"]);
});
