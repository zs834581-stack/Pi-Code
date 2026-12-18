import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const cases = await jiti.import("./rsi-experience-case.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");
const { createExperience } = await jiti.import("./pi-rsi/store.ts");

const NOW = new Date("2026-05-01T00:00:00.000Z");

function lesson(trigger, id = undefined) {
	const experience = createExperience(
		{
			kind: "procedure",
			tags: ["build"],
			trigger,
			action: "clear the cache before rebuilding",
			evidence: "",
			bounds: "",
		},
		NOW,
	);
	return id === undefined ? experience : { ...experience, id };
}

test("tokens cover latin words and CJK bigrams", () => {
	const tokens = cases.scenarioTokens("Windows 构建缓存失效后 rebuild 失败");
	assert.ok(tokens.has("windows"));
	assert.ok(tokens.has("rebuild"));
	assert.ok(tokens.has("构建"));
	assert.ok(tokens.has("缓存"));
});

test("a session is a candidate only when its opening question really overlaps", () => {
	const experience = lesson("windows build fails after a cache reuse, clear the cache first");
	const sessions = [
		{ id: "s1", cwd: "D:/repo", firstMessage: "windows build fails after a cache reuse" },
		{ id: "s2", cwd: "D:/repo", firstMessage: "unrelated question about fonts" },
		{ id: "s3", cwd: "D:/other", firstMessage: "windows build fails after a cache reuse" },
	];
	const hit = cases.pickSession(experience, sessions, { cwd: "D:\\repo" });
	assert.equal(hit.session.id, "s1", "same workspace, best overlap");
	assert.equal(cases.pickSession(experience, [sessions[1]], { cwd: "D:/repo" }), undefined);
});

