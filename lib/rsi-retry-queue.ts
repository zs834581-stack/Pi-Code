/**
 * Durable retry queue for unattended RSI work (fork glue, outside lib/pi-rsi/).
 *
 * Auto-learn rules run fire-and-forget. Before this module a transient failure —
 * a model 500, a spawnError, a locked eval file, a restart mid-round — was only
 * written into `auto-learn-state.json` as a one-line status and then forgotten:
 * the rule would not run again until its cooldown elapsed and a new lifecycle
 * event happened to arrive. The loop had evidence of failure but no way to act
 * on it.
 *
 * This queue closes that gap:
 *   - failures are appended to `auto-learn-retry-queue.json` (atomic rename,
 *     mode 0600), deduplicated per rule id;
 *   - retries use exponential backoff with a bounded number of attempts, after
 *     which the entry becomes `dead` but stays visible (never silently dropped);
 *   - a claimed entry carries a lease, so a crash while a retry is running is
 *     recovered on the next drain instead of being lost or double-run;
 *   - the queue is drained at session start and on auto-learn events. `run` is
 *     injected, so replaying uses the exact same action implementation as the
 *     original rule (see rsi-autolearn-retry.ts) — no second pipeline.
 *
 * Filesystem operations are synchronous and short; a single Node process cannot
 * interleave two mutations, and the desktop app serves one such process.
 * Cross-process contention is mitigated (not eliminated) by the claim lease
 * and by re-reading the file inside every mutation.
 */
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { RsiAutoLearnAction, RsiAutoLearnRule, RsiAutoLearnTrigger } from "./rsi-autolearn-presets";
import { projectKey } from "./rsi-project-key";

export const RETRY_QUEUE_FILE = "auto-learn-retry-queue.json";
/** Lifetime automatic revivals per rule; survives the queue entry being cleared. */
export const RETRY_REVIVALS_FILE = "auto-learn-retry-revivals.json";
/** Cross-process guard around read → mutate → write. */
export const RETRY_QUEUE_LOCK_FILE = "auto-learn-retry-queue.lock";
export const RETRY_QUEUE_VERSION = 1;

export type RetryJobStatus = "pending" | "running" | "dead";

export interface RetryJob {
	/**
	 * Scoped entry key: `retryKeyFor(rule.id, cwd)`.
	 *
	 * It used to be the bare rule id, which made one queue file shared by every
	 * project: a round that failed in project A and then succeeded in project B
	 * had A's backlog cleared by B's success, and A was never retried. The cwd is
	 * hashed rather than spelled out so the key stays short and path-separator
	 * independent.
	 */
	key: string;
	/** Full rule snapshot, so a retry does not depend on the config still existing. */
	rule: RsiAutoLearnRule;
	cwd: string;
	sessionId?: string;
	createdAt: string;
	updatedAt: string;
	nextRunAt: string;
	/** Failed executions so far (the original run plus every failed retry). */
	attempts: number;
	lastError: string;
	status: RetryJobStatus;
	/** Set while `running`; an expired lease means the previous process died. */
	leaseUntil?: string;
	/** Set when an exhausted entry was revived automatically after a code fix. */
	autoRevivedAt?: string;
	/** How many times this entry has been auto-revived (bounded, with cooldown). */
	autoReviveCount?: number;
}

export interface RetryQueue {
	version: typeof RETRY_QUEUE_VERSION;
	jobs: RetryJob[];
}

export interface RetryQueueOptions {
	/** Total failed executions before an entry becomes `dead`. */
	maxAttempts: number;
	baseDelayMs: number;
	maxDelayMs: number;
	/** How long a claimed entry is protected from a second drain. */
	leaseMs: number;
	maxJobs: number;
	maxPerDrain: number;
}

export const DEFAULT_RETRY_QUEUE_OPTIONS: RetryQueueOptions = {
	maxAttempts: 5,
	baseDelayMs: 60_000,
	maxDelayMs: 6 * 60 * 60 * 1000,
	leaseMs: 30 * 60 * 1000,
	maxJobs: 64,
	maxPerDrain: 3,
};

/** Revival state of one exhausted entry, for an honest status line. */
export interface RetryDeadDetail {
	key: string;
	rule: string;
	lastError: string;
	/** Automatic revivals already used (max of the entry counter and lifetime). */
	autoReviveCount: number;
	maxRevives: number;
	remainingRevivals: number;
	/** True when this fault class is healable and a revival can still happen. */
	healable: boolean;
	/** True while the cooldown still blocks an otherwise eligible revival. */
	cooldownActive: boolean;
	autoRevivedAt?: string;
}

