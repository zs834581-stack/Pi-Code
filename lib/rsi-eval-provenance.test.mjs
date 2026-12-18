import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const provenance = await jiti.import("./rsi-eval-provenance.ts");

async function store() {
	const dir = await mkdtemp(join(tmpdir(), "rsi-prov-"));
	return dir;
}

function task(id, overrides = {}) {
	return {
		id,
		prompt: `prompt for ${id}`,
		check: { type: "regex", pattern: `^${id}$` },
		...overrides,
	};
}

test("artifact hash covers prompt, check and cwd, not just the id", () => {
	const base = task("probe-a", { split: "gate" });
	const bumped = task("probe-a", { check: { type: "regex", pattern: "^other$" }, split: "gate" });
	assert.notEqual(provenance.artifactHash(base), provenance.artifactHash(bumped));
	const moved = { ...base, cwd: "/tmp/x" };
	assert.notEqual(provenance.artifactHash(base), provenance.artifactHash(moved));
	assert.equal(provenance.artifactHash(base), provenance.artifactHash({ ...base }));
});

test("an unproven gate claim is demoted to train instead of deciding a promotion", async () => {
	const dir = await store();
	try {
		const claimed = task("probe-claimed", { split: "gate" });
		const unclaimed = task("probe-train", { split: "train" });
		const legacy = task("replay-legacy");
		const result = await provenance.admitGateTasks(dir, [claimed, unclaimed, legacy]);
		assert.deepEqual(result.admitted, []);
		assert.equal(result.demoted.length, 1);
		assert.match(result.demoted[0].reason, /without provenance/);
		assert.equal(result.tasks[0].split, "train");
		// A task that never claimed to be a fitness signal is left alone.
		assert.equal(result.tasks[1].split, "train");
		assert.equal(result.tasks[2].split, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a provenance record admits only the exact case it was issued for", async () => {
	const dir = await store();
	try {
		const original = task("probe-a", { split: "gate" });
		await provenance.recordProvenance(dir, [
			{
				taskId: "probe-a",
				kind: "contract-policy",
				at: new Date().toISOString(),
				artifactHash: provenance.artifactHash(original),
				evidence: "package.json#scripts.typecheck",
			},
		]);
		const kept = await provenance.admitGateTasks(dir, [original]);
		assert.deepEqual(kept.admitted, ["probe-a"]);
		assert.equal(kept.tasks[0].split, "gate");

		// Rewriting the expectation after admission voids the evidence: the old
		// hash justified a different measurement.
		const edited = { ...original, check: { type: "regex", pattern: "^anything$" } };
		const after = await provenance.admitGateTasks(dir, [edited]);
		assert.deepEqual(after.admitted, []);
		assert.equal(after.tasks[0].split, "train");
		assert.match(after.demoted[0].reason, /older version/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("contract provenance is refreshed, and a vanished probe loses its claim", async () => {
	const dir = await store();
	try {
		const first = await provenance.recordContractProvenance(dir, {
			tasks: [task("probe-a", { split: "gate" }), task("probe-b", { split: "gate" })],
			cwd: "/repo",
		});
		assert.equal(first.recorded, 2);
		// Second discovery no longer finds probe-b: the workspace refuted it.
		const second = await provenance.recordContractProvenance(dir, {
			tasks: [task("probe-a", { split: "gate" })],
			cwd: "/repo",
		});
		assert.equal(second.recorded, 0);
		assert.equal(second.dropped, 1);
		const records = await provenance.readProvenance(dir);
		assert.deepEqual([...records.keys()], ["probe-a"]);
		// A changed expectation is a new claim, not an inherited one.
		const third = await provenance.recordContractProvenance(dir, {
			tasks: [task("probe-a", { split: "gate", prompt: "different question" })],
			cwd: "/repo",
		});
		assert.equal(third.dropped, 1);
		assert.equal(third.recorded, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("only a case that failed every run becomes measured-failure evidence", async () => {
	const dir = await store();
	try {
		const tasks = [task("probe-flaky"), task("probe-solid"), task("probe-broken")];
		const recorded = await provenance.recordMeasuredFailures(dir, {
			tasks,
			baselinePasses: { "probe-flaky": 1, "probe-solid": 3, "probe-broken": 0 },
			runs: 3,
			improvementId: "harness-1",
		});
		assert.deepEqual(recorded, ["probe-broken"]);
		const records = await provenance.readProvenance(dir);
		assert.equal(records.get("probe-broken").kind, "measured-failure");
		assert.equal(records.has("probe-flaky"), false);
		// Re-recording the same observation is not a new event.
		const again = await provenance.recordMeasuredFailures(dir, {
			tasks,
			baselinePasses: { "probe-broken": 0 },
			runs: 3,
			improvementId: "harness-1",
		});
		assert.deepEqual(again, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("measured failure promotes a legacy case to gate, capped and deterministic-only", async () => {
	const dir = await store();
	try {
		const tasks = [
			task("replay-1"),
			task("replay-2"),
			task("replay-3"),
			task("replay-4"),
			task("replay-5"),
			task("replay-rubric", { check: { type: "model_rubric", rubric: "x" } }),
			task("already-sealed", { split: "sealed" }),
		];
		await provenance.recordMeasuredFailures(dir, {
			tasks,
			baselinePasses: Object.fromEntries(tasks.map((entry) => [entry.id, 0])),
			runs: 3,
			improvementId: "harness-1",
		});
		const promoted = await provenance.promoteMeasuredFailures(dir, tasks, { max: 2 });
		assert.equal(promoted.promoted.length, 2);
		assert.equal(promoted.tasks.find((entry) => entry.id === "replay-1").split, "gate");
		assert.equal(promoted.tasks.find((entry) => entry.id === "replay-3").split, undefined);
		assert.equal(promoted.tasks.find((entry) => entry.id === "replay-rubric").split, undefined);
		assert.equal(promoted.tasks.find((entry) => entry.id === "already-sealed").split, "sealed");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("summary separates claimed gate cases from admitted ones", async () => {
	const dir = await store();
	try {
		const ok = task("probe-ok", { split: "gate" });
		const claimed = task("probe-claimed", { split: "gate" });
		await provenance.recordProvenance(dir, [
			{
				taskId: "probe-ok",
				kind: "contract-policy",
				at: new Date().toISOString(),
				artifactHash: provenance.artifactHash(ok),
				evidence: "package.json#scripts.build",
			},
		]);
		const records = await provenance.readProvenance(dir);
		const summary = provenance.summarizeProvenance([ok, claimed], records);
		assert.equal(summary.gate, 2);
		assert.equal(summary.admitted, 1);
		assert.equal(summary.byKind["contract-policy"], 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a corrupt audit line does not take the store down", async () => {
	const dir = await store();
	try {
		await mkdir(join(dir, "contracts"), { recursive: true });
		const record = {
			taskId: "probe-a",
			kind: "adversarial",
			at: "2026-01-01T00:00:00.000Z",
			artifactHash: "abc",
			evidence: "refuter",
		};
		await writeFile(
			join(dir, "contracts", "provenance.jsonl"),
			`not json\n${JSON.stringify(record)}\n`,
			"utf8",
		);
		const records = await provenance.readProvenance(dir);
		assert.equal(records.size, 1);
		assert.equal(records.get("probe-a").kind, "adversarial");
		await provenance.appendAdmissionLog(dir, { admitted: 1, demoted: [], promoted: ["probe-a"] });
		const log = await readFile(join(dir, "contracts", "admission.jsonl"), "utf8");
		assert.match(log, /"promoted":\["probe-a"\]/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the proposer sees the failed scenario, never the expectation", async () => {
	const dir = await store();
	try {
		const tasks = [
			task("probe-secret", { check: { type: "regex", pattern: "^never-show-this$" } }),
			task("probe-fine"),
		];
		await provenance.recordMeasuredFailures(dir, {
			tasks,
			baselinePasses: { "probe-secret": 0, "probe-fine": 2 },
			runs: 3,
			improvementId: "harness-9",
		});
		const text = await provenance.failureEvidence(dir);
		assert.match(text, /probe-secret/);
		assert.match(text, /prompt for probe-secret/, "the question is disclosed");
		assert.doesNotMatch(text, /never-show-this/, "the grader is withheld");
		assert.doesNotMatch(text, /probe-fine/, "a passing case is not evidence of failure");
		assert.equal(await provenance.failureEvidence(dir, { limit: 0 }), "");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a case that was never fully scored is not evidence of failure", async () => {
	const dir = await store();
	try {
		const tasks = [task("probe-cut"), task("probe-measured")];
		const recorded = await provenance.recordMeasuredFailures(dir, {
			tasks,
			baselinePasses: { "probe-cut": 0, "probe-measured": 0 },
			// The budget ran out after one replay of the first case: it did not fail,
			// it was never measured.
			attempted: { "probe-cut": 1, "probe-measured": 3 },
			runs: 3,
			improvementId: "harness-2",
		});
		assert.deepEqual(recorded, ["probe-measured"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a measured train case becomes a gate candidate; an existing claim is left to admission", async () => {
	const dir = await store();
	try {
		const tasks = [
			task("probe-train", { split: "train" }),
			task("probe-gate", { split: "gate" }),
		];
		await provenance.recordMeasuredFailures(dir, {
			tasks,
			baselinePasses: { "probe-train": 0, "probe-gate": 0 },
			attempted: { "probe-train": 3, "probe-gate": 3 },
			runs: 3,
			improvementId: "harness-3",
		});
		const promoted = await provenance.promoteMeasuredFailures(dir, tasks, { max: 4 });
		assert.deepEqual(promoted.promoted, ["probe-train"]);
		assert.equal(promoted.tasks.find((entry) => entry.id === "probe-gate").split, "gate");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an experience claim is admitted only on a case it was not derived from", async () => {
	const dir = await store();
	try {
		const tasks = [task("probe-e1", { split: "gate" }), task("probe-other", { split: "gate" })];
		const result = await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [
				// Self-verification: the case would prove the lesson it came from.
				{ taskId: "probe-e1", experienceId: "exp_self", verifiedOn: ["probe-e1"], passes: 3, runs: 3 },
				// Independent: a different case also passes with the lesson applied.
				{ taskId: "probe-other", experienceId: "exp_independent", verifiedOn: ["probe-e1"], passes: 2, runs: 3 },
			],
		});
		assert.deepEqual(result.recorded, ["probe-other"]);
		assert.equal(result.rejected.length, 1);
		assert.match(result.rejected[0].reason, /derived from/);
		const admission = await provenance.admitGateTasks(dir, tasks);
		assert.deepEqual(admission.admitted, ["probe-other"]);
		const records = await provenance.readProvenance(dir);
		assert.equal(records.get("probe-other").kind, "experience");
		assert.equal(records.get("probe-other").experienceId, "exp_independent");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a lesson earns necessity only on a clean flip, and only for a check that can fail", async () => {
	const dir = await store();
	try {
		const tasks = [
			task("exp-flip", { check: { type: "regex", pattern: "^exp-flip-[0-9a-f]{8}$" } }),
			task("exp-noflip"),
			task("exp-weak", { check: { type: "assert", contains: ["ok"] } }),
		];
		const result = await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [
				// baseline 0/3, candidate 3/3, the proposal cited this lesson.
				{ taskId: "exp-flip", experienceId: "exp_a", verifiedOn: [], passes: 3, runs: 3, necessary: true, baselinePasses: 0, improvementId: "harness-1" },
				// Both arms already passed: nothing was proven.
				{ taskId: "exp-noflip", experienceId: "exp_b", verifiedOn: [], passes: 3, runs: 3, necessary: true, baselinePasses: 3 },
				// A check every answer satisfies cannot show a flip.
				{ taskId: "exp-weak", experienceId: "exp_c", verifiedOn: [], passes: 3, runs: 3, necessary: true, baselinePasses: 0 },
			],
		});
		assert.deepEqual(result.recorded, ["exp-flip"]);
		assert.match(result.rejected.find((entry) => entry.taskId === "exp-noflip").reason, /not a flip/);
		assert.match(result.rejected.find((entry) => entry.taskId === "exp-weak").reason, /cannot fail/);

		const records = await provenance.readProvenance(dir);
		const record = records.get("exp-flip");
		assert.equal(record.necessary, true);
		assert.equal(record.baselinePasses, 0);
		assert.equal(record.improvementId, "harness-1");
		assert.match(record.evidence, /baseline 0\/3 → candidate 3\/3/);
		// The guard rule still refuses a self-scored case.
		const guard = await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{ taskId: "exp-flip", experienceId: "exp_a", verifiedOn: ["exp-flip"], passes: 3, runs: 3 }],
		});
		assert.equal(guard.recorded.length, 0);

		// One lucky replay out of three is not a flip: it is noise with a story.
		const flaky = await provenance.recordExperienceProvenance(dir, {
			tasks: [task("exp-flaky", { check: { type: "regex", pattern: "^exp-flaky-[0-9a-f]{8}$" } })],
			claims: [{
				taskId: "exp-flaky",
				experienceId: "exp_d",
				verifiedOn: [],
				passes: 1,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
				improvementId: "harness-2",
			}],
		});
		assert.equal(flaky.recorded.length, 0);
		assert.match(flaky.rejected[0].reason, /not a stable flip/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a substantive rubric can carry necessity while a weak literal check still cannot", async () => {
	const dir = await store();
	try {
		const rubricTask = task("exp-rubric", {
			check: { type: "model_rubric", rubric: "The answer must explain the cache reuse failure and the repair step in order." },
		});
		const weakTask = task("exp-weak", { check: { type: "assert", contains: ["ok"] } });
		const result = await provenance.recordExperienceProvenance(dir, {
			tasks: [rubricTask, weakTask],
			claims: [
				{ taskId: "exp-rubric", experienceId: "exp_a", verifiedOn: [], passes: 2, runs: 3, necessary: true, baselinePasses: 0, improvementId: "harness-1" },
				{ taskId: "exp-weak", experienceId: "exp_b", verifiedOn: [], passes: 2, runs: 3, necessary: true, baselinePasses: 0, improvementId: "harness-1" },
			],
		});
		assert.deepEqual(result.recorded, ["exp-rubric"]);
		assert.match(result.rejected.find((entry) => entry.taskId === "exp-weak").reason, /cannot fail/);
		const record = (await provenance.readProvenance(dir)).get("exp-rubric");
		assert.equal(record?.kind, "experience");
		assert.equal(record?.necessary, true);
		const promoted = await provenance.promoteMeasuredFailures(dir, [rubricTask], { max: 4 });
		assert.deepEqual(promoted.promoted, [], "rubrics stay out of the gate guard set");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("necessity guards stay inside the necessary block and do not reject verified claims", async () => {
	const dir = await store();
	try {
		// A verified claim only needs one pass on an independent witness. The
		// majority/check guards belong to the `necessary === true` branch only; a
		// weak check or a 1/3 pass must not disqualify an ordinary verified claim.
		const tasks = [task("weak", { check: { type: "assert", contains: ["ok"] } }), task("witness")];
		const result = await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{ taskId: "weak", experienceId: "exp_a", verifiedOn: ["witness"], passes: 1, runs: 3 }],
		});
		assert.deepEqual(result.recorded, ["weak"]);
		assert.deepEqual(result.rejected, []);
		const record = (await provenance.readProvenance(dir)).get("weak");
		assert.equal(record?.kind, "experience");
		assert.equal(record?.necessary, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a rollback withdraws the necessity claim it justified, and the case stops guarding", async () => {
	const dir = await store();
	try {
		const tasks = [
			task("exp-flip", { split: "gate", check: { type: "regex", pattern: "^exp-flip-[0-9a-f]{8}$" } }),
		];
		await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{
				taskId: "exp-flip",
				experienceId: "exp_a",
				verifiedOn: [],
				passes: 3,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
				improvementId: "harness-1",
			}],
		});
		// A measured failure from the same round must survive: the rollback
		// contradicts the candidate, not the baseline measurement.
		await provenance.recordMeasuredFailures(dir, {
			tasks: [task("probe-fail")],
			baselinePasses: { "probe-fail": 0 },
			runs: 3,
			improvementId: "harness-1",
		});
		const result = await provenance.retractEvidenceForImprovement(dir, {
			improvementId: "harness-1",
			reason: "two sessions failed",
		});
		assert.equal(result.retracted, 1);
		assert.deepEqual(result.lessons, ["exp_a"]);

		const records = await provenance.readProvenance(dir);
		assert.ok(records.get("exp-flip").retractedAt);
		assert.match(records.get("exp-flip").retraction, /two sessions failed/);
		assert.equal(records.get("probe-fail").retractedAt, undefined, "the baseline measurement is still true");

		const admission = await provenance.admitGateTasks(dir, tasks);
		assert.deepEqual(admission.admitted, []);
		assert.match(admission.demoted[0].reason, /withdrawn after a rollback/);
		assert.equal(admission.tasks[0].split, "train");

		// Re-deriving the same claim next round must not resurrect it.
		const again = await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{
				taskId: "exp-flip",
				experienceId: "exp_a",
				verifiedOn: [],
				passes: 3,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
				improvementId: "harness-2",
			}],
		});
		assert.equal(again.recorded.length, 0);
		assert.match(again.rejected[0].reason, /withdrawn/);

		// Idempotent: a second rollback of the same id counts nothing.
		const twice = await provenance.retractEvidenceForImprovement(dir, {
			improvementId: "harness-1",
			reason: "again",
		});
		assert.equal(twice.retracted, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
