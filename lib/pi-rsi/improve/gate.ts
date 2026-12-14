import type { GateDecision } from "../gate.ts";
import { formatPct } from "../gate.ts";
import type { ImproveGatePolicy } from "./config.ts";
import type { GuardrailResult, ImprovementControl, ImprovementSummary } from "./types.ts";

export interface ImproveGateOptions {
	force?: boolean;
	/** Noise baseline; when present, a gain smaller than NOISE_SIGMAS σ is rejected as run-to-run noise. */
	control?: ImprovementControl;
	/** R12 — declared-surface + novelty guardrail result, injected by the fork layer. */
	guardrail?: GuardrailResult;
}

/** How many standard deviations of the baseline noise a gain must clear to count. */
export const NOISE_SIGMAS = 2;

export function decideImprovement(
	summary: ImprovementSummary,
	policy: ImproveGatePolicy,
	options: ImproveGateOptions = {},
): GateDecision {
	const { tasks, runs } = summary;
	if (tasks === 0) return { promote: false, reason: "no eval tasks" };
	// R12 — a guardrail violation is a hard safety boundary: a candidate that
	// escaped its declared mutation surface (or duplicates a recent proposal)
	// must not be promoted, not even with --force (which only relaxes counts).
	if (options.guardrail !== undefined && !options.guardrail.ok) {
		return {
			promote: false,
			reason: `guardrail: ${options.guardrail.reason ?? "proposal rejected by guardrail"}`,
		};
	}
	if (tasks < policy.minCases && options.force !== true) {
		return { promote: false, reason: `only ${tasks} cases; need ${policy.minCases} (use --force)` };
	}
	const minRuns = Math.max(3, policy.minRuns);
	if (runs < minRuns) return { promote: false, reason: `only ${runs} runs; need ${minRuns}` };
	if (!summary.complete) {
		return { promote: false, reason: `incomplete: ${summary.missingRuns} runs missing` };
	}
	const gain = summary.candidatePassRate - summary.baselinePassRate;
	if (options.control !== undefined && gain < NOISE_SIGMAS * options.control.stddev) {
		return {
			promote: false,
			reason: `gain within noise (${formatPct(gain)} < ${NOISE_SIGMAS}σ of ${formatPct(options.control.stddev)})`,
		};
	}
	if (gain < policy.minAbsoluteGain) {
		return { promote: false, reason: `no measurable gain (${formatPct(gain)})` };
	}
	if (summary.regressions > policy.maxRegressions) {
		return {
			promote: false,
			reason: `regressions: ${summary.regressions} > ${policy.maxRegressions}`,
		};
	}
	const minWins = Math.max(1, Math.ceil(tasks * policy.minWinFraction));
	if (summary.wins < minWins) {
		return { promote: false, reason: `wins: ${summary.wins} < ${minWins}` };
	}
	return {
		promote: true,
		reason: `gain ${formatPct(gain)} on ${tasks} cases; wins ${summary.wins}, regressions ${summary.regressions}`,
	};
}