test("a dry run reports candidates without writing a binding", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		const experience = lesson("windows build fails after a cache reuse, clear the cache first");
		const result = await cases.deriveExperienceCases({
			dir,
			cwd: "D:/repo",
			experiences: [experience],
			sessions: [{ id: "s1", cwd: "D:/repo", firstMessage: "windows build fails after a cache reuse" }],
			dryRun: true,
			now: NOW,
		});
		assert.equal(result.created.length, 1);
		assert.match(result.created[0].taskId, /^exp-/);
		assert.equal(existsSync(join(dir, "contracts", "experience-cases.jsonl")), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a lesson with no matching session is skipped, never faked", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		const result = await cases.deriveExperienceCases({
			dir,
			cwd: "D:/repo",
			experiences: [lesson("windows build fails after a cache reuse")],
			sessions: [{ id: "s9", cwd: "D:/repo", firstMessage: "how do I change the font" }],
		});
		assert.equal(result.created.length, 0);
		assert.match(result.skipped[0].reason, /no completed-looking session/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

async function bind(dir, taskId, experienceId) {
	await mkdir(join(dir, "contracts"), { recursive: true });
	await writeFile(
		join(dir, "contracts", "experience-cases.jsonl"),
		`${JSON.stringify({ taskId, experienceId, sourceSessionId: "s1", prompt: "Do step 0 and print the token", derivedAt: NOW.toISOString() })}\n`,
		"utf8",
	);
}

const TASKS = [
	{ id: "case-a", prompt: "do a", check: { type: "assert", contains: ["PASS_MARKER_12345"] }, split: "train" },
	{ id: "case-b", prompt: "do b", check: { type: "assert", contains: ["PASS_MARKER_12345"] }, split: "train" },
];

test("a bound case earns experience provenance only with an independent witness", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(dir, "case-a", "exp_build_cache");
		const settled = await cases.settleExperienceCases({
			dir,
			tasks: TASKS,
			passes: { "case-a": 3, "case-b": 3 },
			baseline: { "case-a": 3, "case-b": 3 },
			cited: new Set(),
			runs: 3,
		});
		assert.deepEqual(settled.recorded, ["case-a"]);
		const records = await provenance.readProvenance(dir);
		assert.equal(records.get("case-a").kind, "experience");
		assert.equal(records.get("case-a").experienceId, "exp_build_cache");
		assert.deepEqual(records.get("case-a").verifiedOn, ["case-b"]);

		const promoted = await provenance.promoteMeasuredFailures(dir, TASKS, { max: 4 });
		assert.deepEqual(promoted.promoted, ["case-a"], "an experience claim becomes a gate regression guard");
		assert.equal(promoted.tasks.find((task) => task.id === "case-a").split, "gate");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("necessity uses the same stable-flip bar and accepts a substantive rubric", async () => {
	const rubric = "The answer must explain that the cache has to be cleared before rebuilding and name the build marker.";
	const tasks = [
		{ id: "case-a", prompt: "do a", check: { type: "model_rubric", rubric }, split: "train" },
		{ id: "case-b", prompt: "do b", check: { type: "assert", contains: ["PASS_MARKER_12345"] }, split: "train" },
	];
	const stable = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	const flaky = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(stable, "case-a", "exp_rubric");
		const settled = await cases.settleExperienceCases({
			dir: stable,
			tasks,
			passes: { "case-a": 2, "case-b": 0 },
			baseline: { "case-a": 0, "case-b": 3 },
			cited: new Set(["exp_rubric"]),
			runs: 3,
		});
		assert.deepEqual(settled.recorded, ["case-a"]);
		const record = (await provenance.readProvenance(stable)).get("case-a");
		assert.equal(record?.necessary, true);
		assert.equal(record?.experienceId, "exp_rubric");
		const promoted = await provenance.promoteMeasuredFailures(stable, tasks, { max: 4 });
		assert.deepEqual(promoted.promoted, [], "a rubric can carry causal evidence but never become a gate guard");

		await bind(flaky, "case-a", "exp_rubric");
		const noisy = await cases.settleExperienceCases({
			dir: flaky,
			tasks,
			passes: { "case-a": 1, "case-b": 0 },
			baseline: { "case-a": 0, "case-b": 3 },
			cited: new Set(["exp_rubric"]),
			runs: 3,
		});
		assert.deepEqual(noisy.recorded, [], "a 1/3 cited flip is noise, not necessity");
		assert.equal((await provenance.readProvenance(flaky)).size, 0);
	} finally {
		await rm(stable, { recursive: true, force: true });
		await rm(flaky, { recursive: true, force: true });
	}
});

test("a necessary claim records whether its citation was explicit or fallback", async () => {
	const rubric = "The answer must explain that the cache has to be cleared before rebuilding and name the build marker.";
	const tasks = [
		{ id: "case-a", prompt: "do a", check: { type: "model_rubric", rubric }, split: "train" },
		{ id: "case-b", prompt: "do b", check: { type: "assert", contains: ["PASS_MARKER_12345"] }, split: "train" },
	];
	const explicitDir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	const fallbackDir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(explicitDir, "case-a", "exp_rubric");
		await cases.settleExperienceCases({
			dir: explicitDir,
			tasks,
			passes: { "case-a": 2, "case-b": 0 },
			baseline: { "case-a": 0, "case-b": 3 },
			cited: new Set(["exp_rubric"]),
			explicitCited: new Set(["exp_rubric"]),
			runs: 3,
		});
		const explicit = (await provenance.readProvenance(explicitDir)).get("case-a");
		assert.equal(explicit?.necessary, true);
		assert.equal(explicit?.necessarySource, "explicit");

		await bind(fallbackDir, "case-a", "exp_rubric");
		await cases.settleExperienceCases({
			dir: fallbackDir,
			tasks,
			passes: { "case-a": 2, "case-b": 0 },
			baseline: { "case-a": 0, "case-b": 3 },
			cited: new Set(["exp_rubric"]),
			explicitCited: new Set(),
			runs: 3,
		});
		const fallback = (await provenance.readProvenance(fallbackDir)).get("case-a");
		assert.equal(fallback?.necessary, true);
		assert.equal(fallback?.necessarySource, "fallback");
	} finally {
		await rm(explicitDir, { recursive: true, force: true });
		await rm(fallbackDir, { recursive: true, force: true });
	}
});

