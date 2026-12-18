import { createExperience } from "./store.ts";
import { MAX_EXPERIENCE_WEIGHT, type Experience, type ExperienceInput } from "./types.ts";

export const DEFAULT_MERGE_THRESHOLD = 0.65;

export interface MergeOp {
	into: string;
	from: string;
}

export function normalizeForMatch(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\p{P}\p{S}\p{Z}\s]+/gu, "");
}

export function bigrams(text: string): Set<string> {
	const normalized = normalizeForMatch(text);
	const grams = new Set<string>();
	for (let index = 0; index + 1 < normalized.length; index += 1) grams.add(normalized.slice(index, index + 2));
	return grams;
}

export function similarity(left: string, right: string): number {
	const a = normalizeForMatch(left);
	const b = normalizeForMatch(right);
	if (a.length < 4 || b.length < 4) return a === b ? 1 : 0;
	const gramsA = bigrams(left);
	const gramsB = bigrams(right);
	if (gramsA.size === 0 || gramsB.size === 0) return 0;
	let shared = 0;
	for (const gram of gramsA) if (gramsB.has(gram)) shared += 1;
	return (2 * shared) / (gramsA.size + gramsB.size);
}

export function boundsKey(experience: Experience): string {
	return experience.bounds.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function scopeKey(experience: Experience): string {
	return `${experience.kind}\u0000${experience.originCwd ?? ""}\u0000${boundsKey(experience)}`;
}

export function canMerge(left: Experience, right: Experience, threshold: number = DEFAULT_MERGE_THRESHOLD): boolean {
	if (scopeKey(left) !== scopeKey(right)) return false;
	if (left.errorFingerprint && right.errorFingerprint && left.errorFingerprint !== right.errorFingerprint)
		return false;
	return similarity(`${left.trigger} ${left.action}`, `${right.trigger} ${right.action}`) >= threshold;
}

function mergeEvidence(left: string, right: string): string {
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const chunk of `${left}；${right}`.split(/[；;\n]+/)) {
		const trimmed = chunk.trim();
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		parts.push(trimmed);
	}
	return parts.join("；").slice(0, 1000);
}

function isOlder(left: Experience, right: Experience): boolean {
	const byDate = left.createdAt.localeCompare(right.createdAt);
	return byDate < 0 || (byDate === 0 && left.id < right.id);
}

export function mergeExperience(left: Experience, right: Experience, now: Date = new Date()): Experience {
	const older = isOlder(left, right) ? left : right;
	const newer = older === left ? right : left;
	return {
		...older,
		aliases: [...new Set([...older.aliases, newer.id, ...newer.aliases])],
		tags: [...new Set([...older.tags, ...newer.tags])],
		evidence: mergeEvidence(older.evidence, newer.evidence),
		errorFingerprint: older.errorFingerprint ?? newer.errorFingerprint,
		createdAt: older.createdAt,
		updatedAt: now.toISOString(),
		stats: {
			injected: older.stats.injected + newer.stats.injected,
			adopted: older.stats.adopted + newer.stats.adopted,
			succeeded: older.stats.succeeded + newer.stats.succeeded,
			failed: older.stats.failed + newer.stats.failed,
		},
		weight: Math.max(older.weight, newer.weight),
		maxWeight: MAX_EXPERIENCE_WEIGHT,
	};
}

function absorbInput(experience: Experience, input: ExperienceInput, now: Date): Experience {
	return {
		...experience,
		tags: [...new Set([...experience.tags, ...input.tags])],
		evidence: mergeEvidence(experience.evidence, input.evidence),
		errorFingerprint: experience.errorFingerprint ?? input.errorFingerprint,
		updatedAt: now.toISOString(),
	};
}

export interface MergeIntoResult {
	list: Experience[];
	action: "added" | "merged";
	id: string;
}

export function mergeInto(
	list: readonly Experience[],
	input: ExperienceInput,
	now: Date = new Date(),
	threshold: number = DEFAULT_MERGE_THRESHOLD,
): MergeIntoResult {
	const candidate = createExperience(input, now);
	const candidates = list.filter((experience) => canMerge(experience, candidate, threshold));
	if (candidates.length === 0) return { list: [...list, candidate], action: "added", id: candidate.id };
	let best = candidates[0] as Experience;
	let bestScore = similarity(`${best.trigger} ${best.action}`, `${candidate.trigger} ${candidate.action}`);
	for (const experience of candidates.slice(1)) {
		const score = similarity(
			`${experience.trigger} ${experience.action}`,
			`${candidate.trigger} ${candidate.action}`,
		);
		if (score > bestScore) {
			best = experience;
			bestScore = score;
		}
	}
	const merged = absorbInput(best, input, now);
	return {
		list: list.map((experience) => (experience.id === best.id ? merged : experience)),
		action: "merged",
		id: merged.id,
	};
}

export interface MergeAllResult {
	list: Experience[];
	merges: MergeOp[];
}

export function mergeAll(
	list: readonly Experience[],
	now: Date = new Date(),
	threshold: number = DEFAULT_MERGE_THRESHOLD,
): MergeAllResult {
	let current = [...list];
	const merges: MergeOp[] = [];
	for (let pass = 0; pass < 3; pass += 1) {
		current.sort((a, b) => scopeKey(a).localeCompare(scopeKey(b)) || a.id.localeCompare(b.id));
		const next = [...current];
		let changed = false;
		for (let i = 0; i < next.length; i += 1) {
			const anchor = next[i] as Experience;
			let j = i + 1;
			while (j < next.length && scopeKey(next[j] as Experience) === scopeKey(anchor)) {
				const other = next[j] as Experience;
				if (!canMerge(anchor, other, threshold)) {
					j += 1;
					continue;
				}
				const merged = mergeExperience(anchor, other, now);
				next[i] = merged;
				next.splice(j, 1);
				merges.push({ into: merged.id, from: other.id });
				changed = true;
			}
		}
		current = next;
		if (!changed) break;
	}
	return { list: current, merges };
}
