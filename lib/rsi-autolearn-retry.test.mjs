import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const auto = await jiti.import("@/lib/rsi-autolearn.ts");
const { isAutoLearnFailure, isPermanentAutoLearnMessage, isRetryableAutoLearnFailure } = auto;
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
	assert.equal(isAutoLearnFailure({ ok: false, status: "skipped", message: "an improvement round is already running for this project" }), false);
	assert.equal(isAutoLearnFailure({ error: "judge 500" }), true);
	assert.equal(isAutoLearnFailure({ ok: false, status: "error", message: "sealed eval integrity" }), true);
	assert.equal(isAutoLearnFailure({ harnessReport: { evalLoadError: "maxTasks too small" } }), true);
	assert.equal(isAutoLearnFailure({}), true, "an unknown shape is a failure, not a silent no-op");
	assert.equal(isAutoLearnFailure(undefined), true);
});

test("a scored gate rejection wrapped as an error is not retried", () => {
	const detail = {
		ok: false,
		status: "error",
		message: "recursive harness run: 0/1 step(s) promoted (anonymous best: 1)",
		harnessReport: {
			score: 0.7,
			gateReason: "no measurable gain: below minAbsoluteGain 0.02",
			summary: { baselinePassRate: 0.7, passRate: 0.7 },
		},
	};
	assert.equal(isAutoLearnFailure(detail), false);
	assert.equal(isRetryableAutoLearnFailure(detail), false);
	// A real transport fault keeps the same wrapper shape but has no settled
	// gate verdict, so it stays retryable.
	assert.equal(isAutoLearnFailure({
		ok: false,
		status: "error",
		message: "recursive harness run: 0/1 step(s) promoted",
		harnessReport: { gateReason: "eval set load failed: bad json" },
	}), true);
	assert.equal(isRetryableAutoLearnFailure({
		ok: false,
		status: "error",
		message: "recursive harness run: 0/1 step(s) promoted",
		harnessReport: { gateReason: "replay unavailable: 120/120 calls failed to start" },
	}), true);
});

test("deterministic eval faults stop retrying, transport faults do not", () => {
	assert.equal(isRetryableAutoLearnFailure({ error: "judge 500" }), true);
	assert.equal(isRetryableAutoLearnFailure({ error: "Connection error" }), true);
	assert.equal(
		isRetryableAutoLearnFailure({ harnessReport: { evalLoadError: "solidified.jsonl:21: eval task count exceeds maximum 20" } }),
		false,
	);
	assert.equal(isRetryableAutoLearnFailure({ ok: false, status: "error", message: "sealed eval integrity check failed" }), false);
	assert.equal(isRetryableAutoLearnFailure({ ok: false, status: "rejected", message: "no measurable gain" }), false);
});

test("a permanent eval fault is exhausted on the first failure", async () => {
	const mem = memoryIo();
	let calls = 0;
	const deps = {
		io: mem.io,
		options,
		actionDeps: actionDeps({
			runImprove: async () => {
				calls += 1;
				return { ok: false, status: "error", message: "eval task count exceeds maximum 20" };
			},
		}),
		hasEvals: async () => true,
	};
	const result = await runAutoLearnRuleWithRetry(improveRule, { rules: [improveRule] }, ctx, deps);
	assert.equal(result.ran, true);
	assert.equal(calls, 1, "a deterministic fault is not replayed");
	assert.equal(mem.get().jobs[0].status, "dead");
	assert.equal(mem.get().jobs[0].attempts, options.maxAttempts, "one failure marks the whole budget");
});

test("a skipped improve round is not queued as a failure", async () => {
	const mem = memoryIo();
	let calls = 0;
	const deps = {
		io: mem.io,
		options,
		actionDeps: actionDeps({
			runImprove: async () => {
				calls += 1;
				return { ok: false, status: "skipped", message: "an improvement round is already running for this project" };
			},
		}),
		hasEvals: async () => true,
	};
	const result = await runAutoLearnRuleWithRetry(improveRule, { rules: [improveRule] }, ctx, deps);
	assert.equal(result.ran, true);
	assert.equal(calls, 1, "claim contention runs once, not five times");
	assert.equal(mem.get().jobs.length, 0, "a healthy concurrent round is not a retryable fault");
});

test("permanent classification is narrow: malformed data yes, transient I/O no", () => {
	assert.equal(isPermanentAutoLearnMessage("eval set load failed: broken.jsonl:1: invalid JSON"), true);
	assert.equal(isPermanentAutoLearnMessage("eval set load failed: probes.jsonl:1: invalid id: 检查技能目录位置"), true);
	assert.equal(isPermanentAutoLearnMessage("eval task count exceeds maximum 20"), true);
	assert.equal(isPermanentAutoLearnMessage("sealed eval integrity check failed"), true);
	assert.equal(isPermanentAutoLearnMessage("cannot read evals directory EACCES"), false);
	assert.equal(isPermanentAutoLearnMessage("judge 500"), false);
});

