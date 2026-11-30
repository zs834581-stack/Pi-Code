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
const { runImproveForProject } = await jiti.import("./rsi-improve-service.ts");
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
