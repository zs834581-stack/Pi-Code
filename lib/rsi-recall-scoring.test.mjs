import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { tokenize, scoreExperience, selectExperiences } = await jiti.import("./pi-rsi/score.ts");
const { createExperience } = await jiti.import("./pi-rsi/store.ts");

/**
 * Regression cover for the recall fixes that G-A introduced:
 *
 *  1. Chinese prompts used to produce ONE token for the whole sentence, so a
 *     Chinese lesson could only be recalled by an identical sentence — 44% of
 *     a real store was effectively unreachable.
 *  2. A weak, coincidental character overlap used to be enough to inject a
 *     lesson, which crowded out the rotation fallback.
 *  3. The rotation fallback must stay opt-in: `rsi_recall` is an exact search.
 */

function lesson(overrides) {
	const base = createExperience(
		{
			kind: "procedure",
			tags: ["testing"],
			trigger: "Playwright test times out on a slow CI runner.",
			action: "Raise the navigation timeout before blaming the selector.",
			evidence: "run 1",
			bounds: "",
		},
		new Date("2026-11-01T00:00:00.000Z"),
	);
	return { ...base, weight: 1, ...overrides };
}

test("tokenize splits a CJK run into overlapping bigrams", () => {
	assert.deepEqual(tokenize("部署前备份"), ["部署", "署前", "前备", "备份"]);
	// Latin tokens keep their old behaviour, including the two-character floor.
	assert.deepEqual(tokenize("fix the auth token"), ["fix", "auth", "token"]);
	// A mixed token keeps both halves.
	assert.deepEqual(tokenize("subagent探索失败"), ["subagent", "探索", "索失", "失败"]);
});

test("a Chinese prompt recalls a Chinese lesson by partial overlap", () => {
	const target = lesson({
		id: "exp_zh",
		trigger: "部署到生产环境前必须先备份数据库",
		action: "登录跳板机后先做一次全量备份，再执行迁移脚本",
		tags: ["deployment"],
	});
	const other = lesson({ id: "exp_other", trigger: "Playwright test times out.", action: "Raise the timeout." });
	const picked = selectExperiences([other, target], { query: "部署前先备份数据库再迁移", limit: 3 });
	assert.equal(picked.length, 1);
	assert.equal(picked[0].id, "exp_zh");
});

test("one coincidental action bigram is not enough to inject", () => {
	const weak = lesson({
		id: "exp_weak",
		trigger: "Unrelated lesson about caching.",
		action: "清理执行计划缓存后重试一次。",
		tags: ["cache"],
	});
	// "执行" appears in the action only: score ~0.6, below the 1.0 floor.
	assert.ok(scoreExperience(weak, tokenize("请继续执行任务"), []) < 1);
	assert.deepEqual(selectExperiences([weak], { query: "请继续执行任务", limit: 5 }), []);
});

test("the rotation fallback is opt-in and prefers the least-exposed lessons", () => {
	const fresh = lesson({ id: "exp_fresh", stats: { injected: 0, adopted: 0, succeeded: 0, failed: 0 } });
	const used = lesson({ id: "exp_used", stats: { injected: 9, adopted: 0, succeeded: 0, failed: 0 } });
	const list = [used, fresh];
	// An explicit search stays exact.
	assert.deepEqual(selectExperiences(list, { query: "请继续执行任务", limit: 5 }), []);
	// Automatic recall rotates instead of returning nothing.
	const picked = selectExperiences(list, { query: "请继续执行任务", limit: 5, fallback: true });
	assert.deepEqual(picked.map((entry) => entry.id), ["exp_fresh", "exp_used"]);
});

test("the fallback prefers its own project and only spills over when short", () => {
	const list = Array.from({ length: 8 }, (_, index) =>
		lesson({
			id: `exp_${index}`,
			originCwd: index % 2 === 0 ? "D:/repo-a" : "D:/repo-b",
			stats: { injected: index, adopted: 0, succeeded: 0, failed: 0 },
		}),
	);
	const picked = selectExperiences(list, { query: "请继续执行任务", limit: 5, fallback: true, cwd: "D:/repo-a" });
	assert.equal(picked.length, 3);
	assert.ok(picked.every((entry) => entry.originCwd === "D:/repo-a"), "own project first");

	// One local lesson cannot fill the rotation: the remainder comes from the
	// wider store instead of repeating that single row.
	const thin = [list[0], ...list.filter((entry) => entry.originCwd === "D:/repo-b")];
	const spilled = selectExperiences(thin, { query: "请继续执行任务", limit: 5, fallback: true, cwd: "D:/repo-a" });
	assert.equal(spilled.length, 3);
	assert.equal(spilled[0].id, "exp_0");
	assert.ok(
		spilled.slice(1).every((entry) => entry.originCwd === "D:/repo-b"),
		"cross-project rows only fill the remainder",
	);
});

/**
 * A project that owns no lessons used to recall nothing at all, forever: exact
 * search is scoped to `originCwd === cwd`, and a fresh project's cwd appears in
 * no row. Measured against a real 418-row store, 0 of 12 prompts matched while
 * the store held the right lesson for most of them. A cross-project match that
 * clears a real-overlap floor is now tried before the prompt-blind rotation.
 */
test("a new project can recall a relevant lesson from the wider store", () => {
	const remote = lesson({
		id: "exp_remote",
		originCwd: "D:/other-repo",
		trigger: "Playwright test times out on a slow CI runner.",
		action: "Raise the navigation timeout before blaming the selector.",
		tags: ["testing", "playwright"],
	});
	const unrelated = lesson({
		id: "exp_unrelated",
		originCwd: "D:/third-repo",
		trigger: "Deploy needs a database backup first.",
		action: "Take a snapshot.",
		tags: ["deployment"],
	});
	const picked = selectExperiences([remote, unrelated], {
		query: "playwright test times out on ci",
		cwd: "D:/brand-new-repo",
		limit: 5,
		fallback: true,
	});
	assert.deepEqual(picked.map((entry) => entry.id), ["exp_remote"]);
});

test("a weak cross-project overlap still rotates instead of injecting", () => {
	const weak = lesson({
		id: "exp_weak",
		originCwd: "D:/other-repo",
		trigger: "Unrelated lesson about caching.",
		action: "清理执行计划缓存后重试一次。",
		tags: ["cache"],
	});
	assert.ok(scoreExperience(weak, tokenize("请继续执行任务"), []) < 8);
	const picked = selectExperiences([weak], {
		query: "请继续执行任务",
		cwd: "D:/brand-new-repo",
		limit: 5,
		fallback: true,
	});
	assert.deepEqual(picked.map((entry) => entry.id), ["exp_weak"], "the rotation still offers it");
	assert.equal(scoreExperience(picked[0], tokenize("请继续执行任务"), []), scoreExperience(weak, tokenize("请继续执行任务"), []));
});

test("an explicit search never leaves the project", () => {
	const remote = lesson({ id: "exp_remote", originCwd: "D:/other-repo" });
	assert.deepEqual(selectExperiences([remote], { query: "playwright test times out", cwd: "D:/mine", limit: 5 }), []);
});
