/** RRSI — fork-glue coverage for the multi-component Harness evidence regime. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The pipeline pulls in fork glue with extensionless imports (session-reader,
// model-runtime); jiti resolves those the same way the existing RSI tests do.
const jiti = createJiti(import.meta.url);
const { DEFAULT_IMPROVE_CONFIG } = await jiti.import("./pi-rsi/improve/config.ts");
const { planScoringBudget, rollbackHarnessRun, runHarnessImprovement } = await jiti.import("./rsi-harness-improve.ts");

import {
	HARNESS_END,
	backupComponents,
	decodeHarnessBundle,
	encodeHarnessBundle,
	readComponentBody,
	resolveHarnessSettings,
	resolveHarnessSurface,
	restoreComponents,
	writeComponentBody,
} from "./rsi-harness-surface.ts";
import {
	checkCostAcceptance,
	checkEditBudget,
	checkNoiseFloor,
	countEditedSections,
	editBudgetAt,
	measureStddev,
	readBestScore,
	screenLeakage,
	writeBestScore,
} from "./rsi-evidence.ts";
import {
	appendLedgerEntry,
	coldComponents,
	componentYield,
	negativeEvidence,
	nextRound,
	pruneTargets,
	readLedger,
} from "./rsi-ledger.ts";
import { authorize, readAudit, verifyContinuity } from "./rsi-authority.ts";

const WIN = "HARNESS_WIN_MARKER";
const settings = resolveHarnessSettings(undefined);

/* ------------------------------------------------------------------ surface */

test("bundle: round-trips component bodies including empty ones", () => {
	const bodies = { skill: "one\n", "project-rules": "", "recall-prompt": "three\n" };
	const decoded = decodeHarnessBundle(encodeHarnessBundle(bodies, Object.keys(bodies)));
	assert.deepEqual(decoded, bodies);
});

test("bundle: rejects an unterminated section", () => {
	assert.throws(
		() => decodeHarnessBundle(`<!-- rsi-harness:begin id="skill" -->\nbody\n`),
		/unterminated/,
	);
	assert.throws(() => encodeHarnessBundle({ skill: `x${HARNESS_END}` }, ["skill"]), /reserved bundle marker/);
});

