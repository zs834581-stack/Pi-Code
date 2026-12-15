/** Directional regret (GUARD, arXiv 2611.23476 §4.1): regressions outrank old gaps. */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { caseOutcomes, latestCaseOutcomes, partitionRegret, regretEvidence } = await jiti.import("./rsi-regret.ts");

test("case outcomes keep ids and counts only, sorted for a stable ledger", () => {
	const outcomes = caseOutcomes({
		b: { baseline: 3, candidate: 0 },
		a: { baseline: 0, candidate: 2 },
	});
	assert.deepEqual(outcomes, [
		{ id: "a", base: 0, cand: 2 },
		{ id: "b", base: 3, cand: 0 },
	]);
});

test("latest outcomes come from the newest measured round that recorded them", () => {
	const entries = [
		{ cases: [{ id: "old", base: 1, cand: 0 }] },
		{},
		{ cases: [] },
		{ cases: [{ id: "new", base: 1, cand: 0 }] },
	];
	assert.deepEqual(latestCaseOutcomes(entries), [{ id: "new", base: 1, cand: 0 }]);
	assert.deepEqual(latestCaseOutcomes([]), []);
	// A dry-run observation records per-case outcomes too, but the next round
	// still builds on the last measured round, not on the preview.
	const withObservation = [
		{ cases: [{ id: "measured", base: 1, cand: 0 }] },
		{ observation: true, cases: [{ id: "preview", base: 0, cand: 1 }] },
	];
	assert.deepEqual(latestCaseOutcomes(withObservation), [{ id: "measured", base: 1, cand: 0 }]);
});

test("partition uses the same majority rule as the win/regression counts", () => {
	const cases = [
		{ id: "regressed", base: 3, cand: 0 },
		{ id: "unsolved", base: 0, cand: 0 },
		{ id: "mastered", base: 3, cand: 3 },
		{ id: "flipped", base: 0, cand: 3 },
		{ id: "dip-1-of-3", base: 3, cand: 2 },
	];
	const split = partitionRegret(cases, 3);
	assert.deepEqual(split.regressed.map((item) => item.id), ["regressed"]);
	assert.deepEqual(split.unsolved.map((item) => item.id), ["unsolved"]);
});

test("regressions sort by depth, unsolved by closeness to flipping", () => {
	const split = partitionRegret([
		{ id: "shallow", base: 2, cand: 0 },
		{ id: "deep", base: 3, cand: 0 },
		{ id: "far", base: 0, cand: 0 },
		{ id: "near", base: 0, cand: 1 },
	], 3, 4);
	assert.deepEqual(split.regressed.map((item) => item.id), ["deep", "shallow"]);
	assert.deepEqual(split.unsolved.map((item) => item.id), ["near", "far"]);
});

test("a regression cap never starves the unsolved list", () => {
	const split = partitionRegret([
		{ id: "r1", base: 3, cand: 0 },
		{ id: "r2", base: 3, cand: 0 },
		{ id: "r3", base: 3, cand: 0 },
		{ id: "u1", base: 0, cand: 1 },
		{ id: "u2", base: 0, cand: 1 },
	], 3, 4);
	assert.equal(split.regressed.length, 2);
	assert.equal(split.unsolved.length, 2);
});

test("evidence puts regressions first with the narrowing instruction, and skips unknown ids", () => {
	const split = {
		regressed: [{ id: "r", base: 3, cand: 0 }],
		unsolved: [{ id: "u", base: 0, cand: 0 }, { id: "gone", base: 0, cand: 0 }],
	};
	const text = regretEvidence(split, new Map([
		["r", "the deploy checklist regressed"],
		["u", "the email summary is still unsolved"],
	]));
	const regressionAt = text.indexOf("Regressions caused by the last edit");
	const unsolvedAt = text.indexOf("Still unsolved");
	assert.ok(regressionAt >= 0 && unsolvedAt > regressionAt, "regressions must precede unsolved gaps");
	assert.match(text, /only when/);
	assert.match(text, /the deploy checklist regressed/);
	assert.match(text, /the email summary is still unsolved/);
	assert.doesNotMatch(text, /gone/);
});

test("no usable prompt means no evidence block", () => {
	assert.equal(regretEvidence({ regressed: [{ id: "r", base: 3, cand: 0 }], unsolved: [] }, new Map()), "");
	assert.equal(regretEvidence({ regressed: [], unsolved: [] }, new Map()), "");
});

test("partial cases are split by score, not by full-pass count", () => {
	const split = partitionRegret([
		// Same full-pass count (0) on both arms; the score fell from 2/3 to 1/3.
		{ id: "half-broken", base: 0, cand: 0, baseScore: 2, candScore: 1 },
		// 1/3 → 2.5/3 closes half the gap: a win, so neither list.
		{ id: "half-fixed", base: 0, cand: 0, baseScore: 1, candScore: 2.5 },
		// Never solved: 0 → 0.5 of 3.
		{ id: "still-unsolved", base: 0, cand: 0, baseScore: 0, candScore: 0.5 },
	], 3);
	assert.deepEqual(split.regressed.map((item) => item.id), ["half-broken"]);
	assert.deepEqual(split.unsolved.map((item) => item.id), ["still-unsolved"]);
});
