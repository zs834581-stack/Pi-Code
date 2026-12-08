/** Soft-HURT gate (GUARD, arXiv 2611.23476): a regression costs twice a win. */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { decideImprovementWithSoftHurt, hurtRateOf, readSoftHurtPolicy } = await jiti.import("./rsi-soft-hurt.ts");

const POLICY = { minCases: 3, minAbsoluteGain: 0.01, maxRegressions: 0, minWinFraction: 0.3, minRuns: 3 };
const SOFT = { hurtBudget: 0, tradeMargin: 0 };

const summary = (overrides = {}) => ({
	tasks: 10,
	runs: 3,
	baselinePassRate: 0.5,
	candidatePassRate: 0.6,
	wins: 4,
	regressions: 0,
	complete: true,
	missingRuns: 0,
	...overrides,
});

test("default policy keeps the historical zero-regression rule", () => {
	const decision = decideImprovementWithSoftHurt({
		summary: summary({ regressions: 1 }),
		policy: POLICY,
		hurtRate: 0.2,
		soft: SOFT,
	});
	assert.equal(decision.promote, false);
	assert.match(decision.reason, /regressions: 1 > 0/);
});

test("hurt budget allows a small number of regressions, but the gain must cover them", () => {
	const soft = { hurtBudget: 2, tradeMargin: 0 };
	const trade = decideImprovementWithSoftHurt({
		summary: summary({ regressions: 1, baselinePassRate: 0.5, candidatePassRate: 0.6 }),
		policy: POLICY,
		hurtRate: 0.2,
		soft,
	});
	assert.equal(trade.promote, false);
	assert.match(trade.reason, /does not cover hurt/);

	// 0.40 > 0.20: the win side is worth more than twice the damage.
	const pays = decideImprovementWithSoftHurt({
		summary: summary({ regressions: 1, baselinePassRate: 0.3, candidatePassRate: 0.7, wins: 5 }),
		policy: POLICY,
		hurtRate: 0.2,
		soft,
	});
	assert.equal(pays.promote, true, pays.reason);
	assert.match(pays.reason, /hurt/);
});

test("the count budget still caps how many cases a candidate may break", () => {
	const decision = decideImprovementWithSoftHurt({
		summary: summary({ regressions: 2, baselinePassRate: 0.2, candidatePassRate: 0.9, wins: 8 }),
		policy: POLICY,
		hurtRate: 0.1,
		soft: { hurtBudget: 1, tradeMargin: 0 },
	});
	assert.equal(decision.promote, false);
	assert.match(decision.reason, /regressions: 2 > 1/);
});

test("trade margin demands extra headroom on top of the hurt", () => {
	const soft = { hurtBudget: 2, tradeMargin: 0.05 };
	const tight = decideImprovementWithSoftHurt({
		summary: summary({ regressions: 1, baselinePassRate: 0.4, candidatePassRate: 0.55 }),
		policy: POLICY,
		hurtRate: 0.1,
		soft,
	});
	assert.equal(tight.promote, false);
	assert.match(tight.reason, /does not cover hurt/);

	const clear = decideImprovementWithSoftHurt({
		summary: summary({ regressions: 1, baselinePassRate: 0.4, candidatePassRate: 0.7, wins: 5 }),
		policy: POLICY,
		hurtRate: 0.1,
		soft,
	});
	assert.equal(clear.promote, true, clear.reason);
});

test("no hurt means the vendored decision is passed through untouched", () => {
	const decision = decideImprovementWithSoftHurt({
		summary: summary(),
		policy: POLICY,
		hurtRate: 0,
		soft: { hurtBudget: 2, tradeMargin: 0.2 },
	});
	assert.equal(decision.promote, true);
	assert.doesNotMatch(decision.reason, /hurt/);
});

test("hurt rate counts only majority-failed cases, weighted by depth", () => {
	const details = {
		"full-collapse": { baseline: 3, candidate: 0 },
		"dip-1-of-3": { baseline: 3, candidate: 2 },
		flipped: { baseline: 0, candidate: 3 },
	};
	assert.equal(hurtRateOf(details, 3), 1 / 3);
	assert.equal(hurtRateOf({}, 3), 0);
});

test("hurt knobs are off by default and readable from the environment", () => {
	assert.deepEqual(readSoftHurtPolicy({}), { hurtBudget: 0, tradeMargin: 0 });
	const env = readSoftHurtPolicy({ PI_RSI_GATE_HURT_BUDGET: "2", PI_RSI_GATE_TRADE_MARGIN: "0.05" });
	assert.deepEqual(env, { hurtBudget: 2, tradeMargin: 0.05 });
	// Out-of-range values clamp instead of silently disabling the rule.
	assert.deepEqual(readSoftHurtPolicy({ PI_RSI_GATE_HURT_BUDGET: "-4", PI_RSI_GATE_TRADE_MARGIN: "9" }), {
		hurtBudget: 0,
		tradeMargin: 1,
	});
});

test("a saturated exam does not deadlock the win rule", () => {
	// 14 scored cases, the baseline passes 12: only 2 can ever flip, but 30% demands 5.
	const base = {
		tasks: 14,
		runs: 3,
		baselinePassRate: 12 / 14,
		candidatePassRate: 0.95,
		regressions: 0,
		complete: true,
		missingRuns: 0,
	};
	const flipped = decideImprovementWithSoftHurt({
		summary: summary({ ...base, wins: 2 }),
		policy: POLICY,
		hurtRate: 0,
		soft: SOFT,
	});
	assert.equal(flipped.promote, true, flipped.reason);
	assert.match(flipped.reason, /exam saturated: all 2/);

	// Flipping one of the two is not "all of them", so the refusal stands.
	const partial = decideImprovementWithSoftHurt({
		summary: summary({ ...base, wins: 1 }),
		policy: POLICY,
		hurtRate: 0,
		soft: SOFT,
	});
	assert.equal(partial.promote, false);
	assert.match(partial.reason, /wins: 1 < 5/);
});

test("a near-perfect baseline is noise, not a saturated exam", () => {
	const decision = decideImprovementWithSoftHurt({
		summary: summary({ tasks: 100, baselinePassRate: 0.99, candidatePassRate: 1, wins: 1, regressions: 0 }),
		policy: POLICY,
		hurtRate: 0,
		soft: SOFT,
	});
	assert.equal(decision.promote, false);
	assert.match(decision.reason, /wins: 1 < 30/);
});