export interface RetryQueueSummary {
	total: number;
	pending: number;
	/** Pending entries whose backoff has elapsed. */
	due: number;
	running: number;
	dead: number;
	/** Keys of exhausted entries, so a status report can name the affected rule. */
	deadKeys?: string[];
	/**
	 * Rule ids among the exhausted entries, de-duplicated across projects.
	 *
	 * `deadKeys` are scoped entry keys (`rule@hash`), so a rule-level report must
	 * read this instead of testing membership against a bare rule id.
	 */
	deadRuleIds?: string[];
	/** Per-entry revival state; present only while something is dead. */
	deadDetails?: RetryDeadDetail[];
	/** Earliest scheduled retry, if any. */
	nextRunAt?: string;
}

export interface RetryDrainResult {
	claimed: number;
	succeeded: number;
	failed: number;
	deferred: number;
	/** True when another drain is already running for this directory. */
	skipped: boolean;
	errors: string[];
}

const TRIGGERS: readonly string[] = ["task_complete", "session_end"];
const ACTIONS: readonly string[] = ["extract", "consolidate", "generate_skill", "improve", "eval_solidify"];
/** Longest stored key; a rule id may still be 64 characters. */
const MAX_KEY_LENGTH = 96;

/**
 * One queue slot per (rule, project).
 *
 * A bare rule id made the queue global: project B's successful run cleared
 * project A's failed entry (`clearRetryJob`) and B's failure overwrote A's
 * attempt count, so the entry a project needed to replay was gone. `projectKey`
 * normalises the two spellings of one directory; hashing keeps the key short.
 */
export function retryKeyFor(ruleId: string, cwd: string): string {
	const digest = createHash("sha1").update(projectKey(cwd)).digest("hex").slice(0, 12);
	return `${ruleId}@${digest}`.slice(0, MAX_KEY_LENGTH);
}

/**
 * Operator-facing key matching.
 *
 * `retry_now` / `clear` accept the entry key the panel shows *or* a rule id, and
 * a rule id means "every project's entry for this rule" — that is an explicit
 * operator action, unlike the automatic paths, which always pass the exact key.
 */
function matchesKey(job: RetryJob, key: string): boolean {
	return job.key === key || job.rule.id === key;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function resolveRetryQueueOptions(raw: Partial<RetryQueueOptions> = {}): RetryQueueOptions {
	const base = DEFAULT_RETRY_QUEUE_OPTIONS;
	const maxAttempts = typeof raw.maxAttempts === "number" && Number.isFinite(raw.maxAttempts)
		? clampInt(raw.maxAttempts, 1, 20) : base.maxAttempts;
	const baseDelayMs = typeof raw.baseDelayMs === "number" && Number.isFinite(raw.baseDelayMs)
		? clampInt(raw.baseDelayMs, 1000, 24 * 60 * 60 * 1000) : base.baseDelayMs;
	const maxDelayMs = typeof raw.maxDelayMs === "number" && Number.isFinite(raw.maxDelayMs)
		? Math.max(baseDelayMs, clampInt(raw.maxDelayMs, 1000, 7 * 24 * 60 * 60 * 1000)) : Math.max(base.maxDelayMs, baseDelayMs);
	const leaseMs = typeof raw.leaseMs === "number" && Number.isFinite(raw.leaseMs)
		? clampInt(raw.leaseMs, 10_000, 24 * 60 * 60 * 1000) : base.leaseMs;
	const maxJobs = typeof raw.maxJobs === "number" && Number.isFinite(raw.maxJobs)
		? clampInt(raw.maxJobs, 1, 500) : base.maxJobs;
	const maxPerDrain = typeof raw.maxPerDrain === "number" && Number.isFinite(raw.maxPerDrain)
		? clampInt(raw.maxPerDrain, 1, 20) : base.maxPerDrain;
	return { maxAttempts, baseDelayMs, maxDelayMs, leaseMs, maxJobs, maxPerDrain };
}

/** Exponential backoff, capped. `attempts` is 1-based. */
export function retryDelayMs(attempts: number, options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS): number {
	const step = Math.min(Math.max(1, Math.trunc(attempts)) - 1, 20);
	return Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** step);
}

export function emptyRetryQueue(): RetryQueue {
	return { version: RETRY_QUEUE_VERSION, jobs: [] };
}

function isoOr(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback;
	const time = Date.parse(value);
	return Number.isFinite(time) ? new Date(time).toISOString() : fallback;
}

