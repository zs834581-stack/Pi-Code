import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { validateTask, loadEvalTasks } = await jiti.import("./pi-rsi/improve/evalset.ts");
const { decideImprovement } = await jiti.import("./pi-rsi/improve/gate.ts");
const { runImprovement } = await jiti.import("./pi-rsi/improve/run.ts");
const { improvementPaths } = await jiti.import("./pi-rsi/improve/promote.ts");

/** Minimal ImproveConfig — the vendored subtree has no hard dependency on config.ts here. */
function makeConfig(gate = {}) {
	return {
		piBin: "pi",
		runs: 3,
		timeoutMs: 10_000,
		totalTimeoutMs: 120_000,
		maxTasks: 20,
		maxCalls: 500,
		maxExperiences: 5,
		gate: {
			minCases: 3,
			minAbsoluteGain: 0.05,
			maxRegressions: 0,
			minWinFraction: 0.3,
			minRuns: 3,
			...gate,
		},
	};
}

function baseTask(id, split, prompt = "fix the login bug now") {
	return {
		id,
		prompt,
		check: { type: "regex", pattern: "NEW" },
		...(split === undefined ? {} : { split }),
	};
}

/** Build a real on-disk fixture the improvement pipeline can consume end-to-end. */
async function makeFixture() {
	const cwd = await mkdtemp(join(tmpdir(), "rsi-gain-cwd-"));
	const rsiDir = await mkdtemp(join(tmpdir(), "rsi-gain-data-"));
	const skillDir = join(cwd, ".pi", "skills");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "test-skill.md"),
		"# Test\n\n<!-- rsi:begin -->\nold guidance\n<!-- rsi:end -->\n",
		"utf8",
	);
	const evalsDir = join(rsiDir, "evals");
	await mkdir(evalsDir, { recursive: true });
	const lines = [];
	for (let i = 1; i <= 5; i += 1) lines.push(JSON.stringify(baseTask(`train-${i}`, "train")));
	for (let i = 1; i <= 2; i += 1) {
		lines.push(JSON.stringify(baseTask(`sealed-${i}`, "sealed", "SEALED handle the login bug")));
	}
	await writeFile(join(evalsDir, "cases.jsonl"), `${lines.join("\n")}\n`, "utf8");
	const exp = {
		id: "exp-1",
		kind: "procedure",
		tags: ["login"],
		trigger: "fix the login bug",
		action: "check the login handler",
		evidence: "seen",
		bounds: "login only",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		weight: 0.8,
		stats: { injected: 1, adopted: 1, succeeded: 1, failed: 0 },
	};
	await writeFile(join(rsiDir, "experience.jsonl"), `${JSON.stringify(exp)}\n`, "utf8");
	return {
		cwd,
		rsiDir,
		cleanup: async () => {
			await rm(cwd, { recursive: true, force: true });
			await rm(rsiDir, { recursive: true, force: true });
		},
	};
}

async function withFixture(fn) {
	const fx = await makeFixture();
	try {
		return await fn(fx);
	} finally {
		await fx.cleanup();
	}
}

async function withEnv(vars, fn) {
	const saved = {};
	for (const key of Object.keys(vars)) saved[key] = process.env[key];
	for (const [key, value] of Object.entries(vars)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const key of Object.keys(vars)) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
}

// Feedback (train) gains; sealed tasks regress. A regex check keeps the main
// loop free of any judge call, so we can prove zero-model-call behavior.
function partitionRunner() {
	return {
		async run({ prompt, skillPath }) {
			const candidate = skillPath.endsWith("candidate.md");
			const sealed = prompt.includes("SEALED");
			const stdout = sealed
				? candidate ? "OLD" : "NEW" // sealed: baseline passes, candidate fails → regression
				: candidate ? "NEW" : "OLD"; // feedback: baseline fails, candidate passes → gain
			return { exitCode: 0, stdout, stderr: "", timedOut: false, durationMs: 1 };
		},
	};
}

// Both arms behave identically → measured gain is exactly zero.
function flatRunner() {
	return {
		async run() {
			return { exitCode: 0, stdout: "NEW", stderr: "", timedOut: false, durationMs: 1 };
		},
	};
}

