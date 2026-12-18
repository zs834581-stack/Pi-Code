export interface EvalResult {
	name: string;
	cases: number;
	baselinePassRate: number;
	candidatePassRate: number;
}

export interface GatePolicy {
	minCases: number;
	minAbsoluteGain: number;
	maxRegressions: number;
}

export const DEFAULT_GATE_POLICY: GatePolicy = {
	minCases: 10,
	minAbsoluteGain: 0,
	maxRegressions: 0.02,
};

export interface GateDecision {
	promote: boolean;
	reason: string;
}

export function formatPct(value: number): string {
	const sign = value >= 0 ? "+" : "";
	return `${sign}${(value * 100).toFixed(1)}%`;
}

export function decidePromotion(result: EvalResult, policy: GatePolicy = DEFAULT_GATE_POLICY): GateDecision {
	if (result.cases < policy.minCases) {
		return { promote: false, reason: `only ${result.cases} cases; need ${policy.minCases}` };
	}
	const delta = result.candidatePassRate - result.baselinePassRate;
	if (delta < -policy.maxRegressions) {
		return {
			promote: false,
			reason: `regression ${formatPct(delta)} exceeds ${formatPct(policy.maxRegressions)}`,
		};
	}
	if (delta <= policy.minAbsoluteGain) {
		return { promote: false, reason: `no measurable gain (${formatPct(delta)})` };
	}
	return { promote: true, reason: `gain ${formatPct(delta)} on ${result.cases} cases` };
}
