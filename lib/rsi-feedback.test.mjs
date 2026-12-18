import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const feedback = await jiti.import("./rsi-feedback.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");
const { recordAttribution } = await jiti.import("./rsi-attribution.ts");
const { appendReuse } = await jiti.import("./rsi-reuse.ts");
const { appendRecallEvent } = await jiti.import("./rsi-recall-log.ts");
const { createExperience, loadExperiences, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");

async function store(lessons) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-feedback-"));
	await writeFile(
		experienceFilePath(dir),
		`${lessons.map((lesson) => JSON.stringify(lesson)).join("\n")}\n`,
		"utf8",
	);
	return dir;
}

function lesson(id, weight = 0.5) {
	return { ...createExperience({ kind: "procedure", tags: [], trigger: "t", action: "a", evidence: "", bounds: "" }), id, weight };
}

async function weightOf(dir, id) {
	const list = await loadExperiences(experienceFilePath(dir));
	return list.find((entry) => entry.id === id)?.weight;
}

test("a necessary lesson gains weight, once per piece of evidence", async () => {
	const dir = await store([lesson("exp_a")]);
	try {
		await provenance.recordExperienceProvenance(dir, {
			tasks: [{ id: "case-a", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }],
			claims: [
				{
					taskId: "case-a",
					experienceId: "exp_a",
					verifiedOn: [],
					passes: 3,
					runs: 3,
					necessary: true,
					baselinePasses: 0,
					improvementId: "harness-1",
				},
			],
		});
		const first = await feedback.settleFeedback(dir);
		assert.equal(first.applied.length, 1);
		assert.equal(await weightOf(dir, "exp_a"), 0.55);

		const second = await feedback.settleFeedback(dir);
		assert.equal(second.applied.length, 0, "the same flip is not credited twice");
		assert.equal(second.skipped, 1);
		assert.equal(await weightOf(dir, "exp_a"), 0.55);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an unreadable evidence source is reported instead of silently looking empty", async () => {
	const dir = await store([lesson("exp_a")]);
	try {
		await provenance.recordExperienceProvenance(dir, {
			tasks: [{ id: "case-a", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }],
			claims: [
				{
					taskId: "case-a",
					experienceId: "exp_a",
					verifiedOn: [],
					passes: 3,
					runs: 3,
					necessary: true,
					baselinePasses: 0,
					improvementId: "harness-1",
				},
			],
		});
		// A directory where attribution.jsonl belongs fails the read with EISDIR;
		// the other sources must still plan, and the failure must be named.
		await mkdir(join(dir, "attribution.jsonl"));
		const warnings = [];
		const original = console.warn;
		console.warn = (...args) => warnings.push(args.join(" "));
		let moves;
		try {
			moves = await feedback.planFeedback(dir);
		} finally {
			console.warn = original;
		}
		assert.deepEqual(moves.map((move) => move.key), ["necessary:case-a:harness-1"]);
		assert.match(warnings.join(" "), /feedback planning could not read attribution/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a lesson that only landed gains less than one that was measured", async () => {
	const dir = await store([lesson("exp_landed")]);
	try {
		await recordAttribution(dir, [
			{ at: "2026-11-01T00:00:00.000Z", experienceId: "exp_landed", improvementId: "harness-2", skillVersion: 3, component: "skill" },
		]);
		await feedback.settleFeedback(dir);
		assert.equal(await weightOf(dir, "exp_landed"), 0.52);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a skill read in a session that failed costs the lessons credited to it", async () => {
	const dir = await store([lesson("exp_risky", 0.5)]);
	try {
		// The component id (`skill`) and the folder a session reads (`demo`) are
		// different strings; attribution carries both, and the join must use the
		// folder or this edge can never fire.
		await recordAttribution(dir, [
			{
				at: "2026-11-01T00:00:00.000Z",
				experienceId: "exp_risky",
				improvementId: "harness-3",
				skillVersion: 2,
				component: "skill",
				skill: "demo",
			},
		]);
		await appendReuse(dir, [{ at: "2026-11-01T00:00:00.000Z", sessionId: "s-1", skill: "demo", signal: "read" }]);
		await appendRecallEvent(dir, {
			at: "2026-11-01T00:00:00.000Z",
			sessionId: "s-1",
			ids: ["exp_risky"],
			outcome: "error",
			penalized: [],
			adopted: [],
		});
		await feedback.settleFeedback(dir);
		// 0.5 + 0.02 landed − 0.1 failed reuse.
		assert.equal(await weightOf(dir, "exp_risky"), 0.42);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a component id never stands in for a skill folder", async () => {
	const dir = await store([lesson("exp_legacy", 0.5)]);
	try {
		// Rows written before the folder name was recorded carry only `component`.
		// Treating `skill` as a folder there would credit every skill in the
		// project at once, so the join stays exact and this row earns only `landed`.
		await recordAttribution(dir, [
			{ at: "2026-11-01T00:00:00.000Z", experienceId: "exp_legacy", improvementId: "harness-4", skillVersion: 1, component: "skill" },
		]);
		await appendReuse(dir, [{ at: "2026-11-01T00:00:00.000Z", sessionId: "s-2", skill: "demo", signal: "read" }]);
		await appendRecallEvent(dir, {
			at: "2026-11-01T00:00:00.000Z",
			sessionId: "s-2",
			ids: ["exp_legacy"],
			outcome: "error",
			penalized: [],
			adopted: [],
		});
		await feedback.settleFeedback(dir);
		assert.equal(await weightOf(dir, "exp_legacy"), 0.52, "no reuse penalty without a folder-level match");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("gains are capped per run and never exceed maxWeight", async () => {
	const dir = await store([lesson("exp_busy", 0.98), lesson("exp_top", 1)]);
	try {
		const tasks = ["case-1", "case-2", "case-3"].map((id) => ({
			id,
			prompt: "p",
			check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" },
		}));
		await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: tasks.map((task) => ({
				taskId: task.id,
				experienceId: "exp_busy",
				verifiedOn: [],
				passes: 3,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
			})),
		});
		const summary = await feedback.settleFeedback(dir);
		assert.equal(summary.applied.length, 2, "the third move has no room left in this run's cap");
		assert.equal(await weightOf(dir, "exp_busy"), 1.08, "0.98 + 0.1 capped gain, with headroom under the new ceiling");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an empty store is not an error", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-feedback-empty-"));
	try {
		assert.deepEqual(await feedback.settleFeedback(dir), { applied: [], skipped: 0 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a withdrawn necessity claim gives back exactly the weight it granted", async () => {
	const dir = await store([lesson("exp_a")]);
	try {
		const tasks = [{ id: "case-a", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }];
		await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{
				taskId: "case-a",
				experienceId: "exp_a",
				verifiedOn: [],
				passes: 3,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
				improvementId: "harness-1",
			}],
		});
		await feedback.settleFeedback(dir);
		assert.equal(await weightOf(dir, "exp_a"), 0.55);

		await provenance.retractEvidenceForImprovement(dir, { improvementId: "harness-1", reason: "rolled back" });
		const revoked = await feedback.settleFeedback(dir);
		assert.equal(revoked.applied.length, 1);
		assert.equal(revoked.applied[0].delta, -0.05);
		assert.equal(await weightOf(dir, "exp_a"), 0.5, "the credit is returned, not doubled");
		assert.equal((await feedback.settleFeedback(dir)).applied.length, 0, "a withdrawal is applied once");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a withdrawal never punishes a gain the ledger never paid", async () => {
	const dir = await store([lesson("exp_a")]);
	try {
		const tasks = [{ id: "case-a", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }];
		await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{
				taskId: "case-a",
				experienceId: "exp_a",
				verifiedOn: [],
				passes: 3,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
				improvementId: "harness-1",
			}],
		});
		// Rolled back before any settle ran: the +0.05 was never applied.
		await provenance.retractEvidenceForImprovement(dir, { improvementId: "harness-1", reason: "rolled back first" });
		const moves = await feedback.planFeedback(dir);
		assert.equal(moves.filter((move) => move.delta < 0).length, 0);
		assert.equal(await weightOf(dir, "exp_a"), 0.5);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("two concurrent settles apply a move once, not twice", async () => {
	const dir = await store([lesson("exp_a")]);
	try {
		await provenance.recordExperienceProvenance(dir, {
			tasks: [{ id: "case-a", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }],
			claims: [
				{
					taskId: "case-a",
					experienceId: "exp_a",
					verifiedOn: [],
					passes: 3,
					runs: 3,
					necessary: true,
					baselinePasses: 0,
					improvementId: "harness-1",
				},
			],
		});
		const [first, second] = await Promise.all([feedback.settleFeedback(dir), feedback.settleFeedback(dir)]);
		assert.equal(first.applied.length + second.applied.length, 1, "exactly one settle applied the move");
		assert.equal(await weightOf(dir, "exp_a"), 0.55, "the lesson is credited once");
		const ledger = await readFile(join(dir, "feedback.jsonl"), "utf8");
		assert.equal(ledger.trim().split(/\r?\n/).length, 1, "the ledger carries one row");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});


test("a legacy record stored at maxWeight 1 gains headroom and records the feedback move", async () => {
	const dir = await store([{ ...lesson("exp_legacy_top", 1), maxWeight: 1 }]);
	try {
		await provenance.recordExperienceProvenance(dir, {
			tasks: [{ id: "case-a", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }],
			claims: [
				{
					taskId: "case-a",
					experienceId: "exp_legacy_top",
					verifiedOn: [],
					passes: 3,
					runs: 3,
					necessary: true,
					baselinePasses: 0,
					improvementId: "harness-9",
				},
			],
		});
		const first = await feedback.settleFeedback(dir);
		assert.equal(first.applied.length, 1, "a record at weight 1 must not be frozen at its ceiling");
		assert.equal(await weightOf(dir, "exp_legacy_top"), 1.05);
		const moves = await feedback.readFeedback(dir);
		assert.equal(moves.length, 1);
		assert.equal(moves[0].key, "necessary:case-a:harness-9");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
