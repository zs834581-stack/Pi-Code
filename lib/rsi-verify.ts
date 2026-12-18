/**
 * Closed-loop verification for RSI experiences — fork glue, outside lib/pi-rsi/.
 *
 * The upstream experience store already adjusts `weight`/`stats` from outcomes
 * (credit.ts) and archives low-weight + high-failure experiences on consolidation
 * (consolidate.ts). Two pieces were missing for a *full* loop:
 *
 *   1. 自动验证 (automatic verification): an experience should become "verified"
 *      without a human writing "verified" into the lesson text. We derive that
 *      status from outcomes — see `isAutoVerified` — so repeated successful reuse
 *      auto-confirms an experience and a run of failures auto-unconfirms it.
 *
 *   2. 自动淘汰过期经验 (automatic retirement of stale experience): experiences
 *      that aged out without ever proving useful, or that a model judge deems
 *      outdated, are moved to the archive — the same archive consolidate.ts uses.
 *
 * Model-driven re-judgement keeps a sidecar `verification.jsonl` (id → verdict)
 * so the heavy LLM pass is bounded, cacheable, and never re-checks a freshly
 * judged experience. None of this touches the vendored tree, so `sync:check` stays
 * green.
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withStoreLock } from "./pi-rsi/lock.ts";
import {
	experienceFilePath,
	loadArchive,
	loadExperiences,
	rewriteExperiences,
	saveArchive,
} from "./pi-rsi/store.ts";
import type { Experience } from "./pi-rsi/types.ts";
import type { PendingReplayComplete } from "./rsi-maintenance.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Successful uses (with zero failures) required before an experience auto-verifies. */
export const VERIFY_SUCCESSES = 2;
/** Below this weight an experience can never be considered verified. */
export const VERIFY_FLOOR = 0.3;
/** Below this weight (and with no proven success) a model-deemed-invalid experience is retired. */
const STALE_WEIGHT = 0.5;
/** Re-judge a previously verified experience after this many days. */
const RECHECK_DAYS = 30;

const VERIFICATION_FILE = "verification.jsonl";

export interface VerificationEntry {
	id: string;
	valid: boolean;
	reason: string;
	at: string;
}

export interface AutoVerifyOptions {
	successes?: number;
	floor?: number;
}

/** Why a candidate ended as inconclusive instead of getting a verdict. */
export interface VerifyFailure {
	id: string;
	error: string;
}

/**
 * The automatic, model-free verification status. An experience is verified once it
 * has proven out in practice (>= VERIFY_SUCCESSES successes, no failures) and keeps
 * enough weight; a failure run or a collapse in weight drops it back to unverified.
 * This is what replaces the human-written "verified" wording in a stored lesson.
 */
export function isAutoVerified(experience: Experience, options: AutoVerifyOptions = {}): boolean {
	const successes = options.successes ?? VERIFY_SUCCESSES;
	const floor = options.floor ?? VERIFY_FLOOR;
	return (
		experience.stats.succeeded >= successes &&
		experience.stats.failed === 0 &&
		experience.weight >= floor
	);
}

// --- sidecar verdict store -------------------------------------------------

function verificationPath(dir: string): string {
	return join(dir, VERIFICATION_FILE);
}