// Control-only judge: produces a non-zero run-to-run spread on the *baseline*
// skill so the gate has a noise band to compare the candidate gain against.
function controlJudge(perRound) {
	let idx = 0;
	return {
		async judge() {
			const round = Math.floor(idx / perRound);
			const pos = idx % perRound;
			idx += 1;
			const pass = round % 2 === 0 ? pos < 3 : pos < 2; // rates [0.6, 0.4, 0.6, 0.4]
			return { pass, reason: pass ? "ok" : "miss" };
		},
	};
}

const idleJudge = {
	async judge() {
		throw new Error("judge must not be called for regex-only / proposal-only runs");
	},
};

// ---------------------------------------------------------------------------
// R8: provenance split is preserved through validation and round-trips to disk
// ---------------------------------------------------------------------------

test("validateTask keeps only the three legal eval splits", () => {
	for (const split of ["train", "gate", "sealed"]) {
		assert.equal(validateTask(baseTask("t", split), "test").split, split);
	}
	assert.equal(validateTask(baseTask("t", "bogus"), "test").split, undefined);
	assert.equal(validateTask(baseTask("t", undefined), "test").split, undefined);
});

test("loadEvalTasks round-trips provenance splits through disk", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-gain-eval-"));
	try {
		const cases = [
			baseTask("a-train", "train"),
			baseTask("b-gate", "gate"),
			baseTask("c-sealed", "sealed"),
			baseTask("d-bogus", "bogus"),
			baseTask("e-none", undefined),
		];
		await writeFile(join(dir, "cases.jsonl"), `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`, "utf8");
		const byId = Object.fromEntries((await loadEvalTasks(dir, 20)).map((t) => [t.id, t]));
		assert.equal(byId["a-train"].split, "train");
		assert.equal(byId["b-gate"].split, "gate");
		assert.equal(byId["c-sealed"].split, "sealed");
		assert.equal(byId["d-bogus"].split, undefined);
		assert.equal(byId["e-none"].split, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// R10: the gate rejects a gain that is indistinguishable from run-to-run noise
// ---------------------------------------------------------------------------

const POLICY = { minCases: 3, minAbsoluteGain: 0.01, maxRegressions: 0, minWinFraction: 0.3, minRuns: 3 };
const passingSummary = (overrides = {}) => ({
	tasks: 10,
	runs: 3,
	baselinePassRate: 0.5,
	candidatePassRate: 0.52,
	wins: 4,
	regressions: 0,
	complete: true,
	missingRuns: 0,
	...overrides,
});

test("decideImprovement rejects a gain inside the control noise band", () => {
	const control = { runs: 5, mean: 0.5, stddev: 0.05 }; // 2σ = 0.10
	assert.equal(decideImprovement(passingSummary(), POLICY).promote, true);
	const noisy = decideImprovement(passingSummary(), POLICY, { control });
	assert.equal(noisy.promote, false);
	assert.match(noisy.reason, /gain within noise/);
	const clear = decideImprovement(passingSummary({ candidatePassRate: 0.7 }), POLICY, { control }); // gain 0.20 > 2σ
	assert.equal(clear.promote, true);
});

// ---------------------------------------------------------------------------
// R8/R9: runImprovement partitions sealed out of the gate and records identity
// ---------------------------------------------------------------------------

test("runImprovement gates on the feedback set, holds out sealed, and records identity", async () => {
	await withFixture(async (fx) => {
		await withEnv({ PI_RSI_EVAL_CONTROL_RUNS: undefined, PI_RSI_PI_BIN: "in-process-test" }, async () => {
			const outcome = await runImprovement({
				cwd: fx.cwd,
				rsiDir: fx.rsiDir,
				config: makeConfig(),
				deps: {
					runner: partitionRunner(),
					judge: idleJudge,
					now: () => new Date("2026-06-01T00:00:00.000Z"),
				},
				skill: "test-skill",
				modelAvailable: true,
				dryRun: true,
			});
			assert.equal(outcome.ok, true, outcome.message);
			const r = outcome.report;
			assert.ok(r.identity, "identity must be recorded");
			assert.equal(r.identity.runtime, "in-process");
			assert.match(r.identity.evalSetHash, /^[0-9a-f]{64}$/);
			assert.match(r.identity.gateConfigHash, /^[0-9a-f]{64}$/);
			assert.equal(r.tasks, 7, "report counts every task");
			assert.equal(r.summary.tasks, 5, "gate summary counts only feedback tasks");
			assert.equal(r.summary.regressions, 0, "sealed regressions must not reach the gate");
			assert.ok(r.sealedSummary, "held-out summary is reported");
			assert.equal(r.sealedSummary.tasks, 2);
			assert.equal(r.sealedDetail.length, 2);
			assert.equal(r.sealedSummary.regressions, 2, "sealed regressions are reported honestly");
			assert.equal(r.gate.promote, true, `sealed regressions would reject if gated: ${r.gate.reason}`);
			assert.equal(r.control, undefined, "control is opt-in and off by default");
			assert.equal(r.parentId, undefined, "no parent selected by default");
			assert.equal(r.baselineHash, undefined, "no separate baseline hash without a parent branch");
		});
	});
});

// ---------------------------------------------------------------------------
// R10: the control baseline is measured and feeds the noise gate end-to-end
// ---------------------------------------------------------------------------

test("runImprovement measures a control baseline and rejects a within-noise gain", async () => {
	await withFixture(async (fx) => {
		await withEnv({ PI_RSI_EVAL_CONTROL_RUNS: "4", PI_RSI_PI_BIN: "pi" }, async () => {
			const outcome = await runImprovement({
				cwd: fx.cwd,
				rsiDir: fx.rsiDir,
				config: makeConfig(),
				deps: {
					runner: flatRunner(),
					judge: controlJudge(5),
					now: () => new Date("2026-06-02T00:00:00.000Z"),
				},
				skill: "test-skill",
				modelAvailable: true,
			});
			const r = outcome.report;
			assert.equal(outcome.status, "rejected", "a within-noise gain must not be promoted");
			assert.equal(outcome.ok, false);
			assert.ok(r.control, "control baseline must be measured");
			assert.equal(r.control.runs, 4);
			assert.ok(r.control.stddev > 0, "control must show run-to-run spread");
			assert.equal(r.gate.promote, false);
			assert.match(r.gate.reason, /gain within noise/);
		});
	});
});

// ---------------------------------------------------------------------------
// R9: even a proposal-only report (zero model calls) carries provenance
// ---------------------------------------------------------------------------

test("proposal-only runs still record provenance identity with zero model calls", async () => {
	await withFixture(async (fx) => {
		await withEnv({ PI_RSI_EVAL_CONTROL_RUNS: undefined, PI_RSI_PI_BIN: "pi" }, async () => {
			const outcome = await runImprovement({
				cwd: fx.cwd,
				rsiDir: fx.rsiDir,
				config: makeConfig(),
				deps: {
					runner: partitionRunner(),
					judge: idleJudge,
					now: () => new Date("2026-06-03T00:00:00.000Z"),
				},
				skill: "test-skill",
				modelAvailable: false,
				proposalOnly: true,
				dryRun: true,
			});
			assert.equal(outcome.ok, true, outcome.message);
			const r = outcome.report;
			assert.equal(r.status, "proposal-only");
			assert.equal(r.actualCalls, 0, "proposal-only must not spend any model calls");
			assert.ok(r.identity);
			assert.match(r.identity.evalSetHash, /^[0-9a-f]{64}$/);
			assert.equal(r.identity.runtime, "pi-cli");
		});
	});
});

// ---------------------------------------------------------------------------
// R12: the injected guardrail is a hard gate boundary (vendored hook)
// ---------------------------------------------------------------------------

test("decideImprovement rejects on a guardrail violation, even with force", () => {
	const blocked = { ok: false, reason: "escaped surface" };
	const decision = decideImprovement(passingSummary(), POLICY, { guardrail: blocked });
	assert.equal(decision.promote, false);
	assert.match(decision.reason, /guardrail: escaped surface/);
	assert.equal(decideImprovement(passingSummary(), POLICY, { guardrail: blocked, force: true }).promote, false);
	assert.equal(decideImprovement(passingSummary(), POLICY, { guardrail: { ok: true } }).promote, true);
});

test("runImprovement runs the injected guardrail and records it on the report", async () => {
	await withFixture(async (fx) => {
		await withEnv({ PI_RSI_EVAL_CONTROL_RUNS: undefined }, async () => {
			let seen;
			const outcome = await runImprovement({
				cwd: fx.cwd,
				rsiDir: fx.rsiDir,
				config: makeConfig(),
				deps: {
					runner: partitionRunner(),
					judge: idleJudge,
					now: () => new Date("2026-06-04T00:00:00.000Z"),
					guardrail: (context) => {
						seen = context;
						return {
							ok: false,
							reason: "surface violation",
							surface: { ok: false, declared: "managed-block", outsideChanges: 2 },
						};
					},
				},
				skill: "test-skill",
				modelAvailable: true,
			});
			const r = outcome.report;
			assert.equal(outcome.status, "rejected");
			assert.equal(r.gate.promote, false);
			assert.match(r.gate.reason, /guardrail: surface violation/);
			assert.equal(r.guardrail.surface.outsideChanges, 2);
			assert.equal(seen.rsiDir, fx.rsiDir);
			assert.ok(seen.baselineText.includes("<!-- rsi:begin -->"));
			assert.ok(seen.candidateText.includes("<!-- rsi:begin -->"));
		});
	});
});

test("runImprovement fails closed when the guardrail callback throws", async () => {
	await withFixture(async (fx) => {
		await withEnv({ PI_RSI_EVAL_CONTROL_RUNS: undefined }, async () => {
			const outcome = await runImprovement({
				cwd: fx.cwd,
				rsiDir: fx.rsiDir,
				config: makeConfig(),
				deps: {
					runner: partitionRunner(),
					judge: idleJudge,
					now: () => new Date("2026-06-04T00:00:00.000Z"),
					guardrail: () => {
						throw new Error("guardrail crashed");
					},
				},
				skill: "test-skill",
				modelAvailable: true,
			});
			assert.equal(outcome.report.gate.promote, false);
			assert.match(outcome.report.gate.reason, /guardrail error: guardrail crashed/);
			assert.equal(outcome.report.guardrail.ok, false);
		});
	});
});

// ---------------------------------------------------------------------------
// R11: a selected parent version supplies the baseline skeleton (vendored hook)
// ---------------------------------------------------------------------------

test("runImprovement branches from a parent baseline and records parentId + baselineHash", async () => {
	await withFixture(async (fx) => {
		await withEnv({ PI_RSI_EVAL_CONTROL_RUNS: undefined }, async () => {
			const parentText = "# Parent skill\n\n<!-- rsi:begin -->\nparent guidance\n<!-- rsi:end -->\n";
			const parentId = "imp_20260101000000_deadbeef";
			const outcome = await runImprovement({
				cwd: fx.cwd,
				rsiDir: fx.rsiDir,
				config: makeConfig(),
				deps: {
					runner: partitionRunner(),
					judge: idleJudge,
					now: () => new Date("2026-06-05T00:00:00.000Z"),
				},
				skill: "test-skill",
				modelAvailable: true,
				dryRun: true,
				parentBaselineText: parentText,
				parentImprovementId: parentId,
			});
			const r = outcome.report;
			assert.equal(r.parentId, parentId);
			assert.ok(r.baselineHash, "a parent branch records the real baseline hash");
			assert.notEqual(r.baselineHash, r.baseHash, "baseHash still hashes the on-disk skill");
			const paths = improvementPaths(fx.rsiDir, r.id);
			const baseline = await readFile(paths.baselinePath, "utf8");
			const candidate = await readFile(paths.candidatePath, "utf8");
			assert.equal(baseline, parentText, "baseline.md is the selected parent version");
			assert.ok(candidate.includes("# Parent skill"), "candidate keeps the parent frame outside the block");
			assert.ok(candidate.includes("rsi:begin"));
		});
	});
});
