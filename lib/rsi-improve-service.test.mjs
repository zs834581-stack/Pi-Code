/**
 * Regression for the service-layer preflight refusal.
 *
 * runImproveForProject checks the frozen sealed evaluator before entering the
 * harness pipeline. That refusal used to return without writing anything, while
 * the auto-learn daemon had already counted the round — an unattended failure
 * invisible to the settings UI and to rsi_evidence_status.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { legacyRoundCalls, runImproveForProject, settleAndProposeMeta } = await jiti.import("./rsi-improve-service.ts");
const { applyMetaChange, readMetaState } = await jiti.import("./rsi-meta.ts");
const { appendEvalTask, readSealedIntegrity } = await jiti.import("./rsi-eval-ingest.ts");
const { readLedger } = await jiti.import("./rsi-ledger.ts");
const { readRsiStatus, formatRsiStatus } = await jiti.import("./rsi-status.ts");

test("a sealed-integrity refusal writes a ledger entry and returns an improvement id", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-service-preflight-"));
	try {
		const dir = join(root, "rsi");
		const cwd = join(root, "project");
		await mkdir(join(dir, "evals"), { recursive: true });
		await mkdir(cwd, { recursive: true });
		await appendEvalTask(dir, {
			id: "sealed-case-1",
			prompt: "Return OK",
			check: { type: "assert", contains: ["OK"] },
			split: "sealed",
		});
		// Out-of-band deletion of the frozen case: the lock still references it.
		await writeFile(join(dir, "evals", "solidified.jsonl"), "");
		const integrity = await readSealedIntegrity(dir);
		assert.equal(integrity.ok, false);
		assert.ok(integrity.violations.some((violation) => violation.type === "missing"));

		assert.equal((await readLedger(dir)).length, 0);
		const result = await runImproveForProject({ dir, cwd });
		assert.equal(result.ok, false);
		assert.equal(result.status, "error");
		assert.match(result.message, /sealed eval integrity check failed/);
		assert.ok(result.improvementId, "a preflight refusal still reports its round id");

		const entries = await readLedger(dir);
		assert.equal(entries.length, 1, "the refused round leaves evidence");
		assert.equal(entries[0].id, result.improvementId);
		assert.equal(entries[0].accepted, false);
		assert.match(entries[0].reason, /^preflight: sealed eval integrity check failed/);

		const status = await readRsiStatus({ dir, cwd });
		assert.equal(status.harnessRanEver, true, "the refusal is visible as a run");
		assert.match(formatRsiStatus(status), /preflight: sealed eval integrity/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/**
 * The meta loop used to run inside every round, including the ones that write
 * nothing. A dry run then settled a change the next *real* round was judged
 * against, and proposed the next one on top of it.
 */