function sanitizeRule(raw: unknown): RsiAutoLearnRule | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.id !== "string" || raw.id.length === 0 || raw.id.length > 64) return undefined;
	if (typeof raw.enabled !== "boolean") return undefined;
	if (typeof raw.on !== "string" || !TRIGGERS.includes(raw.on)) return undefined;
	if (typeof raw.action !== "string" || !ACTIONS.includes(raw.action)) return undefined;
	const rule: RsiAutoLearnRule = {
		id: raw.id,
		enabled: raw.enabled,
		on: raw.on as RsiAutoLearnTrigger,
		action: raw.action as RsiAutoLearnAction,
	};
	if (typeof raw.cooldownMin === "number" && Number.isFinite(raw.cooldownMin)) rule.cooldownMin = clampInt(raw.cooldownMin, 0, 60 * 24 * 7);
	if (typeof raw.maxPerDay === "number" && Number.isFinite(raw.maxPerDay)) rule.maxPerDay = clampInt(raw.maxPerDay, 1, 1000);
	// Same rule as the config store: a snapshot must round-trip an explicit
	// `false`, or a reloaded job silently reverts to the preset's default.
	if (typeof raw.proposalOnly === "boolean") rule.proposalOnly = raw.proposalOnly;
	if (typeof raw.requireEvals === "boolean") rule.requireEvals = raw.requireEvals;
	if (typeof raw.rsiSkill === "string" && raw.rsiSkill.trim().length > 0) rule.rsiSkill = raw.rsiSkill.trim().slice(0, 120);
	return rule;
}

/**
 * Validate a queue read from disk and recover entries whose owning process died.
 * A stale `running` lease becomes immediately runnable `pending` — persistence
 * is only useful if a restart can pick the work up again.
 */
export function sanitizeRetryQueue(
	raw: unknown,
	now: Date = new Date(),
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): RetryQueue {
	if (!isRecord(raw) || raw.version !== RETRY_QUEUE_VERSION || !Array.isArray(raw.jobs)) return emptyRetryQueue();
	const iso = now.toISOString();
	const nowMs = now.getTime();
	const jobs: RetryJob[] = [];
	for (const entry of raw.jobs as unknown[]) {
		if (!isRecord(entry)) continue;
		const rule = sanitizeRule(entry.rule);
		if (rule === undefined) continue;
		if (typeof entry.cwd !== "string") continue;
		// Migration: entries written before the key was project-scoped carry the
		// bare rule id. Re-derive it, or the same rule keeps two slots (and the
		// global one keeps being cleared by another project's success).
		const stored = typeof entry.key === "string" && entry.key.length > 0 ? entry.key.slice(0, MAX_KEY_LENGTH) : "";
		const key = stored.length === 0 || stored === rule.id ? retryKeyFor(rule.id, entry.cwd) : stored;
		const status: RetryJobStatus = entry.status === "running" || entry.status === "dead" ? entry.status : "pending";
		const createdAt = isoOr(entry.createdAt, iso);
		const updatedAt = isoOr(entry.updatedAt, createdAt);
		let nextRunAt = isoOr(entry.nextRunAt, iso);
		let leaseUntil = typeof entry.leaseUntil === "string" && Number.isFinite(Date.parse(entry.leaseUntil))
			? new Date(Date.parse(entry.leaseUntil)).toISOString() : undefined;
		let finalStatus = status;
		// A crashed holder must not strand the job forever, and a lease in the
		// future must not be reset to pending (another process may own it).
		if (status === "running" && (leaseUntil === undefined || Date.parse(leaseUntil) <= nowMs)) {
			finalStatus = "pending";
			nextRunAt = iso;
			leaseUntil = undefined;
		}
		jobs.push({
			key,
			rule,
			cwd: entry.cwd,
			...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId.slice(0, 200) } : {}),
			createdAt,
			updatedAt,
			nextRunAt,
			attempts: typeof entry.attempts === "number" && Number.isFinite(entry.attempts)
				? clampInt(entry.attempts, 0, 1000) : 0,
			lastError: typeof entry.lastError === "string" ? entry.lastError.slice(0, 500) : "",
			status: finalStatus,
			...(leaseUntil === undefined ? {} : { leaseUntil }),
			...(typeof entry.autoRevivedAt === "string" && Number.isFinite(Date.parse(entry.autoRevivedAt))
				? { autoRevivedAt: new Date(Date.parse(entry.autoRevivedAt)).toISOString() } : {}),
			...(typeof entry.autoReviveCount === "number" && Number.isFinite(entry.autoReviveCount)
				? { autoReviveCount: clampInt(entry.autoReviveCount, 0, 20) } : {}),
		});
	}
	return { version: RETRY_QUEUE_VERSION, jobs: capJobs(dedupeJobs(jobs), options.maxJobs) };
}

/**
 * Collapse entries that now share a key.
 *
 * The key migration above can map an old bare-id entry and a new scoped entry
 * onto the same slot; keeping both would double-run the rule and split its
 * attempt count. The newest failure wins, matching `upsertRetryFailure`.
 */
