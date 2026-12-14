import { withStoreLock } from "./lock.ts";
import { type MergeOp, mergeAll } from "./merge.ts";
import { experienceFilePath, loadArchive, loadExperiences, rewriteExperiences, saveArchive } from "./store.ts";
import type { Experience } from "./types.ts";

export const ARCHIVE_WEIGHT = 0.05;
export const ARCHIVE_FAILURES = 3;
export const REVIVE_WEIGHT = 0.3;

export interface ConsolidateInput {
	active: readonly Experience[];
	archived: readonly Experience[];
	maxActive: number;
	threshold: number;
	now?: Date;
}

export interface ConsolidatePlan {
	active: Experience[];
	archived: Experience[];
	merges: MergeOp[];
	revived: string[];
	archivedIds: string[];
}

function reliability(experience: Experience): number {
	const total = experience.stats.succeeded + experience.stats.failed;
	return (experience.stats.succeeded + 1) / (total + 2);
}

export function planConsolidation(input: ConsolidateInput): ConsolidatePlan {
	const now = input.now ?? new Date();
	const activeIds = new Set(input.active.map((experience) => experience.id));
	const merged = mergeAll([...input.active, ...input.archived], now, input.threshold);
	const revived: string[] = [];
	const keepActive: Experience[] = [];
	const keepArchived: Experience[] = [];
	for (const experience of merged.list) {
		const touchesActive = activeIds.has(experience.id) || experience.aliases.some((alias) => activeIds.has(alias));
		if (!touchesActive) {
			keepArchived.push(experience);
			continue;
		}
		if (!activeIds.has(experience.id)) {
			revived.push(experience.id);
			keepActive.push({
				...experience,
				weight: Math.max(experience.weight, REVIVE_WEIGHT),
				updatedAt: now.toISOString(),
			});
			continue;
		}
		keepActive.push(experience);
	}
	const archivedIds: string[] = [];
	const finalActive: Experience[] = [];
	for (const experience of keepActive) {
		if (experience.weight < ARCHIVE_WEIGHT && experience.stats.failed >= ARCHIVE_FAILURES) {
			keepArchived.push(experience);
			archivedIds.push(experience.id);
		} else {
			finalActive.push(experience);
		}
	}
	finalActive.sort((a, b) => a.weight * reliability(a) - b.weight * reliability(b) || a.id.localeCompare(b.id));
	while (finalActive.length > input.maxActive) {
		const dropped = finalActive.shift();
		if (dropped === undefined) break;
		keepArchived.push(dropped);
		archivedIds.push(dropped.id);
	}
	return { active: finalActive, archived: keepArchived, merges: merged.merges, revived, archivedIds };
}

export interface ConsolidateOptions {
	maxActive: number;
	threshold: number;
	now?: Date;
}

export async function consolidateStore(dir: string, options: ConsolidateOptions): Promise<ConsolidatePlan> {
	return withStoreLock(dir, async () => {
		const file = experienceFilePath(dir);
		const plan = planConsolidation({
			active: await loadExperiences(file),
			archived: await loadArchive(dir),
			maxActive: options.maxActive,
			threshold: options.threshold,
			now: options.now ?? new Date(),
		});
		await rewriteExperiences(file, plan.active);
		await saveArchive(dir, plan.archived);
		return plan;
	});
}
