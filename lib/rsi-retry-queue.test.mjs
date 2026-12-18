import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const q = await jiti.import("@/lib/rsi-retry-queue.ts");
const {
	DEFAULT_RETRY_QUEUE_OPTIONS,
	RETRY_QUEUE_FILE,
	RETRY_REVIVALS_FILE,
	RetryQueueLockedError,
	acquireRetryQueueLock,
	loadRevivalCounts,
	saveRevivalCounts,
	autoReviveHealedDeadJobs,
	claimRetryJob,
	clearRetryJob,
	deferRetryJob,
	drainRetryQueue,
	dueRetryJobs,
	emptyRetryQueue,
	loadRetryQueue,
	mutateRetryQueue,
	rescheduleDeadRetryJobs,
	resetRetryDrains,
	resetRevivalCountsForRules,
	retryKeyFor,
	retryDelayMs,
	retryQueueSummary,
	sanitizeRetryQueue,
	saveRetryQueue,
	upsertRetryFailure,
} = q;

const START = Date.parse("2026-11-08T00:00:00Z");
const rule = { id: "consolidate-on-task", enabled: true, on: "task_complete", action: "consolidate", cooldownMin: 60 };
const options = { ...DEFAULT_RETRY_QUEUE_OPTIONS, baseDelayMs: 1000, maxDelayMs: 8000, leaseMs: 60_000, maxAttempts: 3, maxPerDrain: 3 };
const at = (ms) => new Date(START + ms);

/** In-memory IO standing in for a fresh process reading the same queue file. */
function memoryIo(initial = emptyRetryQueue()) {
	let time = START;
	let queue = initial;
	return {
		io: {
			load: () => queue,
			save: (_dir, next) => { queue = next; },
			now: () => new Date(time),
		},
		advance: (ms) => { time += ms; },
		get: () => queue,
	};
}

const failure = (over = {}) => ({
	rule,
	cwd: "/proj",
	sessionId: "sess-1",
	lastError: "model 500",
	...over,
});

test("backoff is exponential and capped", () => {
	assert.equal(retryDelayMs(1, options), 1000);
	assert.equal(retryDelayMs(2, options), 2000);
	assert.equal(retryDelayMs(3, options), 4000);
	assert.equal(retryDelayMs(20, options), 8000);
});

test("one rule occupies one slot; attempts grow and the entry eventually dies", () => {
	let queue = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options);
	queue = upsertRetryFailure(queue, failure({ lastError: "still failing" }), at(1000), options);
	assert.equal(queue.jobs.length, 1, "a burst of failures must not queue a storm");
	assert.equal(queue.jobs[0].attempts, 2);
	assert.equal(queue.jobs[0].lastError, "still failing");
	assert.equal(queue.jobs[0].status, "pending");
	assert.equal(queue.jobs[0].createdAt, at(0).toISOString());
	assert.equal(queue.jobs[0].nextRunAt, at(1000 + 2000).toISOString(), "second failure waits 2x the base delay");

	queue = upsertRetryFailure(queue, failure(), at(5000), options);
	assert.equal(queue.jobs[0].status, "dead", "bounded attempts prevent infinite unattended retries");
	assert.equal(queue.jobs[0].attempts, 3);
	const afterDead = upsertRetryFailure(queue, failure({ lastError: "still dead" }), at(6000), options);
	assert.equal(afterDead.jobs[0].status, "dead");
	assert.equal(afterDead.jobs[0].attempts, 3, "a dead entry keeps its spent budget instead of counting past maxAttempts");
	assert.equal(afterDead.jobs[0].lastError, "still dead");
	assert.equal(retryQueueSummary(queue, at(5000)).dead, 1);
	// Keys are scoped per project (`rule@hash`); the rule-level view is
	// `deadRuleIds`, which is what a status report matches a rule id against.
	assert.deepEqual(retryQueueSummary(queue, at(5000)).deadRuleIds, [rule.id], "the status can name the exhausted rule");
	assert.deepEqual(retryQueueSummary(queue, at(5000)).deadKeys, [queue.jobs[0].key], "the entry key stays addressable");

	const revived = rescheduleDeadRetryJobs(queue, at(6000));
	assert.equal(revived.count, 1);
	assert.equal(revived.queue.jobs[0].status, "pending");
	assert.equal(revived.queue.jobs[0].attempts, 0);
	assert.equal(revived.queue.jobs[0].nextRunAt, at(6000).toISOString());
	assert.equal(clearRetryJob(revived.queue, queue.jobs[0].key).jobs.length, 0, "the owner clears its own entry");
});