function dedupeJobs(jobs: RetryJob[]): RetryJob[] {
	const byKey = new Map<string, RetryJob>();
	for (const job of jobs) {
		const current = byKey.get(job.key);
		if (current === undefined || Date.parse(job.updatedAt) >= Date.parse(current.updatedAt)) byKey.set(job.key, job);
	}
	return byKey.size === jobs.length ? jobs : [...byKey.values()];
}

/** Drop the stalest entries first, keeping the newest failure (just upserted). */
function capJobs(jobs: RetryJob[], maxJobs: number): RetryJob[] {
	if (jobs.length <= maxJobs) return jobs;
	const oldest = [...jobs]
		.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
		.slice(0, jobs.length - maxJobs)
		.map((job) => job.key);
	const drop = new Set(oldest);
	return jobs.filter((job) => !drop.has(job.key));
}

function replaceJob(queue: RetryQueue, job: RetryJob): RetryQueue {
	return { version: RETRY_QUEUE_VERSION, jobs: queue.jobs.map((current) => (current.key === job.key ? job : current)) };
}

export interface RetryFailureSpec {
	rule: RsiAutoLearnRule;
	cwd: string;
	sessionId?: string;
	lastError: string;
	/** A deterministic fault that replaying the same round cannot fix. */
	permanent?: boolean;
}

/** Create or advance one failed rule; the same rule never occupies two slots. */
export function upsertRetryFailure(
	queue: RetryQueue,
	spec: RetryFailureSpec,
	now: Date = new Date(),
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): RetryQueue {
	const iso = now.toISOString();
	const key = retryKeyFor(spec.rule.id, spec.cwd);
	const existing = queue.jobs.find((job) => job.key === key);
	// A permanent fault is recorded once as exhausted: replaying the identical
	// round cannot heal a data/config problem, and six identical failures only
	// hide the real cause behind a drained queue. A job already marked dead has
	// also spent its budget; a later failure updates the diagnosis but must not
	// keep incrementing `attempts` past `maxAttempts`.
	const alreadyDead = existing?.status === "dead";
	const attempts = spec.permanent === true
		? options.maxAttempts
		: alreadyDead
			? Math.min(existing?.attempts ?? options.maxAttempts, options.maxAttempts)
			: (existing?.attempts ?? 0) + 1;
	const dead = spec.permanent === true || alreadyDead || attempts >= options.maxAttempts;
	const job: RetryJob = {
		key,
		rule: spec.rule,
		cwd: spec.cwd,
		...(spec.sessionId === undefined ? {} : { sessionId: spec.sessionId }),
		createdAt: existing?.createdAt ?? iso,
		updatedAt: iso,
		nextRunAt: new Date(now.getTime() + (dead ? 0 : retryDelayMs(attempts, options))).toISOString(),
		attempts,
		lastError: spec.lastError.slice(0, 500),
		status: dead ? "dead" : "pending",
		// Keep the revive history: an entry that died again after an automatic
		// revival still has a fault, and the bound must survive disk reloads.
		...(existing?.autoRevivedAt === undefined ? {} : { autoRevivedAt: existing.autoRevivedAt }),
		...(existing?.autoReviveCount === undefined ? {} : { autoReviveCount: existing.autoReviveCount }),
	};
	const jobs = capJobs([...queue.jobs.filter((current) => current.key !== key), job], options.maxJobs);
	return { version: RETRY_QUEUE_VERSION, jobs };
}

/** A rule is healthy again: forget its retries, including an old `dead` entry. */
export function clearRetryJob(queue: RetryQueue, key: string): RetryQueue {
	// `key` is the scoped entry key from every automatic path. A bare rule id is
	// only accepted from the operator hatch, and then clears that rule's entries
	// in every project.
	return { version: RETRY_QUEUE_VERSION, jobs: queue.jobs.filter((job) => !matchesKey(job, key)) };
}

export function clearRetryQueue(): RetryQueue {
	return emptyRetryQueue();
}

/** Claim a due job, protecting it from concurrent drains with a lease. */
export function claimRetryJob(
	queue: RetryQueue,
	key: string,
	now: Date = new Date(),
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): { queue: RetryQueue; claimed: boolean } {
	const job = queue.jobs.find((current) => current.key === key);
	if (job === undefined || job.status !== "pending" || Date.parse(job.nextRunAt) > now.getTime()) {
		return { queue, claimed: false };
	}
	const next: RetryJob = {
		...job,
		status: "running",
		updatedAt: now.toISOString(),
		leaseUntil: new Date(now.getTime() + options.leaseMs).toISOString(),
	};
	return { queue: replaceJob(queue, next), claimed: true };
}

