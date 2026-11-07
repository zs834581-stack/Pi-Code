import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { isAutoLearnFailure } = await jiti.import("@/lib/rsi-autolearn.ts");
const { drainAutoLearnRetries, runAutoLearnRuleWithRetry } = await jiti.import("@/lib/rsi-autolearn-retry.ts");
const queue = await jiti.import("@/lib/rsi-retry-queue.ts");

const START = Date.parse("2026-11-08T00:00:00Z");
const at = (ms) => new Date(START + ms);
const consolidateRule = { id: "consolidate-on-task", enabled: true, on: "task_complete", action: "consolidate", cooldownMin: 60 };
const improveRule = { id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: true };
const options = { ...queue.DEFAULT_RETRY_QUEUE_OPTIONS, baseDelayMs: 1000, maxDelayMs: 8000, leaseMs: 60_000, maxAttempts: 2 };

function memoryIo(initial = queue.emptyRetryQueue()) {
	let time = START;
	let value = initial;
	return {
		io: {
			load: () => value,
			save: (_dir, next) => { value = next; },
			now: () => new Date(time),
		},
		advance: (ms) => { time += ms; },
		get: () => value,
	};
}

function actionDeps(over = {}) {
	return {
		runRsiTask: async () => ({ ok: true, summary: "ok", detail: {} }),
		runImprove: async () => ({ ok: true, status: "promoted", message: "promoted" }),
		solidify: async () => ({ id: "eval-1" }),
		loadState: () => ({}),
		saveState: () => {},
		...over,
	};
}

const ctx = { dir: "/d", cwd: "/proj", sessionId: "sess-1", hasEvals: true, now: at(0) };
const config = { rules: [consolidateRule] };

test("a gate rejection is evidence, not a retryable failure", () => {
	assert.equal(isAutoLearnFailure({ ok: false, status: "rejected", message: "gate minCases" }), false);
	assert.equal(isAutoLearnFailure({ ok: false, status: "denied", message: "authority denied" }), false);
	assert.equal(isAutoLearnFailure({ evalId: "eval-1" }), false);
	assert.equal(isAutoLearnFailure({ ok: true, summary: "consolidated" }), false);
	assert.equal(isAutoLearnFailure({ error: "judge 500" }), true);
	assert.equal(isAutoLearnFailure({ ok: false, status: "error", message: "sealed eval integrity" }), true);
	assert.equal(isAutoLearnFailure({ harnessReport: { evalLoadError: "maxTasks too small" } }), true);
});

test("failed rounds are deduplicated, bounded, and cleared by a healthy round", async () => {
	const mem = memoryIo();
	let calls = 0;
	const deps = {
		io: mem.io,
		options,
		actionDeps: actionDeps({ runRsiTask: async () => { calls += 1; throw new Error("judge 500"); } }),
	};
	for (let round = 0; round < 2; round += 1) {
		const result = await runAutoLearnRuleWithRetry(consolidateRule, config, ctx, deps);
		assert.equal(result.ran, true);
	}
	assert.equal(calls, 2);
	assert.equal(mem.get().jobs.length, 1);
	assert.equal(mem.get().jobs[0].attempts, 2);
	assert.equal(mem.get().jobs[0].status, "dead", "retries stop after maxAttempts");
	assert.equal(mem.get().jobs[0].lastError.includes("judge 500"), true);
	assert.equal(mem.get().jobs[0].rule.cooldownMin, 60, "the rule snapshot survives a restart");

	const healthy = await runAutoLearnRuleWithRetry(consolidateRule, config, ctx, {
		io: mem.io, options, actionDeps: actionDeps(),
	});
	assert.equal(healthy.ran, true);
	assert.equal(mem.get().jobs.length, 0, "a later success drops the whole backlog, even a dead entry");
});

test("guardrail-blocked rounds and state I/O failures are handled without breaking the session", async () => {
	const mem = memoryIo();
	const blocked = await runAutoLearnRuleWithRetry({ ...consolidateRule, enabled: false }, config, ctx, {
		io: mem.io, options, actionDeps: actionDeps(),
	});
	assert.deepEqual(blocked, { ran: false, reason: "disabled" });
	assert.equal(mem.get().jobs.length, 0, "a disabled rule is not a failure");

	const broken = await runAutoLearnRuleWithRetry(consolidateRule, config, ctx, {
		io: mem.io,
		options,
		actionDeps: actionDeps({ saveState: () => { throw new Error("disk full"); } }),
	});
	assert.equal(broken.ran, true);
	assert.equal(String(broken.detail.error).includes("auto-learn dispatch failed"), true);
	assert.equal(mem.get().jobs.length, 1, "even a failure outside the action is durable");
});

test("drain replays the queued action through the same implementation", async () => {
	queue.resetRetryDrains();
	const initial = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
		rule: improveRule, cwd: "/proj", lastError: "model 500",
	}, at(-1000), options);
	const mem = memoryIo(initial);
	let improveCalls = 0;
	let hasEvals = false;
	const deps = {
		io: mem.io,
		options,
		actionDeps: actionDeps({ runImprove: async () => { improveCalls += 1; return { ok: true, status: "promoted", message: "ok" }; } }),
		hasEvals: async () => hasEvals,
	};

	const deferred = await drainAutoLearnRetries("/d", { rules: [improveRule] }, "/fallback", deps);
	assert.equal(deferred.deferred, 1);
	assert.equal(improveCalls, 0, "requireEvals waits for a usable eval set instead of burning an attempt");
	assert.equal(mem.get().jobs[0].attempts, 1);

	hasEvals = true;
	mem.advance(1000);
	const recovered = await drainAutoLearnRetries("/d", { rules: [improveRule] }, "/fallback", deps);
	assert.equal(recovered.succeeded, 1);
	assert.equal(improveCalls, 1);
	assert.equal(mem.get().jobs.length, 0);
});

test("drain never resurrects a rule the operator disabled", async () => {
	queue.resetRetryDrains();
	const initial = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
		rule: consolidateRule, cwd: "/proj", lastError: "spawnError",
	}, at(-1000), options);
	const mem = memoryIo(initial);
	let calls = 0;
	const result = await drainAutoLearnRetries("/d", { rules: [{ ...consolidateRule, enabled: false }] }, "", {
		io: mem.io,
		options,
		actionDeps: actionDeps({ runRsiTask: async () => { calls += 1; return { ok: true, summary: "ok", detail: {} }; } }),
		hasEvals: async () => true,
	});
	assert.equal(result.succeeded, 1);
	assert.equal(calls, 0);
	assert.equal(mem.get().jobs.length, 0);
});
