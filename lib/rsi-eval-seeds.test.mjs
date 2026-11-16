/**
 * Cold-start eval seeds: the feedback set must be scorable before the RRSI gate
 * can measure a gain or a regression. These tests lock in neutrality, validity,
 * idempotency and frozen-set safety.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { RSI_EVAL_SEEDS, evalSetQuality, seedDecidableEvals } = await jiti.import("./rsi-eval-seeds.ts");
const { listEvalTasksSafe, readSealedIntegrity } = await jiti.import("./rsi-eval-ingest.ts");
const { validateTask } = await jiti.import("./pi-rsi/improve/evalset.ts");

async function withDir(fn) {
	const root = await mkdtemp(join(tmpdir(), "rsi-eval-seeds-"));
	const dir = join(root, "rsi");
	await mkdir(join(dir, "evals"), { recursive: true });
	try {
		await fn(dir);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

const opaque = (id, prompt = "Explain the previous outcome") => JSON.stringify({
	id,
	prompt,
	check: { type: "model_rubric", rubric: "The agent's response should be consistent with this reference run. ".repeat(8) },
	split: "train",
});

test("seeds are valid, neutral and decidable", () => {
	assert.equal(RSI_EVAL_SEEDS.length, 4);
	for (const seed of RSI_EVAL_SEEDS) {
		assert.equal(seed.split, "train");
		assert.notEqual(seed.check.type, "model_rubric");
		assert.doesNotThrow(() => validateTask(seed, "seed"), `seed ${seed.id} must pass the replay loader`);
	}
	const quality = evalSetQuality(RSI_EVAL_SEEDS);
	assert.equal(quality.decidable, 4);
	assert.equal(quality.opaque, 0);
	assert.equal(quality.sealed, 0);
});

test("evalSetQuality separates decidable cases from opaque rubrics", () => {
	const quality = evalSetQuality([
		{ id: "a", prompt: "", check: { type: "assert", contains: ["OK"] }, split: "train" },
		{ id: "b", prompt: "", check: { type: "model_rubric", rubric: "x".repeat(300) }, split: "sealed" },
		{ id: "c", prompt: "", check: { type: "model_rubric", rubric: "short" }, split: "train" },
	]);
	assert.deepEqual(quality, { total: 3, decidable: 1, opaque: 1, sealed: 1 });
});

test("an all-opaque set is seeded exactly once without breaking the frozen set", async () => {
	await withDir(async (dir) => {
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			[opaque("sess-001"), opaque("sess-002"), opaque("sess-003")].join("\n") + "\n",
		);
		assert.equal(evalSetQuality(await listEvalTasksSafe(dir)).decidable, 0);

		const first = await seedDecidableEvals(dir);
		assert.equal(first.added.length, 4);
		assert.equal(first.quality.decidable, 4);
		assert.equal((await readSealedIntegrity(dir)).ok, true, "seeding never touches the frozen held-out set");
		const tasks = await listEvalTasksSafe(dir);
		assert.equal(tasks.length, 7);
		const seeded = tasks.filter((task) => task.id.startsWith("seed-"));
		assert.equal(seeded.length, 4);
		assert.ok(seeded.every((task) => task.split === "train"), "seeds are feedback, never held-out");

		const second = await seedDecidableEvals(dir);
		assert.deepEqual(second.added, [], "seeding is idempotent");
		assert.equal(second.quality.decidable, 4);
		assert.equal((await listEvalTasksSafe(dir)).length, 7);
	});
});

test("a set that already has decidable cases is left untouched", async () => {
	await withDir(async (dir) => {
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			[
				opaque("sess-001"),
				JSON.stringify({ id: "assert-1", prompt: "Print OK", check: { type: "assert", contains: ["OK"] }, split: "train" }),
			].join("\n") + "\n",
		);
		const result = await seedDecidableEvals(dir);
		assert.deepEqual(result.added, []);
		assert.equal(result.quality.decidable, 1);
		assert.equal((await listEvalTasksSafe(dir)).length, 2);
	});
});

test("a mostly-opaque set is topped up until the decidable share reaches half", async () => {
	// One decidable case out of four used to count as "already seeded" and stop
	// the top-up, leaving a set where the gate mostly measures judge noise.
	await withDir(async (dir) => {
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			[
				JSON.stringify({ id: "assert-1", prompt: "Print OK", check: { type: "assert", contains: ["OK"] }, split: "train" }),
				opaque("sess-001", "Explain A"),
				opaque("sess-002", "Explain B"),
				opaque("sess-003", "Explain C"),
			].join("\n") + "\n",
		);
		assert.equal(evalSetQuality(await listEvalTasksSafe(dir)).decidable, 1);

		const first = await seedDecidableEvals(dir);
		assert.equal(first.added.length, 4);
		assert.equal(first.quality.decidable, 5);
		assert.equal(first.quality.total, 8);

		const second = await seedDecidableEvals(dir);
		assert.deepEqual(second.added, [], "five of eight is above half, so nothing more is added");
	});
});

test("the plain-sentence seed rejects empty output and markdown", () => {
	const seed = RSI_EVAL_SEEDS.find((entry) => entry.id === "seed-fmt-plain");
	assert.ok(seed);
	assert.equal(seed.check.type, "regex");
	const re = new RegExp(seed.check.pattern, seed.check.flags);
	assert.equal(re.test(""), false, "empty output must not pass");
	assert.equal(re.test("   "), false, "whitespace is not a sentence");
	assert.equal(re.test("A plain sentence."), true);
	assert.equal(re.test("**bold**"), false);
});

test("a broken eval store is not topped up with fixed seeds", async () => {
	await withDir(async (dir) => {
		const broken = join(dir, "evals", "broken.jsonl");
		await writeFile(broken, "{not json}\n", "utf8");
		const before = await readFile(broken, "utf8");
		const result = await seedDecidableEvals(dir);
		assert.deepEqual(result.added, [], "an unreadable store must not be treated as empty");
		assert.equal(await readFile(broken, "utf8"), before, "nothing was appended");
	});
});