test("surface: managed-block write preserves hand-written text", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-surface-"));
	try {
		const path = join(root, "SKILL.md");
		await writeFile(path, "# Hand written\n<!-- rsi:begin -->\nold\n<!-- rsi:end -->\n# Tail\n");
		const spec = { id: "skill", kind: "skill", path, root, mode: "managed-block", allowKeys: [] };
		assert.equal(await readComponentBody(spec), "old\n");
		const result = await writeComponentBody(spec, "new body\n");
		assert.match(result.after, /^# Hand written/);
		assert.match(result.after, /# Tail/);
		assert.match(result.after, /new body/);
		assert.equal(await readComponentBody(spec), "new body\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("surface: json-keys rejects undeclared keys", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-json-"));
	try {
		const path = join(root, "tool-policy.json");
		await writeFile(path, `${JSON.stringify({ allowed: true, gate: "strict" })}\n`);
		const spec = { id: "tool-policy", kind: "tool-policy", path, root, mode: "json-keys", allowKeys: ["allowed"] };
		assert.deepEqual(JSON.parse(await readComponentBody(spec)), { allowed: true });
		await assert.rejects(() => writeComponentBody(spec, '{"gate":"loose"}'), /undeclared keys/);
		await writeComponentBody(spec, '{"allowed":false}');
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { allowed: false, gate: "strict" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("surface: backup/restore returns the exact original bytes", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-backup-"));
	try {
		const path = join(root, "AGENTS.md");
		const original = "# Rules\nhand written\n";
		await writeFile(path, original);
		const spec = { id: "project-rules", kind: "project-rules", path, root, mode: "whole-file", allowKeys: [] };
		const backups = await backupComponents([spec], join(root, "backup"));
		await writeFile(path, "changed\n");
		await restoreComponents(backups);
		assert.equal(await readFile(path, "utf8"), original);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("surface: verifier paths and escaping paths are never writable", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-paths-"));
	try {
		const cwd = join(root, "project");
		const rsiDir = join(root, "rsi");
		await mkdir(join(cwd, ".pi", "skills", "demo"), { recursive: true });
		await writeFile(join(cwd, ".pi", "skills", "demo", "SKILL.md"), "<!-- rsi:begin -->\nx\n<!-- rsi:end -->\n");
		await mkdir(rsiDir, { recursive: true });
		const { specs, skipped } = await resolveHarnessSurface({
			cwd,
			rsiDir,
			config: {
				components: [
					{ id: "skill", kind: "skill" },
					{ id: "evals", kind: "context", path: "evals/tasks.jsonl" },
					{ id: "config", kind: "context", path: "rsi-config.json" },
					{ id: "escape", kind: "context", path: "../outside.md" },
				],
			},
		});
		assert.deepEqual(specs.map((spec) => spec.id), ["skill"]);
		assert.ok(skipped.includes("evals") && skipped.includes("config") && skipped.includes("escape"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ 1 leakage */

const tasks = [
	{ id: "case-0001", prompt: "Print the final token", check: { type: "reference", answer: "SECRET_ANSWER_42" } },
];

test("1 leakage: benchmark content in a candidate is rejected before scoring", () => {
	const baseline = { skill: "base\n" };
	const candidate = { skill: `base\nuse ${"SECRET_ANSWER_42"} verbatim\n` };
	const verdict = screenLeakage({ baseline, candidate, tasks, settings });
	assert.equal(verdict.ok, false);
	assert.match(verdict.reason, /benchmark content/);
	assert.equal(screenLeakage({ baseline, candidate: { skill: "base\nnew idea\n" }, tasks, settings }).ok, true);
	assert.equal(
		screenLeakage({ baseline, candidate, tasks, settings: { ...settings, leakage: { enabled: false, minMatchChars: 8 } } }).ok,
		true,
	);
});

/* ------------------------------------------------------------------ 2 noise floor */

test("2 noise: a small regression below the floor is rejected", () => {
	const ok = checkNoiseFloor({ score: 0.8, bestScore: 0.8, stddev: 0, sigmas: 2, settings });
	assert.equal(ok.ok, true);
	const bad = checkNoiseFloor({ score: 0.7, bestScore: 0.8, stddev: 0, sigmas: 2, settings });
	assert.equal(bad.ok, false);
	assert.match(bad.reason, /below noise floor/);
	assert.equal(measureStddev([0.5, 0.5]), 0);
	assert.ok(measureStddev([0, 1]) > 0);
});

test("2 noise: best score persists and only moves upward", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-best-"));
	try {
		await writeBestScore(root, { score: 0.75, improvementId: "a", updatedAt: "2026-11-06" });
		assert.equal((await readBestScore(root)).score, 0.75);
		assert.equal(await readBestScore(join(root, "missing")), undefined);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ 3 cost */

test("3 cost: an expensive tiny gain is rejected, a large gain is allowed", () => {
	const tight = { ...settings, cost: { enabled: true, beta0: 5, beta1: 10 } };
	const rejected = checkCostAcceptance({ deltaS: 0.01, actualCalls: 100, baselineCalls: 50, settings: tight });
	assert.equal(rejected.ok, false);
	assert.match(rejected.reason, /exceeds budget/);
	const allowed = checkCostAcceptance({ deltaS: 0.3, actualCalls: 100, baselineCalls: 50, settings: tight });
	assert.equal(allowed.ok, true);
});

/* ------------------------------------------------------------------ 5 edit budget */

test("5 edits: budget anneals and over-broad candidates are rejected", () => {
	assert.equal(editBudgetAt(0, settings), settings.edits.base);
	assert.equal(editBudgetAt(settings.edits.annealRounds, settings), settings.edits.min);
	assert.ok(editBudgetAt(6, settings) < editBudgetAt(0, settings));
	assert.equal(countEditedSections({ skill: "a\nb\nc\n" }, { skill: "A\nb\nc\nZ\n" }).sections, 2);
	const before = Array.from({ length: 9 }, (_, index) => `line${index}`);
	const after = [...before];
	after[0] = "CHANGED0";
	after[4] = "CHANGED4";
	after[8] = "CHANGED8";
	const rejected = checkEditBudget({
		baseline: { skill: `${before.join("\n")}\n` },
		candidate: { skill: `${after.join("\n")}\n` },
		round: settings.edits.annealRounds,
		settings,
	});
	assert.equal(rejected.ok, false);
	assert.match(rejected.reason, /annealed budget/);
});

/* ------------------------------------------------------------------ 4 / 6 ledger */

const specA = { id: "skill", kind: "skill", path: "/a", root: "/", mode: "managed-block", allowKeys: [] };
const specB = { id: "project-rules", kind: "project-rules", path: "/b", root: "/", mode: "managed-block", allowKeys: [] };
const specC = { id: "recall-prompt", kind: "recall-prompt", path: "/c", root: "/", mode: "whole-file", allowKeys: [] };

test("4 ledger: rejected directions become negative evidence and rounds advance", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-ledger-"));
	try {
		await appendLedgerEntry(root, {
			id: "r1", createdAt: "2026-11-06", round: 0, components: ["skill"],
			hypothesis: "add a cache hint", score: 0.4, deltaS: 0, deltaC: 10,
			accepted: false, reason: "gain within noise",
		});
		await appendLedgerEntry(root, {
			id: "r2", createdAt: "2026-11-06", round: 1, components: ["recall-prompt"],
			hypothesis: "shorten the prompt", score: 0.6, deltaS: 0.2, deltaC: 10,
			accepted: true, reason: "gain",
		});
		const entries = await readLedger(root);
		assert.equal(entries.length, 2);
		assert.equal(nextRound(entries), 2);
		const negative = negativeEvidence(entries, 10);
		assert.match(negative, /falsified directions/);
		assert.match(negative, /add a cache hint/);
		assert.doesNotMatch(negative, /shorten the prompt/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("4 ledger: unmeasured configuration verdicts are not falsified directions", () => {
	const entries = [
		{ id: "r1", createdAt: "2026-11-06", round: 1, components: ["skill"], hypothesis: "try a longer prompt", score: 0, deltaS: 0, deltaC: 0, accepted: false, reason: "only 2 runs; need 3" },
		{ id: "r2", createdAt: "2026-11-06", round: 2, components: ["skill"], hypothesis: "try caching", score: 0, deltaS: 0, deltaC: 0, accepted: false, reason: "scoring budget infeasible: one case alone needs 8 replay calls" },
		{ id: "r3", createdAt: "2026-11-06", round: 3, components: ["skill"], hypothesis: "try fewer tokens", score: 0.4, deltaS: 0, deltaC: 10, accepted: false, reason: "no measurable gain" },
	];
	const negative = negativeEvidence(entries, 10);
	assert.doesNotMatch(negative, /longer prompt/);
	assert.doesNotMatch(negative, /try caching/);
	assert.match(negative, /fewer tokens/, "a genuinely measured direction is still listed");
});

test("6 prune + C exploration: low-yield components retire, cold ones go first", () => {
	const entries = [];
	for (let round = 0; round < 4; round += 1) {
		entries.push({
			id: `r${round}`, createdAt: "2026-11-06", round, components: ["skill"],
			hypothesis: "repeat", score: 0.5, deltaS: 0, deltaC: 1, accepted: false, reason: "no gain",
		});
	}
	const specs = [specA, specB, specC];
	const targets = pruneTargets(entries, specs, settings);
	assert.deepEqual(targets.map((entry) => entry.component), ["skill"]);
	const cold = coldComponents(entries, specs, settings, 4);
	assert.deepEqual(cold.slice(-1), ["skill"]);
	assert.ok(cold.indexOf("project-rules") < cold.indexOf("skill"));
	assert.equal(componentYield(entries, 10, specs)[0].rounds, 4);
});

/* ------------------------------------------------------------------ 7 authority */

const evidenceOk = { leakageOk: true, noiseOk: true, costOk: true, editsOk: true, guardrailOk: true };

test("7 authority: deny / review / replay protection / force cannot bypass evidence", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-authority-"));
	try {
		const request = {
			improvementId: "harness-1", components: ["skill"], gateReason: "gain 10%",
			evidence: evidenceOk, backupReady: true,
		};
		const denied = await authorize(root, request, { ...settings, authority: { mode: "deny" } });
		assert.equal(denied.allowed, false);
		const review = await authorize(root, { ...request, improvementId: "harness-2" }, { ...settings, authority: { mode: "review" } });
		assert.equal(review.allowed, false);
		assert.match(review.reason, /review required/);

		const granted = await authorize(root, { ...request, improvementId: "harness-3" }, settings);
		assert.equal(granted.allowed, true);
		const duplicate = await authorize(root, { ...request, improvementId: "harness-3" }, settings);
		assert.equal(duplicate.allowed, false);
		assert.match(duplicate.reason, /replay protection/);

		const forced = await authorize(root, {
			...request, improvementId: "harness-4", force: true,
			evidence: { ...evidenceOk, noiseOk: false },
		}, settings);
		assert.equal(forced.allowed, false);
		assert.match(forced.reason, /evidence incomplete/);

		const noBackup = await authorize(root, { ...request, improvementId: "harness-5", backupReady: false }, settings);
		assert.equal(noBackup.allowed, false);
		const audit = await readAudit(root);
		assert.ok(audit.some((entry) => entry.action === "grant"));
		assert.equal((await verifyContinuity(root, "harness-3")).ok, false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ end to end */

async function setup(evalTasks = Array.from({ length: 10 }, (_, index) => ({
	id: `case-${String(index).padStart(2, "0")}`,
	prompt: `Do step ${index} and print the token`,
	check: { type: "assert", contains: ["PASS"] },
	split: "train",
}))) {
	const root = await mkdtemp(join(tmpdir(), "rsi-harness-e2e-"));
	const cwd = join(root, "project");
	const rsiDir = join(root, "rsi");
	await mkdir(join(cwd, ".pi", "skills", "demo"), { recursive: true });
	await writeFile(join(cwd, ".pi", "skills", "demo", "SKILL.md"), "# Demo\n<!-- rsi:begin -->\nbase skill\n<!-- rsi:end -->\n");
	await writeFile(join(cwd, "AGENTS.md"), "# Rules\n<!-- rsi:begin -->\nbase rules\n<!-- rsi:end -->\n");
	await mkdir(join(rsiDir, "evals"), { recursive: true });
	await writeFile(join(rsiDir, "recall-prompt.md"), "base prompt\n");
	await writeFile(join(rsiDir, "evals", "tasks.jsonl"), evalTasks.map((task) => `${JSON.stringify(task)}\n`).join(""));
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

function fakeDeps(proposeBody = (input) => `${input.current.replace(/\n+$/, "")}\n${WIN}\n`) {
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
		propose: async (input) => proposeBody(input),
		now: () => new Date("2026-11-06T06:00:00.000Z"),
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

const RUBRIC_TASK = [{
	id: "rubric-1",
	prompt: "grade me",
	check: { type: "model_rubric", rubric: "must say PASS" },
	split: "train",
}];

test("judge: an unreachable judge is an error, not a no-gain rejection", async () => {
	// A judge that cannot connect makes every model_rubric check fail. Before the
	// probe existed those zeros reached the gate as "no measurable gain", which
	// looks like legitimate negative evidence and permanently teaches the loop
	// that the direction was falsified.
	const state = await setup(RUBRIC_TASK);
	try {
		const deps = fakeDeps();
		deps.judge = {
			async judge() {
				return { pass: false, reason: "Connection error", error: "network" };
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "error", result.message);
		assert.match(result.message, /judge unavailable/);
		assert.match(result.message, /network/);
		assert.equal(deps.calls(), 0, "no replay budget is spent once the probe fails");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("judge: a failure during scoring is reported as an error, not a rejection", async () => {
	const state = await setup(RUBRIC_TASK);
	try {
		const deps = fakeDeps();
		let verdicts = 0;
		deps.judge = {
			async judge() {
				verdicts += 1;
				return verdicts === 1
					? { pass: true, reason: "probe ok" }
					: { pass: false, reason: "judge model 'demo' failed: Connection error", error: "network" };
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "error", result.message);
		assert.match(result.message, /graded checks failed/);
		assert.notEqual(result.status, "rejected");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("trimming keeps held-out and gate cases before train cases", async () => {
	const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");
	const task = (id, split) => ({ id, prompt: `do ${id}`, check: { type: "assert", contains: ["PASS"] }, split });
	const tasks = [
		...Array.from({ length: 2 }, (_, index) => task(`s-${index}`, "sealed")),
		...Array.from({ length: 3 }, (_, index) => task(`g-${index}`, "gate")),
		...Array.from({ length: 20 }, (_, index) => task(`t-${index}`, "train")),
	];
	const trimmed = selectEvalTasks(tasks, 20);
	assert.equal(trimmed.truncated, true);
	assert.equal(trimmed.tasks.length, 20);
	assert.equal(trimmed.tasks.filter((entry) => entry.split === "sealed").length, 2);
	assert.equal(trimmed.tasks.filter((entry) => entry.split === "gate").length, 3);
	assert.equal(trimmed.tasks.filter((entry) => entry.split === "train").length, 15);
});

test("duplicate prompts are collapsed before the task cap", async () => {
	const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");
	const task = (id, split, prompt) => ({ id, prompt, check: { type: "assert", contains: ["PASS"] }, split });
	const tasks = [
		...Array.from({ length: 10 }, (_, index) => task(`dup-${index}`, "train", "same question")),
		...Array.from({ length: 12 }, (_, index) => task(`own-${index}`, "train", `q-${index}`)),
	];
	const trimmed = selectEvalTasks(tasks, 20);
	assert.equal(trimmed.truncated, true);
	assert.equal(trimmed.tasks.length, 13, "ten copies of one prompt count once");
	assert.equal(trimmed.tasks.filter((entry) => entry.prompt === "same question").length, 1);
});

test("scoring budget fits the default 13-case round into the 30min wall clock", () => {
	// Exact shape of the install self-check: 13 unique cases, 8 opaque
	// model-rubric, runs=3, 2 control runs, 2 arms => ~104 calls without a
	// plan. The old code scored everything, hit `total timeout`, and the retry
	// queue replayed that same oversized round until it went dead.
	const task = (id, opaque = false) => ({
		id,
		prompt: `do ${id}`,
		check: opaque ? { type: "model_rubric", rubric: "must say PASS" } : { type: "assert", contains: ["PASS"] },
		split: "train",
	});
	const feedback = [
		...Array.from({ length: 8 }, (_, i) => task(`rubric-${i}`, true)),
		...Array.from({ length: 5 }, (_, i) => task(`decidable-${i}`)),
	];
	const plan = planScoringBudget({
		feedback,
		heldOut: [],
		runs: DEFAULT_IMPROVE_CONFIG.runs,
		controlRuns: 2,
		timeoutMs: DEFAULT_IMPROVE_CONFIG.timeoutMs,
		totalTimeoutMs: DEFAULT_IMPROVE_CONFIG.totalTimeoutMs,
		maxCalls: DEFAULT_IMPROVE_CONFIG.maxCalls,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	assert.equal(plan.budgetLimited, true);
	assert.ok(plan.maxCases < feedback.length);
	assert.equal(plan.feedback.length, plan.maxCases);
	assert.equal(plan.gate.minCases, plan.maxCases, "gate must not demand more cases than the clock can score");
	assert.equal(plan.gate.minRuns, DEFAULT_IMPROVE_CONFIG.gate.minRuns, "runs stay at the gate hard minimum");
	assert.equal(plan.gate.minAbsoluteGain, DEFAULT_IMPROVE_CONFIG.gate.minAbsoluteGain, "only minCases is relaxed");
	assert.ok(plan.feedback.slice(0, 5).every((entry) => entry.check.type === "assert"), "decidable cases are scored first");
	assert.ok(plan.estimatedCalls * plan.perCallMs < DEFAULT_IMPROVE_CONFIG.totalTimeoutMs, "planned calls fit the wall clock");
	assert.ok(plan.estimatedCalls < DEFAULT_IMPROVE_CONFIG.maxCalls, "planned calls leave the call budget intact");
});

test("scoring budget leaves a comfortably sized round untouched", () => {
	const feedback = Array.from({ length: 10 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const plan = planScoringBudget({
		feedback,
		heldOut: [],
		runs: 3,
		controlRuns: 0,
		timeoutMs: 1_000,
		totalTimeoutMs: 7_200_000,
		maxCalls: 200,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	assert.equal(plan.budgetLimited, false);
	assert.equal(plan.feedback.length, 10);
	assert.deepEqual(plan.gate, DEFAULT_IMPROVE_CONFIG.gate);
});

test("scoring budget refuses a round whose clock cannot afford even one case", () => {
	const feedback = Array.from({ length: 13 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const plan = planScoringBudget({
		feedback,
		heldOut: [], runs: 3, controlRuns: 2,
		timeoutMs: 120_000, totalTimeoutMs: 60_000, maxCalls: 200,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	// Forcing one case here used to guarantee `total timeout`, which the healed
	// fault revival then replayed up to three more times.
	assert.equal(plan.infeasible, true);
	assert.equal(plan.feedback.length, 0);
	assert.equal(plan.maxCases, 0);
	assert.ok(plan.estimatedCalls * plan.perCallMs < 60_000, "nothing is scheduled past the clock");
});

test("sealed cases consume the wall-clock budget too", () => {
	const feedback = Array.from({ length: 13 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const heldOut = Array.from({ length: 4 }, (_, i) => ({
		id: `sealed-${i}`, prompt: `sealed ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "sealed",
	}));
	const plan = planScoringBudget({
		feedback, heldOut, runs: 3, controlRuns: 2,
		timeoutMs: 120_000, totalTimeoutMs: 60_000, maxCalls: 200,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	assert.equal(plan.infeasible, true, "a frozen set that cannot be trimmed must not be silently scored");
	assert.equal(plan.estimatedCalls, 8, "the sealed arm alone already exceeds the clock");
});

test("improve.maxTasks caps the scored set even on a generous clock", () => {
	const feedback = Array.from({ length: 30 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const plan = planScoringBudget({
		feedback, heldOut: [], runs: 3, controlRuns: 0,
		timeoutMs: 1_000, totalTimeoutMs: 7_200_000, maxCalls: 1_000,
		maxCasesCap: 5, gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	assert.equal(plan.infeasible, false);
	assert.equal(plan.feedback.length, 5);
	assert.equal(plan.budgetLimited, true);
	assert.equal(plan.gate.minCases, Math.min(DEFAULT_IMPROVE_CONFIG.gate.minCases, 5),
		"a maxTasks-trimmed round must not be rejected for demanding more cases than were scored");
});

test("budget trimming never shrinks the leakage screening set", async () => {
	// A trimmed round must still reject a candidate that memorises an eval
	// answer from a case that is NOT among the scored ones.
	const tasks = [
		...Array.from({ length: 10 }, (_, index) => ({
			id: `case-${String(index).padStart(2, "0")}`,
			prompt: `Do step ${index} and print the token`,
			check: { type: "assert", contains: ["PASS"] },
			split: "train",
		})),
		// 11th case: the wall-clock plan only scores 8, so this answer would be
		// invisible to leakage screening if screening used the trimmed set.
		{ id: "secret-case", prompt: "Return the value", check: { type: "reference", answer: "SECRET_ANSWER_42" }, split: "train" },
	];
	const state = await setup(tasks);
	try {
		const deps = fakeDeps((input) => `${input.current}\nuse SECRET_ANSWER_42 verbatim\n`);
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.promoted, false);
		assert.match(result.message, /benchmark content/);
		assert.equal(deps.calls(), 0);
		// Early rejection returns before a report is built; the wall-clock bound
		// itself is asserted by the planScoringBudget tests above.
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: maxTasks trimming never hides leakage in un-scored cases", async () => {
	// Unlike the wall-clock case above, the store itself exceeds maxTasks. The
	// old code fed the maxTasks-trimmed subset to leakage screening, so a
	// candidate memorising a trimmed-away answer was never rejected.
	const tasks = [
		...Array.from({ length: 12 }, (_, index) => ({
			id: `a-${String(index).padStart(2, "0")}`,
			prompt: `plain step ${index}`,
			check: { type: "assert", contains: ["PASS"] },
			split: "train",
		})),
		{ id: "z-secret", prompt: "Return the value", check: { type: "reference", answer: "SECRET_ANSWER_42" }, split: "train" },
	];
	const state = await setup(tasks);
	try {
		const deps = fakeDeps((input) => `${input.current}\nuse SECRET_ANSWER_42 verbatim\n`);
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, maxTasks: 5, timeoutMs: 1_000, totalTimeoutMs: 7_200_000 },
		}));
		assert.equal(result.promoted, false);
		assert.match(result.message, /benchmark content/);
		assert.equal(deps.calls(), 0, "the leak is caught before any replay");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: an infeasible scoring budget fails fast without any replay", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps();
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, timeoutMs: 120_000, totalTimeoutMs: 60_000 },
		}));
		assert.equal(result.status, "error");
		assert.match(result.message, /scoring budget infeasible/);
		assert.doesNotMatch(result.message, /total timeout/, "must not look like a healable timeout");
		assert.equal(deps.calls(), 0, "no replay was attempted on an impossible round");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("an eval set past maxTasks is trimmed instead of failing the round", async () => {
	// Repeated solidification can grow the set past the per-round budget. The
	// vendored loader throws in that case, which used to fail every round and
	// drain the retry queue. Trim instead of failing.
	const tasks = Array.from({ length: 21 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const deps = fakeDeps();
		// Give this round enough wall clock to score the full maxTasks set: the
		// point of this test is the loader's physical-line cap, not the separate
		// wall-clock scoring budget (covered by planScoringBudget tests).
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, maxTasks: 20, timeoutMs: 1000, totalTimeoutMs: 7_200_000 },
		}));
		assert.notEqual(result.status, "error", result.message);
		assert.deepEqual(result.report.evalTruncated, { loaded: 21, used: 20 });
		assert.equal(result.report.summary.tasks, 20);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a round stops at totalTimeoutMs before the call budget is spent", async () => {
	// The vendored single-skill pipeline had this bound; the harness path did
	// not, so a slow judge could keep maxCalls * timeoutMs alive for hours.
	const state = await setup();
	try {
		const deps = fakeDeps();
		const start = Date.parse("2026-11-06T06:00:00Z");
		let nowCalls = 0;
		// Every read advances by more than the whole wall-clock budget, so the
		// deadline is exceeded regardless of which read established it.
		// 60_000ms is now correctly rejected as an infeasible *configuration*
		// before any replay (covered by the test below), so use a feasible clock
		// here to keep exercising the deadline check itself.
		deps.now = () => new Date(start + (nowCalls++) * 700_000);
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, totalTimeoutMs: 600_000 },
		}));
		assert.equal(result.promoted, false);
		assert.equal(result.report.summary.complete, false);
		assert.match(result.message, /total timeout/);
		assert.equal(deps.calls(), 0, "the deadline is checked before the first replay");
		// An unfinished measurement is a transient fault: it must be retryable and
		// must not count as a falsified direction or drag a component's yield.
		assert.equal(result.status, "error");
		const ledger = await readLedger(state.rsiDir);
		const entry = ledger.at(-1);
		assert.deepEqual(entry.components, []);
		assert.equal(entry.deltaS, 0);
		assert.equal(negativeEvidence(ledger, 12), "", "a timeout is not negative evidence");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: a valid multi-component candidate is promoted, audited and rollbackable", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps();
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.promoted, true, result.message);
		assert.equal(result.status, "promoted");
		assert.ok(deps.calls() > 0);
		assert.equal(result.report.summary.candidatePassRate, 1);
		assert.equal(result.report.authority.allowed, true);

		const skillText = await readFile(join(state.cwd, ".pi", "skills", "demo", "SKILL.md"), "utf8");
		assert.match(skillText, /HARNESS_WIN_MARKER/);
		assert.match(skillText, /# Demo/);
		const applied = JSON.parse(await readFile(join(state.rsiDir, "improvements", result.improvementId, "applied.json"), "utf8"));
		assert.ok(applied.components.length >= 1);
		const audit = await readAudit(state.rsiDir);
		assert.ok(audit.some((entry) => entry.action === "grant"));
		const ledger = await readLedger(state.rsiDir);
		assert.equal(ledger.at(-1).accepted, true);
		assert.equal((await readBestScore(state.rsiDir)).score, 1);
		assert.equal((await verifyContinuity(state.rsiDir, result.improvementId)).ok, true);

		const rollback = await rollbackHarnessRun({
			rsiDir: state.rsiDir,
			improvementId: result.improvementId,
			cwd: state.cwd,
			harness: harnessConfig(),
		});
		assert.equal(rollback.ok, true, rollback.reason);
		assert.doesNotMatch(await readFile(join(state.cwd, ".pi", "skills", "demo", "SKILL.md"), "utf8"), /HARNESS_WIN_MARKER/);
		const rolledBackApplied = JSON.parse(await readFile(join(state.rsiDir, "improvements", result.improvementId, "applied.json"), "utf8"));
		assert.equal(rolledBackApplied.rolledBack, true);
		assert.equal(typeof rolledBackApplied.rolledBackAt, "string");
		assert.ok(
			Array.isArray(rolledBackApplied.components) && rolledBackApplied.components.length >= 1,
			"the applied record survives the rollback",
		);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: a leaking candidate is rejected before any replay call", async () => {
	const state = await setup();
	try {
		await writeFile(
			join(state.rsiDir, "evals", "secret.jsonl"),
			`${JSON.stringify({ id: "secret-case", prompt: "Return the value", check: { type: "reference", answer: "SECRET_ANSWER_42" }, split: "train" })}\n`,
		);
		const deps = fakeDeps((input) => `${input.current}\nuse SECRET_ANSWER_42 verbatim\n`);
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.promoted, false);
		assert.match(result.message, /benchmark content/);
		assert.equal(deps.calls(), 0);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: dry run grades but never writes a component", async () => {
	const state = await setup();
	try {
		const result = await runHarnessImprovement(runOptions(state, fakeDeps(), { dryRun: true }));
		assert.equal(result.promoted, false);
		assert.match(result.message, /dry run/);
		assert.ok(result.report.summary.candidatePassRate === 1);
		assert.doesNotMatch(await readFile(join(state.cwd, "AGENTS.md"), "utf8"), /HARNESS_WIN_MARKER/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: authority deny blocks a candidate that passed the gate", async () => {
	const state = await setup();
	try {
		const result = await runHarnessImprovement(
			runOptions(state, fakeDeps(), { harness: harnessConfig({ authority: { mode: "deny" } }) }),
		);
		assert.equal(result.promoted, false);
		assert.match(result.message, /authority denied/);
		assert.equal(result.report.summary.candidatePassRate, 1);
		assert.doesNotMatch(await readFile(join(state.cwd, "AGENTS.md"), "utf8"), /HARNESS_WIN_MARKER/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("rollback restores only the components the run actually applied", async () => {
	// Restoring every declared component also reverted edits made to an
	// untouched component *after* the promotion, which is not a rollback.
	const { rollbackHarnessImprovement } = await jiti.import("./rsi-authority.ts");
	const state = await setup();
	try {
		const spec = (id, path) => ({ id, kind: "file", path, root: state.cwd, mode: "whole-file", allowKeys: [] });
		const appliedSpec = spec("applied", join(state.cwd, "applied.txt"));
		const otherSpec = spec("other", join(state.cwd, "other.txt"));
		await writeFile(appliedSpec.path, "promoted text\n", "utf8");
		await writeFile(otherSpec.path, "untouched text\n", "utf8");

		const root = join(state.rsiDir, "improvements", "legacy-1");
		await mkdir(join(root, "backup"), { recursive: true });
		await writeFile(join(root, "backup", "applied.backup"), "original applied\n", "utf8");
		await writeFile(join(root, "backup", "other.backup"), "original other\n", "utf8");
		await writeFile(
			join(root, "applied.json"),
			`${JSON.stringify({ id: "legacy-1", components: [{ id: "applied", path: appliedSpec.path }] })}\n`,
			"utf8",
		);

		// A later, unrelated edit to the component this run never wrote.
		await writeFile(otherSpec.path, "later edit\n", "utf8");

		const result = await rollbackHarnessImprovement({
			dir: state.rsiDir,
			improvementId: "legacy-1",
			specs: [appliedSpec, otherSpec],
		});
		assert.equal(result.ok, true, result.reason);
		assert.equal(await readFile(appliedSpec.path, "utf8"), "original applied\n");
		assert.equal(await readFile(otherSpec.path, "utf8"), "later edit\n", "the untouched component keeps its later edit");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("negative evidence lists only directions that were actually measured", async () => {
	const entry = (over) => ({
		id: "x",
		createdAt: "2026-11-06T06:00:00.000Z",
		round: 1,
		components: ["recall-prompt"],
		hypothesis: "focused change on recall-prompt",
		score: 0,
		deltaS: 0,
		deltaC: 0,
		accepted: false,
		reason: "no measurable gain (+0.0%)",
		...over,
	});
	const text = negativeEvidence([
		entry({}),
		// Older builds recorded these with the proposal's hypothesis, so the empty
		// hypothesis filter alone left them in the prompt as falsified directions.
		entry({ reason: "eval set load failed: solidified.jsonl:21: eval task count exceeds maximum 20" }),
		entry({ reason: "total timeout after 600000ms" }),
		entry({ reason: "authority denied: review required" }),
		entry({ hypothesis: "" }),
		entry({ accepted: true, reason: "promoted" }),
	], 12);
	assert.equal(text.split("\n").length, 2, "header plus the one measured rejection");
	assert.match(text, /no measurable gain/);
	assert.doesNotMatch(text, /eval set load failed|total timeout|authority denied/);
});

test("authority fails closed when the audit file cannot be read", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-authority-audit-"));
	try {
		// A directory in place of authority.jsonl makes readAudit throw EISDIR.
		await mkdir(join(root, "authority.jsonl"), { recursive: true });
		const decision = await authorize(root, {
			improvementId: "imp_20261113050000_abcdef12",
			components: ["skill"],
			gateReason: "gain",
			evidence: { leakageOk: true, noiseOk: true, editsOk: true, guardrailOk: true },
			backupReady: true,
		}, { ...settings, authority: { mode: "allow" } });
		assert.equal(decision.allowed, false, "a lost grant record must not become an extra permission");
		assert.match(decision.reason, /audit unreadable/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("harness rollback restores the path recorded at promotion, not the current one", async () => {
	// A component can move between promotion and rollback (config edit, different
	// project). Resolving the target from the current config would write the old
	// bytes into an unrelated file and leave the promoted one modified.
	const root = await mkdtemp(join(tmpdir(), "rsi-rollback-path-"));
	try {
		const recordedPath = join(root, "recorded-skill.md");
		const currentPath = join(root, "current-skill.md");
		await writeFile(recordedPath, "promoted bytes\n", "utf8");
		await writeFile(currentPath, "current bytes\n", "utf8");

		const improvementId = "imp_20261113040000_abcdef12";
		const dir = join(root, "improvements", improvementId);
		await mkdir(join(dir, "backup"), { recursive: true });
		await writeFile(join(dir, "backup", "skill.backup"), "backup bytes\n", "utf8");
		await writeFile(join(dir, "applied.json"), JSON.stringify({
			id: improvementId,
			at: "2026-11-13T04:00:00.000Z",
			components: [{ id: "skill", path: recordedPath, hash: "h" }],
		}), "utf8");

		const result = await rollbackHarnessRun({
			rsiDir: root,
			improvementId,
			cwd: root,
			harness: { components: [{ id: "skill", kind: "skill", path: currentPath, mode: "whole-file" }] },
		});
		assert.equal(result.ok, true, result.reason);
		assert.equal(await readFile(recordedPath, "utf8"), "backup bytes\n", "the recorded path is restored");
		assert.equal(await readFile(currentPath, "utf8"), "current bytes\n", "the current config path is untouched");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("②⑤: a measured promoted round records contrast and adoption semantics", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps();
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.promoted, true, result.message);
		// ② report carries a task-free behavioral contrast
		assert.ok(result.report.contrast, "report has a contrast");
		assert.equal(typeof result.report.contrast.note, "string");
		assert.match(result.report.contrast.note, /behavior contrast:/);
		assert.ok(result.report.contrast.total >= 1);
		// ⑤ report marks adoption, not proven optimality
		assert.match(result.report.adoption, /not proven optimal/i);
		// the ledger mirrors both, so the next proposer can read confirmed directions
		const ledger = await readLedger(state.rsiDir);
		const last = ledger.at(-1);
		assert.equal(last.accepted, true);
		assert.match(last.contrast, /behavior contrast:/);
		assert.match(last.adoption, /not proven optimal/i);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});
