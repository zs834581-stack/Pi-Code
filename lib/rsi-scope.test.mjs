import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const scope = await jiti.import("./rsi-scope.ts");
const gen = await jiti.import("./rsi-skill-gen.ts");
const { createExperience, experienceFilePath, loadExperiences } = await jiti.import("./pi-rsi/store.ts");

function lesson(id, originCwd) {
	return {
		...createExperience(
			{ kind: "procedure", tags: ["build"], trigger: "Build fails after a cache reuse.", action: "Clear the cache.", evidence: "run 1", bounds: "" },
			new Date("2026-11-01T00:00:00.000Z"),
		),
		id,
		weight: 1,
		// Selection only offers lessons the store has evidence for; these tests are
		// about scope, so the lesson is seeded as one that survived a use.
		stats: { injected: 3, adopted: 1, succeeded: 1, failed: 0 },
		...(originCwd === undefined ? {} : { originCwd }),
	};
}

async function store(list) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-scope-"));
	await writeFile(experienceFilePath(dir), `${list.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
	return dir;
}

function flip(experienceId, taskId, extra = {}) {
	return { taskId, kind: "experience", necessary: true, experienceId, ...extra };
}

test("one flip keeps a lesson local; two independent flips let it travel", () => {
	const experiences = [lesson("exp_a", "D:/repo-a"), lesson("exp_b", "D:/elsewhere")];
	const provenance = new Map([
		["case-1", flip("exp_a", "case-1")],
		["case-2", flip("exp_a", "case-2")],
		["case-3", flip("exp_b", "case-3")],
	]);
	const candidates = scope.promotionCandidates(provenance, experiences, { cwd: "D:/repo-a" });
	assert.deepEqual(candidates, ["exp_a"], "two cases, one lesson, in this project");

	// Same lesson, one case: not enough independent evidence.
	const thin = new Map([["case-1", flip("exp_a", "case-1")]]);
	assert.deepEqual(scope.promotionCandidates(thin, experiences, { cwd: "D:/repo-a" }), []);

	// The same two cases, but the claim was withdrawn with the version it backed.
	const withdrawn = new Map([
		["case-1", flip("exp_a", "case-1", { retractedAt: "2026-11-02T00:00:00.000Z" })],
		["case-2", flip("exp_a", "case-2", { retractedAt: "2026-11-02T00:00:00.000Z" })],
	]);
	assert.deepEqual(scope.promotionCandidates(withdrawn, experiences, { cwd: "D:/repo-a" }), []);
});

test("promoting clears the origin so another project can select the lesson", async () => {
	const dir = await store([lesson("exp_a", "D:/repo-a")]);
	try {
		const provenance = new Map([
			["case-1", flip("exp_a", "case-1")],
			["case-2", flip("exp_a", "case-2")],
		]);
		// Write the provenance the store would hold after two measured rounds.
		const { recordExperienceProvenance } = await jiti.import("./rsi-eval-provenance.ts");
		await recordExperienceProvenance(dir, {
			tasks: [
				{ id: "case-1", prompt: "p1", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } },
				{ id: "case-2", prompt: "p2", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{5}$" } },
			],
			claims: [
				{ taskId: "case-1", experienceId: "exp_a", verifiedOn: [], passes: 3, runs: 3, necessary: true, baselinePasses: 0, improvementId: "harness-1" },
				{ taskId: "case-2", experienceId: "exp_a", verifiedOn: [], passes: 3, runs: 3, necessary: true, baselinePasses: 0, improvementId: "harness-2" },
			],
		});
		assert.equal(provenance.size, 2, "sanity: the map shape this test relies on");

		const other = await gen.selectExperiences({ dir, cwd: "D:/repo-b" });
		assert.equal(other.length, 0, "a repo-A lesson is invisible in repo-B");

		const outcome = await scope.promoteFromEvidence(dir, { cwd: "D:/repo-a" });
		assert.deepEqual(outcome.promoted, ["exp_a"]);
		const stored = await loadExperiences(experienceFilePath(dir));
		assert.equal(stored[0].originCwd, undefined, "the origin is cleared, so the lesson is global");

		const nowVisible = await gen.selectExperiences({ dir, cwd: "D:/repo-b" });
		assert.deepEqual(nowVisible.map((entry) => entry.id), ["exp_a"]);
		assert.deepEqual((await scope.readScope(dir)).map((record) => record.action), ["global"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a lesson blocked in one project is still selectable in another", async () => {
	const dir = await store([lesson("exp_a")]);
	try {
		const blocked = await scope.blockInProject(dir, {
			cwd: "D:/repo-a",
			experienceIds: ["exp_a", "exp_a"],
			reason: "two failing sessions penalised it",
		});
		assert.deepEqual(blocked, ["exp_a"], "deduplicated");
		assert.deepEqual(await scope.blockInProject(dir, { cwd: "D:/repo-a", experienceIds: ["exp_a"], reason: "again" }), []);

		assert.deepEqual((await gen.selectExperiences({ dir, cwd: "D:/repo-a" })).map((entry) => entry.id), []);
		assert.deepEqual((await gen.selectExperiences({ dir, cwd: "D:/repo-b" })).map((entry) => entry.id), ["exp_a"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("scope lookup normalises dot segments and case exactly like projectKey", () => {
	const records = [{ at: "2026-11-20T10:00:00.000Z", experienceId: "exp_x", cwd: "D:/repo-a/sub/..", action: "blocked", reason: "r" }];
	assert.equal(scope.blockedInProject(records, "D:/repo-a").has("exp_x"), true);
	assert.equal(scope.scopeForProject(records, { cwd: "D:/repo-a" }).get("exp_x"), "blocked");
});
