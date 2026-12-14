import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MAX_RECURSIVE_DEPTH,
	PROPOSAL_LENSES,
	adoptionTag,
	behavioralContrast,
	clampRecursiveDepth,
	positiveEvidence,
	runRecursiveSteps,
	scopedProposalInstruction,
	selectBestAnonymously,
} from "./rsi-recursion.ts";

test("① scoping: instruction names both invariant and domain lenses", () => {
	assert.deepEqual([...PROPOSAL_LENSES], ["invariant", "domain"]);
	const text = scopedProposalInstruction();
	assert.match(text, /invariant lens/i);
	assert.match(text, /domain lens/i);
	// still commits to a single attributable change — never two written bodies
	assert.match(text, /ONE focused change/i);
	// no task/answer text leaks into the prompt section
	assert.doesNotMatch(text, /rubric|answer key|expected output/i);
});

test("③ scoping also demands an executable prerequisite, not advice", () => {
	const text = scopedProposalInstruction();
	// obligation, not preference
	assert.match(text, /必须/);
	// the softeners that produced the unmeasurable rounds are named as banned
	assert.match(text, /建议\/尽量/);
	// a run has to be checkable against something concrete
	assert.match(text, /tool name and file path/);
	// "start immediately" must not become an escape hatch
	assert.match(text, /start immediately/);
	// quoting evidence kills the round in the leakage screen, so say so
	assert.match(text, /paraphrase/);
	assert.match(text, /rejected as leakage/);
	// still no task text, answers or rubrics
	assert.doesNotMatch(text, /rubric|answer key|expected output/i);
});

test("② behavioral contrast: flips, regressions and flat cases are counted", () => {
	const contrast = behavioralContrast({
		a: { baseline: 1, candidate: 3 }, // flip
		b: { baseline: 2, candidate: 2 }, // flat
		c: { baseline: 3, candidate: 1 }, // regression
		d: { baseline: 0, candidate: 0 }, // flat
	});
	assert.equal(contrast.flips, 1);
	assert.equal(contrast.regressions, 1);
	assert.equal(contrast.flat, 2);
	assert.equal(contrast.total, 4);
	assert.match(contrast.note, /1\/4 case\(s\) flipped/);
	// empty round is safe
	assert.equal(behavioralContrast({}).total, 0);
});

test("② positive evidence: only accepted, measured rounds are listed", () => {
	const text = positiveEvidence([
		{ accepted: true, hypothesis: "add verification step", contrast: "behavior contrast: 2/3 flipped" },
		{ accepted: false, hypothesis: "rejected idea" },
		{ accepted: true, hypothesis: "   " }, // no hypothesis
	], 12);
	assert.match(text, /add verification step/);
	assert.doesNotMatch(text, /rejected idea/);
	assert.equal(positiveEvidence([], 12), "");
});

test("③ recursive depth: clamps to [1, MAX] and rejects non-numbers", () => {
	assert.equal(clampRecursiveDepth(undefined), 1);
	assert.equal(clampRecursiveDepth("5"), 1);
	assert.equal(clampRecursiveDepth(-2), 1);
	assert.equal(clampRecursiveDepth(0), 1);
	assert.equal(clampRecursiveDepth(3.9), 3);
	assert.equal(clampRecursiveDepth(99), MAX_RECURSIVE_DEPTH);
});

test("③ recursive steps: chains promoted rounds and stops at first rejection", async () => {
	const seen = [];
	const steps = await runRecursiveSteps(5, async (index) => {
		seen.push(index);
		return {
			promoted: index < 2,
			status: index < 2 ? "promoted" : "rejected",
			improvementId: `step-${index}`,
		};
	});
	assert.equal(steps.length, 3); // two promotions + the rejecting step
	assert.deepEqual(seen, [0, 1, 2]);
	assert.equal((await runRecursiveSteps(1, async () => ({ promoted: true, status: "promoted", improvementId: "x" }))).length, 1);
});

test("④ anonymous selection: picks highest score without source info", () => {
	assert.equal(selectBestAnonymously([{ score: 0.5 }, { score: 0.9 }, { score: 0.7 }]), 1);
	// ties keep the earlier candidate
	assert.equal(selectBestAnonymously([{ score: 0.8 }, { score: 0.8 }]), 0);
	// non-finite scores are ignored
	assert.equal(selectBestAnonymously([{ score: Number.NaN }, { score: 0.4 }]), 1);
	assert.equal(selectBestAnonymously([]), -1);
});

test("⑤ adoption tag: labels selection without claiming optimality", () => {
	assert.match(adoptionTag(), /not proven optimal/i);
});
