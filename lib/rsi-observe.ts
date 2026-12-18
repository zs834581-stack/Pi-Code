/**
 * Perception for the experience loop: turns the raw counters the engine already
 * writes (`stats`, `weight`, `updatedAt`) into the four questions the settings
 * panel could not answer — is recall converting, is a memory decaying, which
 * memories are dead weight, and which ones carry the value.
 *
 * Pure and file-system free on purpose: the same function backs the API route
 * and the unit tests, so the panel and the tests cannot disagree.
 */

export interface ObservedStats {
	injected: number;
	adopted: number;
	succeeded: number;
	failed: number;
}

/** The subset of an experience this module needs. `RsiExperienceInfo` fits. */
export interface ObservedExperience {
	id: string;
	kind: string;
	trigger: string;
	weight: number;
	updatedAt: string;
	stats: ObservedStats;
}

export interface ObservationOptions {
	now?: Date;
	/** Below this many injections a ratio is noise, so the row is not ranked. */
	minInjected?: number;
	/** Injected this many times and never adopted: recalled, never used. */
	zombieAfter?: number;
}

export interface ObservedRow {
	id: string;
	kind: string;
	trigger: string;
	weight: number;
	injected: number;
	adopted: number;
	succeeded: number;
	failed: number;
	/** `adopted / injected`, 0 when never injected. */
	conversion: number;
	/** `succeeded / (succeeded + failed)`; null when the outcome is unknown. */
	successRate: number | null;
	/** Whole days since `updatedAt`; null when the timestamp is unreadable. */
	ageDays: number | null;
}

export type DecayBucketName = "week" | "month" | "older";

export interface DecayBucket {
	bucket: DecayBucketName;
	count: number;
	avgWeight: number;
}

export interface ObservationReport {
	totals: {
		active: number;
		injected: number;
		adopted: number;
		succeeded: number;
		failed: number;
		/** Adopted over injected across the whole store. */
		conversion: number;
		/** Null when nothing has resolved yet. */
		successRate: number | null;
	};
	rows: ObservedRow[];
	/** Ascending age, empty buckets omitted. */
	decay: DecayBucket[];
	zombies: ObservedRow[];
	/** Most and least effective rows among those with enough injections. */
	best: ObservedRow[];
	worst: ObservedRow[];
	thresholds: { minInjected: number; zombieAfter: number };
}

export const DEFAULT_MIN_INJECTED = 3;
export const DEFAULT_ZOMBIE_AFTER = 3;
const DAY_MS = 86_400_000;
const RANK_LIMIT = 5;

function ratio(part: number, whole: number): number {
	if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
	return Math.round((part / whole) * 1000) / 1000;
}

function ageInDays(updatedAt: string, now: Date): number | null {
	const then = Date.parse(updatedAt);
	if (Number.isNaN(then)) return null;
	return Math.max(0, Math.floor((now.getTime() - then) / DAY_MS));
}

function bucketOf(ageDays: number | null): DecayBucketName {
	// An unreadable timestamp is not "fresh this week": put it in the oldest
	// bucket so a corrupt row cannot look recently confirmed.
	if (ageDays === null) return "older";
	if (ageDays <= 7) return "week";
	if (ageDays <= 30) return "month";
	return "older";
}

function toRow(experience: ObservedExperience, now: Date): ObservedRow {
	const { stats } = experience;
	const outcomes = stats.succeeded + stats.failed;
	return {
		id: experience.id,
		kind: experience.kind,
		trigger: experience.trigger,
		weight: experience.weight,
		injected: stats.injected,
		adopted: stats.adopted,
		succeeded: stats.succeeded,
		failed: stats.failed,
		conversion: ratio(stats.adopted, stats.injected),
		successRate: outcomes > 0 ? ratio(stats.succeeded, outcomes) : null,
		ageDays: ageInDays(experience.updatedAt, now),
	};
}

/**
 * Aggregate the experience store. Never throws and never returns NaN: an
 * empty store produces a zeroed report, which is what the panel's empty state
 * renders.
 */
export function summarizeExperiences(
	experiences: readonly ObservedExperience[],
	options: ObservationOptions = {},
): ObservationReport {
	const now = options.now ?? new Date();
	const minInjected = options.minInjected ?? DEFAULT_MIN_INJECTED;
	const zombieAfter = options.zombieAfter ?? DEFAULT_ZOMBIE_AFTER;

	const rows = experiences.map((experience) => toRow(experience, now));
	const sum = (pick: (row: ObservedRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
	const injected = sum((row) => row.injected);
	const adopted = sum((row) => row.adopted);
	const succeeded = sum((row) => row.succeeded);
	const failed = sum((row) => row.failed);

	const counts = new Map<DecayBucketName, { count: number; weight: number }>();
	for (const row of rows) {
		const bucket = bucketOf(row.ageDays);
		const current = counts.get(bucket) ?? { count: 0, weight: 0 };
		counts.set(bucket, { count: current.count + 1, weight: current.weight + row.weight });
	}
	const decay: DecayBucket[] = (["week", "month", "older"] as const)
		.filter((bucket) => (counts.get(bucket)?.count ?? 0) > 0)
		.map((bucket) => {
			const entry = counts.get(bucket) as { count: number; weight: number };
			return {
				bucket,
				count: entry.count,
				avgWeight: Math.round((entry.weight / entry.count) * 1000) / 1000,
			};
		});

	const zombies = rows
		.filter((row) => row.injected >= zombieAfter && row.adopted === 0)
		.sort((a, b) => b.injected - a.injected || a.id.localeCompare(b.id));

	const ranked = rows.filter((row) => row.injected >= minInjected);
	const best = [...ranked]
		.sort((a, b) => b.conversion - a.conversion || b.injected - a.injected || a.id.localeCompare(b.id))
		.slice(0, RANK_LIMIT);
	const worst = [...ranked]
		.sort((a, b) => a.conversion - b.conversion || b.injected - a.injected || a.id.localeCompare(b.id))
		.slice(0, RANK_LIMIT);

	return {
		totals: {
			active: rows.length,
			injected,
			adopted,
			succeeded,
			failed,
			conversion: ratio(adopted, injected),
			successRate: succeeded + failed > 0 ? ratio(succeeded, succeeded + failed) : null,
		},
		rows,
		decay,
		zombies,
		best,
		worst,
		thresholds: { minInjected, zombieAfter },
	};
}
