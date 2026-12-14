export type AutoExtractMode = "off" | "signal" | "always";

export interface RsiConfig {
	autoExtract: AutoExtractMode;
	model?: string;
	timeoutMs: number;
	maxChars: number;
	maxPerSession: number;
	maxActive: number;
	pendingTtlDays: number;
	pendingMax: number;
	mergeThreshold: number;
}

export const DEFAULT_RSI_CONFIG: RsiConfig = {
	autoExtract: "signal",
	timeoutMs: 8000,
	maxChars: 12000,
	maxPerSession: 3,
	maxActive: 500,
	pendingTtlDays: 7,
	pendingMax: 50,
	mergeThreshold: 0.65,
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

export function loadConfig(env: Record<string, string | undefined> = process.env): RsiConfig {
	const rawMode = env.PI_RSI_AUTO_EXTRACT?.trim().toLowerCase();
	const autoExtract: AutoExtractMode =
		rawMode === "off" || rawMode === "signal" || rawMode === "always" ? rawMode : DEFAULT_RSI_CONFIG.autoExtract;
	const model = env.PI_RSI_MODEL?.trim();
	return {
		autoExtract,
		...(model === undefined || model.length === 0 ? {} : { model }),
		timeoutMs: readInt(env.PI_RSI_EXTRACT_TIMEOUT_MS, DEFAULT_RSI_CONFIG.timeoutMs, 1000, 60000),
		maxChars: readInt(env.PI_RSI_EXTRACT_MAX_CHARS, DEFAULT_RSI_CONFIG.maxChars, 500, 50000),
		maxPerSession: readInt(env.PI_RSI_MAX_PER_SESSION, DEFAULT_RSI_CONFIG.maxPerSession, 1, 10),
		maxActive: readInt(env.PI_RSI_MAX_ACTIVE, DEFAULT_RSI_CONFIG.maxActive, 50, 5000),
		pendingTtlDays: readInt(env.PI_RSI_PENDING_TTL_DAYS, DEFAULT_RSI_CONFIG.pendingTtlDays, 1, 90),
		pendingMax: readInt(env.PI_RSI_PENDING_MAX, DEFAULT_RSI_CONFIG.pendingMax, 1, 500),
		mergeThreshold: readFloat(env.PI_RSI_MERGE_THRESHOLD, DEFAULT_RSI_CONFIG.mergeThreshold, 0.1, 0.95),
	};
}