test("solidify's deterministic errors are permanent; a missing cwd stays retryable", () => {
	assert.equal(isPermanentAutoLearnMessage("eval id already exists: eval-1"), true);
	assert.equal(isPermanentAutoLearnMessage("session not found: sess-abc"), true);
	assert.equal(isPermanentAutoLearnMessage('session outcome is "failed"; only solidify completed sessions'), true);
	assert.equal(isPermanentAutoLearnMessage("scoring budget infeasible: one case alone needs 8 replay calls"), true);
	assert.equal(
		isPermanentAutoLearnMessage("scoring budget affords only one case out of 13: a single case cannot yield the win the gate requires"),
		true,
		"a config/budget refusal will not fix itself on retry",
	);
	assert.equal(isPermanentAutoLearnMessage("cwd is not a directory"), false,
		"a directory that was unmounted can come back");
	assert.equal(isRetryableAutoLearnFailure({ ok: false, status: "error", message: "cwd is not a directory" }), true);
});

test("drain exhausts a permanent fault in one attempt", async () => {
	// A replayed deterministic fault used to burn one attempt per replay and end
	// in the same dead entry, only later. It must reach dead immediately.
	queue.resetRetryDrains();
	const initial = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
		rule: improveRule, cwd: "/proj", lastError: "model 500",
	}, at(-1000), options);
	const mem = memoryIo(initial);
	let calls = 0;
	const deps = {
		io: mem.io,
		options,
		actionDeps: actionDeps({
			runImprove: async () => {
				calls += 1;
				return { ok: false, status: "error", message: "broken.jsonl:1: invalid JSON" };
			},
		}),
		hasEvals: async () => true,
	};
	const result = await drainAutoLearnRetries("/d", { rules: [improveRule] }, "/fallback", deps);
	assert.equal(calls, 1);
	assert.equal(result.failed, 1);
	assert.equal(mem.get().jobs[0].status, "dead");
	assert.equal(mem.get().jobs[0].attempts, options.maxAttempts);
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

