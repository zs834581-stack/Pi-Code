/**
 * The edge that makes the loop a loop.
 *
 * Everything upstream already writes evidence: an experience whose case flipped
 * (`necessary`), an experience a promoted change cited (`attribution`), a skill
 * a real session read (`reuse`). Nothing read any of it back, so the store could
 * accumulate proof and still inject the same top twenty lessons forever.
 *
 * This module converts those three records into bounded weight movement. The
 * rules are deliberately timid, because a store that rewards noise is worse than
 * a store that learns nothing:
 *
 *   necessary   +0.05  the lesson's own case failed before it and passed after
 *   landed      +0.02  the lesson reached a skill version (cited a promotion)
 *   reuse-fail  −0.10  a session that read that skill ended in error
 *   withdrawn   −0.05  the version that justified the lesson was rolled back
 *
 * `withdrawn` exists so the first rule cannot be permanent. Without it a lesson
 * that won one case and later caused a rollback keeps the +0.05 forever, and
 * the loop keeps buying the same lesson with evidence it has already retracted.
 * The delta exactly cancels the credit it takes back, and it is only emitted
 * when that credit was actually applied — otherwise a lesson would be punished
 * for a gain it never received.
 *
 * Every move is keyed and appended to `feedback.jsonl` first, so replaying a
 * round cannot double-count, and a crash between the ledger write and the store
 * rewrite is a lost move rather than a doubled one. A lesson may gain at most
 * 0.10 per run; weight never leaves 0…`maxWeight`.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Experience } from "./pi-rsi/types.ts";
import { loadExperiences, rewriteExperiences } from "./pi-rsi/store.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import { readProvenance } from "./rsi-eval-provenance.ts";
import { readAttribution } from "./rsi-attribution.ts";
import { readReuse } from "./rsi-reuse.ts";
import { readRecallEvents } from "./rsi-recall-log.ts";

export const FEEDBACK_FILE = "feedback.jsonl";

export const NECESSARY_GAIN = 0.05;
export const LANDED_GAIN = 0.02;
export const REUSE_FAILURE_LOSS = 0.1;
/** Exactly cancels `NECESSARY_GAIN` when the justifying version is rolled back. */
export const NECESSARY_REVOKE_LOSS = NECESSARY_GAIN;
/** Positive movement one lesson may collect from a single settle. */
export const MAX_GAIN_PER_RUN = 0.1;

export interface FeedbackMove {
	at: string;
	/** Idempotency key: the same evidence never moves weight twice. */
	key: string;
	experienceId: string;
	delta: number;
	reason: string;
}

export interface FeedbackSummary {
	/** Moves applied to the store this run. */
	applied: FeedbackMove[];
	/** Moves the ledger already knew about. */
	skipped: number;
}

async function readAppliedKeys(dir: string): Promise<Set<string>> {
	const text = await readFile(join(dir, FEEDBACK_FILE), "utf8").catch(() => "");
	const keys = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<FeedbackMove>;
			if (typeof value.key === "string") keys.add(value.key);
		} catch {
			// Torn line: the move may be re-applied, which is why the store rewrite
			// is idempotent on weight alone (bounded growth), not on history.
		}
	}
	return keys;
}

/**
 * Every move the current evidence justifies, before deduplication.
 *
 * Exported for tests and for `rsi_evidence_status`: a caller can ask what the
 * loop would learn without touching the store.
 */