test("claim/defer/due/summary honour backoff and never burn an attempt on defer", () => {
	const queue = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options);
	assert.equal(dueRetryJobs(queue, at(999), 3).length, 0);
	assert.equal(dueRetryJobs(queue, at(1000), 3).length, 1);
	assert.equal(retryQueueSummary(queue, at(999)).due, 0);
	assert.equal(retryQueueSummary(queue, at(999)).nextRunAt, at(1000).toISOString());

	const key = queue.jobs[0].key;
	const claimed = claimRetryJob(queue, key, at(1000), options);
	assert.equal(claimed.claimed, true);
	assert.equal(claimed.queue.jobs[0].status, "running");
	assert.equal(claimed.queue.jobs[0].leaseUntil, at(1000 + 60_000).toISOString());
	assert.equal(claimRetryJob(claimed.queue, key, at(1000), options).claimed, false, "a claimed job cannot be run twice");

	const deferred = deferRetryJob(claimed.queue, key, at(2000), options);
	assert.equal(deferred.jobs[0].status, "pending");
	assert.equal(deferred.jobs[0].attempts, 1);
	assert.equal(deferred.jobs[0].leaseUntil, undefined);
	assert.equal(deferred.jobs[0].nextRunAt, at(3000).toISOString());
});

test("sanitize drops malformed jobs and recovers a crash-left stale lease", () => {
	const good = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options).jobs[0];
	const expired = { ...good, status: "running", leaseUntil: at(1000).toISOString() };
	const alive = { ...good, key: "other", rule: { ...rule, id: "other" }, status: "running", leaseUntil: at(200_000).toISOString() };
	const parsed = sanitizeRetryQueue({
		version: 1,
		jobs: [expired, alive, null, { key: "bad" }, { ...good, rule: { id: "x", action: "bogus" } }],
	}, at(100_000), options);
	assert.equal(parsed.jobs.length, 2);
	const recovered = parsed.jobs.find((job) => job.rule.id === rule.id);
	assert.equal(recovered.status, "pending", "a crash mid-retry must not strand the job");
	assert.equal(recovered.leaseUntil, undefined);
	assert.equal(recovered.nextRunAt, at(100_000).toISOString());
	assert.equal(parsed.jobs.find((job) => job.rule.id === "other").status, "running", "a live lease belongs to another process");
	assert.deepEqual(sanitizeRetryQueue({ version: 9, jobs: [] }, at(0), options), emptyRetryQueue());
});

test("queue survives a restart: atomic file write, empty queue leaves no file", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-retry-io-"));
	try {
		const queue = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options);
		saveRetryQueue(dir, queue);
		const raw = JSON.parse(await readFile(join(dir, RETRY_QUEUE_FILE), "utf8"));
		assert.equal(raw.jobs[0].lastError, "model 500");
		// Fresh read = new process. The rule snapshot must be intact.
		const reloaded = loadRetryQueue(dir, at(1000), options);
		assert.equal(reloaded.jobs[0].rule.cooldownMin, 60);
		assert.equal(reloaded.jobs[0].attempts, 1);
		mutateRetryQueue(dir, (current) => clearRetryJob(current, rule.id), {
			load: (d) => loadRetryQueue(d, at(1000), options),
			save: (d, next) => saveRetryQueue(d, next),
			now: () => at(1000),
		}, options);
		await assert.rejects(stat(join(dir, RETRY_QUEUE_FILE)));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("drain: success clears, failure re-arms with backoff, defer waits for preconditions", async () => {
	resetRetryDrains();
	const mem = memoryIo(upsertRetryFailure(emptyRetryQueue(), failure(), at(-1000), options));
	let calls = 0;
	// First drain fails, second one (after backoff) succeeds.
	const first = await drainRetryQueue("/d", {
		io: mem.io, options,
		run: async () => { calls += 1; throw new Error("judge 500"); },
	});
	assert.equal(first.claimed, 1);
	assert.equal(first.failed, 1);
	assert.deepEqual(first.errors, ["judge 500"]);
	assert.equal(mem.get().jobs[0].attempts, 2);
	assert.equal(mem.get().jobs[0].status, "pending");
	assert.equal(mem.get().jobs[0].lastError, "judge 500");

	let deferred = false;
	mem.advance(4000);
	const waiting = await drainRetryQueue("/d", {
		io: mem.io, options,
		shouldDefer: () => { deferred = true; return true; },
		run: async () => { calls += 1; },
	});
	assert.equal(deferred, true);
	assert.equal(waiting.deferred, 1);
	assert.equal(mem.get().jobs[0].attempts, 2, "a deferred round is not a failed attempt");
	assert.equal(calls, 1);

	mem.advance(1000);
	const done = await drainRetryQueue("/d", { io: mem.io, options, run: async () => { calls += 1; } });
	assert.equal(done.succeeded, 1);
	assert.equal(mem.get().jobs.length, 0, "a healthy replay clears the backlog");
	assert.equal(calls, 2);
});

test("drain: concurrent callers skip, crashed running leases are replayed", async () => {
	resetRetryDrains();
	const mem = memoryIo(upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options));
	mem.advance(1000);
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const running = drainRetryQueue("/d", { io: mem.io, options, run: () => gate });
	const second = await drainRetryQueue("/d", { io: mem.io, options, run: async () => {} });
	assert.equal(second.skipped, true);
	release();
	await running;
	// A previous process died while holding the claim: its lease is stale on
	// the next start, so the job must be recovered instead of stranded.
	const pending = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options);
	mem.io.save("/d", {
		...pending,
		jobs: pending.jobs.map((job) => ({ ...job, status: "running", leaseUntil: at(0).toISOString() })),
	});
	const recovered = await drainRetryQueue("/d", { io: mem.io, options, run: async () => {} });
	assert.equal(recovered.succeeded, 1);
	assert.equal(mem.get().jobs.length, 0);
});