test("an observation round refuses a drifted sealed store instead of repairing it", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-service-observation-drift-"));
	try {
		const { listEvalTasksSafe } = await jiti.import("./rsi-eval-ingest.ts");
		const { freezeSealed } = await jiti.import("./rsi-sealed-lock.ts");
		const dir = join(root, "rsi");
		const cwd = join(root, "project");
		await mkdir(join(dir, "evals"), { recursive: true });
		await mkdir(cwd, { recursive: true });
		const source = join(cwd, "src");
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const store = join(dir, "evals", "tasks.jsonl");
		const original = JSON.stringify({
			id: "exam-a", prompt: "p", cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] }, split: "sealed",
		});
		const keep = JSON.stringify({
			id: "case-00", prompt: "Do step 0 and print the token",
			check: { type: "assert", contains: ["PASS"] }, split: "train",
		});
		await writeFile(store, `${original}\n${keep}\n`);
		await freezeSealed(dir, await listEvalTasksSafe(dir));
		const moved = JSON.stringify({
			id: "exam-a", prompt: "p", cwd: join(dir, "fixtures", "exam-a"),
			check: { type: "assert", contains: ["catalog.ts"] }, split: "sealed",
		});
		await writeFile(store, `${moved}\n${keep}\n`);
		await writeFile(`${store}.bak-1700000000000`, `${original}\n`);
		const drifted = await readFile(store, "utf8");

		const result = await runImproveForProject({ dir, cwd, proposalOnly: true });
		assert.equal(result.ok, false);
		assert.match(result.message, /sealed eval integrity check failed/);
		assert.equal(await readFile(store, "utf8"), drifted, "observation must not rewrite the holdout");
		const ledger = await readLedger(dir);
		assert.equal(ledger.length, 1, "the refusal still leaves audit evidence");
		assert.equal(ledger[0].observation, true, "an observation refusal is not a measured round");
		assert.equal(ledger[0].round, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a round that writes nothing cannot move the gate policy", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-meta-writing-"));
	try {
		const dir = join(root, "rsi");
		await mkdir(dir, { recursive: true });
		const base = { minCases: 10, minAbsoluteGain: 0.04, maxRegressions: 0, minWinFraction: 0.25, minRuns: 3 };
		await applyMetaChange(dir, {
			policy: base,
			proposal: { field: "minAbsoluteGain", from: 0.04, to: 0.03, reason: "seed" },
			round: 2,
			holdoutBefore: 0,
		});
		const report = {
			round: 16,
			sealedScore: 0,
			summary: { tasks: 20, baselinePassRate: 0.8, candidatePassRate: 0.75 },
			gateReason: "no measurable gain (-5.0%)",
		};
		const note = await settleAndProposeMeta({
			dir,
			base,
			policy: base,
			history: [],
			last: { promoted: false, status: "rejected", report },
			writing: false,
		});
		assert.equal(note, "", "a non-writing round has nothing to report");
		const state = await readMetaState(dir);
		assert.equal(state.records.length, 1);
		assert.equal(state.records[0].state, "active", "the change must still be awaiting a writing round");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a missing exam settles a change instead of letting it revert", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-meta-noexam-"));
	try {
		const dir = join(root, "rsi");
		await mkdir(dir, { recursive: true });
		const base = { minCases: 10, minAbsoluteGain: 0.04, maxRegressions: 0, minWinFraction: 0.25, minRuns: 3 };
		await applyMetaChange(dir, {
			policy: base,
			proposal: { field: "minAbsoluteGain", from: 0.04, to: 0.03, reason: "seed" },
			round: 2,
			holdoutBefore: 0.5,
		});
		// A round that never measured the sealed split: `holdout` absent, sealed
		// score present. Reading that as decisive reverted a change on an exam
		// that was never sat.
		const report = {
			round: 16,
			sealedScore: -0.5,
			summary: { tasks: 20, baselinePassRate: 0.8, candidatePassRate: 0.75 },
			gateReason: "no measurable gain (-5.0%)",
		};
		const note = await settleAndProposeMeta({
			dir,
			base,
			policy: base,
			history: [],
			last: { promoted: false, status: "rejected", report },
			writing: true,
		});
		const state = await readMetaState(dir);
		assert.equal(state.records[0].state, "settled");
		assert.equal(state.records[0].exam, "insufficient");
		assert.match(note, /no exam measured/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a branched round counts the noise baseline it will actually run", async () => {
	// The legacy engine defaults to no control runs, so a branched round could
	// promote a gain inside run-to-run noise. The settings now carry that number
	// to it, and the wall-clock pre-check spends them instead of discovering the
	// overspend as a `total timeout` later.
	assert.equal(legacyRoundCalls({ tasks: 7, runs: 3, controlRuns: 0 }), 42);
	assert.equal(legacyRoundCalls({ tasks: 7, runs: 3, controlRuns: 2 }), 56, "control replays are budgeted");
	const root = await mkdtemp(join(tmpdir(), "rsi-noise-default-"));
	const previous = process.env.PI_RSI_EVAL_CONTROL_RUNS;
	try {
		const dir = join(root, "rsi");
		const cwd = join(root, "project");
		const parent = "imp_20261120100000_abcdabcd";
		await mkdir(join(dir, "improvements", parent), { recursive: true });
		await writeFile(join(dir, "improvements", parent, "candidate.md"), "# Demo\n", "utf8");
		delete process.env.PI_RSI_EVAL_CONTROL_RUNS;
		const result = await runImproveForProject({ dir, cwd, parentImprovementId: parent });
		assert.equal(result.ok, false);
		assert.match(result.message, /legacy pipeline cannot score \d+ case/);
		assert.equal(
			process.env.PI_RSI_EVAL_CONTROL_RUNS,
			"2",
			"the harness noise default reaches the legacy engine",
		);
	} finally {
		if (previous === undefined) delete process.env.PI_RSI_EVAL_CONTROL_RUNS;
		else process.env.PI_RSI_EVAL_CONTROL_RUNS = previous;
		await rm(root, { recursive: true, force: true });
	}
});


test("a pre-aborted improve request returns aborted without touching the store", async () => {
	const controller = new AbortController();
	controller.abort(new Error("deadline"));
	const result = await runImproveForProject({
		dir: "/nonexistent-rsi-dir",
		cwd: "/nonexistent-cwd",
		signal: controller.signal,
	});
	assert.equal(result.ok, false);
	assert.equal(result.status, "aborted");
	assert.match(result.message, /aborted/);
});


test("a gate rejection is a successful scheduled improve run", async () => {
	const { isImproveDecisionStatus } = await jiti.import("./scheduled-tasks/rsi-runner.ts");
	assert.equal(isImproveDecisionStatus("rejected"), true);
	assert.equal(isImproveDecisionStatus("denied"), true);
	assert.equal(isImproveDecisionStatus("skipped"), true);
	assert.equal(isImproveDecisionStatus("promoted"), true);
	assert.equal(isImproveDecisionStatus("error"), false);
	assert.equal(isImproveDecisionStatus("aborted"), false);
});