export async function planFeedback(dir: string): Promise<FeedbackMove[]> {
	// A missing evidence file is a legitimate empty source, but an unreadable one
	// (permissions, a directory in its place) is a store fault. Swallowing that
	// into an empty list made "feedback never moved" undiagnosable; name the
	// source and keep the other sources' moves usable.
	const readSource = async <T>(label: string, read: () => Promise<T>, fallback: T): Promise<T> => {
		try {
			return await read();
		} catch (error) {
			console.warn(
				`[rsi] feedback planning could not read ${label}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return fallback;
		}
	};
	const [provenance, attribution, reuse, recall] = await Promise.all([
		readSource("provenance", () => readProvenance(dir), new Map()),
		readSource("attribution", () => readAttribution(dir), []),
		readSource("reuse", () => readReuse(dir), []),
		readSource("recall", () => readRecallEvents(dir), []),
	]);
	const at = new Date().toISOString();
	const moves: FeedbackMove[] = [];
	const positive = new Map<string, number>();
	// Retraction is a correction, not a new claim: it may only take back a gain
	// the ledger already paid out. `readAppliedKeys` is the same set `settleFeedback`
	// uses for idempotency, so the two cannot disagree about what was paid.
	const appliedKeys = await readAppliedKeys(dir);

	for (const record of provenance.values()) {
		if (record.kind !== "experience" || record.necessary !== true) continue;
		if (record.experienceId === undefined) continue;
		const suffix = `${record.taskId}:${record.improvementId ?? "round"}`;
		if (record.retractedAt === undefined) {
			moves.push({
				at,
				key: `necessary:${suffix}`,
				experienceId: record.experienceId,
				delta: NECESSARY_GAIN,
				reason: `necessary: ${record.taskId} flipped with this lesson cited`,
			});
			continue;
		}
		if (!appliedKeys.has(`necessary:${suffix}`)) continue;
		moves.push({
			at,
			key: `necessary-revoked:${suffix}`,
			experienceId: record.experienceId,
			delta: -NECESSARY_REVOKE_LOSS,
			reason: `withdrawn: ${record.taskId} lost its evidence when ${record.improvementId ?? "the version"} was rolled back`,
		});
	}

	for (const triple of attribution) {
		if (triple.skillVersion === undefined) continue;
		moves.push({
			at,
			key: `landed:${triple.improvementId}:${triple.experienceId}`,
			experienceId: triple.experienceId,
			delta: LANDED_GAIN,
			reason: `landed in skill v${triple.skillVersion}`,
		});
	}

	// Reuse that ended badly: the skill was read and the session still failed. The
	// outcome lives in the recall log for the same session, so the join is exact
	// rather than another heuristic.
	const failedSessions = new Set(recall.filter((event) => event.outcome === "error").map((event) => event.sessionId));
	if (failedSessions.size > 0) {
		const bySkill = new Map<string, Set<string>>();
		for (const use of reuse) {
			if (use.sessionId === undefined || !failedSessions.has(use.sessionId)) continue;
			const set = bySkill.get(use.skill) ?? new Set<string>();
			set.add(use.sessionId);
			bySkill.set(use.skill, set);
		}
		if (bySkill.size > 0) {
			const creditedByComponent = new Map<string, Set<string>>();
			for (const triple of attribution) {
				// `reuse.jsonl` names a skill by its folder (`demo`); attribution
				// records the component id (`skill`) and, from now on, that folder
				// name too. Join on the name first — the component id only matches
				// when a project happens to name its skill after it, which is why
				// this edge used to be unreachable.
				const key = triple.skill ?? triple.component;
				if (key === undefined) continue;
				const set = creditedByComponent.get(key) ?? new Set<string>();
				set.add(triple.experienceId);
				creditedByComponent.set(key, set);
			}
			for (const [skill, sessions] of bySkill) {
				const credited = creditedByComponent.get(skill);
				if (credited === undefined) continue;
				for (const sessionId of sessions) {
					for (const experienceId of credited) {
						moves.push({
							at,
							key: `reuse-failure:${sessionId}:${experienceId}`,
							experienceId,
							delta: -REUSE_FAILURE_LOSS,
							reason: `skill ${skill} was read in a session that failed (${sessionId})`,
						});
					}
				}
			}
		}
	}

	// Cap the good news per lesson: fifteen small wins in one settle must not
	// launder a lesson into maximum weight.
	const capped: FeedbackMove[] = [];
	for (const move of moves) {
		if (move.delta <= 0) {
			capped.push(move);
			continue;
		}
		const used = positive.get(move.experienceId) ?? 0;
		const room = MAX_GAIN_PER_RUN - used;
		if (room <= 0) continue;
		const delta = Math.min(move.delta, room);
		positive.set(move.experienceId, used + delta);
		capped.push({ ...move, delta });
	}
	return capped;
}

/** Apply every move the ledger has not seen yet. Never throws on a bad store. */
export async function settleFeedback(dir: string, options: { now?: Date } = {}): Promise<FeedbackSummary> {
	const file = join(dir, "experience.jsonl");
	const existing = await loadExperiences(file).catch(() => [] as Experience[]);
	if (existing.length === 0) return { applied: [], skipped: 0 };
	// Plan, apply and append the ledger in one critical section. Computing the
	// moves before taking the lock let two concurrent settles read the same
	// ledger, both apply the same move, and credit a lesson twice.
	return withStoreLock(dir, async () => {
		const list = await loadExperiences(file).catch(() => [] as Experience[]);
		if (list.length === 0) return { applied: [], skipped: 0 };
		const known = await readAppliedKeys(dir);
		let planned: FeedbackMove[];
		try {
			planned = await planFeedback(dir);
		} catch (error) {
			console.warn(
				`[rsi] feedback planning failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			planned = [];
		}
		const moves = planned.filter((move) => !known.has(move.key));
		if (moves.length === 0) return { applied: [], skipped: planned.length };

		const at = (options.now ?? new Date()).toISOString();
		const next = list.map((experience) => {
			const gathered = moves.filter((move) => move.experienceId === experience.id);
			if (gathered.length === 0) return experience;
			const delta = gathered.reduce((sum, move) => sum + move.delta, 0);
			const weight = Math.max(0, Math.min(experience.maxWeight, Number((experience.weight + delta).toFixed(3))));
			if (weight === experience.weight) return experience;
			return { ...experience, weight, updatedAt: at };
		});
		await rewriteExperiences(file, next);
		await mkdir(dir, { recursive: true });
		await appendFile(
			join(dir, FEEDBACK_FILE),
			`${moves.map((move) => JSON.stringify({ ...move, at })).join("\n")}\n`,
			"utf8",
		);
		return { applied: moves, skipped: planned.length - moves.length };
	});
}

export async function readFeedback(dir: string): Promise<FeedbackMove[]> {
	const text = await readFile(join(dir, FEEDBACK_FILE), "utf8").catch(() => "");
	const moves: FeedbackMove[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<FeedbackMove>;
			if (typeof value.experienceId !== "string" || typeof value.key !== "string") continue;
			moves.push({
				at: typeof value.at === "string" ? value.at : "",
				key: value.key,
				experienceId: value.experienceId,
				delta: typeof value.delta === "number" ? value.delta : 0,
				reason: typeof value.reason === "string" ? value.reason : "",
			});
		} catch {
			// Torn line.
		}
	}
	return moves;
}