const EVAL_OVERFLOW = "error: eval set load failed: solidified.jsonl:21: eval task count exceeds maximum 20";
const healedFault = (job) => /eval task count exceeds maximum/i.test(job.lastError);

test("summary exposes remaining revivals and cooldown per dead entry", () => {
	const dead = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: EVAL_OVERFLOW, permanent: true }), at(0), options);
	const summary = retryQueueSummary(dead, at(1000), {
		isHealable: healedFault,
		maxRevives: 3,
		cooldownMs: 1_800_000,
		lifetimeCounts: { [rule.id]: 2 },
	});
	assert.equal(summary.dead, 1);
	const detail = summary.deadDetails?.[0];
	assert.ok(detail, "dead entries carry their revival state");
	assert.equal(detail.rule, rule.id);
	assert.equal(detail.autoReviveCount, 2, "the lifetime counter wins over the fresh entry");
	assert.equal(detail.remainingRevivals, 1);
	assert.equal(detail.healable, true);
	assert.equal(detail.cooldownActive, false);

	const spent = retryQueueSummary(dead, at(1000), {
		isHealable: healedFault,
		maxRevives: 3,
		lifetimeCounts: { [rule.id]: 3 },
	});
	assert.equal(spent.deadDetails?.[0]?.remainingRevivals, 0);
	assert.equal(spent.deadDetails?.[0]?.healable, false, "a spent budget is not healable");

	const nonHealable = retryQueueSummary(dead, at(1000), { isHealable: () => false, maxRevives: 3 });
	assert.equal(nonHealable.deadDetails?.[0]?.healable, false);
});

test("a writer fails closed when another process holds the lock", () => {
	const io = {
		load: () => emptyRetryQueue(),
		save: () => {},
		now: () => at(0),
		lock: () => undefined,
	};
	assert.throws(
		() => mutateRetryQueue("/locked", (queue) => queue, io, options),
		(error) => error instanceof RetryQueueLockedError,
		"losing an update is worse than retrying on the next drain",
	);
});

