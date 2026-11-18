/**
 * A configured `pi` that is not on PATH must not select the CLI runner.
 * Otherwise every replay fails with spawnError and the gate sees 0 vs 0.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { configuredReplayBin } = await jiti.import("./rsi-replay-bin.ts");
const { resolvePiRsiReplayCommand } = await jiti.import("./rsi-pi-bin.ts");

const dir = join("opt", "bin");
const env = { PATH: [dir, join("usr", "bin")].join(delimiter) };
const onlyPi = (p) => /[\\/]pi(\.exe|\.cmd|\.bat)?$/.test(p);

test("an unset or blank configured binary falls back to in-process", () => {
	assert.equal(configuredReplayBin(undefined, env, () => false), undefined);
	assert.equal(configuredReplayBin("   ", env, () => false), undefined);
});

test("a bare name is honoured only when it exists on PATH", () => {
	assert.equal(configuredReplayBin("pi", env, onlyPi), "pi");
	assert.equal(configuredReplayBin(" pi ", env, onlyPi), "pi", "surrounding whitespace is trimmed");
	assert.equal(configuredReplayBin("pi", env, () => false), undefined, "missing CLI falls back");
});

test("Path casing on Windows is tolerated", () => {
	assert.equal(configuredReplayBin("pi", { Path: dir }, onlyPi), "pi");
});

test("an explicit path is returned untouched so a stale path fails loudly", () => {
	assert.equal(configuredReplayBin(join("opt", "pi", "bin", "pi"), env, () => false), join("opt", "pi", "bin", "pi"));
	assert.equal(configuredReplayBin("C:\\tools\\pi.exe", env, () => false), "C:\\tools\\pi.exe");
	assert.equal(configuredReplayBin("./vendor/pi", env, () => false), "./vendor/pi");
});

async function withConfiguredBin(value, fn) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-pibin-"));
	try {
		await writeFile(join(dir, "rsi-config.json"), JSON.stringify({ improve: { piBin: value } }));
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("a bare piBin missing from PATH no longer selects the CLI runner", async () => {
	await withConfiguredBin("pi", async (dir) => {
		const warnings = [];
		const result = resolvePiRsiReplayCommand({
			dataDir: dir,
			env: { PATH: join("nowhere", "bin") },
			cwd: dir,
			execPath: join("nowhere", "node"),
			fileExists: () => false,
			warn: (message) => warnings.push(message),
		});
		assert.equal(result, undefined, "falls through to in-process replay");
		assert.ok(warnings.some((message) => /not on PATH/.test(message)));
	});
});

test("a bare piBin that exists on PATH is still honoured", async () => {
	await withConfiguredBin("pi", async (dir) => {
		const result = resolvePiRsiReplayCommand({
			dataDir: dir,
			env: { PATH: dir },
			cwd: dir,
			execPath: join(dir, "node"),
			fileExists: (p) => /[\\/]pi(\.exe|\.cmd|\.bat)?$/.test(p),
			warn: () => {},
		});
		assert.deepEqual(result, { piBin: "pi", argsPrefix: [] });
	});
});
