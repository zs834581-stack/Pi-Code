/**
 * Full-loop verification for the RSI/RRSI closed loop.
 *
 * This is the check that answers "is the whole loop actually automatic and
 * reachable?" rather than just "do the pieces individually work?". It walks:
 * defaults -> auto-learn rules -> multi-component improvement pipeline ->
 * evidence artifacts -> shared status -> review pre-authorization.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The improvement pipeline pulls in fork glue with extensionless imports;
// jiti resolves them exactly as the existing RSI tests do.
const jiti = createJiti(import.meta.url);
const { DEFAULT_IMPROVE_CONFIG } = await jiti.import("./pi-rsi/improve/config.ts");
const { runHarnessImprovement } = await jiti.import("./rsi-harness-improve.ts");
const { effectiveRsiSettings } = await jiti.import("./rsi-config.ts");
const { DEFAULT_AUTO_LEARN_RULES } = await jiti.import("./rsi-autolearn-presets.ts");
const { readRsiStatus, formatRsiStatus, grantNextApproval, harnessCapabilities } = await jiti.import("./rsi-status.ts");

import { resolveHarnessSettings } from "./rsi-harness-surface.ts";
import { readLedger } from "./rsi-ledger.ts";
import { authorize, readAudit } from "./rsi-authority.ts";
import { readBestScore } from "./rsi-evidence.ts";

const WIN = "CLOSED_LOOP_MARKER";

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "rsi-closed-loop-"));
	const cwd = join(root, "project");
	const rsiDir = join(root, "rsi");
	await mkdir(join(cwd, ".pi", "skills", "demo"), { recursive: true });
	await writeFile(join(cwd, ".pi", "skills", "demo", "SKILL.md"), "# Demo\n<!-- rsi:begin -->\nbase skill\n<!-- rsi:end -->\n");
	await writeFile(join(cwd, "AGENTS.md"), "# Rules\n<!-- rsi:begin -->\nbase rules\n<!-- rsi:end -->\n");
	await mkdir(join(rsiDir, "evals"), { recursive: true });
	await writeFile(join(rsiDir, "recall-prompt.md"), "base prompt\n");
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	await writeFile(join(rsiDir, "evals", "tasks.jsonl"), tasks.map((task) => `${JSON.stringify(task)}\n`).join(""));
	return { root, cwd, rsiDir };
}

function harnessConfig(overrides = {}) {
	return {
		enabled: true,
		noise: { enabled: true, controlRuns: 0, delta: 0.02 },
		cost: { enabled: true, beta0: 500, beta1: 10 },
		edits: { enabled: true, base: 4, min: 1, annealRounds: 12 },
		prune: { enabled: false },
		authority: { mode: "allow" },
		...overrides,
	};
}

function fakeDeps() {
	let calls = 0;
	return {
		calls: () => calls,
		runner: {
			async run(request) {
				calls += 1;
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes(WIN) ? "PASS" : "FAIL",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		},
		judge: { async judge() { return { pass: false, reason: "no judge" }; } },
		propose: async (input) => `${input.current.replace(/\n+$/, "")}\n${WIN}\n`,
		now: () => new Date("2026-11-07T00:00:00.000Z"),
	};
}

function runOptions(state, deps, overrides = {}) {
	return {
		cwd: state.cwd,
		rsiDir: state.rsiDir,
		config: { ...DEFAULT_IMPROVE_CONFIG },
		harness: harnessConfig(),
		deps,
		...overrides,
	};
}

async function exists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

test("loop: a fresh install defaults to all auto-learn rules and every evidence regularizer on", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-loop-defaults-"));
	try {
		const settings = effectiveRsiSettings(dir);
		const rules = settings.autoLearn.rules;
		assert.equal(rules.length, DEFAULT_AUTO_LEARN_RULES.length, "every auto-learn preset is seeded by default");
		assert.ok(rules.every((rule) => rule.enabled));
		assert.deepEqual(
			[...new Set(rules.map((rule) => rule.action))].sort(),
			["consolidate", "eval_solidify", "extract", "generate_skill", "improve"],
		);
		// Both halves of the loop must be reachable inside a live conversation,
		// not only when the session closes.
		assert.ok(
			rules.some((rule) => rule.on === "task_complete" && rule.action === "improve"),
			"improve is triggered mid-session",
		);
		assert.ok(
			rules.some((rule) => rule.on === "session_end" && rule.action === "improve"),
			"and still at session end",
		);
		const harness = resolveHarnessSettings(settings.harness);
		assert.equal(harness.enabled, true);
		assert.ok(harnessCapabilities(harness).every((cap) => cap.enabled), "all 8 capabilities on by default");
		assert.equal(harness.authority.mode, "allow");
		const status = await readRsiStatus({ dir });
		assert.equal(status.harnessRanEver, false);
		assert.equal(status.evidence.ledgerEntries, 0);
		assert.match(formatRsiStatus(status), /has NOT run yet/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("loop: one improve pass produces the full evidence chain and status sees it", async () => {
	const state = await setup();
	try {
		const result = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.equal(result.promoted, true, result.message);

		// Artifacts the agent/UI use to tell "the loop ran" from "it never fired".
		for (const file of [
			join(state.rsiDir, "ledger.jsonl"),
			join(state.rsiDir, "best.json"),
			join(state.rsiDir, "authority.jsonl"),
			join(state.rsiDir, "improvements", result.improvementId, "applied.json"),
		]) {
			assert.equal(await exists(file), true, `missing evidence artifact: ${file}`);
		}
		const ledger = await readLedger(state.rsiDir);
		assert.equal(ledger.at(-1).accepted, true);
		assert.equal((await readBestScore(state.rsiDir)).score, 1);
		assert.ok((await readAudit(state.rsiDir)).some((entry) => entry.action === "grant"));

		const status = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(status.harnessRanEver, true);
		assert.equal(status.evidence.ledgerEntries, 1);
		assert.equal(status.evidence.auditEntries, 1);
		assert.equal(status.evidence.improvementRuns, 1);
		assert.equal(status.evidence.evalTasks, 10);
		assert.equal(status.evidence.bestScore.score, 1);
		assert.equal(status.lastRun.accepted, true);
		assert.equal(status.lastRun.id, result.improvementId);
		assert.equal(status.surface.components.length, 3, "skill + project-rules + recall-prompt are writable");
		assert.ok(status.capabilities.every((cap) => cap.enabled));
		assert.ok(status.agentTools.includes("rsi_evidence_status"));
		assert.match(formatRsiStatus(status), /has run at least once/);

		// The promoted body really reached a declared Harness component.
		assert.match(await readFile(join(state.cwd, "AGENTS.md"), "utf8"), /CLOSED_LOOP_MARKER/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("loop: a preflight failure still leaves evidence instead of looking like a broken trigger", async () => {
	const state = await setup();
	try {
		const result = await runHarnessImprovement(runOptions(state, fakeDeps(), {
			harness: harnessConfig({ components: [{ id: "skill", kind: "skill", enabled: false }] }),
		}));
		assert.equal(result.promoted, false);
		assert.match(result.message, /no writable harness components/);
		const ledger = await readLedger(state.rsiDir);
		assert.equal(ledger.length, 1, "the refused round is recorded");
		assert.equal(ledger[0].accepted, false);
		const status = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(status.harnessRanEver, true);
		assert.equal(status.lastRun.accepted, false);
		assert.match(status.lastRun.reason, /no writable harness components/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("loop: review mode no longer deadlocks — one pre-authorization unblocks the next run", async () => {
	const state = await setup();
	const review = harnessConfig({ authority: { mode: "review" } });
	try {
		const blocked = await runHarnessImprovement(runOptions(state, fakeDeps(), { harness: review }));
		assert.equal(blocked.promoted, false);
		assert.match(blocked.message, /review required/);
		const before = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(before.evidence.approvals, 0);
		assert.ok(before.pendingApprovals.includes(blocked.improvementId));

		const granted = await grantNextApproval(state.rsiDir);
		assert.equal(granted.ok, true);
		const ready = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(ready.evidence.approvals, 1);

		// A fresh run gets a brand-new improvement id; the old id-bound approval
		// scheme would have denied it forever.
		const promoted = await runHarnessImprovement(runOptions(state, fakeDeps(), { harness: review }));
		assert.equal(promoted.promoted, true, promoted.message);
		assert.notEqual(promoted.improvementId, blocked.improvementId);
		const after = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(after.evidence.approvals, 0, "the token was consumed exactly once");
		assert.equal(after.lastRun.accepted, true);

		// No token left => the authority gate holds again (one approval = one
		// write). Assert on the gate directly: a third full run has no measurable
		// gain (the candidate is already applied) and would be stopped by the
		// vendored gate before ever reaching the authority decision.
		const deniedAgain = await authorize(state.rsiDir, {
			improvementId: "after-token-consumed",
			components: ["skill"],
			gateReason: "gain 10%",
			evidence: { leakageOk: true, noiseOk: true, costOk: true, editsOk: true, guardrailOk: true },
			backupReady: true,
		}, { ...resolveHarnessSettings(review), authority: { mode: "review" } });
		assert.equal(deniedAgain.allowed, false);
		assert.match(deniedAgain.reason, /review required/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("loop: a broken eval set reports the real load error instead of 'no eval tasks'", async () => {
	const state = await setup();
	try {
		// A malformed line is a genuine load error. A set that merely exceeds
		// maxTasks is trimmed for the round, not failed — see rsi-harness.test.mjs.
		await writeFile(join(state.rsiDir, "evals", "broken.jsonl"), "{not json}\n", "utf8");
		const result = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.equal(result.promoted, false);
		assert.equal(result.status, "error", "a broken eval set is a fault, not a gate rejection");
		assert.match(result.message, /eval set load failed/);
		assert.match(result.message, /invalid JSON/);
		assert.match(result.report.gateReason, /eval set load failed/);
		assert.match(result.report.evalLoadError, /invalid JSON/);
		const status = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(status.harnessRanEver, true, "a failed load still leaves a ledger entry");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("status counts solidified cases under evals/, not a root-level file", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-status-evals-"));
	try {
		const rsiDir = join(root, "rsi");
		await mkdir(join(rsiDir, "evals"), { recursive: true });
		const cases = Array.from({ length: 3 }, (_, index) => ({
			id: `solid-${index}`,
			prompt: `case ${index}`,
			check: { type: "assert", contains: ["PASS"] },
			split: "train",
		}));
		await writeFile(join(rsiDir, "evals", "solidified.jsonl"), cases.map((item) => `${JSON.stringify(item)}\n`).join(""));
		const status = await readRsiStatus({ dir: rsiDir });
		assert.equal(status.evidence.evalTasks, 3, "replay and status must read the same eval set");
		assert.equal(status.evidence.uniqueEvalTasks, 3, "no duplicates here, so unique equals stored");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("status separates stored eval lines from unique scored prompts", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-status-unique-"));
	try {
		const rsiDir = join(root, "rsi");
		await mkdir(join(rsiDir, "evals"), { recursive: true });
		const cases = [
			{ id: "a", prompt: "same question", check: { type: "assert", contains: ["PASS"] }, split: "train" },
			{ id: "b", prompt: "same question", check: { type: "assert", contains: ["PASS"] }, split: "train" },
			{ id: "c", prompt: "other question", check: { type: "assert", contains: ["PASS"] }, split: "train" },
		];
		await writeFile(join(rsiDir, "evals", "cases.jsonl"), cases.map((item) => `${JSON.stringify(item)}\n`).join(""));
		const status = await readRsiStatus({ dir: rsiDir });
		assert.equal(status.evidence.evalTasks, 3, "stored lines stay visible");
		assert.equal(status.evidence.uniqueEvalTasks, 2, "the round scores one case per prompt");
		const report = formatRsiStatus(status);
		assert.match(report, /3 stored lines, 2 unique cases after de-duplication/);
		assert.match(report, /extra stored lines are NOT a load failure/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("loop: a timed-out dead round heals, scores within the wall clock and clears the queue", async () => {
	// Whole-loop regression for the install self-check: 13 unique cases with 2
	// control runs used to hit `total timeout` on every replay until the retry
	// entry went dead. The next drain must revive it, run a complete (budget-
	// fitted) scored round, write evidence and leave no backlog — no manual
	// file edits and no retry_now click.
	const { drainAutoLearnRetries } = await jiti.import("./rsi-autolearn-retry.ts");
	const queue = await jiti.import("./rsi-retry-queue.ts");
	const state = await setup();
	try {
		const extra = Array.from({ length: 3 }, (_, i) => ({
			id: `extra-${i}`, prompt: `extra ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
		}));
		await writeFile(join(state.rsiDir, "evals", "extra.jsonl"), extra.map((item) => `${JSON.stringify(item)}\n`).join(""), "utf8");

		const improveRule = { id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: true };
		const dead = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
			rule: improveRule,
			cwd: state.cwd,
			lastError: "error: total timeout after 1800000ms",
			permanent: true,
		}, new Date(), queue.DEFAULT_RETRY_QUEUE_OPTIONS);
		// The previous build already spent its one-shot revival on eval overflow.
		dead.jobs[0].autoRevivedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
		queue.saveRetryQueue(state.rsiDir, dead);
		assert.equal(queue.loadRetryQueue(state.rsiDir).jobs[0].status, "dead");

		let improveCalls = 0;
		const result = await drainAutoLearnRetries(state.rsiDir, { rules: [improveRule] }, state.cwd, {
			actionDeps: {
				runRsiTask: async () => ({ ok: true }),
				runImprove: async () => {
					improveCalls += 1;
					return runHarnessImprovement(runOptions(state, fakeDeps(), {
						harness: harnessConfig({ noise: { enabled: true, controlRuns: 2, delta: 0.02 } }),
					}));
				},
				solidify: async () => ({ id: "eval-1" }),
				loadState: () => ({}),
				saveState: () => {},
			},
			hasEvals: async () => true,
		});
		assert.equal(improveCalls, 1, "the revived entry really ran the improvement");
		assert.equal(result.succeeded, 1, `drain errors: ${result.errors.join(" | ")}`);
		assert.equal(queue.loadRetryQueue(state.rsiDir).jobs.length, 0, "no backlog survives");

		const status = await readRsiStatus({ dir: state.rsiDir, cwd: state.cwd });
		assert.equal(status.harnessRanEver, true);
		assert.equal(status.evidence.ledgerEntries, 1, "a complete scored round left evidence");
		assert.equal(status.retryQueue.dead, 0);
		assert.ok(status.agentTools.includes("rsi_retry_now"));
		const report = formatRsiStatus(status);
		assert.doesNotMatch(report, /permanently failed/);
		assert.match(report, /has run at least once/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("hasEvalTasks treats a malformed but non-empty set as present", async () => {
	// Parsing the set here made a broken file look like "no evals", so a
	// requireEvals retry was deferred forever instead of surfacing the error.
	const { hasEvalTasks } = await jiti.import("./rsi-eval-ingest.ts");
	const root = await mkdtemp(join(tmpdir(), "rsi-has-eval-"));
	try {
		const rsiDir = join(root, "rsi");
		await mkdir(join(rsiDir, "evals"), { recursive: true });
		await writeFile(join(rsiDir, "evals", "broken.jsonl"), "{not json}\n");
		assert.equal(await hasEvalTasks(rsiDir), true);
		await writeFile(join(rsiDir, "evals", "broken.jsonl"), "\n\n");
		assert.equal(await hasEvalTasks(rsiDir), false, "an empty set has no tasks");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("status names the leaking hop, and says when the loop is stuck", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-funnel-"));
	try {
		const { appendLedgerEntry } = await jiti.import("./rsi-ledger.ts");
		const empty = await readRsiStatus({ dir });
		assert.deepEqual(
			empty.funnel.steps.map((step) => step.hop),
			["injected", "adopted", "cased", "necessary", "landed", "graduated", "reused"],
			"the funnel is lesson-centric end to end, so the rates are comparable",
		);
		assert.equal(empty.funnel.stalled, false);
		assert.match(formatRsiStatus(empty), /Funnel: injected 0 → adopted 0/);
		assert.match(formatRsiStatus(empty), /revoked=0/);

		for (let index = 0; index < 3; index += 1) {
			await appendLedgerEntry(dir, {
				id: `stuck-${index}`,
				createdAt: new Date().toISOString(),
				round: index + 1,
				components: ["skill"],
				hypothesis: "",
				score: 0,
				deltaS: 0,
				deltaC: 0,
				accepted: false,
				reason: "no measurable gain",
			});
		}
		const stuck = await readRsiStatus({ dir });
		assert.equal(stuck.funnel.rejectedStreak, 3);
		assert.equal(stuck.funnel.stalled, true);
		assert.match(formatRsiStatus(stuck), /3 consecutive rounds added no measurable gain/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("status: observation rows neither extend nor reset the rejection streak", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-funnel-observation-"));
	try {
		const { appendLedgerEntry } = await jiti.import("./rsi-ledger.ts");
		const measured = (round) => ({
			id: `r-${round}`,
			createdAt: "2026-11-13T00:00:00.000Z",
			round,
			components: ["skill"],
			hypothesis: "",
			score: 0,
			deltaS: 0,
			deltaC: 0,
			accepted: false,
			reason: "no measurable gain",
		});
		await appendLedgerEntry(dir, measured(0));
		await appendLedgerEntry(dir, measured(1));
		// Three previews in a row must not make a two-rejection loop look stalled.
		for (let index = 0; index < 3; index += 1) {
			await appendLedgerEntry(dir, {
				...measured(2),
				id: `obs-${index}`,
				reason: "dry run: graded, not written",
				observation: true,
			});
		}
		const status = await readRsiStatus({ dir });
		assert.equal(status.funnel.rejectedStreak, 2);
		assert.equal(status.funnel.stalled, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("status: transport preflight failures do not count as consecutive no-gain rounds", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-funnel-unmeasured-"));
	try {
		const { appendLedgerEntry } = await jiti.import("./rsi-ledger.ts");
		await appendLedgerEntry(dir, {
			id: "measured-1",
			createdAt: "2026-12-01T00:00:00.000Z",
			round: 1,
			components: ["skill"],
			hypothesis: "",
			score: 0,
			deltaS: 0,
			deltaC: 0,
			accepted: false,
			reason: "no measurable gain",
		});
		for (let index = 0; index < 4; index += 1) {
			await appendLedgerEntry(dir, {
				id: `preflight-${index}`,
				createdAt: "2026-12-02T00:00:00.000Z",
				round: 2 + index,
				components: [],
				hypothesis: "",
				score: 0,
				deltaS: 0,
				deltaC: 0,
				accepted: false,
				reason: "proposer unavailable before replay (Connection error.: getaddrinfo ENOTFOUND apihub.example.com)",
			});
		}
		const status = await readRsiStatus({ dir });
		assert.equal(status.funnel.rejectedStreak, 1, "an unreachable proposer measured nothing");
		assert.equal(status.funnel.stalled, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("status: an observation preview never replaces the last measured round", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-status-last-"));
	try {
		const { appendLedgerEntry } = await jiti.import("./rsi-ledger.ts");
		const measured = {
			id: "r-measured",
			createdAt: "2026-11-13T00:00:00.000Z",
			round: 0,
			components: ["skill"],
			hypothesis: "a measured direction",
			score: 0.8,
			deltaS: 0.2,
			deltaC: 12,
			accepted: true,
			reason: "wins: 4 >= 3",
		};
		await appendLedgerEntry(dir, measured);
		await appendLedgerEntry(dir, {
			...measured,
			id: "r-preview",
			round: 1,
			score: 0.8,
			deltaS: 0,
			accepted: false,
			reason: "proposal only: no replay promotion",
			observation: true,
		});
		const status = await readRsiStatus({ dir });
		assert.equal(status.harnessRanEver, true);
		assert.equal(status.lastRun?.id, "r-measured", "a preview must not look like the last round");
		assert.equal(status.lastRun?.accepted, true);
		assert.doesNotMatch(formatRsiStatus(status), /proposal only/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("loop: the last hop is observed — the promoted prompt reaches the next system prompt", async () => {
	// Everything above proves the bytes were written. This proves they are read:
	// `before_agent_start` loads `recall-prompt.md` per turn, so a promotion takes
	// effect immediately and a hand-edit is picked up (no cached copy to go stale).
	const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
	const dir = await mkdtemp(join(tmpdir(), "rsi-inject-"));
	try {
		const handlers = new Map();
		const pi = {
			on(name, handler) {
				handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			},
			registerCommand() {},
			registerTool() {},
			appendEntry() {},
		};
		createPiWebRsiExtension({ env: { PI_RSI_DIR: dir }, agentDir: dir, cwd: dir }).factory(pi);
		const fire = async () => {
			const sections = {};
			for (const handler of handlers.get("before_agent_start") ?? []) {
				await handler({ systemPromptOptions: { sections } }, { cwd: dir, sessionManager: { getSessionId: () => "s1" }, modelRegistry: { hasConfiguredAuth: () => false } });
			}
			return sections;
		};

		// No file yet: the loop has never promoted here, and the section must be absent
		// rather than an empty string the model would read as "no rules".
		const before = await fire();
		assert.equal(before["rsi-harness"], undefined);
		assert.ok(before["rsi-status-guidance"].length > 0, "capability guidance is unconditional");

		const promoted = "# Harness rules\nread the project skill before the first tool call\n";
		await writeFile(join(dir, "recall-prompt.md"), promoted, "utf8");
		const after = await fire();
		assert.equal(after["rsi-harness"], promoted.trim(), "the promoted bytes are what the model sees");

		// A later edit wins: nothing in the extension caches the previous version.
		await writeFile(join(dir, "recall-prompt.md"), "# v2\nanswer with evidence\n", "utf8");
		assert.match((await fire())["rsi-harness"], /^# v2/);

		// An emptied file stops injecting instead of leaving a dangling section.
		await writeFile(join(dir, "recall-prompt.md"), "\n", "utf8");
		assert.equal((await fire())["rsi-harness"], undefined);
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("loop: a promoted tool policy reaches the next system prompt", async () => {
	// `tool-policy.json` used to be written by the harness and read by nobody.
	// Promotion therefore only changed replay input — a closed loop in name.
	const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
	const dir = await mkdtemp(join(tmpdir(), "rsi-tool-policy-"));
	try {
		const handlers = new Map();
		const pi = {
			on(name, handler) {
				handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			},
			registerCommand() {},
			registerTool() {},
			appendEntry() {},
		};
		createPiWebRsiExtension({ env: { PI_RSI_DIR: dir }, agentDir: dir, cwd: dir }).factory(pi);
		const fire = async () => {
			const sections = {};
			for (const handler of handlers.get("before_agent_start") ?? []) {
				await handler({ systemPromptOptions: { sections } }, { cwd: dir, sessionManager: { getSessionId: () => "s2" }, modelRegistry: { hasConfiguredAuth: () => false } });
			}
			return sections;
		};

		assert.equal((await fire())["rsi-tool-policy"], undefined, "no policy file, no section");
		await writeFile(join(dir, "tool-policy.json"), JSON.stringify({ allowedTools: ["read", "bash"], notes: "prefer tests" }), "utf8");
		const injected = (await fire())["rsi-tool-policy"];
		assert.match(injected, /allowedTools: \["read","bash"\]/);
		assert.match(injected, /notes: "prefer tests"/);

		// A later promotion is visible immediately; the extension caches nothing.
		await writeFile(join(dir, "tool-policy.json"), JSON.stringify({ allowedTools: ["read"] }), "utf8");
		assert.match((await fire())["rsi-tool-policy"], /allowedTools: \["read"\]/);
		assert.doesNotMatch((await fire())["rsi-tool-policy"], /prefer tests/);

		// Malformed policy must not create a dangling section.
		await writeFile(join(dir, "tool-policy.json"), "not json", "utf8");
		assert.equal((await fire())["rsi-tool-policy"], undefined);
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});


test("status: an authority denial after measurement counts toward the rejection streak", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-funnel-authority-"));
	try {
		const { appendLedgerEntry } = await jiti.import("./rsi-ledger.ts");
		await appendLedgerEntry(dir, {
			id: "denied-1",
			createdAt: "2026-12-03T00:00:00.000Z",
			round: 1,
			components: ["skill"],
			hypothesis: "focused change on skill",
			score: 0.8,
			deltaS: 0.1,
			deltaC: 12,
			accepted: false,
			reason: "authority denied: review required",
		});
		const status = await readRsiStatus({ dir });
		assert.equal(status.funnel.rejectedStreak, 1, "the gate measured the proposal; the authority step refused it");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
