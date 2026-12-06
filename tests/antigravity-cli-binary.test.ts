import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAgyBinary } from "../src/agent/antigravity-cli/binary.ts";
import { inspectAgyInstallation } from "../src/agent/antigravity-cli/installation.ts";
import { ANTIGRAVITY_CLI_MINIMUM_VERSION } from "../src/core/contracts/antigravity-cli.ts";

test("resolveAgyBinary prefers PATH and falls back to ~/.local/bin on POSIX", () => {
	const onPath = resolveAgyBinary({
		env: { PATH: "/custom/bin:/usr/bin" },
		platform: "linux",
		homeDir: "/home/alice",
		isExecutable: (p) => p === "/custom/bin/agy" || p === "/home/alice/.local/bin/agy",
	});
	assert.equal(onPath, "/custom/bin/agy");

	const fallback = resolveAgyBinary({
		env: { PATH: "/usr/bin" },
		platform: "linux",
		homeDir: "/home/alice",
		isExecutable: (p) => p === "/home/alice/.local/bin/agy",
	});
	assert.equal(fallback, "/home/alice/.local/bin/agy");
});

test("resolveAgyBinary checks agy.exe on Windows", () => {
	const found = resolveAgyBinary({
		env: { PATH: "", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
		platform: "win32",
		homeDir: "C:\\Users\\alice",
		isExecutable: (p) => p === "C:\\Users\\alice\\.local\\bin\\agy.exe",
	});
	assert.equal(found, "C:\\Users\\alice\\.local\\bin\\agy.exe");
});

test("inspectAgyInstallation handles not-found, meets-minimum, update-required, and malformed output", async () => {
	assert.deepEqual(await inspectAgyInstallation(() => null), {
		state: "not-found",
		version: null,
		minimumVersion: ANTIGRAVITY_CLI_MINIMUM_VERSION,
	});

	assert.deepEqual(await inspectAgyInstallation(() => "/usr/local/bin/agy", async () => "1.5.25\n"), {
		state: "meets-minimum",
		version: "1.5.25",
		minimumVersion: ANTIGRAVITY_CLI_MINIMUM_VERSION,
	});

	assert.deepEqual(await inspectAgyInstallation(() => "/usr/local/bin/agy", async () => "agy 1.4.9\n"), {
		state: "update-required",
		version: "1.4.9",
		minimumVersion: ANTIGRAVITY_CLI_MINIMUM_VERSION,
	});

	assert.deepEqual(await inspectAgyInstallation(() => "/usr/local/bin/agy", async () => "unknown output"), {
		state: "version-unchecked",
		version: null,
		minimumVersion: ANTIGRAVITY_CLI_MINIMUM_VERSION,
	});

	assert.deepEqual(await inspectAgyInstallation(() => "/usr/local/bin/agy", async () => { throw new Error("timeout"); }), {
		state: "version-unchecked",
		version: null,
		minimumVersion: ANTIGRAVITY_CLI_MINIMUM_VERSION,
	});
});