test("a case that only its own session confirms is not verified", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(dir, "case-a", "exp_self");
		const settled = await cases.settleExperienceCases({
			dir,
			tasks: TASKS,
			passes: { "case-a": 3, "case-b": 0 },
			baseline: { "case-a": 3, "case-b": 3 },
			cited: new Set(),
			runs: 3,
		});
		assert.deepEqual(settled.recorded, []);
		assert.match(settled.rejected[0].reason, /derived from/);
		assert.equal((await provenance.readProvenance(dir)).size, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a binding whose case is absent from the round does nothing", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(dir, "case-missing", "exp_gone");
		const settled = await cases.settleExperienceCases({
			dir,
			tasks: TASKS,
			passes: { "case-a": 3, "case-b": 3 },
			baseline: {},
			cited: new Set(),
			runs: 3,
		});
		assert.deepEqual(settled.recorded, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a half-written registry line is ignored rather than fatal", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await mkdir(join(dir, "contracts"), { recursive: true });
		await writeFile(join(dir, "contracts", "experience-cases.jsonl"), '{"taskId":"case-a"\n', "utf8");
		assert.deepEqual(await cases.readExperienceBindings(dir), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a legacy binding whose prompt is only a greeting is ignored on read", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await mkdir(join(dir, "contracts"), { recursive: true });
		await writeFile(
			join(dir, "contracts", "experience-cases.jsonl"),
			`${JSON.stringify({ taskId: "exp-exp_old", experienceId: "exp_old", sourceSessionId: "s0", prompt: "hello", derivedAt: NOW.toISOString(), via: "adoption" })}\n`
			+ `${JSON.stringify({ taskId: "exp-exp_real", experienceId: "exp_real", sourceSessionId: "s1", prompt: "Fix the build cache mismatch", derivedAt: NOW.toISOString(), via: "memory" })}\n`,
			"utf8",
		);
		const bindings = await cases.readExperienceBindings(dir);
		assert.deepEqual(bindings.map((binding) => binding.experienceId), ["exp_real"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("settleExperienceCases does not offer necessity for a check that cannot carry it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(dir, "case-a", "exp_weak");
		const weak = [
			{ id: "case-a", prompt: "inspect", check: { type: "assert", contains: ["package.json"] }, split: "train" },
			{ id: "case-b", prompt: "do b", check: { type: "assert", contains: ["PASS_MARKER_12345"] }, split: "train" },
		];
		const settled = await cases.settleExperienceCases({
			dir,
			tasks: weak,
			passes: { "case-a": 3, "case-b": 0 },
			baseline: { "case-a": 0, "case-b": 3 },
			cited: new Set(["exp_weak"]),
			runs: 3,
		});
		assert.deepEqual(settled.recorded, []);
		assert.ok(
			settled.rejected.every((entry) => !/check cannot fail/.test(entry.reason)),
			"the necessary claim must not even be offered for a weak check",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a rebind attempt for the same lesson is reported, not duplicated", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(dir, "case-a", "exp_build_cache");
		const experience = { ...lesson("windows build fails after a cache reuse"), id: "exp_build_cache" };
		const result = await cases.deriveExperienceCases({
			dir,
			cwd: "D:/repo",
			experiences: [experience],
			sessions: [{ id: "s2", cwd: "D:/repo", firstMessage: "windows build fails after a cache reuse" }],
		});
		assert.equal(result.created.length, 0);
		assert.match(result.skipped[0].reason, /already bound/);
		const lines = (await readFile(join(dir, "contracts", "experience-cases.jsonl"), "utf8")).trim().split("\n");
		assert.equal(lines.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a check that every answer satisfies is not a guard", () => {
	assert.equal(cases.checkIsSpecific({ type: "assert", contains: ["package.json"] }), false);
	assert.equal(cases.checkIsSpecific({ type: "assert", contains: ["ok"] }), false);
	assert.equal(
		cases.checkIsSpecific({ type: "assert", contains: ["npm run typecheck passes"] }),
		true,
	);
	assert.equal(cases.checkIsSpecific({ type: "assert", contains: ["ERR_MODULE_NOT_FOUND", "esm"] }), true);
	assert.equal(cases.checkIsSpecific({ type: "model_rubric", rubric: "x".repeat(200) }), false);
	assert.equal(cases.checkIsSpecific({ type: "reference", answer: "a".repeat(100) }), true);
});

test("a weak derived check is kept as train but never promoted to gate", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		await bind(dir, "case-a", "exp_weak");
		const weak = [
			{ id: "case-a", prompt: "inspect", check: { type: "assert", contains: ["package.json"] }, split: "train" },
			{ id: "case-b", prompt: "do b", check: { type: "assert", contains: ["PASS_MARKER_12345"] }, split: "train" },
		];
		const settled = await cases.settleExperienceCases({
			dir,
			tasks: weak,
			passes: { "case-a": 3, "case-b": 3 },
			baseline: { "case-a": 3, "case-b": 3 },
			cited: new Set(),
			runs: 3,
		});
		assert.deepEqual(settled.recorded, ["case-a"], "the case is still measured and recorded");
		const promoted = await provenance.promoteMeasuredFailures(dir, weak, { max: 4 });
		assert.deepEqual(promoted.promoted, [], "but it cannot become a guard it would never trip");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the recorded origin wins over word matching, and the workspace guard still applies", () => {
	const experience = lesson("a stored lesson whose wording shares nothing with the session", "exp_fixed");
	const sessions = [
		{ id: "s-exact", cwd: "D:/repo", firstMessage: "完全不同的开场问题" },
		{ id: "s-wordy", cwd: "D:/repo", firstMessage: "a stored lesson whose wording shares nothing with the session" },
	];
	const sources = new Map([
		["exp_fixed", { at: "2026-11-01T00:00:00.000Z", experienceId: "exp_fixed", sessionId: "s-exact", cwd: "D:/repo", outcome: "completed" }],
	]);
	const exact = cases.exactSession(experience, sessions, sources, { cwd: "D:/repo" });
	assert.equal(exact.session.id, "s-exact", "the session the lesson was stored in, not the one that reads alike");
	assert.equal(cases.exactSession(experience, sessions, sources, { cwd: "D:/elsewhere" }), undefined, "a case is replayed in this cwd");
	assert.equal(cases.exactSession(experience, sessions, sources, { cwd: "D:/repo", used: new Set(["s-exact"]) }), undefined);
	// Without a binding it still falls back to the heuristic.
	assert.equal(cases.exactSession(experience, sessions, new Map()), undefined);
});

test("an adopted lesson links to the session that used it, without a memory entry", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		const experience = lesson("a lesson whose wording shares nothing with the session", "exp_used");
		const result = await cases.deriveExperienceCases({
			dir,
			cwd: "D:/repo",
			experiences: [experience],
			sessions: [{ id: "s-used", cwd: "D:/repo", firstMessage: "完全不同的开场问题" }],
			sources: new Map(),
			recall: [
				{
					at: "2026-05-01T00:00:00.000Z",
					sessionId: "s-used",
					ids: ["exp_used"],
					outcome: "completed",
					penalized: [],
					adopted: ["exp_used"],
				},
			],
			dryRun: true,
			now: NOW,
		});
		assert.equal(result.created.length, 1);
		assert.equal(result.created[0].sessionId, "s-used");
		assert.equal(result.created[0].via, "adoption", "the adoption is observed, not guessed");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a greeting-only adoption never becomes an eval case", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		const experience = lesson("a stored lesson whose wording shares nothing with the session", "exp_greet");
		const result = await cases.deriveExperienceCases({
			dir,
			cwd: "D:/repo",
			experiences: [experience],
			sessions: [{ id: "s-hello", cwd: "D:/repo", firstMessage: "hello" }],
			sources: new Map(),
			recall: [
				{
					at: "2026-05-01T00:00:00.000Z",
					sessionId: "s-hello",
					ids: ["exp_greet"],
					outcome: "completed",
					penalized: [],
					adopted: ["exp_greet"],
				},
			],
			dryRun: true,
			now: NOW,
		});
		assert.equal(result.created.length, 0, "a greeting is not a task worth scoring");
		assert.equal(
			cases.adoptionSession(experience, [{ id: "s-hello", cwd: "D:/repo", firstMessage: "hello" }], new Map([["exp_greet", "s-hello"]]), { cwd: "D:/repo" }),
			undefined,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a discredited lesson spawns no case, and adoption never crosses workspaces", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-case-"));
	try {
		const dead = { ...lesson("windows build fails after a cache reuse", "exp_dead"), weight: 0 };
		const result = await cases.deriveExperienceCases({
			dir,
			cwd: "D:/repo",
			experiences: [dead],
			sessions: [{ id: "s1", cwd: "D:/repo", firstMessage: "windows build fails after a cache reuse" }],
			dryRun: true,
			now: NOW,
		});
		assert.equal(result.created.length, 0, "weight 0 was reached by evidence; do not re-litigate it");

		const adopted = new Map([["exp_x", "s-other"]]);
		const hit = cases.adoptionSession(lesson("trigger text", "exp_x"), [{ id: "s-other", cwd: "D:/other" }], adopted, {
			cwd: "D:/repo",
		});
		assert.equal(hit, undefined, "a case is replayed in this project's cwd");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
