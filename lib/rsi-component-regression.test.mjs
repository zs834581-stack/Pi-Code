import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const regression = await jiti.import("./rsi-component-regression.ts");
const { hashText } = await jiti.import("./pi-rsi/improve/skill-block.ts");

const APPLIED_AT = "2026-12-05T12:00:00.000Z";
const OLD_RULES = "# Rules\nold rule\n";
const NEW_RULES = "# Rules\nnew rule\n";

function row({ id, at, calls, errors, outcome = "completed", model = "A/a", cwd = "D:/repo" }) {
	return {
		at,
		sessionId: id,
		cwd,
		model,
		turns: calls,
		toolCalls: calls,
		toolErrors: errors,
		outcome,
		compliance: false,
		source: "live",
	};
}

async function store({ appliedComponents, dedicatedOnly = false, baseline, post, model = "A/a" }) {
	const root = await mkdtemp(join(tmpdir(), "rsi-component-reg-"));
	const dir = join(root, "rsi");
	const cwd = join(root, "project");
	const rulesPath = join(cwd, "AGENTS.md");
	const id = "harness-20261205120000-abcdef";
	await mkdir(cwd, { recursive: true });
	await mkdir(join(dir, "improvements", id, "backup"), { recursive: true });
	await writeFile(rulesPath, NEW_RULES, "utf8");
	await writeFile(join(dir, "improvements", id, "backup", "project-rules.backup"), OLD_RULES, "utf8");
	await writeFile(
		join(dir, "improvements", id, "applied.json"),
		`${JSON.stringify({
			id,
			at: APPLIED_AT,
			cwd,
			model,
			components: appliedComponents ?? (dedicatedOnly
				? [
						{ id: "skill", path: rulesPath, hash: hashText(NEW_RULES) },
						{ id: "recall-prompt", path: rulesPath, hash: hashText(NEW_RULES) },
					]
				: [{ id: "project-rules", path: rulesPath, hash: hashText(NEW_RULES) }]),
		}, null, 2)}\n`,
		"utf8",
	);
	const rows = [
		...baseline.map((entry, index) => row({ id: `base-${index}`, at: `2026-12-0${index + 1}T10:00:00.000Z`, cwd, ...entry })),
		...post.map((entry, index) => row({ id: `post-${index}`, at: `2026-12-05T13:0${index % 10}:00.000Z`, cwd, ...entry })),
	];
	await writeFile(
		join(dir, "session-observations.jsonl"),
		`${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		"utf8",
	);
	return { root, dir, cwd, rulesPath, id };
}

const baseline = [
	{ calls: 40, errors: 1 },
	{ calls: 40, errors: 2, outcome: "error" },
	{ calls: 40, errors: 1 },
];
const degraded = Array.from({ length: 4 }, (_, index) => ({
	calls: 40,
	errors: 10,
	outcome: index < 3 ? "error" : "completed",
}));

test("component regression covers a promoted project-rules change", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		const verdict = await regression.detectComponentRegression(s.dir);
		assert.equal(verdict.action, "rollback", verdict.reason);
		assert.equal(verdict.improvementId, s.id);
		assert.equal(verdict.liveBytesMatch, true);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a decisive component regression rolls back through the audited path", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		const outcome = await regression.settleComponentRegression({ dir: s.dir, cwd: s.cwd });
		assert.equal(outcome.rolledBack, true, outcome.reason);
		assert.equal(await readFile(s.rulesPath, "utf8"), OLD_RULES);
		const applied = JSON.parse(await readFile(join(s.dir, "improvements", s.id, "applied.json"), "utf8"));
		assert.equal(applied.rolledBack, true);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a hand edit blocks the component rollback instead of overwriting it", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		await writeFile(s.rulesPath, "# Rules\nhuman edit\n", "utf8");
		const verdict = await regression.detectComponentRegression(s.dir);
		assert.equal(verdict.action, "insufficient");
		assert.match(verdict.reason, /changed since this promotion/);
		assert.equal(verdict.liveBytesMatch, false);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a later promotion cuts the post cohort instead of blaming the component", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		// A recall-prompt promotion lands after the component and before every
		// degraded session. Those sessions saw *both* changes; they must not be
		// attributed to the component or it gets rolled back for someone else's
		// regression.
		const laterId = "harness-20261205123000-fedcba";
		await mkdir(join(s.dir, "improvements", laterId), { recursive: true });
		await writeFile(
			join(s.dir, "improvements", laterId, "applied.json"),
			`${JSON.stringify({
				id: laterId,
				at: "2026-12-05T12:30:00.000Z",
				cwd: s.cwd,
				components: [{ id: "recall-prompt", path: s.rulesPath, hash: hashText(NEW_RULES) }],
			}, null, 2)}\n`,
			"utf8",
		);
		const verdict = await regression.detectComponentRegression(s.dir);
		assert.equal(verdict.action, "insufficient", verdict.reason);
		assert.equal(verdict.improvementId, s.id, "the component run stays under test");
		assert.equal(verdict.post.sessions, 0, "sessions after the later promotion are excluded");
		assert.match(verdict.reason, /only 0\//);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("skill and recall-prompt promotions stay with their dedicated detectors", async () => {
	const s = await store({ dedicatedOnly: true, baseline, post: degraded });
	try {
		const verdict = await regression.detectComponentRegression(s.dir);
		assert.equal(verdict.action, "insufficient");
		assert.match(verdict.reason, /no component promotion is live/);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("another project's promotions and sessions never enter this project's cohort", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		const other = join(s.root, "other-project");
		await mkdir(other, { recursive: true });
		const otherRules = join(other, "AGENTS.md");
		const otherText = "# Other\nunrelated rules\n";
		await writeFile(otherRules, otherText, "utf8");
		const otherId = "harness-20261205123000-0a1b2c";
		await mkdir(join(s.dir, "improvements", otherId), { recursive: true });
		await writeFile(
			join(s.dir, "improvements", otherId, "applied.json"),
			`${JSON.stringify({
				id: otherId,
				at: "2026-12-05T12:30:00.000Z",
				cwd: other,
				components: [{ id: "project-rules", path: otherRules, hash: hashText(otherText) }],
			}, null, 2)}\n`,
			"utf8",
		);
		// One broken baseline session and one broken post session from the other
		// project: if they were pooled in, the baseline would look just as bad as
		// post and this project's real regression would disappear.
		await appendFile(
			join(s.dir, "session-observations.jsonl"),
			[
				row({ id: "other-base", at: "2026-12-02T11:00:00.000Z", calls: 40, errors: 40, outcome: "error", cwd: other }),
				row({ id: "other-post", at: "2026-12-05T12:40:00.000Z", calls: 40, errors: 40, outcome: "error", cwd: other }),
			].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
			"utf8",
		);
		const verdict = await regression.detectComponentRegression(s.dir, { cwd: s.cwd });
		assert.equal(verdict.improvementId, s.id, "this project's live promotion is under test, not the newer one elsewhere");
		assert.equal(verdict.action, "rollback", verdict.reason);
		assert.equal(verdict.baseline.sessions, 3, "only this project's baseline sessions are counted");
		assert.equal(verdict.post.sessions, 4, "only this project's post sessions are counted");
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a configured skillCwd maps the session cwd onto the component cohort", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		await writeFile(join(s.dir, "rsi-config.json"), `${JSON.stringify({ skillCwd: s.cwd })}\n`, "utf8");
		const sessionCwd = join(s.root, "session");
		await mkdir(sessionCwd, { recursive: true });
		const verdict = await regression.detectComponentRegression(s.dir, { cwd: sessionCwd });
		assert.equal(verdict.action, "rollback", verdict.reason);
		assert.equal(verdict.improvementId, s.id);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("settle-time check is throttled per settled session, not per cumulative row", async () => {
	const s = await store({
		baseline,
		post: Array.from({ length: 4 }, () => ({ calls: 40, errors: 1 })),
	});
	try {
		const first = await regression.maybeSettleComponentRegression({
			dir: s.dir,
			cwd: s.cwd,
			now: new Date("2026-12-05T14:00:00.000Z"),
		});
		assert.notEqual(first, undefined, "the first call evaluates");
		// The same session settles again: its cumulative row changes the raw file
		// length but not the set of observed sessions.
		await appendFile(
			join(s.dir, "session-observations.jsonl"),
			`${JSON.stringify(row({
				id: "post-0",
				at: "2026-12-05T14:01:00.000Z",
				calls: 45,
				errors: 1,
				cwd: s.cwd,
			}))}\n`,
			"utf8",
		);
		const second = await regression.maybeSettleComponentRegression({
			dir: s.dir,
			cwd: s.cwd,
			now: new Date("2026-12-05T14:05:00.000Z"),
		});
		assert.equal(second, undefined, "same sessions inside the interval are not re-evaluated");
		await appendFile(
			join(s.dir, "session-observations.jsonl"),
			`${JSON.stringify(row({
				id: "post-new",
				at: "2026-12-05T14:06:00.000Z",
				calls: 40,
				errors: 1,
				cwd: s.cwd,
			}))}\n`,
			"utf8",
		);
		const third = await regression.maybeSettleComponentRegression({
			dir: s.dir,
			cwd: s.cwd,
			now: new Date("2026-12-05T14:10:00.000Z"),
		});
		assert.notEqual(third, undefined, "a new settled session is new evidence");
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a promotion with no project scope is not pooled across every project", async () => {
	const s = await store({ baseline, post: degraded });
	try {
		const appliedPath = join(s.dir, "improvements", s.id, "applied.json");
		const applied = JSON.parse(await readFile(appliedPath, "utf8"));
		delete applied.cwd;
		await writeFile(appliedPath, `${JSON.stringify(applied)}\n`, "utf8");
		const verdict = await regression.detectComponentRegression(s.dir);
		assert.equal(verdict.action, "insufficient");
		assert.match(verdict.reason, /no project scope/);
	} finally {
		await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
