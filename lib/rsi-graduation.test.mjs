import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const graduation = await jiti.import("./rsi-graduation.ts");

async function workspace(t) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-graduation-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("a lesson graduated twice keeps one record at the newer version", async (t) => {
	const dir = await workspace(t);
	await graduation.recordGraduations(dir, [
		{ experienceId: "exp_a", cwd: "/repo", skill: "demo", version: 3, improvementId: "harness-1" },
	]);
	await graduation.recordGraduations(dir, [
		{ experienceId: "exp_a", cwd: "/repo", skill: "demo", version: 4, improvementId: "harness-2" },
	]);
	const records = await graduation.readGraduations(dir);
	assert.equal(records.length, 1);
	assert.equal(records[0].version, 4);
	assert.equal(records[0].state, "live");
});

test("graduation is per project: another project still sees the lesson", async (t) => {
	const dir = await workspace(t);
	await graduation.recordGraduations(dir, [
		{ experienceId: "exp_a", cwd: "/repo-a", skill: "demo", version: 1, improvementId: "harness-1" },
	]);
	const records = await graduation.readGraduations(dir);
	assert.equal(graduation.liveGraduations(records, { cwd: "/repo-a" }).size, 1);
	assert.equal(graduation.liveGraduations(records, { cwd: "/repo-b" }).size, 0);
	assert.equal(graduation.liveGraduations(records, { cwd: "/repo-a", skill: "other" }).size, 0);
});

test("rolling back the carrying version revokes exactly that run's graduations", async (t) => {
	const dir = await workspace(t);
	await graduation.recordGraduations(dir, [
		{ experienceId: "exp_a", cwd: "/repo", skill: "demo", version: 3, improvementId: "harness-1" },
		{ experienceId: "exp_b", cwd: "/repo", skill: "demo", version: 5, improvementId: "harness-2" },
	]);
	const revoked = await graduation.revokeGraduationsForImprovement(dir, "harness-1", "rolled back");
	assert.equal(revoked, 1);
	const records = await graduation.readGraduations(dir);
	const live = graduation.liveGraduations(records, { cwd: "/repo" });
	assert.deepEqual([...live.keys()], ["exp_b"], "the newer version keeps its lesson");
	const record = records.find((entry) => entry.experienceId === "exp_a");
	assert.equal(record.state, "revoked");
	assert.equal(record.reason, "rolled back");
	assert.match(graduation.describeGraduations(records), /1 graduated lesson\(s\)/);
});

test("revoking is idempotent", async (t) => {
	const dir = await workspace(t);
	await graduation.recordGraduations(dir, [
		{ experienceId: "exp_a", cwd: "/repo", skill: "demo", version: 1, improvementId: "harness-1" },
	]);
	assert.equal(await graduation.revokeGraduationsForImprovement(dir, "harness-1", "rolled back"), 1);
	assert.equal(await graduation.revokeGraduationsForImprovement(dir, "harness-1", "rolled back"), 0);
});
