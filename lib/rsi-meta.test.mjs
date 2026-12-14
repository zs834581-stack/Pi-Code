import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const meta = await jiti.import("./rsi-meta.ts");

const BASE = {
	minCases: 5,
	minAbsoluteGain: 0.05,
	maxRegressions: 0,
	minRuns: 3,
	minWinFraction: 0.3,
};

test("the live policy is replayed from the audit, not stored separately", () => {
	const records = [
		{ id: "a", at: "1", round: 1, field: "minWinFraction", from: 0.3, to: 0.25, reason: "", holdoutBefore: 0.5, state: "settled" },
		{ id: "b", at: "2", round: 7, field: "minWinFraction", from: 0.25, to: 0.2, reason: "", holdoutBefore: 0.5, state: "reverted" },
	];
	const policy = meta.policyFromHistory(BASE, records);
	assert.equal(policy.minWinFraction, 0.25, "a reverted change does not apply");
	assert.equal(policy.maxRegressions, 0, "safety is never in the mutable set");
});

test("only a counting rejection moves the bar, and only downward", () => {
	const proposal = meta.proposeMetaChange({
		policy: BASE,
		history: [],
		evidence: { round: 10, rejection: "wins: 2 < 6", headroom: 2, required: 6 },
	});
	assert.equal(proposal.field, "minWinFraction");
	assert.equal(proposal.to, 0.25);
	for (const rejection of [
		"regressions: 1 > 0",
		"guardrail: unsupported claim",
		"incomplete: 3 runs missing",
		"gain within noise (1.0% < 2σ of 2.0%)",
	]) {
		assert.equal(
			meta.proposeMetaChange({ policy: BASE, history: [], evidence: { round: 10, rejection, headroom: 1, required: 6 } }),
			undefined,
			rejection,
		);
	}
});

test("the bar cools down between changes and cannot stack on an unsettled one", () => {
	const short = {
		policy: BASE,
		evidence: { round: 10, rejection: "wins: 2 < 6", headroom: 2, required: 6 },
	};
	const recent = [{ id: "a", at: "1", round: 8, field: "minWinFraction", from: 0.3, to: 0.25, reason: "", holdoutBefore: 0.5, state: "settled" }];
	assert.equal(meta.proposeMetaChange({ ...short, history: recent }), undefined, "cooldown");
	const active = [{ ...recent[0], round: 1, state: "active" }];
	assert.equal(meta.proposeMetaChange({ ...short, history: active }), undefined, "unsettled change must be judged first");
});

test("steps stop at the floor instead of reaching zero", () => {
	const low = { ...BASE, minWinFraction: 0.12 };
	const proposal = meta.proposeMetaChange({
		policy: low,
		history: [],
		evidence: { round: 30, rejection: "wins: 1 < 2", headroom: 1, required: 2 },
	});
	assert.equal(proposal.to, 0.1);
	const atFloor = meta.proposeMetaChange({
		policy: { ...BASE, minWinFraction: 0.1 },
		history: [],
		evidence: { round: 30, rejection: "wins: 1 < 2", headroom: 1, required: 2 },
	});
	assert.equal(atFloor, undefined, "at the floor there is nothing left to give");
});

