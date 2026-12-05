/**
 * Soft-HURT promotion rule (GUARD, arXiv 2611.23476 §4.3) — fork layer.
 *
 * The vendored gate counts regressions and refuses any candidate that breaks a
 * case. GUARD allows a trade: a candidate may break a few cases when the gain
 * it buys is larger than the damage, which is what keeps a loop from throwing
 * away a change that fixed more than it broke. `gain > hurt` expands to
 * `Σ_win Δ > 2·Σ_hurt Δ`, so a broken case costs twice what a fixed one earns —
 * the paper's β > γ asymmetry without a second tunable weight.
 *
 * Everything here lives outside `lib/pi-rsi/` on purpose: that tree is a
 * verbatim upstream copy with per-file patches (`UPSTREAM.md`), and the sync
 * check fails on a hand edit. The knobs are environment-only for the same
 * reason — `loadImproveConfig` is vendored.
 */

import type { ImproveGatePolicy } from "./pi-rsi/improve/config.ts";
import type { ImprovementControl, ImprovementSummary, GuardrailResult } from "./pi-rsi/improve/types.ts";
import type { GateDecision } from "./pi-rsi/gate.ts";
import { formatPct } from "./pi-rsi/gate.ts";
import { decideImprovement } from "./pi-rsi/improve/gate.ts";

export interface SoftHurtPolicy {
	/** How many majority-failed cases a promotion may buy. 0 keeps "zero regressions". */
	hurtBudget: number;
	/** Extra net gain required on top of the hurt before a trade is allowed. */
	tradeMargin: number;
}

function readInt(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined) return fallback;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

function readFloat(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined) return fallback;
	const value = Number.parseFloat(raw);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

export function readSoftHurtPolicy(env: Record<string, string | undefined> = process.env): SoftHurtPolicy {
	return {
		hurtBudget: readInt(env.PI_RSI_GATE_HURT_BUDGET, 0, 0, 100),
		tradeMargin: readFloat(env.PI_RSI_GATE_TRADE_MARGIN, 0, 0, 1),
	};
}

/**
 * Mean per-task score lost on the cases the candidate regressed (0..1).
 *
 * Uses the same majority rule as `summarize()`'s win/regression counts, so a
 * 1-of-3 dip is neither: only the *depth* of a real regression is added.
 */
export function hurtRateOf(
	details: Readonly<Record<string, { baseline: number; candidate: number }>>,
	runs: number,
): number {
	const threshold = Math.max(1, Math.ceil(runs / 2));
	const tasks = Object.keys(details).length;
	if (tasks === 0) return 0;
	let lost = 0;
	for (const detail of Object.values(details)) {
		const drop = detail.baseline - detail.candidate;
		if (drop >= threshold) lost += drop / Math.max(1, runs);
	}
	return lost / tasks;
}

export interface SoftHurtGateInput {
	summary: ImprovementSummary;
	policy: ImproveGatePolicy;
	/** `hurtRateOf(details, runs)` for this round. */
	hurtRate: number;
	soft?: SoftHurtPolicy;
	force?: boolean;
	control?: ImprovementControl;
	guardrail?: GuardrailResult;
}

/**
 * Decide promotion with the Soft-HURT trade.
 *
 * The vendored gate still owns every other line (noise band, absolute gain,
 * wins, completeness). It only sees a widened regression budget; the trade
 * itself — gain must exceed the hurt — is applied here, so a candidate that
 * breaks a case without paying for it is still refused.
 */
export function decideImprovementWithSoftHurt(input: SoftHurtGateInput): GateDecision {
	const soft = input.soft ?? readSoftHurtPolicy();
	const relaxed: ImproveGatePolicy = {
		...input.policy,
		maxRegressions: Math.max(input.policy.maxRegressions, soft.hurtBudget),
	};
	const decision = decideImprovement(input.summary, relaxed, {
		...(input.force === true ? { force: true } : {}),
		...(input.control === undefined ? {} : { control: input.control }),
		...(input.guardrail === undefined ? {} : { guardrail: input.guardrail }),
	});
	if (!decision.promote) return decision;
	const gain = input.summary.candidatePassRate - input.summary.baselinePassRate;
	const hurt = Math.max(0, input.hurtRate);
	if (hurt > 0 && gain <= hurt + soft.tradeMargin) {
		return { promote: false, reason: `gain ${formatPct(gain)} does not cover hurt ${formatPct(hurt)}` };
	}
	return hurt > 0 ? { promote: true, reason: `${decision.reason}, hurt ${formatPct(hurt)}` } : decision;
}