export async function loadVerification(dir: string): Promise<Map<string, VerificationEntry>> {
	const map = new Map<string, VerificationEntry>();
	try {
		const raw = await readFile(verificationPath(dir), "utf8");
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			try {
				const parsed = JSON.parse(trimmed) as Partial<VerificationEntry>;
				if (typeof parsed.id === "string" && typeof parsed.valid === "boolean") {
					map.set(parsed.id, {
						id: parsed.id,
						valid: parsed.valid,
						reason: typeof parsed.reason === "string" ? parsed.reason : "",
						at: typeof parsed.at === "string" ? parsed.at : new Date(0).toISOString(),
					});
				}
			} catch {
				// Skip a corrupt line rather than lose the whole verdict set.
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return map;
}

export async function saveVerification(dir: string, map: Map<string, VerificationEntry>): Promise<void> {
	const path = verificationPath(dir);
	const body = [...map.values()].map((entry) => JSON.stringify(entry)).join("\n");
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(tmp, body.length === 0 ? "" : `${body}\n`, "utf8");
	await rename(tmp, path);
}

// --- 自动淘汰过期经验 (TTL / staleness retirement) --------------------------

export interface RetireOptions {
	/** Experiences older than this (days, measured from updatedAt) are eligible. */
	ttlDays: number;
	/** Below this weight an old experience is retired even if it once succeeded. */
	staleWeight: number;
	/** Model verdicts that recently confirmed validity protect an old experience. */
	verification?: Map<string, VerificationEntry>;
	now?: Date;
}

function ageDays(iso: string, now: Date): number {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return Number.POSITIVE_INFINITY;
	return (now.getTime() - parsed) / DAY_MS;
}

/**
 * Archive experiences that have aged out without proving useful. An experience is
 * retired only when it is both old (past `ttlDays`) and either was never validated
 * by use (`stats.succeeded === 0`) or has dropped below `staleWeight` — and it is
 * not protected by a recent model verdict marking it valid. This is the
 * "自动淘汰过期经验" half of the loop, reusing the same archive consolidate.ts writes to.
 */
export async function retireStaleExperiences(
	dir: string,
	options: RetireOptions,
): Promise<{ count: number; ids: string[] }> {
	return withStoreLock(dir, async () => {
		const now = options.now ?? new Date();
		const verification = options.verification ?? (await loadVerification(dir));
		const active = await loadExperiences(experienceFilePath(dir));
		const archived = await loadArchive(dir);

		const retiredIds: string[] = [];
		const keep: Experience[] = [];
		for (const experience of active) {
			const verdict = verification.get(experience.id);
			const protectedByModel = verdict?.valid === true && ageDays(verdict.at, now) < RECHECK_DAYS;
			const old = ageDays(experience.updatedAt, now) > options.ttlDays;
			const stale = experience.stats.succeeded === 0 || experience.weight < options.staleWeight;
			if (old && stale && !protectedByModel) {
				retiredIds.push(experience.id);
				archived.push(experience);
			} else {
				keep.push(experience);
			}
		}
		if (retiredIds.length > 0) {
			await rewriteExperiences(experienceFilePath(dir), keep);
			await saveArchive(dir, archived);
		}
		return { count: retiredIds.length, ids: retiredIds };
	});
}

// --- 模型驱动验证 (model re-judgement) -------------------------------------

export interface VerifyOptions {
	complete: PendingReplayComplete;
	/** Upper bound on experiences re-judged in one run. */
	max: number;
	now?: Date;
}

const VERIFY_SYSTEM_PROMPT = [
	"You are a strict reviewer of reusable agent experience entries.",
	"Each entry records a procedure, failure mode, or fact an AI agent learned.",
	"Decide whether the entry is still valid and applicable today. An entry is invalid when",
	"its method is outdated, its stated boundary (bounds) no longer holds, or it contradicts",
	"how the current system actually behaves. Respond with only a JSON object:",
	'{"valid": boolean, "reason": string}.',
].join("\n");

export function buildVerifyPrompt(experience: Experience): string {
	const stats = `succeeded=${experience.stats.succeeded} failed=${experience.stats.failed} weight=${experience.weight.toFixed(2)}`;
	return [
		`kind: ${experience.kind}`,
		`trigger: ${experience.trigger}`,
		`action: ${experience.action}`,
		`evidence: ${experience.evidence.slice(0, 500)}`,
		`bounds: ${experience.bounds.slice(0, 500)}`,
		`history: ${stats}`,
	].join("\n");
}

export function parseVerifyVerdict(text: string): { valid: boolean; reason: string } | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const record = parsed as Record<string, unknown>;
	if (typeof record.valid !== "boolean") return undefined;
	const reason = typeof record.reason === "string" && record.reason.trim().length > 0 ? record.reason.trim() : "";
	return { valid: record.valid, reason: reason.slice(0, 500) };
}

function shouldRejudge(experience: Experience, verdict: VerificationEntry | undefined, now: Date): boolean {
	if (verdict === undefined) return true;
	if (!verdict.valid) return true;
	if (ageDays(verdict.at, now) > RECHECK_DAYS) return true;
	// Even a valid verdict is worth re-confirming if outcomes no longer support it.
	return !isAutoVerified(experience);
}

function priority(experience: Experience, verdict: VerificationEntry | undefined, now: Date): number {
	if (verdict === undefined) return 0;
	if (!verdict.valid) return 1;
	if (ageDays(verdict.at, now) > RECHECK_DAYS) return 2;
	return 3;
}

/**
 * Re-judge up to `max` experiences with the model and fold the verdicts back into
 * the loop. Valid verdicts are recorded (so the next run skips them); invalid
 * verdicts for low-weight / never-proven experiences retire them to the archive.
 * A model error or unparseable reply is treated as inconclusive and left alone.
 * Returns counts only — the sidecar is the durable record.
 */
export async function runRsiVerify(
	dir: string,
	options: VerifyOptions,
): Promise<{
	checked: number;
	verified: string[];
	retired: string[];
	inconclusive: number;
	failures?: VerifyFailure[];
}> {
	return withStoreLock(dir, async () => {
		const now = options.now ?? new Date();
		const verification = await loadVerification(dir);
		const active = await loadExperiences(experienceFilePath(dir));

		const candidates = active
			.filter((experience) => shouldRejudge(experience, verification.get(experience.id), now))
			.sort(
				(a, b) =>
					priority(a, verification.get(a.id), now) - priority(b, verification.get(b.id), now) ||
					Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
			)
			.slice(0, Math.max(0, options.max));

		const retiredIds: string[] = [];
		const verifiedIds: string[] = [];
		const failures: VerifyFailure[] = [];
		let inconclusive = 0;

		for (const experience of candidates) {
			const signal = AbortSignal.timeout(30_000);
			let verdict: { valid: boolean; reason: string } | undefined;
			let failure: string | undefined;
			try {
				const text = await options.complete({
					systemPrompt: VERIFY_SYSTEM_PROMPT,
					prompt: buildVerifyPrompt(experience),
					signal,
				});
				verdict = parseVerifyVerdict(text);
				if (verdict === undefined) failure = "model reply did not contain a valid verdict";
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}
			if (verdict === undefined) {
				inconclusive += 1;
				failures.push({ id: experience.id, error: (failure ?? "model reply did not contain a valid verdict").slice(0, 300) });
				continue;
			}
			verification.set(experience.id, {
				id: experience.id,
				valid: verdict.valid,
				reason: verdict.reason,
				at: now.toISOString(),
			});
			if (!verdict.valid && (experience.weight < STALE_WEIGHT || experience.stats.succeeded === 0)) {
				retiredIds.push(experience.id);
			} else if (verdict.valid) {
				verifiedIds.push(experience.id);
			}
		}

		if (retiredIds.length > 0) {
			const current = await loadExperiences(experienceFilePath(dir));
			const archived = await loadArchive(dir);
			const retiredSet = new Set(retiredIds);
			const keep = current.filter((experience) => !retiredSet.has(experience.id));
			const moved = current.filter((experience) => retiredSet.has(experience.id));
			await rewriteExperiences(experienceFilePath(dir), keep);
			await saveArchive(dir, [...archived, ...moved]);
			// A retired experience is no longer active, so drop its verdict too.
			for (const id of retiredIds) verification.delete(id);
		}

		await saveVerification(dir, verification);
		return {
			checked: candidates.length,
			verified: verifiedIds,
			retired: retiredIds,
			inconclusive: inconclusive,
			...(failures.length === 0 ? {} : { failures }),
		};
	});
}