/** Postpone a job whose precondition is not met yet, without burning an attempt. */
export function deferRetryJob(
	queue: RetryQueue,
	key: string,
	now: Date = new Date(),
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): RetryQueue {
	const job = queue.jobs.find((current) => current.key === key);
	if (job === undefined) return queue;
	const next: RetryJob = {
		key: job.key,
		rule: job.rule,
		cwd: job.cwd,
		...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
		createdAt: job.createdAt,
		updatedAt: now.toISOString(),
		nextRunAt: new Date(now.getTime() + options.baseDelayMs).toISOString(),
		attempts: job.attempts,
		lastError: job.lastError,
		status: "pending",
		...(job.autoRevivedAt === undefined ? {} : { autoRevivedAt: job.autoRevivedAt }),
		...(job.autoReviveCount === undefined ? {} : { autoReviveCount: job.autoReviveCount }),
	};
	return replaceJob(queue, next);
}

/**
 * Operator action: put dead entries (optionally one rule) back in play.
 *
 * A human re-queue is a fresh decision that the fault was fixed, so the entry's
 * automatic-revival history is cleared too: preserving `autoReviveCount` /
 * `autoRevivedAt` left a manually revived entry with an empty revival budget,
 * so the next heal became permanently ineligible until another manual click.
 */
export function rescheduleDeadRetryJobs(
	queue: RetryQueue,
	now: Date = new Date(),
	key?: string,
): { queue: RetryQueue; count: number; rules: string[] } {
	const iso = now.toISOString();
	let count = 0;
	const rules = new Set<string>();
	const jobs = queue.jobs.map((job): RetryJob => {
		if (job.status !== "dead" || (key !== undefined && !matchesKey(job, key))) return job;
		count += 1;
		rules.add(job.rule.id);
		return {
			key: job.key,
			rule: job.rule,
			cwd: job.cwd,
			...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
			createdAt: job.createdAt,
			updatedAt: iso,
			nextRunAt: iso,
			attempts: 0,
			lastError: job.lastError,
			status: "pending",
		};
	});
	return { queue: { version: RETRY_QUEUE_VERSION, jobs }, count, rules: [...rules] };
}

