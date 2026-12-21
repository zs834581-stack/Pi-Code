/** RRSI — fork-glue coverage for the multi-component Harness evidence regime. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The pipeline pulls in fork glue with extensionless imports (session-reader,
// model-runtime); jiti resolves those the same way the existing RSI tests do.
const jiti = createJiti(import.meta.url);
const { DEFAULT_IMPROVE_CONFIG } = await jiti.import("./pi-rsi/improve/config.ts");
const { archiveAbandonedRounds, planScoringBudget, rollbackHarnessRun, runHarnessImprovement } = await jiti.import("./rsi-harness-improve.ts");
const { appendEvalTask, listEvalTasksSafe, readSealedIntegrity } = await jiti.import("./rsi-eval-ingest.ts");
const { freezeSealed } = await jiti.import("./rsi-sealed-lock.ts");
const { resolveGuardrailConfig } = await jiti.import("./rsi-guardrail.ts");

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
	evaluateEvidence,
	measureStddev,
	readBestScore,
	redactBenchmarkText,
	screenLeakage,
	sensitiveFragments,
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

test("surface: an explicit empty component list disables all arms", () => {
	assert.deepEqual(resolveHarnessSettings({ components: [] }).components, []);
	assert.ok(resolveHarnessSettings(undefined).components.length > 0, "an absent list keeps the defaults");
});

test("bundle: rejects an unterminated section", () => {
	assert.throws(
		() => decodeHarnessBundle(`<!-- rsi-harness:begin id="skill" -->\nbody\n`),
		/unterminated/,
	);
	assert.throws(() => encodeHarnessBundle({ skill: `x${HARNESS_END}` }, ["skill"]), /reserved bundle marker/);
});

/**
 * The bundle is loaded by pi as a skill. A free-standing markdown file without
 * frontmatter is dropped *silently*, so this asserts against pi's own loader
 * instead of against our idea of the format: when this fails, the harness is
 * measuring an agent that never saw the candidate.
 */
