import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./rsi-eval-sealed.mjs", import.meta.url));

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-sealed-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function seed(dir, ...extra) {
	const { stdout } = await run(process.execPath, [SCRIPT, "--dir", dir, ...extra]);
	return JSON.parse(stdout);
}

test("seeding writes the held-out cases once and records their provenance", async () => {
	await withDir(async (dir) => {
		const first = await seed(dir);
		assert.equal(first.added.length, 6);
		assert.equal(first.skipped.length, 0);
		assert.equal(first.cases, 6);
		assert.equal(first.sealed, 6);

		const records = (await readFile(join(dir, "contracts", "provenance.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		assert.equal(records.length, 6);
		assert.ok(records.every((record) => record.kind === "contract-policy"));
		assert.ok(records.every((record) => typeof record.artifactHash === "string" && record.artifactHash.length > 0));

		// Running it again must not append duplicates: the loader rejects a store
		// with two cases of the same id, which would take the whole loop down.
		const second = await seed(dir);
		assert.equal(second.added.length, 0);
		assert.equal(second.skipped.length, 6);
		assert.equal(second.cases, 6);
	});
});

test("a dry run reports the plan without touching the store", async () => {
	await withDir(async (dir) => {
		const plan = await seed(dir, "--dry-run");
		assert.equal(plan.dryRun, true);
		assert.equal(plan.added.length, 6);
		assert.equal(plan.cases, 0);
		assert.equal(existsSync(join(dir, "evals")), false);
	});
});
