import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { extractDecidableCheck } = await jiti.import("./rsi-eval-ingest.ts");
const { admitGateTasks, artifactHash, recordProvenance } = await jiti.import("./rsi-eval-provenance.ts");

/**
 * P1 regression: the measuring stick, not the gate, was the bottleneck.
 *
 *  - A single-token `assert` passes for a candidate that merely repeats the
 *    word, so both arms score the same and the round reports +0.0%.
 *  - A `model_rubric` case moves with the judge, not with the skill; 23 of 43
 *    solidified cases were rubrics, and none of them could decide anything.
 */

test("an assert needs two distinct anchors, not one repeated word", () => {
	const answer = "Fixed the crash in lib/router.ts after seeing ECONNRESET in the log.";
	const check = extractDecidableCheck(answer);
	assert.equal(check?.type, "assert");
	assert.deepEqual(check.contains, ["router.ts", "ECONNRESET"]);
});

test("one anchor still yields a decidable check", () => {
	const check = extractDecidableCheck("The failing module is billing.ts and nothing else is relevant here.");
	assert.equal(check?.type, "assert");
	assert.deepEqual(check.contains, ["billing.ts"]);
});

test("duplicate anchors collapse to one", () => {
	const check = extractDecidableCheck("config.ts is read by config.ts at boot.");
	assert.deepEqual(check.contains, ["config.ts"]);
});

test("a JSON shape still wins over anchors", () => {
	const check = extractDecidableCheck('Result: {"ok": true, "path": "a.ts"}');
	assert.equal(check?.type, "regex");
});

test("a model-graded gate case is demoted instead of deciding a promotion", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-quality-"));
	try {
		const rubricTask = {
			id: "rubric_case",
			prompt: "do it",
			check: { type: "model_rubric", rubric: "looks right" },
			split: "gate",
		};
		const regexTask = { id: "regex_case", prompt: "do it", check: { type: "regex", pattern: "ok" }, split: "gate" };
		// The deterministic case carries current provenance, so it must survive.
		await recordProvenance(dir, [
			{
				taskId: regexTask.id,
				kind: "contract-policy",
				at: new Date().toISOString(),
				artifactHash: artifactHash(regexTask),
				evidence: "package.json#scripts.test",
			},
		]);
		const result = await admitGateTasks(dir, [rubricTask, regexTask]);
		const byId = new Map(result.tasks.map((task) => [task.id, task.split]));
		assert.equal(byId.get("rubric_case"), "train");
		assert.ok(result.demoted.some((entry) => entry.id === "rubric_case" && /model-graded/.test(entry.reason)));
		assert.equal(byId.get("regex_case"), "gate");
		assert.ok(result.admitted.includes("regex_case"));
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