test("a skillCwd failure is queued and cleared under the skill workspace, not the session folder", async () => {
	const mem = memoryIo();
	const skillCwd = "/skill-workspace";
	let saved = {};
	const failing = await runAutoLearnRuleWithRetry(consolidateRule, config, {
		...ctx,
		cwd: "/session-a",
		skillCwd,
	}, {
		io: mem.io,
		options,
		actionDeps: actionDeps({
			loadState: () => saved,
			saveState: (_dir, state) => { saved = state; },
			runRsiTask: async () => { throw new Error("judge 500"); },
		}),
	});
	assert.equal(failing.ran, true);
	assert.equal(mem.get().jobs.length, 1);
	assert.equal(mem.get().jobs[0].cwd, skillCwd, "one retry entry per skill workspace");
	assert.equal(saved[auto.autoLearnStateKey("consolidate-on-task", skillCwd)]?.lastStatus, "error");
	assert.equal(saved[auto.autoLearnStateKey("consolidate-on-task", "/session-a")], undefined, "no per-session duplicate state");
	// A healthy round from another session that writes the same skill clears it;
	// clearing by the second session folder would have left the dead entry.
	const healthy = await runAutoLearnRuleWithRetry(consolidateRule, config, {
		...ctx,
		cwd: "/session-b",
		skillCwd,
	}, { io: mem.io, options, actionDeps: actionDeps() });
	assert.equal(healthy.ran, true);
	assert.equal(mem.get().jobs.length, 0, "a healthy round in the same skill workspace clears the backlog");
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

const EVAL_OVERFLOW = "error: eval set load failed: solidified.jsonl:21: eval task count exceeds maximum 20";

function overflowDeadQueue() {
	return queue.upsertRetryFailure(queue.emptyRetryQueue(), {
		rule: improveRule, cwd: "/proj", lastError: EVAL_OVERFLOW, permanent: true,
	}, at(-1000), options);
}

test("a fixed eval-overflow fault re-queues itself once the eval set is healthy", async () => {
	// Reproduces the install self-check: an older build left improve-on-session
	// dead. After the loader fix, the next drain must resume the loop without a
	// human trimming solidified.jsonl and clicking retry_now.
	queue.resetRetryDrains();
	const mem = memoryIo(overflowDeadQueue());
	assert.equal(mem.get().jobs[0].status, "dead");
	let calls = 0;
	const result = await drainAutoLearnRetries("/d", { rules: [improveRule] }, "/fallback", {
		io: mem.io,
		options,
		actionDeps: actionDeps({ runImprove: async () => {
			calls += 1;
			return { ok: true, status: "promoted", message: "ok" };
		} }),
		hasEvals: async () => true,
		evalHealthy: async () => true,
	});
	assert.equal(result.succeeded, 1);
	assert.equal(calls, 1, "the revived round actually runs");
	assert.equal(mem.get().jobs.length, 0, "a healthy round clears the backlog");
});

test("a dead round killed by scratch cleanup is revived; a locked data file is not", async () => {
	// The live install's improve-on-session entry died on
	// `EBUSY ... rmdir C:/.../Temp/rsi-eval-XXXX`, i.e. a temp workspace the
	// replay still held open. Cleanup no longer throws, so that class is healed;
	// an `EBUSY` on a store file is a different fault (another process owns the
	// data) and must stay dead rather than replay against a half-written store.
	for (const [label, error, revived] of [
		["scratch cleanup", "EBUSY: resource busy or locked, rmdir 'C:\\Users\\me\\AppData\\Local\\Temp\\rsi-eval-J3k2a'", true],
		["store locked", "EBUSY: resource busy or locked, open 'C:\\Users\\me\\.pi\\agent\\rsi\\evals\\probes.jsonl'", false],
	]) {
		queue.resetRetryDrains();
		const mem = memoryIo(queue.upsertRetryFailure(queue.emptyRetryQueue(), {
			rule: improveRule, cwd: "/proj", lastError: error, permanent: true,
		}, at(-1000), options));
		let calls = 0;
		await drainAutoLearnRetries("/d", { rules: [improveRule] }, "/fallback", {
			io: mem.io,
			options,
			actionDeps: actionDeps({ runImprove: async () => {
				calls += 1;
				return { ok: true, status: "promoted", message: "ok" };
			} }),
			hasEvals: async () => true,
			evalHealthy: async () => true,
		});
		assert.equal(calls, revived ? 1 : 0, label);
	}
});

test("a still-broken eval set or a real data fault is never auto-revived", async () => {
	for (const [label, initial, healthy] of [
		["eval set unreadable", overflowDeadQueue(), false],
		["genuine data fault", queue.upsertRetryFailure(queue.emptyRetryQueue(), {
			rule: improveRule, cwd: "/proj", lastError: "broken.jsonl:1: invalid JSON", permanent: true,
		}, at(-1000), options), true],
	]) {
		queue.resetRetryDrains();
		const mem = memoryIo(initial);
		let calls = 0;
		const result = await drainAutoLearnRetries("/d", { rules: [improveRule] }, "/fallback", {
			io: mem.io,
			options,
			actionDeps: actionDeps({ runImprove: async () => {
				calls += 1;
				return { ok: true, status: "promoted", message: "ok" };
			} }),
			hasEvals: async () => true,
			evalHealthy: async () => healthy,
		});
		assert.equal(calls, 0, label);
		assert.equal(result.succeeded, 0, label);
		assert.equal(mem.get().jobs[0].status, "dead", label);
	}
});

test("an on-disk 22-line eval set plus a dead entry heals with no manual file edits", async () => {
	// End-to-end shape of the install self-check: 22 stored lines, a dead
	// improve rule, real queue file and the real eval health probe. The next
	// drain must re-queue, score and clear the backlog by itself.
	queue.resetRetryDrains();
	const root = await mkdtemp(join(tmpdir(), "rsi-loop-heal-"));
	try {
		await mkdir(join(root, "evals"), { recursive: true });
		const lines = Array.from({ length: 22 }, (_, i) => JSON.stringify({
			id: `t-${i}`,
			prompt: `prompt-${i}`,
			check: { type: "assert", contains: ["X"] },
			split: "train",
		})).join("\n");
		await writeFile(join(root, "evals", "solidified.jsonl"), `${lines}\n`, "utf8");
		const dead = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
			rule: improveRule, cwd: "/proj", lastError: EVAL_OVERFLOW, permanent: true,
		}, new Date(), options);
		queue.saveRetryQueue(root, dead);
		assert.equal(queue.loadRetryQueue(root).jobs[0].status, "dead");

		let calls = 0;
		const result = await drainAutoLearnRetries(root, { rules: [improveRule] }, "/proj", {
			options,
			actionDeps: actionDeps({ runImprove: async () => {
				calls += 1;
				return { ok: true, status: "promoted", message: "ok" };
			} }),
			hasEvals: async () => true,
		});
		assert.equal(result.succeeded, 1);
		assert.equal(calls, 1);
		assert.equal(queue.loadRetryQueue(root).jobs.length, 0, "no retry artifact survives a healed loop");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a total-timeout dead entry heals on the next drain without retry_now", async () => {
	// Exact failure from the install self-check after the eval-overflow fix:
	// round #8 hit `total timeout after 1800000ms`, exhausted the queue, and the
	// one-shot revival had already been spent on the earlier fault. The scoring
	// budget now prevents the timeout; the leftover dead entry must clear itself.
	queue.resetRetryDrains();
	const root = await mkdtemp(join(tmpdir(), "rsi-timeout-heal-"));
	try {
		await mkdir(join(root, "evals"), { recursive: true });
		const lines = Array.from({ length: 13 }, (_, i) => JSON.stringify({
			id: `t-${i}`,
			prompt: `prompt-${i}`,
			check: { type: "assert", contains: ["X"] },
			split: "train",
		})).join("\n");
		await writeFile(join(root, "evals", "solidified.jsonl"), `${lines}\n`, "utf8");
		const dead = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
			rule: improveRule, cwd: "/proj", lastError: "error: total timeout after 1800000ms", permanent: true,
		}, at(0), options);
		// Older builds recorded only autoRevivedAt (one revival already used).
		dead.jobs[0].autoRevivedAt = at(0).toISOString();
		queue.saveRetryQueue(root, dead);
		assert.equal(queue.loadRetryQueue(root).jobs[0].status, "dead");

		let calls = 0;
		const result = await drainAutoLearnRetries(root, { rules: [improveRule] }, "/proj", {
			options,
			actionDeps: actionDeps({ runImprove: async () => {
				calls += 1;
				return { ok: true, status: "promoted", message: "ok" };
			} }),
			hasEvals: async () => true,
		});
		assert.equal(result.succeeded, 1);
		assert.equal(calls, 1);
		assert.equal(queue.loadRetryQueue(root).jobs.length, 0, "the loop clears its own backlog");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the per-rule revival budget survives the entry being cleared", async () => {
	const mem = memoryIo();
	let revivals = {};
	mem.io.loadRevivals = () => ({ ...revivals });
	mem.io.saveRevivals = (_dir, counts) => { revivals = { ...counts }; };
	const deps = {
		io: mem.io,
		options,
		actionDeps: actionDeps(),
		hasEvals: async () => true,
		evalHealthy: async () => true,
	};
	const cfg = { rules: [improveRule] };
	for (let round = 0; round < 3; round += 1) {
		mem.io.save("/d", queue.upsertRetryFailure(mem.get(), {
			rule: improveRule,
			cwd: "/proj",
			sessionId: `sess-${round}`,
			lastError: "total timeout after 60000ms",
			permanent: true,
		}, mem.io.now(), options));
		mem.advance(2 * 60 * 60 * 1000);
		const result = await drainAutoLearnRetries("/d", cfg, "/proj", deps);
		assert.equal(result.succeeded, 1, `round ${round} revived and ran`);
	}
	assert.deepEqual(revivals, { "improve-on-session": 3 }, "the counter is per rule, not per entry");

	// A fresh dead entry has autoReviveCount 0, but the rule already spent all
	// three revivals across the entries that were cleared above.
	mem.io.save("/d", queue.upsertRetryFailure(mem.get(), {
		rule: improveRule,
		cwd: "/proj",
		sessionId: "sess-final",
		lastError: "total timeout after 60000ms",
		permanent: true,
	}, mem.io.now(), options));
	mem.advance(2 * 60 * 60 * 1000);
	const drained = await drainAutoLearnRetries("/d", cfg, "/proj", deps);
	assert.equal(drained.succeeded, 0, "the lifetime budget is spent");
	assert.equal(mem.get().jobs[0].status, "dead");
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

test("a retry replay keeps the configured skillCwd and skillsRoot", async () => {
	queue.resetRetryDrains();
	const root = await mkdtemp(join(tmpdir(), "rsi-retry-ctx-"));
	try {
		const project = join(root, "project");
		const skillCwd = join(root, "skills-workspace");
		await mkdir(project, { recursive: true });
		await writeFile(join(root, "rsi-config.json"), JSON.stringify({ skillCwd }), "utf8");
		const mem = memoryIo();
		mem.io.save(root, queue.upsertRetryFailure(mem.get(), {
			rule: improveRule,
			cwd: project,
			lastError: "judge 500",
		}, at(0), options));
		mem.advance(5000);
		let captured;
		const result = await drainAutoLearnRetries(root, { rules: [improveRule] }, project, {
			io: mem.io,
			options,
			actionDeps: actionDeps({
				runImprove: async (input) => {
					captured = input;
					return { ok: true, status: "promoted", message: "ok" };
				},
			}),
			hasEvals: async () => true,
		});
		assert.equal(result.succeeded, 1, "the due job replayed");
		assert.equal(captured?.cwd, skillCwd, "improve runs against the configured skill workspace, not the session cwd");
		assert.equal(captured?.skillsRoot, join(skillCwd, ".pi", "skills"));
		assert.equal(captured?.dir, root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
