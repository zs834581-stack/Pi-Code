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
import { hurtOf, type CaseDetail } from "./rsi-eval-partial.ts";

export interface SoftHurtPolicy {
	/** How many majority-failed cases a promotion may buy. 0 keeps "zero regressions". */
	hurtBudget: number;
	/** Extra net gain required on top of the hurt before a trade is allowed. */
	tradeMargin: number;
}

/** Fewest flipped cases that can prove a behaviour change (see `saturatedWinExemption`). */
const SATURATED_MIN_FLIPS = 2;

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
	details: Readonly<Record<string, CaseDetail>>,
	runs: number,
): number {
	const tasks = Object.keys(details).length;
	if (tasks === 0) return 0;
	let lost = 0;
	for (const detail of Object.values(details)) lost += hurtOf(detail, runs);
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
 * The win rule deadlocks when the exam has run out of failures.
 *
 * `minWinFraction` asks for a share of the scored set, but the baseline already
 * passes most of it. Once fewer cases remain failing than the gate demands wins,
 * no candidate can satisfy the rule — every round is refused on arithmetic rather
 * than on quality, and the loop parks at its saturation point forever.
 *
 * The exemption is deliberately narrow: it applies only to a `wins:` refusal
 * (everything above it — noise, gain, completeness, regressions — has already
 * passed) and only when the candidate flipped *every* case the baseline left
 * failing. A candidate that flipped fewer is still refused, so this cannot
 * promote a weak edit; it only stops a perfect one from being refused.
 */
function saturatedWinExemption(input: SoftHurtGateInput, decision: GateDecision): GateDecision | undefined {
	if (decision.promote || !decision.reason.startsWith("wins:")) return undefined;
	const tasks = Math.max(1, Math.floor(input.summary.tasks));
	const failedAtBaseline = Math.round(tasks * (1 - Math.min(1, Math.max(0, input.summary.baselinePassRate))));
	// Two flipped cases is the smallest evidence that behaviour changed. A baseline
	// that leaves a single failure is not a saturated exam, it is noise.
	if (failedAtBaseline < SATURATED_MIN_FLIPS) return undefined;
	if (input.summary.wins < failedAtBaseline) return undefined;
	return {
		promote: true,
		reason: `${decision.reason} (exam saturated: all ${failedAtBaseline} failing case(s) flipped)`,
	};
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
	// A saturated exam is the one refusal this layer may overturn, and only for a
	// candidate that flipped every remaining failure. Everything else passes through.
	const settled = decision.promote ? decision : (saturatedWinExemption(input, decision) ?? decision);
	if (!settled.promote) return settled;
	const gain = input.summary.candidatePassRate - input.summary.baselinePassRate;
	const hurt = Math.max(0, input.hurtRate);
	if (hurt > 0 && gain <= hurt + soft.tradeMargin) {
		return { promote: false, reason: `gain ${formatPct(gain)} does not cover hurt ${formatPct(hurt)}` };
	}
	return hurt > 0 ? { promote: true, reason: `${settled.reason}, hurt ${formatPct(hurt)}` } : settled;
}
