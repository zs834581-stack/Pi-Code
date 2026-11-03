import type { Experience } from "./types.ts";

export type CreditOutcome = "good" | "bad";

export const GOOD_DELTA = 0.1;
export const BAD_FACTOR = 0.75;

export function applyCredit(experience: Experience, outcome: CreditOutcome, now: Date = new Date()): Experience {
	const next: Experience = {
		...experience,
		stats: { ...experience.stats },
		updatedAt: now.toISOString(),
	};
	if (outcome === "good") {
		next.stats.succeeded += 1;
		next.weight = Math.min(experience.maxWeight, Number((experience.weight + GOOD_DELTA).toFixed(2)));
	} else {
		next.stats.failed += 1;
		next.weight = Math.max(0, Number((experience.weight * BAD_FACTOR).toFixed(3)));
	}
	return next;
}

export function applyInjection(experience: Experience, now: Date = new Date()): Experience {
	return {
		...experience,
		stats: { ...experience.stats, injected: experience.stats.injected + 1 },
		updatedAt: now.toISOString(),
	};
}
