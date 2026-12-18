import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const regression = await jiti.import("./rsi-prompt-regression.ts");
const watch = await jiti.import("./rsi-session-watch.ts");
const { hashText } = await jiti.import("./pi-rsi/improve/skill-block.ts");

const APPLIED_AT = "2026-12-05T12:00:00.000Z";
const PROMPT = "# 前置动作（强制）\n1. 第一条工具调用必须读取 SKILL.md。\n";

function row({ id, at, calls, errors, outcome = "completed", compliance = false, model = "A/a", promptHash, sessionId }) {
	return {
		at,
		sessionId: sessionId ?? id,
		cwd: "D:/repo",
		model,
		...(promptHash === undefined ? {} : { promptHash }),
		turns: calls,
		toolCalls: calls,
		toolErrors: errors,
		outcome,
		compliance,
		source: "live",
	};
}

/**
 * A store with one live prompt promotion and two cohorts.
 *
 * `post` receives the injected fingerprint, `baseline` receives none — that is
 * exactly what the real store looked like: every session before the promotion
 * ran without a `rsi-harness` section.
 */
async function store({ baseline, post, appliedModel = "A/a", prompt = PROMPT }) {
	const root = await mkdtemp(join(tmpdir(), "rsi-prompt-reg-"));
	const dir = join(root, "rsi");
	const cwd = join(root, "project");
	const promptPath = join(dir, "recall-prompt.md");
	await mkdir(join(dir, "improvements", "harness-1", "backup"), { recursive: true });
	await mkdir(cwd, { recursive: true });
	await writeFile(promptPath, prompt, "utf8");
	await writeFile(join(dir, "improvements", "harness-1", "backup", "recall-prompt.backup"), "# previous\n", "utf8");
	await writeFile(
		join(dir, "improvements", "harness-1", "applied.json"),
		`${JSON.stringify({
			id: "harness-1",
			at: APPLIED_AT,
			cwd,
			model: appliedModel,
			components: [{ id: "recall-prompt", path: promptPath, hash: hashText(prompt) }],
		}, null, 2)}\n`,
		"utf8",
	);
	const injected = watch.promptFingerprint(prompt.trim().slice(0, 4000));
	const rows = [
		...baseline.map((entry, index) =>
			row({ id: `base-${index}`, at: `2026-12-0${index + 1}T10:00:00.000Z`, ...entry }),
		),
		...post.map((entry, index) =>
			row({ id: `post-${index}`, at: `2026-12-05T13:0${index % 10}:00.000Z`, promptHash: injected, ...entry }),
		),
	];
	await writeFile(
		join(dir, "session-observations.jsonl"),
		rows.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
		"utf8",
	);
	return { root, dir, cwd, promptPath, injected };
}

const baseline = [
	{ calls: 40, errors: 1, outcome: "completed" },
	{ calls: 40, errors: 2, outcome: "error" },
	{ calls: 40, errors: 1, outcome: "completed" },
];

test("fisherGreater is a one-sided exact test, not a symmetric difference", () => {
	// 5/10 vs 0/10 in the post arm: the one-sided p is C(15,5)/C(20,10) ≈ 0.0163
	// (the familiar 0.0325 is the two-sided figure, which is not what this asks).
	const p = regression.fisherGreater(5, 5, 0, 10);
	assert.ok(p > 0.015 && p < 0.017, `expected ~0.0163, got ${p}`);
	// The same table reversed (post arm better) must not be significant.
	assert.equal(regression.fisherGreater(0, 10, 5, 5), 1);
	// One call on each side is p=0.5: not evidence either way.
	const tiny = regression.fisherGreater(1, 0, 0, 1);
	assert.ok(tiny > 0.4 && tiny < 0.6, `expected ~0.5, got ${tiny}`);
});