/** Give manually re-queued rules their automatic revival budget back. */
export function resetRevivalCountsForRules(
	dir: string,
	rules: readonly string[],
	io: RetryQueueIO = defaultRetryQueueIO,
): void {
	if (rules.length === 0 || io.loadRevivals === undefined || io.saveRevivals === undefined) return;
	try {
		const counts = { ...(io.loadRevivals(dir) ?? {}) };
		let changed = false;
		for (const rule of rules) {
			if (!(rule in counts)) continue;
			delete counts[rule];
			changed = true;
		}
		if (changed) io.saveRevivals?.(dir, counts);
	} catch (error) {
		// Budget bookkeeping is best effort; the queue entry was already requeued,
		// but a failed reset must stay visible to the operator.
		console.warn(`[rsi] failed to reset retry revival counts: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export interface AutoReviveOptions {
	/** Lifetime cap on automatic revivals of one entry. */
	maxRevives?: number;
	/** Minimum gap between two automatic revivals. */
	cooldownMs?: number;
}

export const DEFAULT_AUTO_REVIVE_OPTIONS: Required<AutoReviveOptions> = {
	maxRevives: 3,
	cooldownMs: 30 * 60 * 1000,
};

/**
 * Re-queue exhausted entries whose fault class was fixed in code.
 *
 * The first version of this helper revived an entry exactly once and only for
 * the eval-overflow fault. An install can hit a *different* healed fault after
 * spending that one chance (e.g. the 30min `total timeout` round that the
 * budget planner now avoids), leaving the loop stalled with no human action.
 * Revivals are therefore counted and rate-limited instead of one-shot: the
 * counter is persisted (older files only have `autoRevivedAt`, which counts as
 * one), the cap prevents a revive/reject cycle, and the cooldown prevents a
 * burst of 30min rounds on a still-sick install. Genuine data faults are never
 * eligible — the caller decides that with `isHealedFault`.
 */
export function autoReviveHealedDeadJobs(
	queue: RetryQueue,
	isHealedFault: (job: RetryJob) => boolean,
	now: Date = new Date(),
	reviveOptions: AutoReviveOptions = {},
	/**
	 * Revivals already spent by this rule across cleared entries. Keeping the
	 * counter on the entry alone lets `clearRetryJob` reset the budget, so a
	 * heal/re-fail alternation could revive forever.
	 */
	lifetimeUsed?: (job: RetryJob) => number,
): { queue: RetryQueue; count: number } {
	const maxRevives = Math.max(1, reviveOptions.maxRevives ?? DEFAULT_AUTO_REVIVE_OPTIONS.maxRevives);
	const cooldownMs = Math.max(0, reviveOptions.cooldownMs ?? DEFAULT_AUTO_REVIVE_OPTIONS.cooldownMs);
	const iso = now.toISOString();
	let count = 0;
	const jobs = queue.jobs.map((job): RetryJob => {
		if (job.status !== "dead" || !isHealedFault(job)) return job;
		const used = Math.max(
			job.autoReviveCount ?? (job.autoRevivedAt === undefined ? 0 : 1),
			Math.max(0, lifetimeUsed?.(job) ?? 0),
		);
		if (used >= maxRevives) return job;
		// A future `autoRevivedAt` (clock moved backwards, or a file written by
		// a machine whose clock was ahead) must not suppress every future drain:
		// treat a negative elapsed time as "cooldown already over".
		if (job.autoRevivedAt !== undefined) {
			const elapsed = now.getTime() - Date.parse(job.autoRevivedAt);
			if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < cooldownMs) return job;
		}
		count += 1;
		return {
			key: job.key,
			rule: job.rule,
			cwd: job.cwd,
			...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
			createdAt: job.createdAt,
			updatedAt: iso,
			nextRunAt: iso,
			attempts: 0,
			lastError: job.lastError,
			status: "pending",
			autoRevivedAt: iso,
			autoReviveCount: used + 1,
		};
	});
	return { queue: { version: RETRY_QUEUE_VERSION, jobs }, count };
}

export function dueRetryJobs(
	queue: RetryQueue,
	now: Date = new Date(),
	limit: number = DEFAULT_RETRY_QUEUE_OPTIONS.maxPerDrain,
): RetryJob[] {
	const nowMs = now.getTime();
	return queue.jobs
		.filter((job) => job.status === "pending" && Date.parse(job.nextRunAt) <= nowMs)
		.sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))
		.slice(0, Math.max(0, limit));
}

export interface RetryQueueSummaryOptions {
	/** Fault classes the current build can revive automatically. */
	isHealable?: (job: RetryJob) => boolean;
	maxRevives?: number;
	cooldownMs?: number;
	/** Lifetime revivals per rule, so clearing an entry cannot reset its budget. */
	lifetimeCounts?: Record<string, number>;
}

export function retryQueueSummary(
	queue: RetryQueue,
	now: Date = new Date(),
	options: RetryQueueSummaryOptions = {},
): RetryQueueSummary {
	const nowMs = now.getTime();
	const maxRevives = Math.max(1, options.maxRevives ?? DEFAULT_AUTO_REVIVE_OPTIONS.maxRevives);
	const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_AUTO_REVIVE_OPTIONS.cooldownMs);
	let pending = 0;
	let due = 0;
	let running = 0;
	let dead = 0;
	const deadKeys: string[] = [];
	const deadRuleIds = new Set<string>();
	const deadDetails: RetryDeadDetail[] = [];
	let nextMs = Number.POSITIVE_INFINITY;
	for (const job of queue.jobs) {
		const at = Date.parse(job.nextRunAt);
		if (job.status === "pending") {
			pending += 1;
			if (at <= nowMs) due += 1;
			else nextMs = Math.min(nextMs, at);
		} else if (job.status === "running") running += 1;
		else if (job.status === "dead") {
			dead += 1;
			deadKeys.push(job.key);
			deadRuleIds.add(job.rule.id);
			const used = Math.max(
				job.autoReviveCount ?? (job.autoRevivedAt === undefined ? 0 : 1),
				Math.max(0, options.lifetimeCounts?.[job.rule.id] ?? 0),
			);
			const healed = options.isHealable?.(job) === true;
			const hasBudget = used < maxRevives;
			const elapsed = job.autoRevivedAt === undefined
				? Number.POSITIVE_INFINITY
				: nowMs - Date.parse(job.autoRevivedAt);
			deadDetails.push({
				key: job.key,
				rule: job.rule.id,
				lastError: job.lastError,
				autoReviveCount: used,
				maxRevives,
				remainingRevivals: Math.max(0, maxRevives - used),
				healable: healed && hasBudget,
				cooldownActive: healed && hasBudget && Number.isFinite(elapsed) && elapsed >= 0 && elapsed < cooldownMs,
				...(job.autoRevivedAt === undefined ? {} : { autoRevivedAt: job.autoRevivedAt }),
			});
		}
	}
	return {
		total: queue.jobs.length,
		pending,
		due,
		running,
		dead,
		...(deadKeys.length === 0 ? {} : { deadKeys }),
		...(deadRuleIds.size === 0 ? {} : { deadRuleIds: [...deadRuleIds] }),
		...(deadDetails.length === 0 ? {} : { deadDetails }),
		...(Number.isFinite(nextMs) ? { nextRunAt: new Date(nextMs).toISOString() } : {}),
	};
}

/* ------------------------------------------------------------------ disk -- */

export function loadRetryQueue(
	dir: string,
	now: Date = new Date(),
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): RetryQueue {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(dir, RETRY_QUEUE_FILE), "utf8"));
		return sanitizeRetryQueue(parsed, now, options);
	} catch {
		return emptyRetryQueue();
	}
}

/** An empty queue leaves no file: a healthy install has no retry artifacts. */
export function saveRetryQueue(dir: string, queue: RetryQueue): void {
	const path = join(dir, RETRY_QUEUE_FILE);
	if (queue.jobs.length === 0) {
		try {
			if (existsSync(path)) rmSync(path);
		} catch {
			/* best effort */
		}
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(queue, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		throw error;
	}
}

export interface RetryQueueIO {
	load: (dir: string) => RetryQueue;
	save: (dir: string, queue: RetryQueue) => void;
	now: () => Date;
	/** Lifetime automatic revivals per rule; optional for in-memory test IO. */
	loadRevivals?: (dir: string) => Record<string, number>;
	saveRevivals?: (dir: string, counts: Record<string, number>) => void;
	/** Cross-process guard around read → mutate → write. */
	lock?: (dir: string) => (() => void) | undefined;
}

/** Per-rule lifetime revival counters. A broken file reads as "none used". */
export function loadRevivalCounts(dir: string): Record<string, number> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(dir, RETRY_REVIVALS_FILE), "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const counts: Record<string, number> = {};
		for (const [rule, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof value === "number" && Number.isFinite(value) && value > 0) {
				counts[rule] = Math.floor(value);
			}
		}
		return counts;
	} catch {
		return {};
	}
}

/** An all-zero counter map leaves no file, like an empty queue. */
export function saveRevivalCounts(dir: string, counts: Record<string, number>): void {
	const path = join(dir, RETRY_REVIVALS_FILE);
	const entries = Object.entries(counts).filter(([, value]) => Number.isFinite(value) && value > 0);
	if (entries.length === 0) {
		try {
			if (existsSync(path)) rmSync(path);
		} catch {
			/* best effort */
		}
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* ignore */
		}
		throw error;
	}
}

const QUEUE_LOCK_STALE_MS = 10_000;
// Short on purpose: `mutateRetryQueue` runs several times per drain and the
// wait is synchronous, so a long timeout would freeze the whole event loop. A
// lock is held for a few milliseconds; past 100ms, failing open is safer.
const QUEUE_LOCK_WAIT_MS = 100;

/**
 * Best-effort cross-process lock via `O_EXCL`. A lock older than 10s is treated
 * as abandoned (a crashed process cannot release it). Fails open after a bounded
 * wait: a stuck lock must never freeze auto-learn. In-memory test IO omits it.
 */
export function acquireRetryQueueLock(
	dir: string,
	waitMs: number = QUEUE_LOCK_WAIT_MS,
): (() => void) | undefined {
	const path = join(dir, RETRY_QUEUE_LOCK_FILE);
	const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return undefined;
	}
	const deadline = Date.now() + Math.max(0, waitMs);
	const pause = (): void => {
		try {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		} catch {
			/* SharedArrayBuffer unavailable: the loop below still bounds the wait. */
		}
	};
	while (Date.now() < deadline) {
		try {
			const fd = openSync(path, "wx", 0o600);
			try {
				writeSync(fd, token);
			} catch (error) {
				try {
					closeSync(fd);
				} catch {
					/* ignore */
				}
				try {
					unlinkSync(path);
				} catch {
					/* ignore */
				}
				return undefined;
			}
			closeSync(fd);
			return () => {
				try {
					// Only the owner may delete. A holder declared stale must not
					// remove the lock of the process that has since acquired it.
					if (readFileSync(path, "utf8") === token) unlinkSync(path);
				} catch {
					/* Already released. */
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
			try {
				if (Date.now() - statSync(path).mtimeMs > QUEUE_LOCK_STALE_MS) {
					// Rename is atomic: exactly one contender wins the right to
					// discard an abandoned lock, and nobody deletes a fresh one.
					const stale = `${path}.stale.${process.pid}.${Date.now()}`;
					renameSync(path, stale);
					try {
						rmSync(stale, { force: true });
					} catch {
						/* ignore */
					}
					continue;
				}
			} catch {
				// Released between EEXIST and stat: retry immediately.
				continue;
			}
			pause();
		}
	}
	return undefined;
}

/** Another process holds the queue lock; the caller should retry later. */
export class RetryQueueLockedError extends Error {
	constructor(dir: string) {
		super(`retry queue is locked by another process: ${dir}`);
		this.name = "RetryQueueLockedError";
	}
}

export const defaultRetryQueueIO: RetryQueueIO = {
	load: loadRetryQueue,
	save: saveRetryQueue,
	now: () => new Date(),
	loadRevivals: loadRevivalCounts,
	saveRevivals: saveRevivalCounts,
	lock: (dir) => acquireRetryQueueLock(dir),
};

/**
 * Read → mutate → write in one synchronous step. Every mutation re-reads the
 * file, so a long-running drain can never overwrite a failure enqueued by a
 * concurrent lifecycle hook.
 */
export function mutateRetryQueue(
	dir: string,
	mutate: (queue: RetryQueue) => RetryQueue,
	io: RetryQueueIO = defaultRetryQueueIO,
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): RetryQueue {
	// Two processes can otherwise read the same snapshot and both write, losing
	// one mutation (a failure enqueued while a drain clears the queue). Writers
	// fail closed: losing an update is worse than retrying on the next drain.
	// In-memory test IO has no lock and is single-threaded.
	const release = io.lock?.(dir);
	if (io.lock !== undefined && release === undefined) throw new RetryQueueLockedError(dir);
	try {
		const current = sanitizeRetryQueue(io.load(dir), io.now(), options);
		const next = mutate(current);
		io.save(dir, next);
		return next;
	} finally {
		release?.();
	}
}

export interface RetryDrainDeps {
	io?: RetryQueueIO;
	options?: Partial<RetryQueueOptions>;
	/** Execute one retry. Throwing (or rejecting) marks the job as failed. */
	run: (job: RetryJob) => Promise<void>;
	/** A precondition is not met: postpone without consuming an attempt. */
	shouldDefer?: (job: RetryJob) => Promise<boolean> | boolean;
	/**
	 * A failure that replaying cannot fix (data/config). Recorded as exhausted
	 * on this failure instead of consuming one attempt per identical replay.
	 */
	isPermanentFailure?: (error: Error) => boolean;
}

const drainInFlight = new Set<string>();

/** Test hook: forget in-flight drains. */
export function resetRetryDrains(): void {
	drainInFlight.clear();
}

/**
 * Run the due entries, one at a time. Never throws: a durable queue must not be
 * able to break the session that triggered the drain.
 */
export async function drainRetryQueue(dir: string, deps: RetryDrainDeps): Promise<RetryDrainResult> {
	const io = deps.io ?? defaultRetryQueueIO;
	const options = resolveRetryQueueOptions(deps.options);
	const result: RetryDrainResult = { claimed: 0, succeeded: 0, failed: 0, deferred: 0, skipped: false, errors: [] };
	if (drainInFlight.has(dir)) return { ...result, skipped: true };
	drainInFlight.add(dir);
	try {
		// Persist the recovery of stale leases before selecting work.
		const snapshot = mutateRetryQueue(dir, (queue) => queue, io, options);
		for (const job of dueRetryJobs(snapshot, io.now(), options.maxPerDrain)) {
			let claimed = false;
			mutateRetryQueue(dir, (queue) => {
				const claim = claimRetryJob(queue, job.key, io.now(), options);
				claimed = claim.claimed;
				return claim.queue;
			}, io, options);
			if (!claimed) continue;
			result.claimed += 1;
			try {
				if (deps.shouldDefer !== undefined && (await deps.shouldDefer(job))) {
					mutateRetryQueue(dir, (queue) => deferRetryJob(queue, job.key, io.now(), options), io, options);
					result.deferred += 1;
					continue;
				}
				await deps.run(job);
				// The action completed. Clearing must not fail into the catch below
				// as if the action had failed: the entry would stay `running`, expire
				// its lease and replay the completed round 30 minutes later.
				let cleared = false;
				let clearError: unknown;
				for (let attempt = 0; attempt < 5 && !cleared; attempt += 1) {
					try {
						mutateRetryQueue(dir, (queue) => clearRetryJob(queue, job.key), io, options);
						cleared = true;
					} catch (error) {
						clearError = error;
						if (!(error instanceof RetryQueueLockedError)) break;
						await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
					}
				}
				if (!cleared) {
					result.errors.push(
						`completed retry could not be cleared: ${clearError instanceof Error ? clearError.message : String(clearError)}`.slice(0, 300),
					);
				}
				result.succeeded += 1;
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				const message = failure.message;
				const permanent = deps.isPermanentFailure?.(failure) === true;
				result.failed += 1;
				result.errors.push(message.slice(0, 300));
				mutateRetryQueue(dir, (queue) => upsertRetryFailure(queue, {
					rule: job.rule,
					cwd: job.cwd,
					...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
					lastError: message,
					...(permanent ? { permanent: true } : {}),
				}, io.now(), options), io, options);
			}
		}
	} catch (error) {
		result.errors.push((error instanceof Error ? error.message : String(error)).slice(0, 300));
	} finally {
		drainInFlight.delete(dir);
	}
	return result;
}
