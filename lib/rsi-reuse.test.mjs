import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const reuse = await jiti.import("./rsi-reuse.ts");

test("a skill under .pi/skills is detected wherever the path appears", () => {
	const entries = [
		{ type: "message", content: [{ type: "toolCall", arguments: { path: "C:\\repo\\.pi\\skills\\pi-web\\SKILL.md" } }] },
		{ type: "message", content: [{ type: "toolCall", arguments: { path: "/repo/.pi/skills/other/SKILL.md" } }] },
		{ type: "message", content: [{ type: "toolCall", arguments: { path: "/repo/lib/index.ts" } }] },
	];
	assert.deepEqual(reuse.detectSkillUse(entries), ["other", "pi-web"]);
});

test("a global-scope skill under ~/.pi/agent/skills is detected", () => {
	const entries = [
		{ path: "C:\\Users\\me\\.pi\\agent\\skills\\project-practices\\SKILL.md" },
		{ path: "/home/me/.pi/agent/skills/global-skill/SKILL.md" },
	];
	assert.deepEqual(reuse.detectSkillUse(entries), ["global-skill", "project-practices"]);
});

test("a folder whose name merely ends in skills is not a skill root", () => {
	const entries = [{ path: "/repo/myskills/not-a-skill/SKILL.md" }];
	assert.deepEqual(reuse.detectSkillUse(entries), []);
});

test("repeated reads in one transcript are one reuse event", () => {
	const entry = { path: "/repo/.pi/skills/pi-web/SKILL.md" };
	assert.deepEqual(reuse.detectSkillUse([entry, entry, entry]), ["pi-web"]);
});

test("the reuse log counts sessions, not mentions", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-reuse-"));
	try {
		await reuse.appendReuse(dir, [
			{ at: "2026-03-01T00:00:00.000Z", sessionId: "s1", skill: "pi-web", signal: "read" },
			{ at: "2026-03-02T00:00:00.000Z", sessionId: "s2", skill: "pi-web", signal: "read" },
		]);
		const uses = await reuse.readReuse(dir);
		assert.equal(uses.length, 2);
		assert.deepEqual(reuse.summarizeReuse(uses)["pi-web"], { sessions: 2, uses: 2 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the advisory experience reuse log round-trips and keeps its signal", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-reuse-"));
	try {
		await reuse.appendExperienceReuse(dir, [
			{ at: "2026-03-01T00:00:00.000Z", sessionId: "s1", experienceId: "exp_a", signal: "transcript" },
			{ at: "2026-03-02T00:00:00.000Z", experienceId: "exp_b", signal: "transcript" },
		]);
		const uses = await reuse.readExperienceReuse(dir);
		assert.deepEqual(uses, [
			{ at: "2026-03-01T00:00:00.000Z", sessionId: "s1", experienceId: "exp_a", signal: "transcript" },
			{ at: "2026-03-02T00:00:00.000Z", experienceId: "exp_b", signal: "transcript" },
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
