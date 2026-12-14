export interface ImproveGatePolicy {
	minCases: number;
	minAbsoluteGain: number;
	maxRegressions: number;
	minWinFraction: number;
	minRuns: number;
}

export interface ImproveConfig {
	piBin: string;
	runs: number;
	timeoutMs: number;
	totalTimeoutMs: number;
	maxTasks: number;
	maxCalls: number;
	model?: string;
	maxExperiences: number;
	gate: ImproveGatePolicy;
}

export type ImproveOverrides = Partial<Omit<ImproveConfig, "gate">> & { gate?: Partial<ImproveGatePolicy> };

export const DEFAULT_IMPROVE_CONFIG: ImproveConfig = {
	piBin: "pi",
	runs: 3,
	timeoutMs: 120_000,
	totalTimeoutMs: 1_800_000,
	maxTasks: 20,
	maxCalls: 200,
	maxExperiences: 5,
	gate: {
		minCases: 10,
		minAbsoluteGain: 0.05,
		maxRegressions: 0,
		minWinFraction: 0.3,
		minRuns: 3,
	},
};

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

export function loadImproveConfig(env: Record<string, string | undefined> = process.env): ImproveConfig {
	const model = env.PI_RSI_EVAL_MODEL?.trim();
	return {
		piBin: env.PI_RSI_PI_BIN?.trim() || DEFAULT_IMPROVE_CONFIG.piBin,
		runs: readInt(env.PI_RSI_EVAL_RUNS, DEFAULT_IMPROVE_CONFIG.runs, 1, 5),
		timeoutMs: readInt(env.PI_RSI_EVAL_TIMEOUT_MS, DEFAULT_IMPROVE_CONFIG.timeoutMs, 1_000, 600_000),
		totalTimeoutMs: readInt(
			env.PI_RSI_EVAL_TOTAL_TIMEOUT_MS,
			DEFAULT_IMPROVE_CONFIG.totalTimeoutMs,
			60_000,
			7_200_000,
		),
		maxTasks: readInt(env.PI_RSI_EVAL_MAX_TASKS, DEFAULT_IMPROVE_CONFIG.maxTasks, 1, 100),
		maxCalls: readInt(env.PI_RSI_EVAL_MAX_CALLS, DEFAULT_IMPROVE_CONFIG.maxCalls, 10, 1_000),
		...(model === undefined || model.length === 0 ? {} : { model }),
		maxExperiences: readInt(env.PI_RSI_IMPROVE_MAX_EXPERIENCES, DEFAULT_IMPROVE_CONFIG.maxExperiences, 1, 20),
		gate: {
			minCases: readInt(env.PI_RSI_GATE_MIN_CASES, DEFAULT_IMPROVE_CONFIG.gate.minCases, 1, 100),
			minAbsoluteGain: readFloat(env.PI_RSI_GATE_MIN_GAIN, DEFAULT_IMPROVE_CONFIG.gate.minAbsoluteGain, 0, 1),
			maxRegressions: readInt(env.PI_RSI_GATE_MAX_REGRESSIONS, DEFAULT_IMPROVE_CONFIG.gate.maxRegressions, 0, 100),
			minWinFraction: readFloat(env.PI_RSI_GATE_MIN_WIN_FRACTION, DEFAULT_IMPROVE_CONFIG.gate.minWinFraction, 0, 1),
			minRuns: readInt(env.PI_RSI_GATE_MIN_RUNS, DEFAULT_IMPROVE_CONFIG.gate.minRuns, 3, 5),
		},
	};
}

export function mergeImproveConfig(base: ImproveConfig, overrides: ImproveOverrides = {}): ImproveConfig {
	return {
		...base,
		...overrides,
		gate: { ...base.gate, ...overrides.gate },
	};
}
