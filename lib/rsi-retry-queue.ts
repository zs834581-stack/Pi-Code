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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RsiAutoLearnAction, RsiAutoLearnRule, RsiAutoLearnTrigger } from "./rsi-autolearn-presets";

export const RETRY_QUEUE_FILE = "auto-learn-retry-queue.json";
export const RETRY_QUEUE_VERSION = 1;

export type RetryJobStatus = "pending" | "running" | "dead";

export interface RetryJob {
	/** Rule id. One entry per rule: a burst of failures must not queue a storm. */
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

export interface RetryQueueSummary {
	total: number;
	pending: number;
	/** Pending entries whose backoff has elapsed. */
	due: number;
	running: number;
	dead: number;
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
const ACTIONS: readonly string[] = ["extract", "consolidate", "improve", "eval_solidify"];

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
	if (raw.proposalOnly === true) rule.proposalOnly = true;
	if (raw.requireEvals === true) rule.requireEvals = true;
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
		const key = typeof entry.key === "string" && entry.key.length > 0 ? entry.key.slice(0, 64) : rule.id;
		if (typeof entry.cwd !== "string") continue;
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
		});
	}
	return { version: RETRY_QUEUE_VERSION, jobs: capJobs(jobs, options.maxJobs) };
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
}

/** Create or advance one failed rule; the same rule never occupies two slots. */
export function upsertRetryFailure(
	queue: RetryQueue,
	spec: RetryFailureSpec,
	now: Date = new Date(),
	options: RetryQueueOptions = DEFAULT_RETRY_QUEUE_OPTIONS,
): RetryQueue {
	const iso = now.toISOString();
	const key = spec.rule.id;
	const existing = queue.jobs.find((job) => job.key === key);
	const attempts = (existing?.attempts ?? 0) + 1;
	const dead = attempts >= options.maxAttempts;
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
	};
	const jobs = capJobs([...queue.jobs.filter((current) => current.key !== key), job], options.maxJobs);
	return { version: RETRY_QUEUE_VERSION, jobs };
}

/** A rule is healthy again: forget its retries, including an old `dead` entry. */
export function clearRetryJob(queue: RetryQueue, key: string): RetryQueue {
	return { version: RETRY_QUEUE_VERSION, jobs: queue.jobs.filter((job) => job.key !== key) };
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
	};
	return replaceJob(queue, next);
}

/** Operator action: put dead entries (optionally one rule) back in play. */
export function rescheduleDeadRetryJobs(
	queue: RetryQueue,
	now: Date = new Date(),
	key?: string,
): { queue: RetryQueue; count: number } {
	const iso = now.toISOString();
	let count = 0;
	const jobs = queue.jobs.map((job): RetryJob => {
		if (job.status !== "dead" || (key !== undefined && job.key !== key)) return job;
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

export function retryQueueSummary(queue: RetryQueue, now: Date = new Date()): RetryQueueSummary {
	const nowMs = now.getTime();
	let pending = 0;
	let due = 0;
	let running = 0;
	let dead = 0;
	let nextMs = Number.POSITIVE_INFINITY;
	for (const job of queue.jobs) {
		const at = Date.parse(job.nextRunAt);
		if (job.status === "pending") {
			pending += 1;
			if (at <= nowMs) due += 1;
			else nextMs = Math.min(nextMs, at);
		} else if (job.status === "running") running += 1;
		else if (job.status === "dead") dead += 1;
	}
	return {
		total: queue.jobs.length,
		pending,
		due,
		running,
		dead,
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
}

export const defaultRetryQueueIO: RetryQueueIO = {
	load: loadRetryQueue,
	save: saveRetryQueue,
	now: () => new Date(),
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
	const current = sanitizeRetryQueue(io.load(dir), io.now(), options);
	const next = mutate(current);
	io.save(dir, next);
	return next;
}

export interface RetryDrainDeps {
	io?: RetryQueueIO;
	options?: Partial<RetryQueueOptions>;
	/** Execute one retry. Throwing (or rejecting) marks the job as failed. */
	run: (job: RetryJob) => Promise<void>;
	/** A precondition is not met: postpone without consuming an attempt. */
	shouldDefer?: (job: RetryJob) => Promise<boolean> | boolean;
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
				mutateRetryQueue(dir, (queue) => clearRetryJob(queue, job.key), io, options);
				result.succeeded += 1;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				result.failed += 1;
				result.errors.push(message.slice(0, 300));
				mutateRetryQueue(dir, (queue) => upsertRetryFailure(queue, {
					rule: job.rule,
					cwd: job.cwd,
					...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
					lastError: message,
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