test("the queue lock is exclusive, stale-safe and released", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-queue-lock-"));
	try {
		const release = acquireRetryQueueLock(dir, 100);
		assert.equal(typeof release, "function");
		assert.equal(acquireRetryQueueLock(dir, 20), undefined, "a second holder times out");
		release?.();
		const again = acquireRetryQueueLock(dir, 100);
		assert.equal(typeof again, "function", "the lock is reusable after release");
		again?.();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("revival counters round-trip and a broken file reads as none used", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-revivals-"));
	try {
		saveRevivalCounts(dir, { "improve-on-session": 2 });
		assert.deepEqual(loadRevivalCounts(dir), { "improve-on-session": 2 });
		saveRevivalCounts(dir, {});
		assert.deepEqual(loadRevivalCounts(dir), {}, "an all-zero map removes the file");
		await writeFile(join(dir, RETRY_REVIVALS_FILE), "{broken", "utf8");
		assert.deepEqual(loadRevivalCounts(dir), {});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a backwards clock does not permanently suppress a healed revival", () => {
	const dead = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: EVAL_OVERFLOW, permanent: true }), at(0), options);
	// A machine whose clock was ahead wrote this timestamp. The old negative
	// elapsed value was always "inside cooldown", so this entry never revived.
	const withFutureStamp = {
		...dead,
		jobs: dead.jobs.map((job) => ({
			...job,
			autoRevivedAt: at(3_600_000).toISOString(),
			autoReviveCount: 1,
		})),
	};
	const revived = autoReviveHealedDeadJobs(withFutureStamp, healedFault, at(1_000));
	assert.equal(revived.count, 1, "a future revive timestamp means the cooldown is already over");
	assert.equal(revived.queue.jobs[0].status, "pending");
	assert.equal(revived.queue.jobs[0].autoReviveCount, 2);
});

test("a dead eval-overflow entry is revived at most 3 times, with a cooldown", () => {
	const dead = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: EVAL_OVERFLOW, permanent: true }), at(0), options);
	assert.equal(dead.jobs[0].status, "dead");
	const first = autoReviveHealedDeadJobs(dead, healedFault, at(1000));
	assert.equal(first.count, 1);
	assert.equal(first.queue.jobs[0].status, "pending");
	assert.equal(first.queue.jobs[0].attempts, 0);
	assert.equal(first.queue.jobs[0].nextRunAt, at(1000).toISOString());
	assert.ok(first.queue.jobs[0].autoRevivedAt);
	assert.equal(first.queue.jobs[0].autoReviveCount, 1);

	// A restart must not lose the counter, and a second drain inside the
	// cooldown must not immediately burn another (30min) revive.
	const reloaded = sanitizeRetryQueue(JSON.parse(JSON.stringify(first.queue)), at(2000), options);
	assert.equal(reloaded.jobs[0].autoReviveCount, 1);
	assert.equal(autoReviveHealedDeadJobs(reloaded, () => true, at(2000)).count, 0);

	const cooldown = 31 * 60 * 1000;
	const markDead = (q) => ({ version: q.version, jobs: q.jobs.map((job) => ({ ...job, status: "dead" })) });
	const second = autoReviveHealedDeadJobs(markDead(reloaded), () => true, at(1000 + cooldown));
	assert.equal(second.count, 1);
	assert.equal(second.queue.jobs[0].autoReviveCount, 2);
	const third = autoReviveHealedDeadJobs(markDead(second.queue), () => true, at(1000 + 2 * cooldown));
	assert.equal(third.count, 1);
	assert.equal(third.queue.jobs[0].autoReviveCount, 3);
	assert.equal(
		autoReviveHealedDeadJobs(markDead(third.queue), () => true, at(1000 + 3 * cooldown)).count,
		0,
		"the lifetime cap prevents an endless revive/reject cycle",
	);

	// A real data fault is still never auto-revived, even inside a stale entry.
	const diedAgain = upsertRetryFailure(reloaded, failure({ lastError: "invalid JSON", permanent: true }), at(3000), options);
	assert.equal(diedAgain.jobs[0].status, "dead");
	assert.equal(diedAgain.jobs[0].autoReviveCount, 1, "the counter survives a later failure");
	assert.equal(autoReviveHealedDeadJobs(diedAgain, healedFault, at(1000 + cooldown)).count, 0);
});

test("a total-timeout dead entry is eligible for automatic revival", () => {
	const timeout = "error: total timeout after 1800000ms";
	const dead = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: timeout, permanent: true }), at(0), options);
	const revived = autoReviveHealedDeadJobs(dead, (job) => /total timeout after \d+ms/i.test(job.lastError), at(1000));
	assert.equal(revived.count, 1);
	assert.equal(revived.queue.jobs[0].status, "pending");
	assert.equal(revived.queue.jobs[0].attempts, 0);
});

test("legacy queues with only autoRevivedAt count that as one used revival", () => {
	const dead = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: EVAL_OVERFLOW, permanent: true }), at(0), options);
	const legacy = {
		version: dead.version,
		jobs: dead.jobs.map((job) => {
			const copy = { ...job, status: "dead", autoRevivedAt: at(0).toISOString() };
			delete copy.autoReviveCount;
			return copy;
		}),
	};
	const revived = autoReviveHealedDeadJobs(legacy, healedFault, at(31 * 60 * 1000));
	assert.equal(revived.count, 1);
	assert.equal(revived.queue.jobs[0].autoReviveCount, 2, "an old marker is not a free extra revive");
});