test("the rollback snapshot exists before the change takes effect", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-meta-"));
	try {
		const proposal = { field: "minWinFraction", from: 0.3, to: 0.25, reason: "wins 2 < 6" };
		const applied = await meta.applyMetaChange(dir, { policy: BASE, proposal, round: 12, holdoutBefore: 0.5 });
		assert.equal(applied.policy.minWinFraction, 0.25);
		assert.equal(applied.policy.maxRegressions, 0);
		const rollback = await meta.readRollback(dir, applied.record.id);
		assert.equal(rollback.policy.minWinFraction, 0.3, "the snapshot restores the old bar");
		const history = await meta.readMetaHistory(dir);
		assert.equal(history.length, 1);
		assert.equal(history[0].state, "active");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a looser bar that costs held-out accuracy is reverted automatically", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-meta-"));
	try {
		const applied = await meta.applyMetaChange(dir, {
			policy: BASE,
			proposal: { field: "minWinFraction", from: 0.3, to: 0.25, reason: "wins 2 < 6" },
			round: 12,
			holdoutBefore: 0.5,
		});
		const reverted = await meta.settleMetaChanges(dir, { holdoutAfter: 0.4, base: BASE });
		assert.equal(reverted.reverted.length, 1);
		assert.equal(reverted.settled.length, 0);
		assert.equal(reverted.policy.minWinFraction, 0.3, "the held-out set wins over the gate's convenience");
		const history = await meta.readMetaHistory(dir);
		assert.equal(history[0].state, "reverted");
		assert.equal(history[0].id, applied.record.id);
		assert.match(meta.describeMetaResult(reverted), /overfit the held-out set/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a change that holds up is settled and stays in force", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-meta-"));
	try {
		await meta.applyMetaChange(dir, {
			policy: BASE,
			proposal: { field: "minWinFraction", from: 0.3, to: 0.25, reason: "wins 2 < 6" },
			round: 12,
			holdoutBefore: 0.5,
		});
		const settled = await meta.settleMetaChanges(dir, { holdoutAfter: 0.5, base: BASE });
		assert.equal(settled.settled.length, 1);
		assert.equal(settled.reverted.length, 0);
		assert.equal(settled.policy, undefined, "nothing to correct means no policy change");
		const state = await meta.readMetaState(dir);
		assert.equal(state.overrides.minWinFraction, 0.25);
		assert.match(await readFile(meta.metaHistoryPath(dir), "utf8"), /"state":"settled"/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an exam too small to judge settles the change but never reverts it", async () => {
	// The live store's shape: two sealed cases. A −0.5 drop there is one case
	// flipping, and reverting a policy change on one coin flip is destructive:
	// the audit then says "overfit" and the same proposal is not made again.
	const dir = await mkdtemp(join(tmpdir(), "rsi-meta-"));
	try {
		await meta.applyMetaChange(dir, {
			policy: BASE,
			proposal: { field: "minWinFraction", from: 0.3, to: 0.25, reason: "wins 2 < 6" },
			round: 12,
			holdoutBefore: 0,
		});
		const settled = await meta.settleMetaChanges(dir, { holdoutAfter: -0.5, base: BASE, decisive: false });
		assert.equal(settled.reverted.length, 0, "noise must not undo a change");
		assert.equal(settled.settled.length, 1, "but it must stop blocking the next one forever");
		assert.equal(settled.policy, undefined);
		const history = await meta.readMetaHistory(dir);
		assert.equal(history[0].state, "settled");
		assert.equal(history[0].exam, "insufficient");
		assert.match(meta.describeMetaResult(settled), /exam too small to judge/);
		assert.equal((await meta.readMetaState(dir)).overrides.minWinFraction, 0.25);
		// A decisive exam still has the destructive power it always had.
		const dir2 = await mkdtemp(join(tmpdir(), "rsi-meta-"));
		try {
			await meta.applyMetaChange(dir2, {
				policy: BASE,
				proposal: { field: "minWinFraction", from: 0.3, to: 0.25, reason: "wins 2 < 6" },
				round: 12,
				holdoutBefore: 0.5,
			});
			const judged = await meta.settleMetaChanges(dir2, { holdoutAfter: 0.4, base: BASE, decisive: true });
			assert.equal(judged.reverted.length, 1);
			assert.equal((await meta.readMetaHistory(dir2))[0].exam, "decisive");
		} finally {
			await rm(dir2, { recursive: true, force: true });
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an explicit revert restores the previous bar and is audited once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-meta-"));
	try {
		const applied = await meta.applyMetaChange(dir, {
			policy: BASE,
			proposal: { field: "minAbsoluteGain", from: 0.05, to: 0.04, reason: "gain unreachable" },
			round: 12,
			holdoutBefore: 0.5,
		});
		const first = await meta.revertMetaChange(dir, { id: applied.record.id, base: BASE });
		assert.equal(first.reverted, true);
		assert.equal(first.policy.minAbsoluteGain, 0.05);
		const second = await meta.revertMetaChange(dir, { id: applied.record.id, base: BASE });
		assert.equal(second.reverted, false, "a revert is idempotent");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a round that lost ground never lowers the bar", () => {
	const evidence = { round: 16, rejection: "no measurable gain (-5.0%)", headroom: 4, required: 5, tasks: 20, gain: -0.05 };
	// The candidate lost 5pp. That is evidence against the proposal, not
	// evidence that the bar is too high: relaxing it here rewards the loss.
	assert.equal(meta.proposeMetaChange({ policy: BASE, history: [], evidence }), undefined);
});

test("a bar the headroom could never clear is the one that moves", () => {
	const evidence = { round: 16, rejection: "no measurable gain (0.5%)", headroom: 0, required: 5, tasks: 20, gain: 0.005 };
	const proposal = meta.proposeMetaChange({ policy: BASE, history: [], evidence });
	assert.equal(proposal.field, "minAbsoluteGain", "wins headroom says nothing about the gain bar");
	assert.equal(proposal.to, 0.04);
});

test("gaining but falling short with headroom left is a miss, not an unreachable bar", () => {
	const evidence = { round: 16, rejection: "no measurable gain (1.0%)", headroom: 4, required: 5, tasks: 20, gain: 0.01 };
	// 4 of 20 cases can still flip: winning all of them is 20pp, far above the
	// 4pp bar. The bar was reachable; the candidate did not reach it.
	assert.equal(meta.proposeMetaChange({ policy: BASE, history: [], evidence }), undefined);
});
