import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const q = await jiti.import("@/lib/rsi-retry-queue.ts");
const {
	DEFAULT_RETRY_QUEUE_OPTIONS,
	RETRY_QUEUE_FILE,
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
	assert.equal(retryQueueSummary(queue, at(5000)).dead, 1);

	const revived = rescheduleDeadRetryJobs(queue, at(6000));
	assert.equal(revived.count, 1);
	assert.equal(revived.queue.jobs[0].status, "pending");
	assert.equal(revived.queue.jobs[0].attempts, 0);
	assert.equal(revived.queue.jobs[0].nextRunAt, at(6000).toISOString());
	assert.equal(clearRetryJob(revived.queue, rule.id).jobs.length, 0);
});

test("claim/defer/due/summary honour backoff and never burn an attempt on defer", () => {
	const queue = upsertRetryFailure(emptyRetryQueue(), failure(), at(0), options);
	assert.equal(dueRetryJobs(queue, at(999), 3).length, 0);
	assert.equal(dueRetryJobs(queue, at(1000), 3).length, 1);
	assert.equal(retryQueueSummary(queue, at(999)).due, 0);
	assert.equal(retryQueueSummary(queue, at(999)).nextRunAt, at(1000).toISOString());

	const claimed = claimRetryJob(queue, rule.id, at(1000), options);
	assert.equal(claimed.claimed, true);
	assert.equal(claimed.queue.jobs[0].status, "running");
	assert.equal(claimed.queue.jobs[0].leaseUntil, at(1000 + 60_000).toISOString());
	assert.equal(claimRetryJob(claimed.queue, rule.id, at(1000), options).claimed, false, "a claimed job cannot be run twice");

	const deferred = deferRetryJob(claimed.queue, rule.id, at(2000), options);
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
	const recovered = parsed.jobs.find((job) => job.key === rule.id);
	assert.equal(recovered.status, "pending", "a crash mid-retry must not strand the job");
	assert.equal(recovered.leaseUntil, undefined);
	assert.equal(recovered.nextRunAt, at(100_000).toISOString());
	assert.equal(parsed.jobs.find((job) => job.key === "other").status, "running", "a live lease belongs to another process");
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
