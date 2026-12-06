import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-agy-opt-in-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { SETTINGS_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings, providerKeyMissing, isProviderKeyRefusal } = await import("../src/core/settings.ts");
const { ANTIGRAVITY_CLI_MINIMUM_VERSION, ANTIGRAVITY_CLI_PROVIDER } = await import("../src/core/contracts/antigravity-cli.ts");
const { parseAntigravityCliSettingsBody } = await import("../src/server/settings-body.ts");
const { antigravityCliAvailable, antigravityCliEnabled } = await import("../src/server/antigravity-cli-config.ts");
const { antigravityCliInstallationResponse } = await import("../src/server/antigravity-cli.ts");
const { modelCatalog, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { clearAgyCatalogCache, parseAgyModelsOutput, setAgyCatalogEntries } = await import("../src/agent/antigravity-cli/catalog.ts");

function setup(t: TestContext) {
	const previous = readSettings();
	const path = process.env.PATH;
	const dir = mkdtempSync(join(tmpdir(), "agy-opt-in-"));
	writeFileSync(join(dir, process.platform === "win32" ? "agy.exe" : "agy"), "", { mode: 0o755 });
	process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
	setAgyCatalogEntries(parseAgyModelsOutput("gemini-4-neon-high   Gemini 4 Neon (High)\ngemini-4-neon-low   Gemini 4 Neon (Low)"));
	t.after(() => {
		clearAgyCatalogCache();
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
		if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
		rmSync(dir, { recursive: true, force: true });
	});
	writeSettings({ version: 1 });
}

async function save(body: unknown) {
	return PUT(
		new Request("http://test/api/settings/antigravityCli", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ section: "antigravityCli" }) },
	);
}

test("antigravityCli opt-in parses strictly and sanitizes malformed values to off", () => {
	assert.deepEqual(parseAntigravityCliSettingsBody({}), { ok: true, settings: {} });
	assert.deepEqual(parseAntigravityCliSettingsBody({ enabled: true, extra: 1 }), { ok: true, settings: { enabled: true } });
	assert.deepEqual(parseAntigravityCliSettingsBody({ enabled: false }), { ok: true, settings: { enabled: false } });
	for (const raw of [true, null, [], "on", { enabled: "true" }, { enabled: 1 }]) {
		assert.equal(parseAntigravityCliSettingsBody(raw).ok, false);
	}
	for (const raw of [null, [], true, "on", { enabled: "true" }, { enabled: 1 }]) {
		assert.notEqual(sanitizeUserSettings({ version: 1, antigravityCli: raw })?.antigravityCli?.enabled, true);
	}
	const refusal = providerKeyMissing(ANTIGRAVITY_CLI_PROVIDER, ["strong"]);
	assert.equal(isProviderKeyRefusal(refusal.error), true);
	assert.match(refusal.error, /Antigravity CLI is unavailable/);
});

test("default off even with installed binary; opt-in federates Gemini models as CLI-billed (cost=null)", async (t) => {
	setup(t);
	const models = { strong: { model: { provider: ANTIGRAVITY_CLI_PROVIDER, id: "gemini-4-neon" } } };
	writeSettings({ version: 1, models });

	assert.equal(antigravityCliEnabled(), false);
	assert.equal(antigravityCliAvailable(), false);
	assert.equal(providerKeyPresent(ANTIGRAVITY_CLI_PROVIDER), false);
	assert(!modelCatalog().models.some((m) => m.provider === ANTIGRAVITY_CLI_PROVIDER));

	assert.equal((await save({ enabled: true })).status, 200);
	assert.equal(antigravityCliEnabled(), true);
	assert.equal(antigravityCliAvailable(), true);
	const agyModels = modelCatalog().models.filter((m) => m.provider === ANTIGRAVITY_CLI_PROVIDER);
	assert.equal(agyModels.length, 1);
	assert.equal(agyModels[0]!.id, "gemini-4-neon");
	assert.equal(agyModels[0]!.cost, null);
	assert.equal(agyModels[0]!.contextWindow, null);
	assert.deepEqual(agyModels[0]!.supportedLevels, ["low", "high"]);

	assert.equal((await save({ enabled: false })).status, 200);
	assert.equal(antigravityCliAvailable(), false);
	assert(!modelCatalog().models.some((m) => m.provider === ANTIGRAVITY_CLI_PROVIDER));
	assert.equal(validateModelsSettings(models, models).ok, true);
});

test("antigravityCliInstallationResponse enforces same-origin, header, and opt-in guards", async () => {
	const status = { state: "meets-minimum" as const, version: "1.5.25", minimumVersion: ANTIGRAVITY_CLI_MINIMUM_VERSION };
	const makeReq = (headers: Record<string, string> = {}) =>
		new Request("http://localhost:3000/api/antigravity-cli", { headers: { "x-learnharness-antigravity-cli": "1", ...headers } });

	for (const headers of [
		{ origin: "https://attacker.invalid" },
		{ "sec-fetch-site": "cross-site" },
		{ "x-learnharness-antigravity-cli": "" },
	] as Record<string, string>[]) {
		const res = await antigravityCliInstallationResponse(makeReq(headers), async () => assert.fail("must not probe"), () => true);
		assert.equal(res.status, 403);
	}

	const disabled = await antigravityCliInstallationResponse(makeReq(), async () => assert.fail("must not probe"), () => false);
	assert.equal(disabled.status, 403);

	const ok = await antigravityCliInstallationResponse(makeReq({ origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }), async () => status, () => true);
	assert.equal(ok.status, 200);
	assert.deepEqual(await ok.json(), status);
});