test("a promotion with too few live sessions reports insufficient, never 'healthy'", async () => {
	const s = await store({ baseline, post: [{ calls: 40, errors: 20 }, { calls: 40, errors: 20 }] });
	try {
		const verdict = await regression.detectPromptRegression(s.dir);
		assert.equal(verdict.action, "insufficient");
		assert.match(verdict.reason, /only 2\/4 session/);
		assert.equal(verdict.post.sessions, 2);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a live prompt that did no harm is left alone", async () => {
	const s = await store({
		baseline,
		post: Array.from({ length: 8 }, () => ({ calls: 40, errors: 1, compliance: true })),
	});
	try {
		const verdict = await regression.detectPromptRegression(s.dir);
		assert.equal(verdict.action, "none");
		assert.equal(verdict.post.sessions, 8);
		assert.equal(verdict.post.complianceRate, 1);
		assert.equal(verdict.baseline.complianceRate, 0);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a decisive rise in call failures rolls the prompt back, and refuses the bytes afterwards", async () => {
	const s = await store({
		baseline,
		post: Array.from({ length: 8 }, (_, index) => ({
			calls: 40,
			errors: 10,
			outcome: index < 3 ? "error" : "completed",
		})),
	});
	try {
		const verdict = await regression.detectPromptRegression(s.dir);
		assert.equal(verdict.action, "rollback");
		assert.ok(verdict.pValue !== undefined && verdict.pValue < regression.ALPHA);

		const outcome = await regression.settlePromptRegression({ dir: s.dir, cwd: s.cwd });
		assert.equal(outcome.rolledBack, true, outcome.reason);

		// Bytes restored, record marked, rejection remembered.
		assert.equal(await readFile(s.promptPath, "utf8"), "# previous\n");
		const applied = JSON.parse(await readFile(join(s.dir, "improvements", "harness-1", "applied.json"), "utf8"));
		assert.equal(applied.rolledBack, true);
		const reverts = (await readFile(join(s.dir, "reverts.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(reverts.length, 1);
		assert.equal(reverts[0].skill, "recall-prompt", "the component id is the revert key for a non-skill component");
		assert.equal(reverts[0].hash, hashText(PROMPT));
		const ledger = (await readFile(join(s.dir, "ledger.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		const note = ledger.at(-1);
		assert.deepEqual(note.components, ["recall-prompt"]);
		assert.equal(note.accepted, false);
		assert.match(note.reason, /real-session regression: tool-error rate/);

		// Once rolled back, the same run is no longer a live promotion.
		const again = await regression.detectPromptRegression(s.dir);
		assert.equal(again.action, "insufficient");
		assert.match(again.reason, /no prompt promotion is live/);
		assert.equal((await regression.settlePromptRegression({ dir: s.dir, cwd: s.cwd })).rolledBack, false);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("two sessions settling the same run concurrently roll it back once", async () => {
	const s = await store({
		baseline,
		post: Array.from({ length: 8 }, () => ({ calls: 40, errors: 10, outcome: "error" })),
	});
	try {
		const outcomes = await Promise.all([
			regression.settlePromptRegression({ dir: s.dir, cwd: s.cwd }),
			regression.settlePromptRegression({ dir: s.dir, cwd: s.cwd }),
		]);
		assert.equal(
			outcomes.filter((outcome) => outcome.rolledBack).length,
			1,
			`exactly one settle restores the bytes: ${outcomes.map((outcome) => `${outcome.rolledBack}:${outcome.reason}`).join(" | ")}`,
		);
		const applied = JSON.parse(await readFile(join(s.dir, "improvements", "harness-1", "applied.json"), "utf8"));
		assert.equal(applied.rolledBack, true);
		const reverts = (await readFile(join(s.dir, "reverts.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(reverts.length, 1, "one revert record for one rollback");
		const ledger = (await readFile(join(s.dir, "ledger.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(
			ledger.filter((entry) => /^revert-prompt-/.test(entry.id)).length,
			1,
			"one ledger row for one rollback",
		);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("an edited prompt is never overwritten by a rollback", async () => {
	const s = await store({
		baseline,
		post: Array.from({ length: 8 }, () => ({ calls: 40, errors: 40, outcome: "error" })),
	});
	try {
		await writeFile(s.promptPath, `${PROMPT}\nhand-written rule\n`, "utf8");
		const verdict = await regression.detectPromptRegression(s.dir);
		assert.equal(verdict.action, "insufficient");
		assert.match(verdict.reason, /changed since this promotion/);
		assert.equal((await regression.settlePromptRegression({ dir: s.dir, cwd: s.cwd })).rolledBack, false);
		assert.match(await readFile(s.promptPath, "utf8"), /hand-written rule/);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("models are never pooled: sessions from another model are not a baseline", async () => {
	const s = await store({
		// The baseline rows belong to a different brain, so there is no control arm.
		baseline: baseline.map((entry) => ({ ...entry, model: "B/b" })),
		post: Array.from({ length: 8 }, () => ({ calls: 40, errors: 20 })),
	});
	try {
		const verdict = await regression.detectPromptRegression(s.dir);
		assert.equal(verdict.action, "insufficient");
		assert.match(verdict.reason, /baseline too small/);
		assert.equal(verdict.baseline.sessions, 0);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("the settle hook's check is throttled and re-runs only on new evidence", async () => {
	const s = await store({ baseline, post: Array.from({ length: 8 }, () => ({ calls: 40, errors: 1 })) });
	try {
		const first = await regression.maybeSettlePromptRegression({ dir: s.dir, cwd: s.cwd });
		assert.notEqual(first, undefined, "the first call evaluates");
		const second = await regression.maybeSettlePromptRegression({ dir: s.dir, cwd: s.cwd });
		assert.equal(second, undefined, "same rows, same quarter hour: no second pass");

		// A cumulative row for a session that is already counted is not a new
		// session: the raw jsonl grows on every settle, and treating that as new
		// evidence used to run the whole comparison after every turn.
		await watch.observeSession(s.dir, row({ id: "post-0", at: "2026-12-05T13:59:00.000Z", calls: 45, errors: 1, promptHash: s.injected }));
		const cumulative = await regression.maybeSettlePromptRegression({ dir: s.dir, cwd: s.cwd });
		assert.equal(cumulative, undefined, "same sessions inside the interval are not re-evaluated");

		// One more settled session is new evidence, so the next call evaluates again.
		await watch.observeSession(s.dir, row({ id: "post-new", at: "2026-12-05T14:00:00.000Z", calls: 40, errors: 1, promptHash: s.injected }));
		const third = await regression.maybeSettlePromptRegression({ dir: s.dir, cwd: s.cwd });
		assert.notEqual(third, undefined);
		assert.equal(third.verdict.post.sessions, 9);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("settling resolves the applied record by the verdict's id, not the newest one", async () => {
	const s = await store({ baseline, post: [] });
	try {
		const newestId = "harness-2";
		await mkdir(join(s.dir, "improvements", newestId), { recursive: true });
		await writeFile(
			join(s.dir, "improvements", newestId, "applied.json"),
			`${JSON.stringify({
				id: newestId,
				at: "2026-12-05T14:00:00.000Z",
				cwd: "/other-project",
				components: [{ id: "recall-prompt", path: s.promptPath, hash: hashText(PROMPT) }],
			})}\n`,
			"utf8",
		);
		assert.equal((await regression.latestAppliedPromptRun(s.dir))?.improvementId, newestId);
		const byId = await regression.appliedPromptRunById(s.dir, "harness-1");
		assert.equal(byId?.cwd, s.cwd, "the verdict's own record supplies its cwd");
		assert.equal(await regression.appliedPromptRunById(s.dir, "missing"), undefined);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