test("auto-revival ignores real data faults and entries that are not dead", () => {
	const broken = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: "broken.jsonl:1: invalid JSON", permanent: true }), at(0), options);
	const pending = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options);
	const combined = { version: broken.version, jobs: [...broken.jobs, ...pending.jobs] };
	const result = autoReviveHealedDeadJobs(combined, healedFault, at(1));
	assert.equal(result.count, 0);
});

test("one rule in two projects holds two entries; a success clears only its own", () => {
	// The key used to be the bare rule id, so project B's healthy round cleared
	// project A's failed entry and A was never retried.
	const a = upsertRetryFailure(emptyRetryQueue(), failure({ cwd: "/project-a" }), at(0), options);
	const both = upsertRetryFailure(a, failure({ cwd: "/project-b", lastError: "model 500 (b)" }), at(0), options);
	assert.equal(both.jobs.length, 2, "two projects do not share one slot");
	assert.notEqual(both.jobs[0].key, both.jobs[1].key);

	const keyA = both.jobs.find((job) => job.cwd === "/project-a").key;
	const afterA = clearRetryJob(both, keyA);
	assert.equal(afterA.jobs.length, 1);
	assert.equal(afterA.jobs[0].cwd, "/project-b", "B keeps its own backlog");

	// A bare rule id stays usable from the operator hatch and clears every project.
	assert.equal(clearRetryJob(both, rule.id).jobs.length, 0);
});

test("a queue written with bare rule-id keys migrates to scoped keys on load", () => {
	const legacy = upsertRetryFailure(emptyRetryQueue(), failure({ cwd: "/project-a" }), at(0), options);
	const bare = { ...legacy, jobs: legacy.jobs.map((job) => ({ ...job, key: rule.id })) };
	const parsed = sanitizeRetryQueue(bare, at(1000), options);
	assert.equal(parsed.jobs.length, 1);
	assert.equal(parsed.jobs[0].key, retryKeyFor(rule.id, "/project-a"), "the slot is re-keyed by project");
	assert.equal(parsed.jobs[0].attempts, 1, "the attempt count survives the migration");
});

test("a manual retry clears the automatic revival history and budget of its rule", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-retry-reset-"));
	try {
		saveRevivalCounts(dir, { [rule.id]: 3, "other-rule": 1 });
		const dead = upsertRetryFailure(emptyRetryQueue(), failure({ lastError: "total timeout after 1000ms", permanent: true }), at(0), options);
		assert.equal(dead.jobs[0].status, "dead");
		const spent = {
			...dead,
			jobs: dead.jobs.map((job) => ({ ...job, autoReviveCount: 2, autoRevivedAt: at(0).toISOString() })),
		};
		const rescheduled = rescheduleDeadRetryJobs(spent, at(5000));
		assert.equal(rescheduled.count, 1);
		assert.deepEqual(rescheduled.rules, [rule.id]);
		assert.equal(rescheduled.queue.jobs[0].autoReviveCount, undefined, "a fresh decision starts with an unspent revive budget");
		assert.equal(rescheduled.queue.jobs[0].autoRevivedAt, undefined);
		resetRevivalCountsForRules(dir, rescheduled.rules);
		assert.deepEqual(loadRevivalCounts(dir), { "other-rule": 1 }, "only the retried rule's counters are reset");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a completed retry whose clear hits a locked queue is not replayed as failed", async () => {
	resetRetryDrains();
	const mem = memoryIo(upsertRetryFailure(emptyRetryQueue(), failure(), at(-1000), options));
	let locks = 0;
	mem.io.lock = () => {
		locks += 1;
		// Snapshot and claim succeed; the first clear sees another process holding
		// the lock, and the retry inside the same drain acquires it.
		return locks === 3 ? undefined : () => {};
	};
	let runs = 0;
	const result = await drainRetryQueue("/d", {
		io: mem.io, options,
		run: async () => { runs += 1; },
	});
	assert.equal(runs, 1);
	assert.equal(result.failed, 0, "the action itself succeeded");
	assert.equal(result.succeeded, 1);
	assert.deepEqual(result.errors, [], "a transient lock is absorbed by the clear retry");
	assert.ok(locks >= 4, "the clear retried after the lock conflict");
	assert.equal(mem.get().jobs.length, 0, "the completed entry is gone, so it cannot replay later");
});
