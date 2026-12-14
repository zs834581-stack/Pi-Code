import type { Experience } from "./types.ts";

export const PENALTY_TOTAL = 0.25;

export type AttributionOutcome = "completed" | "aborted" | "error";

export interface RunSignal {
	outcome: AttributionOutcome;
	fingerprints: ReadonlySet<string>;
}

export function normalizeError(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[a-z]:\\users\\[^\\\s]+/gi, "<path>")
		.replace(/\/(?:home|users)\/[^/\s]+/gi, "<path>")
		.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi, "<uuid>")
		.replace(/\b0x[a-f0-9]+\b/gi, "<hex>")
		.replace(/\b[a-f0-9]{8,}\b/gi, "<hex>")
		.replace(/\d+/g, "<n>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
}

export function fingerprint(tool: string, errorText: string): string {
	return `${tool.toLowerCase()}:${normalizeError(errorText)}`;
}

export function penalizeIds(injected: readonly Experience[], signal: RunSignal): string[] {
	if (injected.length === 0) return [];
	if (signal.outcome === "aborted") return injected.length === 1 ? [(injected[0] as Experience).id] : [];
	const matched = injected.filter(
		(experience) => experience.errorFingerprint !== undefined && signal.fingerprints.has(experience.errorFingerprint),
	);
	if (matched.length > 0) return matched.map((experience) => experience.id);
	if (signal.outcome === "error" && injected.length === 1) {
		const only = injected[0] as Experience;
		if (only.errorFingerprint === undefined) return [only.id];
	}
	return [];
}

export function applyPenalties(
	list: readonly Experience[],
	ids: readonly string[],
	now: Date = new Date(),
	total: number = PENALTY_TOTAL,
): Experience[] {
	if (ids.length === 0) return [...list];
	const target = new Set(ids);
	const factor = 1 - total / target.size;
	return list.map((experience) =>
		target.has(experience.id)
			? {
					...experience,
					weight: Math.max(0, Number((experience.weight * factor).toFixed(3))),
					stats: { ...experience.stats, failed: experience.stats.failed + 1 },
					updatedAt: now.toISOString(),
				}
			: experience,
	);
}
