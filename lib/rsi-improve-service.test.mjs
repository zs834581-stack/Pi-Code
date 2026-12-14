/**
 * Regression for the service-layer preflight refusal.
 *
 * runImproveForProject checks the frozen sealed evaluator before entering the
 * harness pipeline. That refusal used to return without writing anything, while
 * the auto-learn daemon had already counted the round — an unattended failure
 * invisible to the settings UI and to rsi_evidence_status.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { runImproveForProject, settleAndProposeMeta } = await jiti.import("./rsi-improve-service.ts");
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
