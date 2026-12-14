/**
 * Where a lesson is allowed to apply.
 *
 * The store is global and every experience carries an `originCwd`, but nothing
 * ever changed it: a lesson learned in one repository stayed invisible
 * everywhere else, and a lesson that demonstrably failed in one repository
 * stayed available there. Both directions were missing, and both are policy
 * decisions that need evidence rather than a guess:
 *
 *   promote  two independent cases in project A were *necessary* — the candidate
 *            arm flipped them while citing this lesson. That is the strongest
 *            signal the loop produces, and it is project-independent. The lesson
 *            becomes global (its `originCwd` is cleared) and can be offered
 *            elsewhere.
 *   block    two sessions in project A read a skill carrying the lesson, failed,
 *            and the recall record penalised that lesson. The lesson is hidden
 *            *in that project only*; another repository may still profit from it.
 *
 * Blocking is per project on purpose. Deleting or zeroing a weight because one
 * workspace disagreed would erase knowledge another workspace verified.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadExperiences, experienceFilePath, rewriteExperiences } from "./pi-rsi/store.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import { readProvenance } from "./rsi-eval-provenance.ts";
import type { Experience } from "./pi-rsi/types.ts";

export const SCOPE_FILE = "scope.jsonl";

/** Independent necessary flips needed before a lesson travels. */
export const PROMOTION_FLIPS = 2;
/** Failing sessions needed before a lesson is hidden in one project. */
export const BLOCKED_SESSIONS = 2;

export type ScopeAction = "global" | "blocked";

export interface ScopeRecord {
	at: string;
	experienceId: string;
	cwd: string;
	action: ScopeAction;
	reason: string;
}

export async function appendScope(dir: string, records: readonly ScopeRecord[]): Promise<void> {
	if (records.length === 0) return;
	await mkdir(dir, { recursive: true });
	await appendFile(
		join(dir, SCOPE_FILE),
		`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
		"utf8",
	);
}

export async function readScope(dir: string): Promise<ScopeRecord[]> {
	const text = await readFile(join(dir, SCOPE_FILE), "utf8").catch(() => "");
	const records: ScopeRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<ScopeRecord>;
			if (typeof value.experienceId !== "string" || typeof value.cwd !== "string") continue;
			if (value.action !== "global" && value.action !== "blocked") continue;
			records.push({
				at: typeof value.at === "string" ? value.at : "",
				experienceId: value.experienceId,
				cwd: value.cwd,
				action: value.action,
				reason: typeof value.reason === "string" ? value.reason : "",
			});
		} catch {
			// Torn line: keep the rest.
		}
	}
	return records;
}

function normalize(cwd: string): string {
	return cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Last decision per lesson for one project; an unblock reverses a block. */
export function scopeForProject(
	records: readonly ScopeRecord[],
	options: { cwd: string },
): Map<string, ScopeAction> {
	const target = normalize(options.cwd);
	const latest = new Map<string, { at: string; action: ScopeAction }>();
	for (const record of records) {
		if (normalize(record.cwd) !== target) continue;
		const previous = latest.get(record.experienceId);
		if (previous === undefined || record.at >= previous.at) {
			latest.set(record.experienceId, { at: record.at, action: record.action });
		}
	}
	return new Map([...latest].map(([id, entry]) => [id, entry.action]));
}

/** Lessons that must not be offered in this project. */
export function blockedInProject(records: readonly ScopeRecord[], cwd: string): Set<string> {
	const scope = scopeForProject(records, { cwd });
	return new Set([...scope].filter(([, action]) => action === "blocked").map(([id]) => id));
}

/**
 * Lessons with enough independent evidence to travel.
 *
 * Only `necessary` claims count, and only claims the world has not withdrawn: a
 * flip that was rolled back is exactly the case where a lesson looked portable
 * and was not.
 */
export function promotionCandidates(
	provenance: ReadonlyMap<string, { kind: string; necessary?: boolean; experienceId?: string; taskId: string; retractedAt?: string }>,
	experiences: readonly Experience[],
	options: { cwd: string },
): string[] {
	const flips = new Map<string, Set<string>>();
	for (const record of provenance.values()) {
		if (record.kind !== "experience" || record.necessary !== true) continue;
		if (record.retractedAt !== undefined) continue;
		if (record.experienceId === undefined) continue;
		const set = flips.get(record.experienceId) ?? new Set<string>();
		set.add(record.taskId);
		flips.set(record.experienceId, set);
	}
	const target = normalize(options.cwd);
	const travelling: string[] = [];
	for (const experience of experiences) {
		if (experience.originCwd === undefined) continue; // already global
		if (normalize(experience.originCwd) !== target) continue;
		if ((flips.get(experience.id)?.size ?? 0) < PROMOTION_FLIPS) continue;
		travelling.push(experience.id);
	}
	return travelling;
}

export interface PromotionOutcome {
	promoted: string[];
	/** Lessons promoted in an earlier round, still global. */
	already: number;
}

/**
 * Promote what the evidence supports, then record it.
 *
 * The store rewrite happens under the store lock the feedback path uses, so a
 * promotion cannot race a weight settle and lose an id. The scope line is
 * appended first: a crash between the two leaves a note about a lesson that is
 * still local, which the next round simply re-derives.
 */
export async function promoteFromEvidence(
	dir: string,
	options: { cwd: string; now?: Date },
): Promise<PromotionOutcome> {
	const [provenance, experiences] = await Promise.all([
		readProvenance(dir).catch(() => new Map()),
		loadExperiences(experienceFilePath(dir)).catch(() => [] as Experience[]),
	]);
	const candidates = promotionCandidates(provenance, experiences, { cwd: options.cwd });
	if (candidates.length === 0) return { promoted: [], already: 0 };
	const at = (options.now ?? new Date()).toISOString();
	const wanted = new Set(candidates);
	await appendScope(
		dir,
		candidates.map((id) => ({
			at,
			experienceId: id,
			cwd: options.cwd,
			action: "global" as const,
			reason: `${PROMOTION_FLIPS}+ necessary case(s) in this project; the lesson is not project-specific`,
		})),
	);
	await withStoreLock(dir, async () => {
		const list = await loadExperiences(experienceFilePath(dir));
		const next = list.map((experience) => {
			if (!wanted.has(experience.id)) return experience;
			const { originCwd: _origin, ...rest } = experience;
			void _origin;
			return { ...rest, updatedAt: at };
		});
		await rewriteExperiences(experienceFilePath(dir), next);
	});
	return { promoted: candidates, already: 0 };
}

/**
 * Hide a lesson in one project after it was implicated in repeated failures.
 *
 * Called by the regression settle, which already knows which lessons the failing
 * sessions penalised — this is the same evidence, applied to scope instead of to
 * bytes. Returns the ids it recorded, so a caller can report them.
 */
export async function blockInProject(
	dir: string,
	options: { cwd: string; experienceIds: readonly string[]; reason: string; now?: Date },
): Promise<string[]> {
	const ids = [...new Set(options.experienceIds)].filter((id) => id.trim().length > 0);
	if (ids.length === 0) return [];
	const records = await readScope(dir).catch(() => []);
	const already = blockedInProject(records, options.cwd);
	const fresh = ids.filter((id) => !already.has(id));
	if (fresh.length === 0) return [];
	const at = (options.now ?? new Date()).toISOString();
	await appendScope(
		dir,
		fresh.map((id) => ({ at, experienceId: id, cwd: options.cwd, action: "blocked" as const, reason: options.reason })),
	);
	return fresh;
}
