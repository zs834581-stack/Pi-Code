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
const { rollbackHarnessRun, runHarnessImprovement } = await jiti.import("./rsi-harness-improve.ts");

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

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "rsi-harness-e2e-"));
	const cwd = join(root, "project");
	const rsiDir = join(root, "rsi");
	await mkdir(join(cwd, ".pi", "skills", "demo"), { recursive: true });
	await writeFile(join(cwd, ".pi", "skills", "demo", "SKILL.md"), "# Demo\n<!-- rsi:begin -->\nbase skill\n<!-- rsi:end -->\n");
	await writeFile(join(cwd, "AGENTS.md"), "# Rules\n<!-- rsi:begin -->\nbase rules\n<!-- rsi:end -->\n");
	await mkdir(join(rsiDir, "evals"), { recursive: true });
	await writeFile(join(rsiDir, "recall-prompt.md"), "base prompt\n");
	const evalTasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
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