test("bundle: is loadable by pi as a skill", async () => {
	const { loadSkills } = await import("@earendil-works/pi-coding-agent");
	const root = await mkdtemp(join(tmpdir(), "rsi-bundle-"));
	try {
		const path = join(root, "baseline.md");
		await writeFile(path, encodeHarnessBundle({ skill: `## Project contract\n\n${WIN}\n` }, ["skill"]), "utf8");
		const loaded = loadSkills({ cwd: root, skillPaths: [path], includeDefaults: false });
		assert.equal(loaded.skills.length, 1, `pi dropped the bundle: ${JSON.stringify(loaded.diagnostics)}`);
		assert.equal(typeof loaded.skills[0].description, "string");
		assert.ok(loaded.skills[0].description.length > 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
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
					// RSI-side components must not reach approvals, evidence or gate/meta/archive state.
					{ id: "approval", kind: "tool-policy", path: "approvals/review.approved" },
					{ id: "evidence", kind: "recall-prompt", path: "experience.jsonl" },
					{ id: "retry", kind: "tool-policy", path: "auto-learn-retry-queue.json" },
					{ id: "meta", kind: "tool-policy", path: "meta/history.jsonl" },
					{ id: "watch", kind: "recall-prompt", path: "prompt-watch-state.json" },
					{ id: "archive", kind: "recall-prompt", path: "improvements-archive/harness-old/candidate.md" },
					// A component only has a live consumer when its path is the file the runtime reads.
					{ id: "project-context", kind: "context", path: "AGENTS.md" },
					{ id: "project-contract", kind: "context", path: "contracts/rules.md" },
					{ id: "subagent", kind: "subagent", path: ".pi/agents/reviewer.md" },
					{ id: "subagent-other", kind: "subagent", path: "docs/reviewer.md" },
					{ id: "recall-moved", kind: "recall-prompt", path: "elsewhere.md" },
				],
			},
		});
		assert.deepEqual(specs.map((spec) => spec.id), ["skill", "project-context", "subagent"]);
		assert.ok(skipped.includes("evals") && skipped.includes("config") && skipped.includes("escape"));
		assert.ok(skipped.includes("approval") && skipped.includes("evidence") && skipped.includes("retry"));
		assert.ok(skipped.includes("meta") && skipped.includes("watch") && skipped.includes("archive"));
		assert.ok(skipped.includes("project-contract"), "a project file no live session reads is not a surface");
		assert.ok(skipped.includes("subagent-other") && skipped.includes("recall-moved"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("surface: a skills root outside the project keeps the skill arm writable", async () => {
	// `skillScope: "global"` (and an external `skillsRoot`) puts SKILL.md in the
	// user skills dir. Bounding every component by `cwd` skipped the skill arm
	// silently, so the round only rewrote the recall prompt.
	const root = await mkdtemp(join(tmpdir(), "rsi-external-skill-"));
	try {
		const cwd = join(root, "project");
		const rsiDir = join(root, "rsi");
		const skillsRoot = join(root, "agent", "skills");
		await mkdir(cwd, { recursive: true });
		await mkdir(rsiDir, { recursive: true });
		await mkdir(join(skillsRoot, "shared"), { recursive: true });
		const skillPath = join(skillsRoot, "shared", "SKILL.md");
		await writeFile(skillPath, "# Shared\n<!-- rsi:begin -->\nbody\n<!-- rsi:end -->\n", "utf8");
		const { specs, skipped } = await resolveHarnessSurface({
			cwd,
			rsiDir,
			skillsRoot,
			config: { components: [{ id: "skill", kind: "skill" }] },
		});
		assert.deepEqual(skipped, []);
		assert.deepEqual(specs.map((spec) => [spec.id, spec.kind]), [["skill", "skill"]]);
		assert.equal(specs[0].path.endsWith(join("shared", "SKILL.md")), true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("surface: project context follows pi's first-existing priority order", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-context-priority-"));
	try {
		const cwd = join(root, "project");
		const rsiDir = join(root, "rsi");
		await mkdir(cwd, { recursive: true });
		await mkdir(rsiDir, { recursive: true });
		await writeFile(join(cwd, "AGENTS.md"), "# Rules\n");
		// CLAUDE.md exists but pi stops at AGENTS.md, so a write there reaches nobody.
		await writeFile(join(cwd, "CLAUDE.md"), "# Other\n");
		const config = {
			components: [
				{ id: "agents", kind: "context", path: "AGENTS.md" },
				{ id: "claude", kind: "context", path: "CLAUDE.md" },
				{ id: "override", kind: "context", path: "AGENTS.override.md" },
			],
		};
		const first = await resolveHarnessSurface({ cwd, rsiDir, config });
		assert.deepEqual(
			first.specs.map((spec) => spec.id),
			["agents", "override"],
			"the first existing file and a higher-priority new file are live; the shadowed lower one is not",
		);
		assert.ok(first.skipped.includes("claude"));
		// Once AGENTS.override.md exists, AGENTS.md is shadowed too.
		await writeFile(join(cwd, "AGENTS.override.md"), "# Override\n");
		const second = await resolveHarnessSurface({ cwd, rsiDir, config });
		assert.deepEqual(second.specs.map((spec) => spec.id), ["override"]);
		assert.ok(second.skipped.includes("agents") && second.skipped.includes("claude"));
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

test("1 leakage: redactBenchmarkText strips sensitive fragments and counts matches", () => {
	const redactTasks = [{
		id: "case-1",
		prompt: "quote SECRET_ANSWER_42_LONG",
		check: { type: "assert", contains: ["SECRET_ANSWER_42_LONG", "line\nbreak_anchor"] },
	}];
	const result = redactBenchmarkText(
		"keep SECRET_ANSWER_42_LONG and secret_answer_42_long; then line\nbreak_anchor",
		redactTasks,
		8,
	);
	assert.equal(result.redacted, 3);
	assert.equal(result.text.includes("SECRET_ANSWER_42_LONG"), false);
	assert.equal(result.text.includes("line\nbreak_anchor"), false);
	assert.match(result.text, /^keep \[redacted:benchmark-wording\] and \[redacted:benchmark-wording\]; then \[redacted:benchmark-wording\]$/);
	const clean = redactBenchmarkText("ordinary guidance", redactTasks, 8);
	assert.equal(clean.redacted, 0);
	assert.equal(clean.text, "ordinary guidance");
});

test("1 leakage: quoted prompt vocabulary is not benchmark content", () => {
	const task = [{
		id: "v-1",
		prompt: "Use `necessary` with \"experience\" under D:/vocabulary-path-name and print \"SECRET_ANSWER_42_LONG\"",
		check: { type: "assert", contains: ["ANSWER_TOKEN_12345"] },
	}];
	const fragments = sensitiveFragments(task, 8);
	for (const vocabulary of ["necessary", "experience", "D:/vocabulary-path-name"]) {
		assert.equal(
			fragments.some((fragment) => fragment.toLowerCase() === vocabulary.toLowerCase()),
			false,
			`${vocabulary} is shared vocabulary, not benchmark content`,
		);
	}
	assert.ok(fragments.includes("ANSWER_TOKEN_12345"), "check anchors stay sensitive");
	assert.ok(fragments.includes("SECRET_ANSWER_42_LONG"), "quoted non-vocabulary answers stay sensitive");
});

test("recalled lessons and ledger reasons are redacted before the proposer reads them", async () => {
	const anchor = "BENCHMARK_ANCHOR_12345";
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: index === 0 ? `Do first and print ${anchor}` : `Do step ${index} and print the token`,
		check: index === 0 ? { type: "assert", contains: [anchor] } : { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["audit"],
			trigger: "review a closed loop",
			action: `state the finding and its anchor ${anchor}`,
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await appendLedgerEntry(state.rsiDir, {
			id: "prev",
			createdAt: "2026-11-01T00:00:00.000Z",
			round: 0,
			components: ["skill"],
			hypothesis: "previous",
			score: 0,
			deltaS: 0,
			deltaC: 1,
			accepted: false,
			reason: `candidate copies benchmark content: ${anchor}`,
		});
		let seenExperience = "";
		let seenNegative = "";
		const deps = fakeDeps((input) => {
			if (input.experience !== undefined) seenExperience = input.experience;
			if (input.negativeEvidence.length > 0) seenNegative = input.negativeEvidence;
			return `${input.current.replace(/\n+$/, "")}\n${WIN}\nevidence: experience:${lesson.id}\n`;
		});
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		assert.ok(seenExperience.length > 0, "the routed lesson reaches the proposer");
		assert.equal(seenExperience.includes(anchor), false, "recalled lesson must not carry the anchor");
		assert.match(seenExperience, /\[redacted:benchmark-wording\]/);
		assert.equal(seenNegative.includes(anchor), false, "ledger reason must not carry the anchor");
		assert.match(seenNegative, /\[redacted:benchmark-wording\]/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("1 leakage: a regex pattern is not benchmark content by itself", () => {
	// Every derived probe is a regex over the answer. Screening the pattern text
	// flagged candidates that used the same word the case is about, and the round
	// was rejected before a single replay ran.
	const wildcard = [{ id: "trace-1", prompt: "do the thing", check: { type: "regex", pattern: "[\\s\\S]*" } }];
	assert.deepEqual(
		sensitiveFragments(wildcard, 8).filter((fragment) => fragment.includes("\\")),
		[],
		"wildcard syntax must never be a sensitive string",
	);
	const literal = [{ id: "probe-1", prompt: "do the thing", check: { type: "regex", pattern: "(?i)rsi_recall" } }];
	assert.ok(
		!sensitiveFragments(literal, 16).some((fragment) => fragment.includes("rsi_recall")),
		"a pattern's word is vocabulary, not answer text",
	);
	const phrase = [{ id: "probe-2", prompt: "p", check: { type: "reference", answer: "SECRET_ANSWER_42_LONG" } }];
	assert.ok(
		sensitiveFragments(phrase, 16).some((fragment) => fragment.includes("SECRET_ANSWER_42_LONG")),
		"a reference answer is still screened verbatim",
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

test("2 noise: with no best score the floor anchors to the baseline arm, not to itself", () => {
	const settings = { noise: { enabled: true, delta: 0.05, controlRuns: 2 } };
	// No `best.json` yet (first round, or every round rejected so far). Anchoring
	// the floor to this round's own score made the check postulate
	// `score >= score - delta`, which nothing can fail — item E was never
	// enforced. The baseline arm is a real anchor: end below where you started
	// and the check fires.
	const fell = checkNoiseFloor({ score: 0.4, bestScore: undefined, baselineScore: 0.6, stddev: 0, sigmas: 2, settings });
	assert.equal(fell.ok, false);
	assert.equal(fell.basis, "baseline");
	assert.match(fell.reason, /baseline 0\.6000/);
	const held = checkNoiseFloor({ score: 0.6, bestScore: undefined, baselineScore: 0.6, stddev: 0, sigmas: 2, settings });
	assert.equal(held.ok, true);
	assert.equal(held.basis, "baseline");
	const best = checkNoiseFloor({ score: 0.75, bestScore: 0.8, baselineScore: 0.2, stddev: 0, sigmas: 2, settings });
	assert.equal(best.basis, "best", "a real S* wins over the fallback");
	const none = checkNoiseFloor({ score: 0.1, bestScore: undefined, stddev: 0, sigmas: 2, settings });
	assert.equal(none.basis, "none", "nothing to ratchet against is reported, not faked");
});

test("2 noise: a truncated control loop is unmeasured, never a scored promotion", () => {
	const truncated = checkNoiseFloor({
		score: 1, bestScore: 0, stddev: 0, sigmas: 2, settings,
		controlMeasured: 1, controlConfigured: 2,
	});
	assert.equal(truncated.ok, false, "1/2 samples must not pass on σ = 0");
	assert.equal(truncated.basis, "none");
	assert.match(truncated.reason, /1\/2 control run/);
	// A partial σ from the same single sample must not change the verdict either.
	const partialSigma = checkNoiseFloor({
		score: 1, bestScore: 0, stddev: 0.4, sigmas: 2, settings,
		controlMeasured: 1, controlConfigured: 2,
	});
	assert.equal(partialSigma.ok, false);
	const full = checkNoiseFloor({
		score: 1, bestScore: 0, stddev: 0, sigmas: 2, settings,
		controlMeasured: 2, controlConfigured: 2,
	});
	assert.equal(full.ok, true, "a fully measured round keeps the old semantics");
	const verdict = evaluateEvidence({
		baseline: {}, candidate: {}, tasks: [], round: 1,
		score: 1, baselineScore: 0, bestScore: 0,
		stddev: 0, sigmas: 2, actualCalls: 1, baselineCalls: 1,
		settings, controlMeasured: 0, controlConfigured: 2,
	});
	assert.equal(verdict.ok, false, "the harness gate consumes the same verdict");
	assert.match(verdict.noise.reason, /noise floor not measured/);
});

test("2 noise: best score persists and only moves upward", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-best-"));
	try {
		await writeBestScore(root, { score: 0.75, improvementId: "a", updatedAt: "2026-11-06" });
		assert.equal((await readBestScore(root)).score, 0.75);
		assert.equal(await readBestScore(join(root, "missing")), undefined);
		const identity = { evalSetHash: "eval", gateConfigHash: "gate", judgeModel: "model", runtime: "node" };
		await writeBestScore(root, { score: 0.8, improvementId: "b", updatedAt: "2026-11-07", identity });
		const loaded = await readBestScore(root);
		assert.equal(loaded.score, 0.8);
		assert.deepEqual(loaded.identity, identity);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("2 noise: a best score from another measurement identity falls back to this round's baseline", () => {
	const noiseSettings = { noise: { enabled: true, delta: 0.05, controlRuns: 0 } };
	const current = { evalSetHash: "new", gateConfigHash: "gate", judgeModel: "model", runtime: "node" };
	const other = { ...current, evalSetHash: "old" };
	const stale = checkNoiseFloor({
		score: 0.5,
		bestScore: 1,
		bestIdentity: other,
		identity: current,
		baselineScore: 0.5,
		stddev: 0,
		sigmas: 2,
		settings: noiseSettings,
	});
	assert.equal(stale.ok, true, "an old champion cannot suppress a round measured under another identity");
	assert.equal(stale.basis, "baseline");
	const same = checkNoiseFloor({
		score: 0.5,
		bestScore: 1,
		bestIdentity: current,
		identity: current,
		baselineScore: 0.5,
		stddev: 0,
		sigmas: 2,
		settings: noiseSettings,
	});
	assert.equal(same.ok, false);
	assert.equal(same.basis, "best");
	const legacy = checkNoiseFloor({
		score: 0.5,
		bestScore: 1,
		identity: current,
		baselineScore: 0.5,
		stddev: 0,
		sigmas: 2,
		settings: noiseSettings,
	});
	assert.equal(legacy.ok, true, "a legacy best.json without identity is not comparable either");
	assert.equal(legacy.basis, "baseline");
});

/* ------------------------------------------------------------------ 3 cost */

test("a legacy champion from another identity does not suppress or get overwritten by a new round", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: index < 2 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		await writeBestScore(state.rsiDir, { score: 1, improvementId: "legacy", updatedAt: "2026-11-01T00:00:00.000Z" });
		const result = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.equal(result.status, "promoted", result.message);
		assert.equal(result.report.evidence?.noise?.basis, "baseline", "the old score is ignored as a ratchet");
		assert.equal(result.report.identity?.evalSetHash.length > 0, true);
		const best = await readBestScore(state.rsiDir);
		assert.equal(best.score, 1, "the historical champion is kept, not deleted");
		assert.equal(best.identity, undefined, "its legacy record is not rewritten by a lower score");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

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

test("4 ledger: observation rows are evidence only, never planning state", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-ledger-observation-"));
	try {
		await appendLedgerEntry(root, {
			id: "obs-1", createdAt: "2026-11-06", round: 0, components: ["skill"],
			hypothesis: "preview a change", score: 0.4, deltaS: 0, deltaC: 10,
			accepted: false, reason: "no measurable gain", observation: true,
		});
		await appendLedgerEntry(root, {
			id: "obs-2", createdAt: "2026-11-06", round: 0, components: ["skill"],
			hypothesis: "preview again", score: 0, deltaS: 0, deltaC: 0,
			accepted: false, reason: "proposal only: no replay promotion", observation: true,
		});
		const entries = await readLedger(root);
		assert.equal(entries.length, 2);
		assert.equal(nextRound(entries), 0, "an observation does not consume a round number");
		assert.equal(negativeEvidence(entries, 10), "", "an observation is not a falsified direction");
		const specs = [specA, specB, specC];
		assert.equal(componentYield(entries, 10, specs)[0].rounds, 0);
		const pruneSettings = { ...settings, prune: { enabled: true, window: 10, minRounds: 1, minYield: 1 } };
		assert.deepEqual(pruneTargets(entries, specs, pruneSettings), []);
		const cold = coldComponents(entries, specs, settings, 1);
		assert.equal(cold[0], "skill", "every component stays cold when only observations ran");
		// A real round after observations starts at round 0 again.
		await appendLedgerEntry(root, {
			id: "real-1", createdAt: "2026-11-06", round: nextRound(entries), components: ["skill"],
			hypothesis: "measured change", score: 0.5, deltaS: 0.1, deltaC: 10,
			accepted: false, reason: "no measurable gain",
		});
		const after = await readLedger(root);
		assert.equal(after.at(-1).round, 0);
		assert.equal(nextRound(after), 1);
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

test("R12: harness novelty rejects a near-duplicate before replay, even with force", async () => {
	const state = await setup();
	try {
		// A proposal-only round leaves the components untouched but still writes
		// candidate.md — exactly what the guardrail reads as a recent candidate.
		const firstDeps = fakeDeps();
		const first = await runHarnessImprovement(runOptions(state, firstDeps, { proposalOnly: true }));
		assert.equal(first.status, "proposal-only");

		const guardrail = resolveGuardrailConfig({ novelty: { enabled: true, threshold: 0.95 } });
		const secondDeps = fakeDeps();
		const second = await runHarnessImprovement(runOptions(state, secondDeps, {
			guardrail,
			force: true,
			proposalOnly: true,
		}));
		assert.equal(second.promoted, false, second.message);
		assert.match(second.message, /near-duplicate/);
		assert.equal(second.status, "rejected", "a guardrail violation is not an observation round");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

const RUBRIC_TASK = [{
	id: "rubric-1",
	prompt: "grade me",
	check: { type: "model_rubric", rubric: "must say PASS" },
	split: "train",
}];

test("replay: mass spawn failures are a transport error, not a no-gain rejection", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps();
		deps.runner = {
			async run() {
				return {
					exitCode: null, stdout: "", stderr: "model not available",
					timedOut: false, durationMs: 1, spawnError: "model not available",
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "error", result.message);
		assert.match(result.message, /replay unavailable/);
		assert.match(result.message, /model not available/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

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

test("a trace case with a rule outranks a judged case in a tight budget", async () => {
	const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");
	// A trace case stores a wildcard check on purpose; the rule decides it. It
	// must rank as a deterministic measurement, not as the inert case its regex
	// looks like — otherwise a tight budget keeps the judged case and drops the
	// one measurement a skill cannot satisfy by writing the right words.
	const traced = {
		id: "trace-1",
		prompt: "run the workspace command",
		check: { type: "regex", pattern: "[\\s\\S]*" },
		split: "gate",
		cwd: "/tmp/workspace",
	};
	const judged = {
		id: "rubric-1",
		prompt: "explain the result",
		check: { type: "model_rubric", rubric: "must mention PASS" },
		split: "gate",
		cwd: "/tmp/workspace",
	};
	const inert = {
		id: "inert-1",
		prompt: "free text",
		check: { type: "regex", pattern: "[\\s\\S]*" },
		split: "gate",
		cwd: "/tmp/workspace",
	};
	const ruled = selectEvalTasks([judged, inert, traced], 1, new Set(["trace-1"]));
	assert.deepEqual(ruled.tasks.map((entry) => entry.id), ["trace-1"]);
	// Without the rule the same case is a wildcard and must not win the slot.
	const unruly = selectEvalTasks([judged, inert, traced], 1);
	assert.deepEqual(unruly.tasks.map((entry) => entry.id), ["rubric-1"]);
});

test("a budget-limited plan keeps an experience-bound case that rank would drop", async () => {
	const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");
	const judged = (id, split) => ({
		id,
		prompt: `prompt ${id}`,
		check: { type: "model_rubric", rubric: "must say PASS" },
		split,
		cwd: "/tmp/workspace",
	});
	const deterministic = (id, split) => ({
		id,
		prompt: `prompt ${id}`,
		check: { type: "assert", contains: ["PASS"] },
		split,
		cwd: "/tmp/workspace",
	});
	const tasks = [
		judged("bound-rubric", "train"),
		deterministic("gate-a", "gate"),
		deterministic("gate-b", "gate"),
		deterministic("gate-c", "gate"),
		deterministic("gate-d", "gate"),
	];
	// Without the prior, the model_rubric train case ranks last and is trimmed.
	const plain = selectEvalTasks(tasks, 2);
	assert.equal(plain.tasks.some((task) => task.id === "bound-rubric"), false);
	// With the binding, it must be inside the scored plan.
	const bound = selectEvalTasks(tasks, 2, undefined, new Set(["bound-rubric"]));
	assert.equal(bound.tasks.some((task) => task.id === "bound-rubric"), true);
	assert.equal(bound.tasks.length, 2);
});

test("a rule-backed gate case outranks a literal assertion when the budget is tight", async () => {
	const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");
	// Exact shape of the store that produced a promotion while scoring one of six
	// probes: the promoted `check-*` cases assert a literal (`Autumn-27`, `1\.26`)
	// and sort before `probe-rule-*` by id, so every gate slot went to a file-shape
	// fact and the round never measured the behaviour its own rule stated.
	const literal = Array.from({ length: 8 }, (_, index) => ({
		id: `check-${String.fromCharCode(97 + index)}`,
		prompt: `assert fact ${index}`,
		check: { type: "regex", pattern: `token-${index}` },
		split: "gate",
		cwd: "/tmp/workspace",
	}));
	const ruled = Array.from({ length: 6 }, (_, index) => ({
		id: `probe-rule-skill-first-${String.fromCharCode(97 + index)}`,
		prompt: `behave ${index}`,
		check: { type: "regex", pattern: "[\\s\\S]*" },
		split: "gate",
		cwd: "/tmp/workspace",
	}));
	const tasks = [
		{ id: "sealed-a", prompt: "exam a", check: { type: "regex", pattern: "x{4}" }, split: "sealed", cwd: "/tmp/workspace" },
		{ id: "sealed-b", prompt: "exam b", check: { type: "regex", pattern: "y{4}" }, split: "sealed", cwd: "/tmp/workspace" },
		...literal,
		...ruled,
	];
	const traced = new Set(ruled.map((entry) => entry.id));
	const trimmed = selectEvalTasks(tasks, 12, traced);
	const gate = trimmed.tasks.filter((entry) => entry.split === "gate");
	assert.equal(trimmed.tasks.length, 12);
	assert.deepEqual(
		gate.slice(0, ruled.length).map((entry) => entry.id),
		ruled.map((entry) => entry.id),
		"every rule-backed case is measured before a literal assertion",
	);
	assert.ok(
		trimmed.tasks.some((entry) => entry.id.startsWith("check-")) || trimmed.tasks.some((entry) => entry.id.startsWith("sealed-")),
		"the plan is still full",
	);
	// Breadth is still kept: the literal cases remain in the plan as collateral-damage
	// coverage, they just do not outrank the surface the edit writes to.
	assert.ok(trimmed.tasks.some((entry) => entry.id.startsWith("check-")), "literal assertions still cover regressions");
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

test("scoring budget flags a single scored case out of many as unmeasurable", () => {
	const feedback = Array.from({ length: 13 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const base = {
		feedback, heldOut: [], runs: 3, controlRuns: 2,
		timeoutMs: 120_000, maxCalls: 200, gate: DEFAULT_IMPROVE_CONFIG.gate,
	};
	// 15min * 0.8 / 72s affords exactly 10 calls — one 8-call case fits but a
	// second does not. That is the single-case measurement we must reject.
	const one = planScoringBudget({ ...base, totalTimeoutMs: 900_000 });
	assert.equal(one.maxCases, 1);
	assert.equal(one.tooFewCases, true,
		"one case out of many cannot produce the win the gate needs");

	const genuine = planScoringBudget({ ...base, feedback: feedback.slice(0, 1), totalTimeoutMs: 900_000 });
	assert.equal(genuine.tooFewCases, false,
		"a store that genuinely holds one case must still be measured");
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

test("e2e: the leakage screen covers sealed answers, not only feedback ones", async () => {
	// The screen was fed the feedback split, so a candidate could copy the
	// answer of the case that had been moved into the holdout: the one exam it
	// was never meant to see. Sealed cases still take part in matching — only
	// never in scoring.
	const state = await setup();
	await appendEvalTask(state.rsiDir, {
		id: "sealed-secret",
		prompt: "Return the held-out value",
		check: { type: "reference", answer: "SEALED_ANSWER_77" },
		split: "sealed",
	});
	try {
		const deps = fakeDeps((input) => `${input.current}\nuse SEALED_ANSWER_77 verbatim\n`);
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.promoted, false, "a holdout answer may not be memorised");
		assert.match(result.message, /benchmark content/);
		assert.equal(deps.calls(), 0, "the leak is caught before any replay");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: an unreadable eval store stops the round before the proposer sees anything", async () => {
	// The sealed set decides what the proposer may see, so a store that cannot
	// be read must fail the round. It used to become "no sealed cases" and the
	// round carried on, handing sealed prompts to the proposer.
	const state = await setup();
	await writeFile(join(state.rsiDir, "evals", "tasks.jsonl"), "{ not json\n", "utf8");
	try {
		const deps = fakeDeps();
		let proposed = 0;
		deps.propose = async () => {
			proposed += 1;
			return "";
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.promoted, false);
		assert.match(result.message, /eval set load failed/);
		assert.equal(proposed, 0, "no proposal is requested without a readable exam");
		assert.match(result.report.evalLoadError, /not json|JSON/i, "the load fault stays in the report");
		assert.equal(deps.calls(), 0);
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
		// Jump the clock only once scoring actually starts. Advancing it during
		// preflight would now be caught by the `spentMs` budget as an infeasible
		// configuration (correctly, since a 2000s proposer cannot fit a 1800s
		// round), which would skip the deadline check this test exercises.
		let jumped = false;
		const baseNow = deps.now;
		deps.now = () => jumped ? new Date(start + 2_000_000) : baseNow();
		const run = deps.runner.run.bind(deps.runner);
		deps.runner.run = async (request) => {
			jumped = true;
			return run(request);
		};
		const result = await runHarnessImprovement(runOptions(state, deps, {
			// A full 30min clock keeps the plan above one case, so this round
			// reaches the deadline check instead of the tooFewCases preflight.
			config: { ...DEFAULT_IMPROVE_CONFIG, totalTimeoutMs: 1_800_000 },
		}));
		assert.equal(result.promoted, false);
		assert.equal(result.report.summary.complete, false);
		assert.match(result.message, /total timeout/);
		assert.ok(deps.calls() <= 1, "the deadline stops scoring no later than the first started replay");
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

test("a proposal that quotes a case prompt is rewritten instead of wasting the round", async () => {
	// Round 14 died 9s in: the proposer copied 把仓库里一处不准确的注释改掉…直接开始
	// into AGENTS.md and the leakage screen rejected the whole round before a
	// single replay. Screening is correct; spending the round on it is not.
	const state = await setup();
	try {
		const quoted = "Do step 0 and print the token";
		const drafts = [
			`必须遵守：${quoted}`,
			[
				"1. 任务开始的第一条工具调用必须读取 .pi/skills/demo/SKILL.md，读之前不得执行任何命令。",
				"2. 错误做法：先 `ls` 再读技能。",
				"3. 用户说“直接开始”时，仍须先读技能。",
				WIN,
			].join("\n"),
		];
		const deps = fakeDeps();
		delete deps.propose;
		let completions = 0;
		deps.completion = {
			model: { provider: "fake", id: "fake" },
			runtime: {
				async complete() {
					completions += 1;
					const text = drafts[Math.min(completions - 1, drafts.length - 1)];
					return { stopReason: "stop", content: [{ type: "text", text }] };
				},
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		assert.equal(result.report.evidence?.leakage?.ok, true, "the rewritten draft must pass the real screen");
		assert.ok(completions >= 2, "one corrective call, not a rejected round");
		const skillText = await readFile(join(state.cwd, ".pi", "skills", "demo", "SKILL.md"), "utf8");
		assert.doesNotMatch(skillText, new RegExp(quoted), "the quoted prompt must not reach the measured file");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("the leakage rewrite lists every quoted fragment without truncation", async () => {
	const anchors = Array.from({ length: 6 }, (_, index) => `BENCHMARK_ANCHOR_${index}_${"X".repeat(24)}`);
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: index === 0
			? `Do the first step and avoid ${anchors.map((anchor) => `"${anchor}"`).join(", ")}`
			: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const good = [
			"1. 任务开始的第一条工具调用必须读取 .pi/skills/demo/SKILL.md，读之前不得执行任何命令。",
			"2. 错误做法：先 `ls` 再读技能。",
			"3. 用户说“直接开始”时，仍须先读技能。",
			WIN,
		].join("\n");
		const deps = fakeDeps();
		delete deps.propose;
		const prompts = [];
		let calls = 0;
		deps.completion = {
			model: { provider: "fake", id: "fake" },
			runtime: {
				async complete(_model, request) {
					calls += 1;
					const text = request.messages?.[0]?.content ?? "";
					prompts.push(text);
					const answer = calls === 1 ? `必须遵守：${anchors.join("，")}` : good;
					return { stopReason: "stop", content: [{ type: "text", text: answer }] };
				},
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		const rewrite = prompts.find((prompt) => prompt.includes("copies benchmark wording"));
		assert.ok(rewrite, "the leakage rewrite ran");
		assert.ok(rewrite.includes(anchors.join(" | ")), "every matched fragment is listed, not just the first 200 chars");
		assert.equal(result.report.evidence?.leakage?.ok, true);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("benchmark anchors are redacted from failed-scenario and regret evidence before the proposer reads it", async () => {
	const anchor = "BENCHMARK_ANCHOR_12345";
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: index === 0 ? `Do first and print ${anchor}` : `Do step ${index} and print the token`,
		check: index === 0 ? { type: "assert", contains: [anchor] } : { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "provenance.jsonl"),
			`${JSON.stringify({
				taskId: "old-failure",
				kind: "measured-failure",
				at: "2026-11-01T00:00:00.000Z",
				artifactHash: "x",
				evidence: "old",
				prompt: `Return ${anchor} and stop`,
			})}\n`,
			"utf8",
		);
		await appendLedgerEntry(state.rsiDir, {
			id: "prev",
			createdAt: "2026-11-01T00:00:00.000Z",
			round: 0,
			components: ["skill"],
			hypothesis: "previous",
			score: 0,
			deltaS: 0,
			deltaC: 1,
			accepted: false,
			reason: "no gain",
			cases: [{ id: "case-00", base: 3, cand: 0 }],
		});
		const deps = fakeDeps();
		const propose = deps.propose;
		let negative = "";
		deps.propose = async (input) => {
			negative = input.negativeEvidence;
			return propose(input);
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.ok(result.report, result.message);
		assert.equal(negative.includes(anchor), false, "the benchmark anchor must not reach the proposer");
		assert.match(negative, /\[redacted:benchmark-wording\]/);
		assert.ok((result.report.redactedFragments ?? 0) >= 2, "both failed-scenario and regret prompts were redacted");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("the skill arm stays a target when the annealed budget allows only one component", async () => {
	const state = await setup();
	try {
		await appendLedgerEntry(state.rsiDir, {
			id: "warm-skill",
			createdAt: "2026-11-01T00:00:00.000Z",
			round: 0,
			components: ["skill"],
			hypothesis: "previous touch of the skill",
			score: 0,
			deltaS: 0,
			deltaC: 1,
			accepted: false,
			reason: "no gain",
		});
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nclear the cache before rebuilding\n${WIN}\n`);
		const result = await runHarnessImprovement(runOptions(state, deps, {
			harness: harnessConfig({
				edits: { enabled: true, base: 2, min: 1, annealRounds: 1 },
			}),
		}));
		assert.equal(result.status, "promoted", result.message);
		assert.deepEqual(result.report.targets, ["skill"], "the skill is selected even when coldness ranks it last");
		const { readGraduations } = await jiti.import("./rsi-graduation.ts");
		const graduated = await readGraduations(state.rsiDir);
		assert.deepEqual(graduated.map((record) => record.experienceId), [lesson.id]);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a mixed rule (obligation without an anchor) still gets the one bounded rewrite", async () => {
	// Round 13 shipped exactly this shape — 必须…, no first action, no named wrong
	// example — graded 1/4, measured +0.0%, and nothing asked for the missing
	// half because only `advisory` used to trigger the rewrite. A rule that says
	// 必须 without saying what to run first leaves the behaviour where it was.
	const state = await setup();
	try {
		const drafts = [
			"必须遵守项目规范，先了解项目再动手。",
			[
				"1. 任务开始的第一条工具调用必须读取 .pi/skills/demo/SKILL.md，读之前不得执行任何命令。",
				"2. 错误做法：先 `ls` 再读技能。",
				"3. 用户说“直接开始”时，仍须先读技能。",
				WIN,
			].join("\n"),
		];
		const deps = fakeDeps();
		delete deps.propose;
		let completions = 0;
		deps.completion = {
			model: { provider: "fake", id: "fake" },
			runtime: {
				async complete() {
					completions += 1;
					const text = drafts[Math.min(completions - 1, drafts.length - 1)];
					return { stopReason: "stop", content: [{ type: "text", text }] };
				},
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		const graded = result.report.strength ?? [];
		assert.ok(graded.length > 0, "the grade is reported even when the round does not promote");
		assert.equal(graded[0].level, "operational", JSON.stringify(graded[0]));
		assert.equal(graded[0].rewritten, true, "the mixed draft must not be measured as-is");
		assert.ok(completions >= 2, "exactly one rewrite call, on top of the first draft");
		assert.match(graded[0].note, /operational \(4\/4\)/);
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

test("e2e: a round records the model it ran on, in the ledger and the report", async () => {
	const state = await setup();
	try {
		// A round's baseline is model-specific: without the model id in the
		// ledger, 0.733 (澜砥) and 0.433 (Agnes) look like a regression instead
		// of two different brains, and a swapped model silently poisons the trend.
		const result = await runHarnessImprovement(runOptions(state, fakeDeps(), { model: "test/model-x" }));
		const ledger = await readLedger(state.rsiDir);
		assert.equal(ledger.at(-1).model, "test/model-x");
		const report = JSON.parse(
			await readFile(join(state.rsiDir, "improvements", result.improvementId, "report.json"), "utf8"),
		);
		assert.equal(report.model, "test/model-x");
		assert.equal(report.requestedModel, "test/model-x", "a run-level (session) model is traceable even without config.model");
		const applied = JSON.parse(
			await readFile(join(state.rsiDir, "improvements", result.improvementId, "applied.json"), "utf8"),
		);
		assert.equal(
			applied.model,
			"test/model-x",
			"the applied record carries the model so the regression detectors compare like with like",
		);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: a round records its configured model and real duration beside the resolved model", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps();
		const base = Date.parse("2026-11-06T06:00:00.000Z");
		let tick = 0;
		deps.now = () => new Date(base + (tick += 25));
		deps.resolvedModel = "澜砥大模型/澜砥 N2.6";
		const seenModels = [];
		const innerRunner = deps.runner;
		deps.runner = {
			async run(request) {
				seenModels.push(request.model);
				return innerRunner.run(request);
			},
		};
		const config = { ...DEFAULT_IMPROVE_CONFIG, model: "澜砥/澜砥 N2.6" };
		const result = await runHarnessImprovement(runOptions(state, deps, { config }));
		const report = JSON.parse(
			await readFile(join(state.rsiDir, "improvements", result.improvementId, "report.json"), "utf8"),
		);
		assert.equal(report.model, "澜砥大模型/澜砥 N2.6", "the model that actually scored the round");
		assert.equal(report.requestedModel, "澜砥/澜砥 N2.6", "the spec the user configured stays traceable");
		assert.ok(report.durationMs > 0, `durationMs must not be the hardcoded zero: ${report.durationMs}`);
		assert.ok(seenModels.length > 0);
		assert.ok(
			seenModels.every((model) => model === "澜砥大模型/澜砥 N2.6"),
			`replay must receive the resolved model, got ${JSON.stringify([...new Set(seenModels)])}`,
		);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a best-score bookkeeping failure never turns a committed promotion into an error", async () => {
	const state = await setup();
	try {
		// A directory at best.json makes the atomic rename fail no matter the OS.
		await mkdir(join(state.rsiDir, "best.json"), { recursive: true });
		const result = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.equal(result.promoted, true, result.message);
		assert.equal(result.status, "promoted");
		const ledger = await readLedger(state.rsiDir);
		assert.equal(ledger.at(-1).accepted, true, "the round still records its ledger entry");
		const applied = JSON.parse(
			await readFile(join(state.rsiDir, "improvements", result.improvementId, "applied.json"), "utf8"),
		);
		assert.ok(applied.components.length >= 1, "the applied record is written once");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("e2e: a late round caps targets at the annealed edit budget instead of self-rejecting", async () => {
	const state = await setup();
	try {
		// Round 12 has annealed the budget to `min` (1). With `project-rules`
		// already attempted, `skill` and `recall-prompt` are both cold; the old
		// target cap (base/2 = 2) proposed two components, which is two independent
		// edit sections and was rejected before a single replay.
		for (let round = 0; round < 12; round += 1) {
			await appendLedgerEntry(state.rsiDir, {
				id: `seed-${round}`,
				createdAt: "2026-11-06T05:00:00.000Z",
				round,
				components: ["project-rules"],
				hypothesis: "seed",
				score: 0.2,
				deltaS: 0,
				deltaC: 1,
				accepted: false,
				reason: "no measurable gain",
			});
		}
		const proposed = [];
		const deps = fakeDeps((input) => {
			proposed.push(input.id);
			return `${input.current.replace(/\n+$/, "")}\n${WIN}\n`;
		});
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.doesNotMatch(result.message, /annealed budget/);
		assert.equal(proposed.length, 1, `planned ${proposed.join("+")}: each component costs one edit section`);
		assert.ok(deps.calls() > 0, "the round was measured, not rejected during planning");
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

test("e2e: a dry run is marked as an observation and never consumes a round", async () => {
	const state = await setup();
	try {
		const dry = await runHarnessImprovement(runOptions(state, fakeDeps(), { dryRun: true }));
		assert.equal(dry.status, "dry-run");
		const dryReport = JSON.parse(
			await readFile(join(state.rsiDir, "improvements", dry.improvementId, "report.json"), "utf8"),
		);
		assert.equal(dryReport.observation, true, "the report says it was an observation round");
		const observed = await readLedger(state.rsiDir);
		assert.equal(observed.length, 1);
		assert.equal(observed[0].observation, true);
		assert.equal(nextRound(observed), 0, "the observation did not spend round 0");
		// The next real round starts from the same baseline and records round 0.
		const real = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.equal(real.promoted, true, real.message);
		const ledger = await readLedger(state.rsiDir);
		assert.equal(ledger.at(-1).round, 0);
		assert.equal(ledger.at(-1).observation, undefined);
		assert.equal(ledger.at(-1).accepted, true);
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
	assert.equal(text.split("\n").length, 3, "header plus two measured rejections: no gain and authority denied");
	assert.match(text, /no measurable gain/);
	assert.match(text, /authority denied/, "an authority refusal happened after the gate measured the proposal");
	assert.doesNotMatch(text, /eval set load failed|total timeout/);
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

		const graduation = await jiti.import("./rsi-graduation.ts");
		await graduation.recordGraduations(root, [
			{ experienceId: "exp_a", cwd: root, skill: "demo", version: 2, improvementId },
		]);

		const result = await rollbackHarnessRun({
			rsiDir: root,
			improvementId,
			cwd: root,
			harness: { components: [{ id: "skill", kind: "skill", path: currentPath, mode: "whole-file" }] },
		});
		assert.equal(result.ok, true, result.reason);
		assert.equal(await readFile(recordedPath, "utf8"), "backup bytes\n", "the recorded path is restored");
		assert.equal(await readFile(currentPath, "utf8"), "current bytes\n", "the current config path is untouched");
		// The restored file no longer contains the lesson, so its graduation dies
		// with the version; otherwise the lesson would stay hidden forever.
		assert.equal(
			graduation.liveGraduations(await graduation.readGraduations(root), { cwd: root }).size,
			0,
			"rollback revokes the graduations that run produced",
		);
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

test("measured failure: what the baseline failed in every run gates the next round", async () => {
	// The chain this pins: replay → provenance(measured-failure) → promotion →
	// admission. Before this, `promoteMeasuredFailures` only accepted legacy cases
	// without a split, and every contract/probe/seed case carries one, so the whole
	// branch was unreachable no matter how many real rounds ran.
	const state = await setup();
	try {
		const deps = fakeDeps();
		const first = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(first.status, "promoted", first.message);
		const provenance = await readFile(join(state.rsiDir, "contracts", "provenance.jsonl"), "utf8");
		assert.match(provenance, /"kind":"measured-failure"/, "0/3 baseline passes is recorded as evidence");

		const second = await runHarnessImprovement(runOptions(state, deps));
		assert.ok(second.report.admission !== undefined, "admission is reported for the round");
		assert.ok((second.report.admission?.promoted ?? 0) > 0, "the case the measurement chose becomes a gate candidate");
		assert.ok((second.report.admission?.admitted ?? 0) > 0, "and it keeps its claim, because the provenance matches");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("attribution: a cited lesson earns a triple at promotion, an invented one earns nothing", async () => {
	const state = await setup();
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		const deps = fakeDeps(
			(input) => `${input.current.replace(/\n+$/, "")}\n${WIN}\nevidence: experience:${lesson.id} and experience:exp_invented\n`,
		);
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		const entries = await readLedger(state.rsiDir);
		const promotedEntry = entries[entries.length - 1];
		assert.ok(promotedEntry.hypothesis.includes("experience:" + lesson.id), "the ledger hypothesis names the lesson the edit cited");

		const { readAttribution } = await jiti.import("./rsi-attribution.ts");
		const triples = await readAttribution(state.rsiDir);
		assert.deepEqual(triples.map((triple) => triple.experienceId), [lesson.id]);
		assert.equal(triples[0].improvementId, result.improvementId);
		assert.equal(typeof triples[0].skillVersion, "number", "the triple pins the version the lesson landed in");
		assert.equal(triples[0].skill, "demo", "and names the folder reuse telemetry will record");
		const graduation = await jiti.import("./rsi-graduation.ts");
		const graduated = await graduation.readGraduations(state.rsiDir);
		assert.deepEqual(graduated.map((record) => record.experienceId), [lesson.id]);
		assert.equal(graduated[0].skill, "demo");
		assert.equal(graduated[0].version, triples[0].skillVersion);
		assert.equal(graduated[0].state, "live");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a skill the world already rejected cannot be re-promoted unchanged", async () => {
	const state = await setup();
	try {
		const { createHash } = await import("node:crypto");
		const body = `base skill\n${WIN}\n`;
		const deps = fakeDeps(() => body);
		const first = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(first.status, "promoted", first.message);
		const skillPath = join(state.cwd, ".pi", "skills", "demo", "SKILL.md");
		const promoted = await readFile(skillPath, "utf8");
		// The world rejects it: two sessions read the skill, failed, and named its
		// own lesson. This sidecar is what the next round consults.
		const { recordRevert } = await jiti.import("./rsi-reverts.ts");
		await recordRevert(state.rsiDir, {
			at: "2026-11-05T06:00:00.000Z",
			skill: "demo",
			improvementId: first.improvementId,
			hash: createHash("sha256").update(promoted).digest("hex"),
		});
		// A rollback restored the base bytes (every component, not just the skill);
		// the proposer re-derives the same change.
		const base = "# Demo\n<!-- rsi:begin -->\nbase skill\n<!-- rsi:end -->\n";
		await writeFile(skillPath, base, "utf8");
		await writeFile(join(state.cwd, "AGENTS.md"), "# Rules\n<!-- rsi:begin -->\nbase rules\n<!-- rsi:end -->\n", "utf8");
		await writeFile(join(state.rsiDir, "recall-prompt.md"), "base prompt\n", "utf8");
		const second = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(second.status, "rejected");
		assert.match(second.message, /re-promotion blocked/);
		// The round may seed the contract block, but the refused body must not land.
		assert.doesNotMatch(await readFile(skillPath, "utf8"), new RegExp(WIN), "the refused change never touches disk");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a prompt the world already rejected cannot be re-promoted unchanged", async () => {
	const state = await setup();
	try {
		const body = `base prompt\n${WIN}\n`;
		const { hashText } = await jiti.import("./pi-rsi/improve/skill-block.ts");
		const { recordRevert } = await jiti.import("./rsi-reverts.ts");
		// A prompt has no skill folder, so the refusal is keyed by component id.
		// Before this, the guard skipped every non-skill component and the exact
		// text the real world had just rejected came back in the next round.
		await recordRevert(state.rsiDir, {
			at: new Date().toISOString(),
			skill: "recall-prompt",
			improvementId: "harness-rejected",
			hash: hashText(body),
		});
		const result = await runHarnessImprovement(runOptions(state, fakeDeps(() => body), {
			// Only the prompt is writable, so the round must target it; with the
			// default surface the edit goes to the skill and the prompt guard is
			// never consulted.
			harness: harnessConfig({
				components: [
					{ id: "recall-prompt", kind: "recall-prompt", mode: "whole-file", enabled: true },
					{ id: "skill", kind: "skill", mode: "managed-block", enabled: false },
				],
			}),
		}));
		assert.equal(result.status, "rejected");
		assert.match(result.message, /re-promotion blocked/);
		const live = await readFile(join(state.rsiDir, "recall-prompt.md"), "utf8").catch(() => "");
		assert.doesNotMatch(live, new RegExp(WIN), "the refused prompt never touches disk");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("experience: a bound case becomes a gate regression guard on the next round", async () => {
	// The producer writes the binding; this pins the consumer. The case passes at
	// baseline (so it can never be a measured-failure) and still earns an
	// `experience` record, because another case passed in the same round. That
	// record is what lets promotion treat it as a guard instead of a win.
	const passing = Array.from({ length: 4 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", notContains: ["IMPOSSIBLE_MARKER"] },
		split: "train",
	}));
	const state = await setup(passing);
	try {
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: "exp_build_cache", sourceSessionId: "s1", prompt: passing[0].prompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		const deps = fakeDeps();
		// The conservative per-call estimate needs a full hour to score all four
		// cases; the 30min default trims to two and would hide the third verified-on
		// case this test pins.
		const options = { config: { ...DEFAULT_IMPROVE_CONFIG, totalTimeoutMs: 3_600_000 } };
		const first = await runHarnessImprovement(runOptions(state, deps, options));
		assert.equal(first.status, "rejected", "no wins, no promotion — the case itself does not decide anything yet");

		const { readProvenance } = await jiti.import("./rsi-eval-provenance.ts");
		const records = await readProvenance(state.rsiDir);
		assert.equal(records.get("case-00")?.kind, "experience", "the lesson's case earned its claim");
		assert.deepEqual(records.get("case-00")?.verifiedOn, ["case-01", "case-02", "case-03"]);

		const second = await runHarnessImprovement(runOptions(state, deps, options));
		assert.ok((second.report.admission?.promoted ?? 0) >= 1, "the claim is promoted to gate");
		assert.ok((second.report.admission?.admitted ?? 0) >= 1, "and admitted, because the provenance matches");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("dedupe: a bound rubric survives a same-prompt decidable case and can still earn necessity", async () => {
	const sharedPrompt = "Apply the build lesson and print the verification marker";
	const tasks = [
		{
			id: "dup-same-prompt",
			prompt: sharedPrompt,
			check: { type: "assert", contains: ["VERIFIED_OK_MARKER"] },
			split: "train",
		},
		{
			id: "case-00",
			prompt: sharedPrompt,
			check: { type: "model_rubric", rubric: "The response must report VERIFIED_OK_MARKER after applying the lesson." },
			split: "train",
		},
		...Array.from({ length: 9 }, (_, index) => ({
			id: `case-${String(index + 1).padStart(2, "0")}`,
			prompt: `Do step ${index} and print the token`,
			check: { type: "assert", contains: index < 2 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
			split: "train",
		})),
	];
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: lesson.id, sourceSessionId: "s1", prompt: sharedPrompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nRUN VERIFY FIRST\nevidence: experience:${lesson.id}\n`);
		deps.judge = {
			async judge(request) {
				return {
					pass: request.stdout.includes("VERIFIED_OK_MARKER"),
					reason: request.stdout.includes("VERIFIED_OK_MARKER") ? "marker reported" : "marker missing",
				};
			},
		};
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes("RUN VERIFY FIRST") ? "VERIFIED_OK_MARKER PASS" : "FAIL PASS",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.doesNotMatch(result.message, /too few|no eval tasks/, result.message);
		const { readProvenance } = await jiti.import("./rsi-eval-provenance.ts");
		const record = (await readProvenance(state.rsiDir)).get("case-00");
		assert.equal(record?.kind, "experience", "the bound rubric must be the scored case, not dropped by dedupe");
		assert.equal(record?.necessary, true);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a proposed body that echoes a bundle marker does not abort the round", async () => {
	// A model shown a bundle file will sometimes copy its framing back. The
	// encoder must never see it: the marker is framing, not component content.
	const state = await setup();
	try {
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\n${WIN}\n<!-- rsi-harness:end -->\n<!-- rsi-harness:begin id="skill" -->\n`);
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		const bundle = await readFile(join(state.rsiDir, "improvements", result.improvementId, "candidate.md"), "utf8");
		assert.equal(bundle.split("<!-- rsi-harness:end -->").length - 1, 3, "one closing marker per component, not one extra");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("necessity: a lesson cited by the winning change earns causal evidence, not a guard note", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: index < 3 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: lesson.id, sourceSessionId: "s1", prompt: tasks[0].prompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nRUN VERIFY FIRST\nevidence: experience:${lesson.id}\n`);
		// The runner keys off the behaviour, not off the check's literal, so the
		// candidate cannot be mistaken for a copy of the benchmark.
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes("RUN VERIFY FIRST") ? "VERIFIED_OK_MARKER" : "FAIL",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);

		const { readProvenance } = await jiti.import("./rsi-eval-provenance.ts");
		const record = (await readProvenance(state.rsiDir)).get("case-00");
		assert.equal(record?.kind, "experience");
		assert.equal(record?.necessary, true, "baseline failed, the cited candidate passed: the lesson is load-bearing");
		assert.equal(record?.baselinePasses, 0);
		assert.equal(record?.improvementId, result.improvementId);
		assert.deepEqual(record?.verifiedOn, [], "necessity needs no second case — the flip is the evidence");

		const { readAttribution } = await jiti.import("./rsi-attribution.ts");
		assert.deepEqual((await readAttribution(state.rsiDir)).map((triple) => triple.experienceId), [lesson.id]);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a promoted change that omits citations still credits the lesson code injected", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: index < 3 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: lesson.id, sourceSessionId: "s1", prompt: tasks[0].prompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		// The proposer drops the required `evidence:` line: the code-side
		// fallback must still credit the lesson that was injected into the
		// component the candidate changed.
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nRUN VERIFY FIRST\n`);
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes("RUN VERIFY FIRST") ? "VERIFIED_OK_MARKER" : "FAIL",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);

		const { readProvenance } = await jiti.import("./rsi-eval-provenance.ts");
		const record = (await readProvenance(state.rsiDir)).get("case-00");
		assert.equal(record?.kind, "experience");
		assert.equal(record?.necessary, true, "the adopted injection is load-bearing without a model-written citation");
		const { readAttribution } = await jiti.import("./rsi-attribution.ts");
		assert.deepEqual((await readAttribution(state.rsiDir)).map((triple) => triple.experienceId), [lesson.id]);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("fallback citations record their source and advisory adoption evidence", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: index < 3 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: lesson.id, sourceSessionId: "s1", prompt: tasks[0].prompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nRUN VERIFY FIRST\nclear the cache before rebuilding\n`);
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes("RUN VERIFY FIRST") ? "VERIFIED_OK_MARKER" : "FAIL",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);

		const { readProvenance } = await jiti.import("./rsi-eval-provenance.ts");
		const record = (await readProvenance(state.rsiDir)).get("case-00");
		assert.equal(record?.necessary, true);
		assert.equal(record?.necessarySource, "fallback");

		const { readAttribution } = await jiti.import("./rsi-attribution.ts");
		const triples = await readAttribution(state.rsiDir);
		assert.equal(triples.length, 1);
		assert.equal(triples[0].adoptionSignal, true, "the changed body contains the lesson action clause");

		assert.deepEqual(result.report?.attribution, {
			explicitCited: 0,
			fallbackCited: 1,
			citedTotal: 1,
		});
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("attribution report explains a round with no citations or routed lessons", async () => {
	const state = await setup();
	try {
		const result = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.equal(result.status, "promoted", result.message);
		assert.deepEqual(result.report?.attribution, {
			explicitCited: 0,
			fallbackCited: 0,
			citedTotal: 0,
			reason: "no stored lesson was routed to a target component",
		});
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a lesson blocked under skillCwd is also blocked for the session cwd", async () => {
	const state = await setup();
	try {
		const otherCwd = join(state.root, "other-project");
		await mkdir(otherCwd, { recursive: true });
		await writeFile(
			join(state.rsiDir, "rsi-config.json"),
			`${JSON.stringify({ skillCwd: otherCwd })}\n`,
			"utf8",
		);
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await writeFile(
			join(state.rsiDir, "scope.jsonl"),
			`${JSON.stringify({ at: new Date().toISOString(), experienceId: lesson.id, cwd: otherCwd, action: "blocked", reason: "test" })}\n`,
			"utf8",
		);
		const deps = fakeDeps();
		const result = await runHarnessImprovement(runOptions(state, deps, {
			skillsRoot: join(state.cwd, ".pi", "skills"),
		}));
		assert.equal(result.status, "promoted", result.message);
		assert.equal(result.report?.attribution?.citedTotal, 0, "the blocked lesson is not offered through the skillCwd alias");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a lineage write failure names the skipped graduation instead of closing silently", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: index < 3 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: lesson.id, sourceSessionId: "s1", prompt: tasks[0].prompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		// A directory where lineage.json belongs makes the lineage write fail.
		await mkdir(join(state.rsiDir, "lineage.json"));
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nRUN VERIFY FIRST\nevidence: experience:${lesson.id}\n`);
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes("RUN VERIFY FIRST") ? "VERIFIED_OK_MARKER" : "FAIL",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		assert.ok(
			result.report?.bookkeepingErrors?.some((line) => /graduation: 1 landed lesson\(s\) not recorded \(lineage bookkeeping failed\)/.test(line)),
			`expected the skipped graduation to be reported: ${JSON.stringify(result.report?.bookkeepingErrors)}`,
		);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a real lesson blocked in this project is still credited when cited", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: index < 3 ? ["VERIFIED_OK_MARKER"] : ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");
		const lesson = createExperience({
			kind: "procedure",
			tags: ["build"],
			trigger: "build fails after a cache reuse",
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		});
		await appendExperience(experienceFilePath(state.rsiDir), lesson);
		await mkdir(join(state.rsiDir, "contracts"), { recursive: true });
		await writeFile(
			join(state.rsiDir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "case-00", experienceId: lesson.id, sourceSessionId: "s1", prompt: tasks[0].prompt, derivedAt: new Date(0).toISOString() })}\n`,
			"utf8",
		);
		await writeFile(
			join(state.rsiDir, "scope.jsonl"),
			`${JSON.stringify({ at: new Date().toISOString(), experienceId: lesson.id, cwd: state.cwd, action: "blocked", reason: "test" })}\n`,
			"utf8",
		);
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\nRUN VERIFY FIRST\nevidence: experience:${lesson.id}\n`);
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes("RUN VERIFY FIRST") ? "VERIFIED_OK_MARKER" : "FAIL",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		const { readAttribution } = await jiti.import("./rsi-attribution.ts");
		const attributed = await readAttribution(state.rsiDir);
		assert.deepEqual(attributed.map((triple) => triple.experienceId), [lesson.id], "a blocked lesson citation is real evidence, not an unknown id");
		assert.equal(result.report?.bookkeepingErrors?.some((line) => /unknown experience/.test(line)) ?? false, false);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("scoring budget shrinks when the proposer already spent part of the clock", () => {
	const feedback = Array.from({ length: 20 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const base = {
		feedback, heldOut: [], runs: 3, controlRuns: 2,
		timeoutMs: DEFAULT_IMPROVE_CONFIG.timeoutMs,
		totalTimeoutMs: DEFAULT_IMPROVE_CONFIG.totalTimeoutMs,
		maxCalls: DEFAULT_IMPROVE_CONFIG.maxCalls,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	};
	const fresh = planScoringBudget(base);
	const late = planScoringBudget({ ...base, spentMs: 900_000 });
	assert.ok(late.maxCases < fresh.maxCases,
		"time spent before planning must shrink the scored set, not leave a doomed full-size plan");
	assert.ok(late.estimatedCalls * late.perCallMs < DEFAULT_IMPROVE_CONFIG.totalTimeoutMs - 900_000,
		"the remaining calls still fit the time actually left on the round clock");
});

test("a round that finishes all planned calls is complete even if the deadline elapsed", async () => {
	// The wall clock is installed before the proposer. A slow proposer can make
	// the last replay land just past it; that is still a full measurement, not a
	// `total timeout` transport fault that belongs in the retry queue.
	const tasks = Array.from({ length: 3 }, (_, i) => ({
		id: `case-${i}`, prompt: `do ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train",
	}));
	const state = await setup(tasks);
	try {
		const deps = fakeDeps((input) => `${input.current.replace(/\n+$/, "")}\n${WIN}\n`);
		const deadlineAt = deps.now().getTime() + DEFAULT_IMPROVE_CONFIG.totalTimeoutMs;
		const runner = deps.runner;
		let calls = 0;
		deps.runner = {
			async run(request) {
				calls += 1;
				// 3 cases x 3 runs x 2 arms = 18 planned calls. Once the last one
				// lands, move the injected clock past the deadline and keep it
				// there: a fully scored round must still reach the gate.
				if (calls >= 18) deps.now = () => new Date(deadlineAt + 10_000);
				return runner.run(request);
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, totalTimeoutMs: 3_600_000 },
		}));
		assert.notEqual(result.report?.gateReason, "total timeout after 3600000ms",
			"a fully scored round must reach the gate instead of replaying as a timeout fault");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("scoring budget spends a trimmed round on the cases that can actually flip", () => {
	// The real store's shape: trace probe cases are `gate`, deterministic-looking
	// and wildcard-checked, so the old gate-first order put them at the front of
	// the queue. Both arms pass them, so `wins` stayed at 0 by construction.
	const wildcard = { type: "regex", pattern: "[\\s\\S]*" };
	const feedback = [
		...Array.from({ length: 3 }, (_, i) => ({ id: `trace-${i}`, prompt: `trace ${i}`, check: wildcard, split: "gate" })),
		...Array.from({ length: 2 }, (_, i) => ({ id: `case-${i}`, prompt: `case ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "gate" })),
		...Array.from({ length: 4 }, (_, i) => ({ id: `rubric-${i}`, prompt: `rubric ${i}`, check: { type: "model_rubric", rubric: "x" }, split: "train" })),
	];
	const plan = planScoringBudget({
		feedback,
		heldOut: [],
		runs: 3,
		controlRuns: 0,
		timeoutMs: 60_000,
		// 36s/call (60% of the 60s ceiling) makes two 6-call cases cost 13 slots;
		// 10min * 0.8 affords exactly 13, keeping the budget-limited ordering test.
		totalTimeoutMs: 600_000,
		maxCalls: 40,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	assert.equal(plan.budgetLimited, true);
	assert.equal(plan.feedback.length, 2);
	assert.ok(
		plan.feedback.every((entry) => entry.check.type === "assert"),
		"a decidable case is scored before a wildcard or a rubric",
	);
	assert.ok(
		plan.feedback.every((entry) => !entry.id.startsWith("trace-")),
		"a case that cannot fail is never planned into a scored slot",
	);
});

test("a widened gate set does not swallow the breadth slots", () => {
	// Widening the gate probes from 3 to 6 exposed this: `split === "gate"` is a
	// tiebreak, so 10 decidable gate probes outranked every train case of equal
	// rank and took all 13 affordable slots. Regressions only ever appear on a
	// case the edit was *not* aimed at, so a plan of nothing but targets cannot
	// see the damage the gate exists to catch.
	const wildcard = { type: "regex", pattern: "[\\s\\S]*" };
	const feedback = [
		...Array.from({ length: 10 }, (_, i) => ({ id: `probe-${i}`, prompt: `probe ${i}`, check: wildcard, split: "gate" })),
		...Array.from({ length: 8 }, (_, i) => ({ id: `case-${i}`, prompt: `case ${i}`, check: { type: "assert", contains: ["PASS"] }, split: "train" })),
	];
	const plan = planScoringBudget({
		feedback,
		heldOut: [],
		runs: 3,
		controlRuns: 0,
		timeoutMs: 60_000,
		totalTimeoutMs: 3_600_000,
		maxCalls: 200,
		traced: new Set(feedback.filter((entry) => entry.split === "gate").map((entry) => entry.id)),
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	});
	const gateScored = plan.feedback.filter((entry) => entry.split === "gate").length;
	const breadthScored = plan.feedback.length - gateScored;
	assert.equal(plan.feedback.length, 13);
	assert.ok(breadthScored >= 6, `half the slots stay with cases the edit is not aimed at (got ${breadthScored})`);
	assert.ok(gateScored >= 6, `the target set still gets a fair share (got ${gateScored})`);
});

test("a proposal that deletes the managed contract block gets it back", async () => {
	const { restoreContractBlock } = await jiti.import("./rsi-harness-improve.ts");
	const current = [
		"<!-- contract-epoch: 3 -->",
		"## Project contract",
		"",
		"### Environment",
		"",
		"- 依赖安装使用 npm",
		"",
		"## House rules",
		"",
		"- keep it short",
	].join("\n");
	// Honest edit: contract kept → nothing to restore, and the rest is untouched.
	assert.equal(restoreContractBlock(current, current), undefined);
	// Round 12's move: prune the component by emptying it. The regenerated facts
	// cannot be an improvement to delete, and the cases that read them regress.
	const emptied = restoreContractBlock(current, "## House rules\n\n- keep it short");
	assert.ok(emptied !== undefined);
	assert.match(emptied, /依赖安装使用 npm/, "the workspace facts are back");
	assert.match(emptied, /## House rules/, "the proposed edit survives");
	assert.equal(emptied.indexOf("## Project contract") < emptied.indexOf("## House rules"), true);
	// No managed block in the baseline → nothing to restore.
	assert.equal(restoreContractBlock("## House rules", "## House rules\n- x"), undefined);
});

test("a wildcard trace case is never replayed by a runner that cannot trace", async () => {
	// CLI replays report stdout only. The verdict for a trace case lives in
	// `contracts/`, and that store can be missing while `evals/` still holds the
	// case — recognisable by its check alone: `[\s\S]*` passes any answer, so
	// scoring it can never produce a win and only consumes a case slot. It must
	// be dropped before the budget is planned, not graded blind.
	const tasks = [
		...Array.from({ length: 8 }, (_, index) => ({
			id: `case-${index}`,
			prompt: `Do step ${index} and print the token`,
			check: { type: "assert", contains: ["PASS"] },
			split: "train",
		})),
		{ id: "trace-1", prompt: "TRACE_ONLY_CASE", check: { type: "regex", pattern: "[\\s\\S]*" }, split: "gate" },
	];
	const state = await setup(tasks);
	try {
		const prompts = [];
		const deps = fakeDeps();
		const run = deps.runner.run.bind(deps.runner);
		deps.runner.run = async (request) => {
			prompts.push(request.prompt);
			return run(request);
		};
		await runHarnessImprovement(runOptions(state, deps));
		assert.ok(prompts.length > 0, "the decidable cases must still be scored");
		assert.equal(prompts.includes("TRACE_ONLY_CASE"), false, "an inert case is never planned into a scored slot");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("an observation round never repairs a drifted sealed cwd", async () => {
	const state = await setup();
	try {
		const source = join(state.cwd, "src");
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const store = join(state.rsiDir, "evals", "tasks.jsonl");
		const original = JSON.stringify({
			id: "exam-a", prompt: "p", cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] }, split: "sealed",
		});
		const keep = JSON.stringify({
			id: "case-00", prompt: "Do step 0 and print the token",
			check: { type: "assert", contains: ["PASS"] }, split: "train",
		});
		await writeFile(store, `${original}\n${keep}\n`);
		await freezeSealed(state.rsiDir, await listEvalTasksSafe(state.rsiDir));
		const moved = JSON.stringify({
			id: "exam-a", prompt: "p", cwd: join(state.rsiDir, "fixtures", "exam-a"),
			check: { type: "assert", contains: ["catalog.ts"] }, split: "sealed",
		});
		await writeFile(store, `${moved}\n${keep}\n`);
		await writeFile(`${store}.bak-1700000000000`, `${original}\n`);
		const drifted = await readFile(store, "utf8");
		assert.equal((await readSealedIntegrity(state.rsiDir)).ok, false, "the moved cwd reads as tampering");

		const observation = await runHarnessImprovement(runOptions(state, fakeDeps(), { proposalOnly: true }));
		assert.notEqual(observation.status, "promoted");
		assert.equal(await readFile(store, "utf8"), drifted, "observation must not rewrite the holdout");

		await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.notEqual(await readFile(store, "utf8"), drifted, "a writing round still repairs the provable drift");
		assert.equal((await readSealedIntegrity(state.rsiDir)).ok, true, "the exam is usable again");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("an observation round does not archive abandoned improvement dirs", async () => {
	const state = await setup();
	try {
		// Housekeeping: an old unfinished round is visible debris.
		const abandoned = join(state.rsiDir, "improvements", "harness-old");
		await mkdir(abandoned, { recursive: true });
		await writeFile(join(abandoned, "candidate.md"), "# draft\n");
		const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
		await utimes(abandoned, longAgo, longAgo);

		const observation = await runHarnessImprovement(runOptions(state, fakeDeps(), { proposalOnly: true }));
		assert.equal(observation.status, "proposal-only", observation.message);
		assert.equal(await exists(abandoned), true, "observation must not move existing rounds");
		assert.equal(await exists(join(state.rsiDir, "improvements-archive")), false);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("abandoned rounds are archived instead of listed as unfinished forever", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-archive-"));
	try {
		const improvements = join(root, "improvements");
		const abandoned = join(improvements, "harness-old");
		await mkdir(abandoned, { recursive: true });
		await writeFile(join(abandoned, "candidate.md"), "# draft\n", "utf8");
		// A killed round: evidence on disk, no report.json, and old enough that it
		// cannot be the round that is running right now.
		const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
		await utimes(abandoned, longAgo, longAgo);
		const finished = join(improvements, "harness-done");
		await mkdir(finished, { recursive: true });
		await writeFile(join(finished, "report.json"), "{}\n", "utf8");
		await utimes(finished, longAgo, longAgo);
		const running = join(improvements, "harness-running");
		await mkdir(running, { recursive: true });
		// Applied but killed before its report: it changed the workspace, so it is
		// not debris — moving it would hide what is currently applied and break a
		// later rollback that reads applied.json from this path.
		const applied = join(improvements, "harness-applied");
		await mkdir(applied, { recursive: true });
		await writeFile(join(applied, "applied.json"), "{}\n", "utf8");
		await utimes(applied, longAgo, longAgo);

		const result = await archiveAbandonedRounds(root);
		assert.deepEqual(result.archived, ["harness-old"]);
		assert.equal(result.kept, 3);
		assert.equal(await exists(abandoned), false, "the abandoned round left the list");
		assert.equal(
			await readFile(join(root, "improvements-archive", "harness-old", "candidate.md"), "utf8"),
			"# draft\n",
			"its evidence is kept, only moved",
		);
		assert.equal(await exists(join(finished, "report.json")), true);
		assert.equal(await exists(applied), true, "an applied round is never archived");
		assert.equal(await exists(running), true, "a round young enough to be running is left alone");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

async function exists(path) {
	return stat(path).then(() => true, () => false);
}

test("a round that breaks every case records how deeply, not just how many", async () => {
	// Soft-HURT needs the magnitude: "1 regression" is a different signal from
	// "every case collapsed". The ledger keeps the per-case outcome so the next
	// proposer can rank a regression above an old unsolved gap.
	const state = await setup();
	try {
		const deps = fakeDeps(() => `${WIN} only\n`);
		// Inverted control: the baseline bundle has no WIN marker and passes,
		// the candidate carries it and fails everywhere.
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				return {
					exitCode: 0,
					stdout: text.includes(WIN) ? "FAIL" : "PASS",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, timeoutMs: 1_000, totalTimeoutMs: 7_200_000 },
		}));
		assert.equal(result.promoted, false);
		assert.equal(result.report.summary.regressions, 10);
		assert.equal(result.report.hurtRate, 1);
		const ledger = await readLedger(state.rsiDir);
		const entry = ledger.at(-1);
		assert.equal(entry.cases.length, 10, "every scored case is recorded");
		assert.ok(entry.cases.every((item) => item.base === 3 && item.cand === 0));

		// The next round turns that record into a priority-ordered regret bundle:
		// the case the edit broke is named first, with the narrowing instruction.
		let seenNegative = "";
		deps.propose = async (input) => {
			seenNegative = input.negativeEvidence;
			return `${WIN} only\n`;
		};
		await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, timeoutMs: 1_000, totalTimeoutMs: 7_200_000 },
		}));
		assert.match(seenNegative, /Regressions caused by the last edit/);
		assert.match(seenNegative, /Do step 0 and print the token/);
		const regretAt = seenNegative.indexOf("Regressions caused by the last edit");
		const falsifiedAt = seenNegative.indexOf("Previously falsified directions");
		assert.ok(falsifiedAt === -1 || regretAt < falsifiedAt, "regret outranks older falsified directions");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

/* --------------------------------------------------- P2a partial credit */

const GRADED = [
	{ type: "assert", contains: ["ALPHA"] },
	{ type: "assert", contains: ["BETA"] },
	{ type: "assert", contains: ["GAMMA"] },
];

function gradedTasks() {
	return Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the tokens`,
		check: {
			type: "assert",
			contains: ["ALPHA", "BETA", "GAMMA"],
		},
		...(index === 0 ? { checks: GRADED } : { check: { type: "assert", contains: ["PASS"] } }),
		split: "train",
	}));
}

test("P2a: a partially-passing case produces a measurable gain and a win", async () => {
	const state = await setup(gradedTasks());
	try {
		const deps = fakeDeps();
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				const candidate = text.includes(WIN);
				return {
					exitCode: 0,
					stdout: candidate ? "PASS ALPHA BETA GAMMA" : "PASS ALPHA",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		// A 1s per-call ceiling fits all ten cases into the default wall clock;
		// with the 120s default the planner would trim to three and the expected
		// numbers below would describe the trim, not the contract.
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, timeoutMs: 1_000 },
		}));
		assert.equal(result.promoted, true, result.message);
		assert.equal(result.report.summary.tasks, 10);
		assert.equal(result.report.summary.wins, 1, "only the graded case moved");
		assert.equal(result.report.partialCases, 1, "the report names how many cases were graded");
		assert.equal(result.report.summary.regressions, 0);
		// 9 binary cases at 3/3 plus one case at 1/3 of 3 runs.
		assert.equal(result.report.summary.baselinePassRate, 28 / 30);
		assert.equal(result.report.summary.candidatePassRate, 1);
		const graded = result.report.summary;
		assert.ok(graded.candidatePassRate - graded.baselinePassRate > 0);

		const ledger = await readLedger(state.rsiDir);
		const entry = ledger.at(-1);
		const recorded = entry.cases.find((item) => item.id === "case-00");
		assert.equal(recorded.baseScore, 1, "one of three checks passed in each of three runs");
		assert.equal(recorded.candScore, 3);
		assert.equal(recorded.base, 0, "full-pass count is still binary");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("P2a: losing half of a partially-passing case is a regression with depth", async () => {
	const state = await setup(gradedTasks());
	try {
		const deps = fakeDeps();
		deps.runner = {
			async run(request) {
				const text = await readFile(request.skillPath, "utf8");
				const candidate = text.includes(WIN);
				return {
					exitCode: 0,
					// Baseline passes ALPHA+BETA+GAMMA; the candidate drops to ALPHA.
					stdout: candidate ? "PASS ALPHA" : "PASS ALPHA BETA GAMMA",
					stderr: "",
					timedOut: false,
					durationMs: 1,
				};
			},
		};
		const result = await runHarnessImprovement(runOptions(state, deps, {
			config: { ...DEFAULT_IMPROVE_CONFIG, timeoutMs: 1_000 },
		}));
		assert.equal(result.promoted, false);
		assert.equal(result.report.summary.tasks, 10);
		assert.equal(result.report.summary.regressions, 1);
		assert.equal(result.report.hurtRate, (2 / 3) / 10);
		// The vendored gate reports the absolute-gain line before the regression
		// count; the regression itself is asserted above, and its depth is recorded.
		assert.match(result.report.gateReason, /no measurable gain/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("holdout: the round reports the exam size it actually scored", async () => {
	// A store can only grow its holdout from measured contract failures. With no
	// provenance the floor is unreachable, and two sealed cases were silently
	// accepted for nine rounds; the round must now say so.
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `train-${index}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const result = await runHarnessImprovement(runOptions(state, fakeDeps()));
		assert.deepEqual(result.report.holdout, {
			sealed: 0,
			floor: 8,
			shortfall: "no eligible train case (need 8; measured-failure prompts are training material, not holdout)",
			decisive: false,
		});
		assert.match(result.report.gateReason, /holdout 0\/8/);
		assert.match(result.report.gateReason, /exam not decisive/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a decisive held-out drop blocks the promotion; an indecisive one cannot", async () => {
	const { appendEvalTask } = await jiti.import("./rsi-eval-ingest.ts");
	const SEALED_MARK = "SEALED_EXAM";
	// The candidate wins every feedback case and regresses both sealed ones: a
	// gain that does not generalise. Real shape of round 15 (`sealedScore -0.5`)
	// where nothing consulted the number at promotion time.
	const deps = () => {
		const base = fakeDeps();
		return {
			...base,
			runner: {
				async run(request) {
					const text = await readFile(request.skillPath, "utf8");
					const has = text.includes(WIN);
					const sealed = request.prompt.includes(SEALED_MARK);
					return {
						exitCode: 0,
						// Baseline has no WIN; sealed cases invert, so the candidate
						// regresses exactly the held-out exam.
						stdout: sealed ? (has ? "FAIL" : "PASS") : (has ? "PASS" : "FAIL"),
						stderr: "",
						timedOut: false,
						durationMs: 1,
					};
				},
			},
		};
	};
	const train = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const sealedTasks = ["a", "b"].map((suffix) => ({
		id: `exam-${suffix}`,
		prompt: `${SEALED_MARK} ${suffix}`,
		check: { type: "assert", contains: ["PASS"] },
		split: "sealed",
	}));

	const judged = await setup(train);
	try {
		for (const task of sealedTasks) await appendEvalTask(judged.rsiDir, task);
		const result = await runHarnessImprovement(runOptions(judged, deps(), { sealedFloor: 2 }));
		assert.equal(result.promoted, false, "a −100pp exam cannot be promoted");
		assert.equal(result.status, "rejected");
		assert.equal(result.report.promote, false, "the report cannot claim promote:true on an exam-blocked rejection");
		assert.match(result.report.gateReason, /held-out exam dropped .* sealed case/);
		assert.equal(result.report.holdout.decisive, undefined, "a full exam is decisive");
	} finally {
		await rm(judged.root, { recursive: true, force: true });
	}

	// Same measurement, floor the store cannot reach: two cases are ±0.5 per flip,
	// so the number is reported but must not decide (that is the live install).
	const weak = await setup(train);
	try {
		for (const task of sealedTasks) await appendEvalTask(weak.rsiDir, task);
		const result = await runHarnessImprovement(runOptions(weak, deps(), { sealedFloor: 8 }));
		assert.equal(result.promoted, true, result.message);
		assert.equal(result.report.holdout.decisive, false);
		assert.match(result.report.gateReason, /exam not decisive/);
	} finally {
		await rm(weak.root, { recursive: true, force: true });
	}
});

test("holdout: a lower configured floor is reported instead of the built-in one", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => ({
		id: `train-${index}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(tasks);
	try {
		const result = await runHarnessImprovement(runOptions(state, fakeDeps(), { sealedFloor: 3 }));
		assert.equal(result.report.holdout.floor, 3);
		assert.match(result.report.gateReason, /holdout 0\/3/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a round records the identity its score was measured under", async () => {
	const state = await setup();
	try {
		// A baseline that already passes every case promotes nothing, so the eval
		// set stays byte-identical between the two rounds compared here. With the
		// default fixture the first round promotes measured failures and rewrites
		// the splits, which legitimately changes the identity.
		const passing = {
			...fakeDeps(),
			runner: {
				async run() {
					return { exitCode: 0, stdout: "PASS", stderr: "", timedOut: false, durationMs: 1 };
				},
			},
		};
		const first = await runHarnessImprovement(runOptions(state, passing, { dryRun: true }));
		const identity = first.report.identity;
		assert.equal(typeof identity?.evalSetHash, "string");
		assert.equal(identity.evalSetHash.length, 64);
		assert.equal(typeof identity.gateConfigHash, "string");
		assert.equal(identity.judgeModel, null, "no model was resolved in this round");

		// Same store, same gate, same brain: the tuple must repeat, or no two
		// rounds could ever be compared.
		const second = await runHarnessImprovement(runOptions(state, passing, { dryRun: true }));
		assert.deepEqual(second.report.identity, identity);

		// Rewriting one check changes what the pass rate means even though the id
		// and the file name survive.
		const tasks = Array.from({ length: 10 }, (_, index) => ({
			id: `case-${String(index).padStart(2, "0")}`,
			prompt: `Do step ${index} and print the token`,
			check: { type: "assert", contains: index === 0 ? ["PASS", "extra"] : ["PASS"] },
			split: "train",
		}));
		await writeFile(join(state.rsiDir, "evals", "tasks.jsonl"), tasks.map((task) => `${JSON.stringify(task)}\n`).join(""));
		const third = await runHarnessImprovement(runOptions(state, passing, { dryRun: true }));
		assert.notEqual(third.report.identity.evalSetHash, identity.evalSetHash);
		assert.equal(third.report.identity.gateConfigHash, identity.gateConfigHash, "the gate did not change");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a held-out exam that did not fully replay is reported, never scored as a drop", async () => {
	// A truncated holdout arm used to produce a number: the cases that never ran
	// contributed 0 to the numerator while the denominator stayed `heldOut.length`.
	// One arm failing to start therefore read as a −100pp exam drop and blocked a
	// promotion the feedback set had earned.
	const SEALED_MARK = "SEALED_EXAM_PARTIAL";
	const deps = () => {
		const base = fakeDeps();
		return {
			...base,
			runner: {
				async run(request) {
					const text = await readFile(request.skillPath, "utf8");
					const sealed = request.prompt.includes(SEALED_MARK);
					const candidate = text.includes(WIN);
					if (sealed && candidate) {
						return {
							exitCode: null, stdout: "", stderr: "model not available",
							timedOut: false, durationMs: 1, spawnError: "model not available",
						};
					}
					return {
						exitCode: 0,
						stdout: sealed || candidate ? "PASS" : "FAIL",
						stderr: "", timedOut: false, durationMs: 1,
					};
				},
			},
		};
	};
	const train = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${String(index).padStart(2, "0")}`,
		prompt: `Do step ${index} and print the token`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const state = await setup(train);
	try {
		for (const suffix of ["a", "b"]) {
			await appendEvalTask(state.rsiDir, {
				id: `exam-${suffix}`,
				prompt: `${SEALED_MARK} ${suffix}`,
				check: { type: "assert", contains: ["PASS"] },
				split: "sealed",
			});
		}
		const result = await runHarnessImprovement(runOptions(state, deps(), { sealedFloor: 2 }));
		assert.equal(result.report.sealedScore, undefined, "an exam that did not run has no score");
		assert.doesNotMatch(result.report.gateReason, /held-out exam dropped/);
		assert.match(result.report.gateReason, /sealed score not measured/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("harness rollback refuses when the promoted bytes were edited afterwards", async () => {
	const { createHash } = await import("node:crypto");
	const { rollbackHarnessImprovement } = await jiti.import("./rsi-authority.ts");
	const state = await setup([]);
	try {
		const path = join(state.cwd, "applied.txt");
		const promoted = "promoted text\n";
		await writeFile(path, promoted, "utf8");
		const spec = { id: "applied", kind: "file", path, root: state.cwd, mode: "whole-file", allowKeys: [] };
		const root = join(state.rsiDir, "improvements", "imp-edited");
		await mkdir(join(root, "backup"), { recursive: true });
		await writeFile(join(root, "backup", "applied.backup"), "original applied\n", "utf8");
		await writeFile(
			join(root, "applied.json"),
			`${JSON.stringify({
				id: "imp-edited",
				components: [{ id: "applied", path, hash: createHash("sha256").update(promoted).digest("hex") }],
			})}\n`,
			"utf8",
		);

		// A human edit after the promotion: restoring the pre-promotion backup now
		// deletes work the rollback knows nothing about.
		await writeFile(path, "hand written later\n", "utf8");
		const result = await rollbackHarnessImprovement({
			dir: state.rsiDir,
			improvementId: "imp-edited",
			specs: [spec],
		});
		assert.equal(result.ok, false, "a chained edit makes the rollback unsafe");
		assert.match(result.reason, /changed after this promotion/);
		assert.equal(await readFile(path, "utf8"), "hand written later\n", "the hand edit survives");
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a truncated noise control loop is reported instead of reading as a zero floor", async () => {
	const { noiseControlNote } = await jiti.import("./rsi-harness-improve.ts");
	assert.equal(noiseControlNote(2, 2), "", "a full control loop adds no noise");
	assert.match(noiseControlNote(1, 2), /noise floor not measured: 1\/2 control run\(s\).*promotion blocked/);
	assert.match(noiseControlNote(0, 3), /noise floor not measured: 0\/3 control run\(s\).*promotion blocked/);
	assert.doesNotMatch(
		noiseControlNote(1, 2), /falling back to noise\.delta/,
		"the note must not describe a promotion path the gate no longer allows",
	);
	assert.equal(noiseControlNote(0, 0), "", "noise disabled says nothing");
});

test("the proposed hypothesis carries the experience citations the body actually uses", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps((input) =>
			`${input.current.replace(/\n+$/, "")}\n${WIN}\nevidence: experience:exp_123-abc\n`,
		);
		const result = await runHarnessImprovement(runOptions(state, deps, { proposalOnly: true }));
		assert.equal(result.status, "proposal-only");
		const ledger = await readLedger(state.rsiDir);
		const entry = ledger.at(-1);
		assert.match(entry.hypothesis, /experience:exp_123-abc/, "a fixed template hid which lesson the round relied on");
		assert.match(await readFile(join(state.rsiDir, "improvements", result.improvementId, "candidate.md"), "utf8"), /evidence: experience:exp_123-abc/);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});

test("a budget-limited plan keeps an experience-bound case that ranking would drop", async () => {
	const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");
	const gates = Array.from({ length: 20 }, (_, index) => ({
		id: `gate-${String(index).padStart(2, "0")}`,
		prompt: `do gate ${index}`,
		check: { type: "assert", contains: ["PASS"] },
		split: "gate",
	}));
	const bound = {
		id: "bound-rubric",
		prompt: "answer the lesson question",
		check: { type: "model_rubric", rubric: "must state the lesson" },
		split: "train",
	};
	const without = selectEvalTasks([...gates, bound], 8);
	assert.equal(without.tasks.length, 8);
	assert.equal(without.tasks.some((task) => task.id === bound.id), false, "a judged train case loses a tight budget on rank alone");
	const prioritized = selectEvalTasks([...gates, bound], 8, undefined, new Set([bound.id]));
	assert.equal(prioritized.tasks.length, 8);
	assert.ok(prioritized.tasks.some((task) => task.id === bound.id), "the case that can produce necessary provenance stays in the plan");
});

test("the eval-round CLI resolves and passes the R12 guardrail like the service", async () => {
	const source = await readFile(new URL("../scripts/rsi-eval-round.mjs", import.meta.url), "utf8");
	assert.match(source, /resolveGuardrailConfig\(settings\.guardrail\)/);
	assert.match(source, /guardrail: guardrailConfig/);
});


test("the deterministic proposal body cites the lesson it renders", async () => {
	const { renderBlockBody } = await jiti.import("./pi-rsi/improve/proposal.ts");
	const body = renderBlockBody([
		{
			type: "heuristic",
			sourceId: "exp_123-abc",
			confidence: 0.82,
			trigger: "windows build fails",
			action: "clear the cache before rebuilding",
			bounds: "",
		},
	]);
	assert.match(body, /evidence: experience:exp_123-abc/);
});


test("rendered citations keep only citation-id characters on one line", async () => {
	const { renderBlockBody } = await jiti.import("./pi-rsi/improve/proposal.ts");
	const body = renderBlockBody([
		{
			type: "heuristic",
			sourceId: "exp_1|injected\nsecond line",
			confidence: 0.8,
			trigger: "trigger",
			action: "action",
			bounds: "",
		},
	]);
	assert.match(body, /evidence: experience:exp_1injectedsecondline/);
	assert.equal(body.includes("exp_1|"), false, "a pipe cannot split a rendered bullet into fake fields");
	assert.equal(body.split("\n").filter((line) => line.includes("evidence: experience:")).length, 1, "one bullet stays on one line");
});


test("planScoringBudget keeps an experience-bound case inside a tight plan", () => {
	const feedback = Array.from({ length: 10 }, (_, index) => ({
		id: `case-${index}`,
		prompt: `do ${index}`,
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	}));
	const bound = {
		id: "bound-rubric",
		prompt: "answer the lesson question",
		check: { type: "model_rubric", rubric: "must state the lesson" },
		split: "train",
	};
	const input = {
		feedback: [...feedback, bound],
		heldOut: [],
		runs: 3,
		controlRuns: 0,
		timeoutMs: DEFAULT_IMPROVE_CONFIG.timeoutMs,
		totalTimeoutMs: DEFAULT_IMPROVE_CONFIG.totalTimeoutMs,
		maxCalls: DEFAULT_IMPROVE_CONFIG.maxCalls,
		maxCasesCap: DEFAULT_IMPROVE_CONFIG.maxTasks,
		gate: DEFAULT_IMPROVE_CONFIG.gate,
	};
	const plain = planScoringBudget(input);
	assert.equal(plain.feedback.some((task) => task.id === bound.id), false, "the judged train case is ranked out without a binding");
	const prioritized = planScoringBudget({ ...input, priority: new Set([bound.id]) });
	assert.ok(prioritized.feedback.some((task) => task.id === bound.id), "the bound case is scored when the binding names it");
	assert.equal(prioritized.feedback.length, plain.feedback.length, "the plan still fits the same budget");
});

test("a citation naming an unknown lesson is reported instead of silently dropped", async () => {
	const state = await setup();
	try {
		const deps = fakeDeps((input) =>
			`${input.current.replace(/\n+$/, "")}\n${WIN}\nevidence: experience:exp_does_not_exist\n`,
		);
		const result = await runHarnessImprovement(runOptions(state, deps));
		assert.equal(result.status, "promoted", result.message);
		assert.ok(
			(result.report.bookkeepingErrors ?? []).some((line) => /unknown experience.*exp_does_not_exist/.test(line)),
			"a cited id the store does not know must be visible on the report",
		);
		const { readAttribution } = await jiti.import("./rsi-attribution.ts");
		assert.equal((await readAttribution(state.rsiDir)).some((triple) => triple.experienceId === "exp_does_not_exist"), false);
	} finally {
		await rm(state.root, { recursive: true, force: true });
	}
});
