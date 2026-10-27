import type { GateDecision } from "../gate.ts";
import { formatPct } from "../gate.ts";
import type { ImproveGatePolicy } from "./config.ts";
import type { ImprovementSummary } from "./types.ts";

export interface ImproveGateOptions {
	force?: boolean;
}

export function decideImprovement(
	summary: ImprovementSummary,
	policy: ImproveGatePolicy,
	options: ImproveGateOptions = {},
): GateDecision {
	const { tasks, runs } = summary;
	if (tasks === 0) return { promote: false, reason: "no eval tasks" };
	if (tasks < policy.minCases && options.force !== true) {
		return { promote: false, reason: `only ${tasks} cases; need ${policy.minCases} (use --force)` };
	}
	const minRuns = Math.max(3, policy.minRuns);
	if (runs < minRuns) return { promote: false, reason: `only ${runs} runs; need ${minRuns}` };
	if (!summary.complete) {
		return { promote: false, reason: `incomplete: ${summary.missingRuns} runs missing` };
	}
	const gain = summary.candidatePassRate - summary.baselinePassRate;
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
