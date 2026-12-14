/**
 * P2a — partial-credit contract: the fork-only `checks` field, its scoring, and
 * the two verdict rules. The binary paths are asserted to be unchanged so a
 * store without `checks` behaves exactly as before.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	caseVerdict,
	checksOf,
	evaluatePartial,
	hurtOf,
	isPartial,
	MAX_PARTIAL_CHECKS,
	mergeChecks,
	sameConjunction,
	validateChecks,
} = await jiti.import("./rsi-eval-partial.ts");
const { appendEvalTask, readEvalStore } = await jiti.import("./rsi-eval-ingest.ts");

const judge = {
	async judge() {
		return { pass: false, reason: "no judge in this test" };
	},
};

function task(overrides = {}) {
	return {
		id: "case-1",
		prompt: "print both tokens",
		check: { type: "assert", contains: ["ALPHA", "BETA"] },
		split: "train",
		...overrides,
	};
}

test("partial: checks default to the single check, so a binary case is not partial", () => {
	const binary = task();
	assert.deepEqual(checksOf(binary), [binary.check]);
	assert.equal(isPartial(binary), false);
	assert.equal(mergeChecks(checksOf(binary)).type, "assert");

	const graded = task({
		checks: [
			{ type: "assert", contains: ["ALPHA"] },
			{ type: "assert", contains: ["BETA"] },
		],
	});
	assert.equal(isPartial(graded), true);
	assert.equal(checksOf(graded).length, 2);
});

test("partial: the conjunction view matches the legacy check regardless of anchor order", () => {
	const checks = [
		{ type: "assert", contains: ["BETA"] },
		{ type: "assert", contains: ["ALPHA"], notContains: ["GAMMA"] },
	];
	const merged = mergeChecks(checks);
	assert.deepEqual(merged, { type: "assert", contains: ["BETA", "ALPHA"], notContains: ["GAMMA"] });
	assert.equal(
		sameConjunction(checks, { type: "assert", contains: ["ALPHA", "BETA"], notContains: ["GAMMA"] }),
		true,
		"order is not a difference",
	);
	assert.equal(
		sameConjunction(checks, { type: "assert", contains: ["ALPHA"] }),
		false,
		"a conjunction that loses an anchor would disagree with legacy readers",
	);
});

test("partial: validation keeps only assert checks and enforces the dilution bound", () => {
	assert.throws(
		() => validateChecks([{ type: "regex", pattern: "ALPHA" }], "case-1:1"),
		/only contain assert checks/,
	);
	assert.throws(() => validateChecks([], "case-1:1"), /non-empty array/);
	assert.throws(
		() => validateChecks(Array.from({ length: MAX_PARTIAL_CHECKS + 1 }, () => ({ type: "assert", contains: ["X"] })), "case-1:1"),
		/maximum is 5/,
	);
	assert.throws(() => validateChecks([{ type: "assert" }], "case-1:1"), /needs contains/);
	assert.throws(() => validateChecks([{ type: "assert", contains: [1] }], "case-1:1"), /must be a non-empty string/);
	assert.deepEqual(validateChecks([{ type: "assert", contains: ["A"] }], "case-1:1"), [
		{ type: "assert", contains: ["A"] },
	]);
});

test("partial: scoring counts how many checks passed, not whether the case passed", async () => {
	const graded = task({
		checks: [
			{ type: "assert", contains: ["ALPHA"] },
			{ type: "assert", contains: ["BETA"] },
		],
	});
	const half = await evaluatePartial(graded, { exitCode: 0, stdout: "ALPHA", stderr: "", timedOut: false, durationMs: 1 }, judge);
	assert.equal(half.pass, false);
	assert.equal(half.score, 0.5);
	assert.deepEqual(half.perCheck.map((entry) => entry.pass), [true, false]);

	const full = await evaluatePartial(graded, { exitCode: 0, stdout: "ALPHA BETA", stderr: "", timedOut: false, durationMs: 1 }, judge);
	assert.equal(full.pass, true);
	assert.equal(full.score, 1);
});

test("partial: a binary case keeps the exact majority rule", () => {
	// runs=3, threshold=2: one flip is neither a win nor a regression.
	assert.equal(caseVerdict({ baseline: 3, candidate: 3 }, 3), "flat");
	assert.equal(caseVerdict({ baseline: 0, candidate: 3 }, 3), "win");
	assert.equal(caseVerdict({ baseline: 3, candidate: 1 }, 3), "regression");
	assert.equal(caseVerdict({ baseline: 3, candidate: 2 }, 3), "flat");
	assert.equal(caseVerdict({ baseline: 2, candidate: 3 }, 3), "flat");
});

test("partial: a win must close half the gap, a regression must lose half the score", () => {
	// 1/3 baseline (score 1.0 of 3) → 3/3: gap 2, gain 2 >= 1 → win.
	assert.equal(caseVerdict({ baseline: 0, candidate: 3, baseScore: 1, candScore: 3, partial: true }, 3), "win");
	// 2/3 → 2.5/3: gap 1, gain 0.5 >= 0.5 → win (a half-fixed case counts).
	assert.equal(caseVerdict({ baseline: 0, candidate: 0, baseScore: 2, candScore: 2.5, partial: true }, 3), "win");
	// 3/3 → 2/3: lost 1 of 3, not half of the 3 it had → flat.
	assert.equal(caseVerdict({ baseline: 3, candidate: 2, baseScore: 3, candScore: 2, partial: true }, 3), "flat");
	// 2/3 → 1/3: lost half of what it had → regression.
	assert.equal(caseVerdict({ baseline: 0, candidate: 0, baseScore: 2, candScore: 1, partial: true }, 3), "regression");
	// Saturated baseline cannot win.
	assert.equal(caseVerdict({ baseline: 3, candidate: 3, baseScore: 3, candScore: 3, partial: true }, 3), "flat");
});

test("partial: hurt is the score lost, and only on a regression", () => {
	assert.equal(hurtOf({ baseline: 0, candidate: 0, baseScore: 3, candScore: 2, partial: true }, 3), 0);
	assert.equal(hurtOf({ baseline: 0, candidate: 0, baseScore: 3, candScore: 0, partial: true }, 3), 1);
	assert.equal(hurtOf({ baseline: 3, candidate: 0 }, 3), 1);
	assert.equal(hurtOf({ baseline: 3, candidate: 2 }, 3), 0, "a below-threshold dip is not hurt");
});

test("store: checks are mounted after the vendored loader, and an inconsistent check is an error", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-partial-store-"));
	const dir = join(root, "rsi");
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const graded = {
			id: "sess-abcd1234",
			prompt: "print both",
			check: { type: "assert", contains: ["ALPHA", "BETA"] },
			checks: [
				{ type: "assert", contains: ["ALPHA"] },
				{ type: "assert", contains: ["BETA"] },
			],
			split: "train",
		};
		await writeFile(join(dir, "evals", "tasks.jsonl"), `${JSON.stringify(graded)}\n`);
		const store = await readEvalStore(dir);
		assert.equal(store.error, undefined);
		assert.deepEqual(store.tasks[0].checks, graded.checks);

		// Writing the same shape through the append path keeps the field.
		await appendEvalTask(dir, { ...graded, id: "sess-abcd5678" });
		const again = await readEvalStore(dir);
		assert.equal(again.error, undefined);
		assert.deepEqual(again.tasks.find((item) => item.id === "sess-abcd5678")?.checks, graded.checks);

		// A `check` that is not the conjunction would give legacy readers a
		// different verdict, so it must fail loudly rather than downgrade silently.
		await writeFile(
			join(dir, "evals", "broken.jsonl"),
			`${JSON.stringify({ ...graded, id: "sess-broken", check: { type: "assert", contains: ["ALPHA"] } })}\n`,
		);
		const broken = await readEvalStore(dir);
		assert.match(broken.error, /not the conjunction of checks/);
		assert.deepEqual(broken.tasks, []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
