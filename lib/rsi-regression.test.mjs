import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const regression = await jiti.import("./rsi-regression.ts");
const reverts = await jiti.import("./rsi-reverts.ts");
const graduation = await jiti.import("./rsi-graduation.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");
const scope = await jiti.import("./rsi-scope.ts");
const { hashText } = await jiti.import("./pi-rsi/improve/skill-block.ts");

const APPLIED_AT = "2026-11-20T10:00:00.000Z";
const AFTER = "2026-11-21T10:00:00.000Z";
const BEFORE = "2026-11-19T10:00:00.000Z";
const RUN_ID = "harness-202611201000-abcd";

async function fixture(t, options = {}) {
	const root = await mkdtemp(join(tmpdir(), "rsi-regression-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const dir = join(root, "rsi");
	const skillPath = join(cwd, ".pi", "skills", "demo", "SKILL.md");
	const current = "# Demo\n<!-- rsi:begin -->\nmeasured v3\n<!-- rsi:end -->\n";
	const previous = "# Demo\n<!-- rsi:begin -->\nbase skill\n<!-- rsi:end -->\n";
	await mkdir(join(cwd, ".pi", "skills", "demo"), { recursive: true });
	await mkdir(join(dir, "improvements", RUN_ID, "backup"), { recursive: true });
	await writeFile(skillPath, options.currentText ?? current, "utf8");
	await writeFile(join(dir, "improvements", RUN_ID, "backup", "skill.backup"), previous, "utf8");
	await writeFile(
		join(dir, "improvements", RUN_ID, "applied.json"),
		`${JSON.stringify({
			id: RUN_ID,
			at: APPLIED_AT,
			components: [{ id: "skill", path: skillPath, hash: options.recordedHash ?? hashText(options.currentText ?? current) }],
			score: 0.5,
			gate: "promoted",
			authority: "audit-1",
		})}\n`,
		"utf8",
	);
	await writeFile(
		join(dir, "lineage.json"),
		`${JSON.stringify({ version: 1, nodes: [{ id: RUN_ID, version: 3, createdAt: APPLIED_AT, status: "applied", gatePromote: true }] })}\n`,
		"utf8",
	);
	const sessions = options.sessions ?? [
		{ id: "s-1", at: AFTER },
		{ id: "s-2", at: AFTER },
	];
	await writeFile(
		join(dir, "reuse.jsonl"),
		`${sessions.map((session) => JSON.stringify({ at: session.at, sessionId: session.id, skill: "demo", signal: "read" })).join("\n")}\n`,
		"utf8",
	);
	await writeFile(
		join(dir, "recall.jsonl"),
		`${sessions
			.map((session) =>
				JSON.stringify({
					at: session.at,
					sessionId: session.id,
					ids: ["exp_a"],
					outcome: session.outcome ?? "error",
					penalized: session.penalized ?? ["exp_a"],
					adopted: [],
				}),
			)
			.join("\n")}\n`,
		"utf8",
	);
	if (options.graduated !== false) {
		await graduation.recordGraduations(dir, [
			{ experienceId: "exp_a", cwd, skill: "demo", version: 3, improvementId: RUN_ID },
		]);
	}
	return { root, cwd, dir, skillPath, current, previous };
}

test("another project's newer skill promotion does not hide this project's live version", async (t) => {
	const { dir, cwd } = await fixture(t);
	// Record this project's promotion with its cwd (today's applied.json shape),
	// then add a newer promotion for a different project in the shared RSI dir.
	const appliedPath = join(dir, "improvements", RUN_ID, "applied.json");
	const applied = JSON.parse(await readFile(appliedPath, "utf8"));
	await writeFile(appliedPath, `${JSON.stringify({ ...applied, cwd }, null, 2)}\n`, "utf8");
	const otherCwd = join(dir, "..", "other-project");
	const otherId = "harness-202611211000-ffff";
	await mkdir(join(dir, "improvements", otherId), { recursive: true });
	await writeFile(
		join(dir, "improvements", otherId, "applied.json"),
		`${JSON.stringify({
			id: otherId,
			at: AFTER,
			cwd: otherCwd,
			components: [{ id: "skill", path: join(otherCwd, ".pi", "skills", "other", "SKILL.md"), hash: "abc" }],
		})}\n`,
		"utf8",
	);
	const scoped = await regression.latestAppliedSkillRun(dir, { cwd });
	assert.equal(scoped?.improvementId, RUN_ID, "the project's own run is selected");
	assert.equal((await regression.latestAppliedSkillRun(dir))?.improvementId, otherId, "unscoped callers keep the old behaviour");
	const finding = await regression.detectSkillRegression(dir, { cwd });
	assert.equal(finding?.run.improvementId, RUN_ID, "detection still sees this project's failing skill");
});

test("two distinct failing sessions after the promotion are a regression", async (t) => {
	const { dir, cwd, skillPath } = await fixture(t);
	const finding = await regression.detectSkillRegression(dir, { cwd });
	assert.ok(finding);
	assert.equal(finding.run.improvementId, RUN_ID);
	assert.equal(finding.run.skill, "demo");
	assert.equal(finding.run.version, 3);
	assert.equal(finding.run.skillPath, skillPath);
	assert.deepEqual(finding.failedSessions, ["s-1", "s-2"]);
	assert.equal((await regression.latestAppliedSkillRun(dir))?.appliedAt, APPLIED_AT);
});

test("a failure that did not implicate the skill's own lesson is not a regression", async (t) => {
	// The session read the skill but the penalty hit some other lesson: reading a
	// file is not evidence that the file caused the failure.
	const unrelated = await fixture(t, {
		sessions: [
			{ id: "s-1", at: AFTER, penalized: ["exp_other"] },
			{ id: "s-2", at: AFTER, penalized: ["exp_other"] },
		],
	});
	assert.equal(await regression.detectSkillRegression(unrelated.dir, { cwd: unrelated.cwd }), undefined);

	// No graduation record, so nothing ties the skill to a lesson at all.
	const unattributed = await fixture(t, { graduated: false });
	assert.equal(await regression.detectSkillRegression(unattributed.dir, { cwd: unattributed.cwd }), undefined);
});

test("one failure, a success, or a failure from before the promotion is not a regression", async (t) => {
	const one = await fixture(t, { sessions: [{ id: "s-1", at: AFTER }] });
	assert.equal(await regression.detectSkillRegression(one.dir, { cwd: one.cwd }), undefined);

	const succeeded = await fixture(t, {
		sessions: [
			{ id: "s-1", at: AFTER },
			{ id: "s-2", at: AFTER, outcome: "completed" },
		],
	});
	assert.equal(await regression.detectSkillRegression(succeeded.dir, { cwd: succeeded.cwd }), undefined);

	const old = await fixture(t, {
		sessions: [
			{ id: "s-1", at: BEFORE },
			{ id: "s-2", at: BEFORE },
		],
	});
	assert.equal(
		await regression.detectSkillRegression(old.dir, { cwd: old.cwd }),
		undefined,
		"a failure before this version existed is not its fault",
	);
});

test("settling restores the previous bytes and revokes the lessons it carried", async (t) => {
	const { dir, cwd, skillPath, previous } = await fixture(t);
	// The claim that made this version worth promoting: the lesson flipped its
	// own case while the candidate cited it.
	await provenance.recordExperienceProvenance(dir, {
		tasks: [{ id: "case-demo", prompt: "p", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }],
		claims: [{
			taskId: "case-demo",
			experienceId: "exp_a",
			verifiedOn: [],
			passes: 3,
			runs: 3,
			necessary: true,
			baselinePasses: 0,
			improvementId: RUN_ID,
		}],
	});
	const outcome = await regression.settleSkillRegression({ dir, cwd });
	assert.equal(outcome.rolledBack, true, outcome.reason);
	assert.equal(await readFile(skillPath, "utf8"), previous);
	const applied = JSON.parse(await readFile(join(dir, "improvements", RUN_ID, "applied.json"), "utf8"));
	assert.equal(applied.rolledBack, true);
	const ledger = await readFile(join(dir, "ledger.jsonl"), "utf8");
	assert.match(ledger, /auto-rollback v3: 2 session\(s\) read demo and failed/);
	const records = await graduation.readGraduations(dir);
	assert.equal(graduation.liveGraduations(records, { cwd }).size, 0, "the lesson is unapplied again");
	// The evidence that justified the version is withdrawn too, so the next
	// round cannot cite it again to land the same text.
	const claim = (await provenance.readProvenance(dir)).get("case-demo");
	assert.ok(claim.retractedAt, "the necessity claim is withdrawn with the version");
	assert.equal(claim.necessary, true, "the flip itself is history, not deleted");
	assert.equal((await provenance.admitGateTasks(dir, [{ id: "case-demo", prompt: "p", split: "gate", check: { type: "regex", pattern: "^VERIFIED_[A-Z]{4}$" } }])).admitted.length, 0);
	// Scope, not only bytes: the lesson that this version carried stops being
	// offered in this project, while remaining available everywhere else.
	const scoped = await scope.readScope(dir);
	assert.deepEqual(scoped.map((record) => [record.experienceId, record.action]), [["exp_a", "blocked"]]);
	assert.match(scoped[0].reason, /auto-rollback v3/);
	// The bytes are now refused for the cooldown, so the next round cannot
	// re-propose the exact change the world just rejected.
	const blocked = await reverts.readReverts(dir);
	assert.equal(blocked.length, 1);
	assert.equal(blocked[0].skill, "demo");
	assert.equal(blocked[0].improvementId, RUN_ID);
	assert.ok(reverts.revertWithin(blocked, { skill: "demo", hash: blocked[0].hash, cwd }));
	// Idempotent: the rolled-back record is no longer the latest applied run.
	assert.equal((await regression.settleSkillRegression({ dir, cwd })).rolledBack, false);
});

test("a configured skillCwd is the same project as the session cwd that settles", async (t) => {
	// `skillCwd` owns `.pi/skills` while the session runs in another folder. The
	// promotion records skillCwd, the settle hook passes the session cwd: exact
	// equality found no live promotion, so auto-rollback never fired there.
	const { root, dir, cwd, skillPath, previous } = await fixture(t);
	const appliedPath = join(dir, "improvements", RUN_ID, "applied.json");
	const applied = JSON.parse(await readFile(appliedPath, "utf8"));
	await writeFile(appliedPath, `${JSON.stringify({ ...applied, cwd }, null, 2)}\n`, "utf8");
	await writeFile(join(dir, "rsi-config.json"), `${JSON.stringify({ skillCwd: cwd })}\n`, "utf8");
	const sessionCwd = join(root, "session");
	await mkdir(sessionCwd, { recursive: true });
	const finding = await regression.detectSkillRegression(dir, { cwd: sessionCwd });
	assert.equal(finding?.run.improvementId, RUN_ID, "the skillCwd promotion is this session's project");
	const outcome = await regression.settleSkillRegression({ dir, cwd: sessionCwd });
	assert.equal(outcome.rolledBack, true, outcome.reason);
	assert.equal(await readFile(skillPath, "utf8"), previous);
	const settled = await regression.latestAppliedSkillRun(dir, { cwd: sessionCwd, cwdAliases: [cwd] });
	assert.equal(settled, undefined, "the rolled-back run is no longer live");
});

test("a project-local rejection does not block the same bytes in another project", () => {
	const at = "2026-11-20T10:00:00.000Z";
	const scoped = [{ at, skill: "demo", improvementId: RUN_ID, hash: "abc", cwd: "D:/project-a" }];
	assert.ok(reverts.revertWithin(scoped, { skill: "demo", hash: "abc", cwd: "d:/project-a", now: new Date(AFTER) }));
	assert.equal(
		reverts.revertWithin(scoped, { skill: "demo", hash: "abc", cwd: "D:/project-b", now: new Date(AFTER) }),
		undefined,
		"another workspace's skill was never rejected",
	);
	assert.equal(
		reverts.revertWithin(scoped, { skill: "demo", hash: "abc", now: new Date(AFTER) }),
		undefined,
		"an input without a cwd cannot prove it is the project a scoped record names",
	);
	// Shared prompt bytes carry no cwd: their rejection applies to every project.
	const shared = [{ at, skill: "recall-prompt", improvementId: RUN_ID, hash: "abc" }];
	assert.ok(reverts.revertWithin(shared, { skill: "recall-prompt", hash: "abc", cwd: "D:/project-b", now: new Date(AFTER) }));
	// Legacy records without cwd stay global evidence.
	assert.ok(reverts.revertWithin([{ at, skill: "demo", improvementId: RUN_ID, hash: "abc" }], {
		skill: "demo",
		hash: "abc",
		cwd: "D:/project-b",
		now: new Date(AFTER),
	}));
});

test("the re-promotion guard matches bytes, skill and window exactly", () => {
	const at = "2026-11-20T10:00:00.000Z";
	const records = [{ at, skill: "demo", improvementId: RUN_ID, hash: "abc" }];
	assert.ok(reverts.revertWithin(records, { skill: "demo", hash: "abc", now: new Date(AFTER) }));
	assert.equal(reverts.revertWithin(records, { skill: "demo", hash: "abd", now: new Date(AFTER) }), undefined, "different bytes are a different experiment");
	assert.equal(reverts.revertWithin(records, { skill: "other", hash: "abc", now: new Date(AFTER) }), undefined, "another skill's evidence says nothing here");
	assert.ok(reverts.revertWithin(records, { skill: "demo", hash: "abc", now: new Date("2026-11-26T10:00:00.000Z") }), "still inside the week");
	assert.equal(reverts.revertWithin(records, { skill: "demo", hash: "abc", now: new Date("2026-12-01T10:00:00.000Z") }), undefined, "a fixed workspace may try again");
	assert.ok(reverts.revertWithin([{ ...records[0], at: "not a date" }], { skill: "demo", hash: "abc" }), "an unreadable timestamp refuses rather than allows");
});

test("the settle-time check runs once, then waits for new evidence or the interval", async (t) => {
	// A version the world already rejected must not wait for the next writing
	// improve round — a fresh settle is enough. The throttle keeps that from
	// becoming a statistics pass after every turn.
	const { dir, cwd, skillPath, previous } = await fixture(t);
	const first = await regression.maybeSettleSkillRegression({ dir, cwd, now: new Date(AFTER) });
	assert.equal(first?.rolledBack, true, "a failing live version is reverted on settle");
	assert.equal(await readFile(skillPath, "utf8"), previous);

	const quiet = await fixture(t, { sessions: [{ id: "s-1", at: AFTER }] });
	const checked = await regression.maybeSettleSkillRegression({ dir: quiet.dir, cwd: quiet.cwd, now: new Date(AFTER) });
	assert.equal(checked.rolledBack, false);
	assert.match(checked.reason, /no recurring reuse failure/);
	const soon = new Date(Date.parse(AFTER) + 60_000);
	assert.equal(
		await regression.maybeSettleSkillRegression({ dir: quiet.dir, cwd: quiet.cwd, now: soon }),
		undefined,
		"the same reuse rows inside the interval are not re-joined",
	);
	const forced = await regression.maybeSettleSkillRegression({ dir: quiet.dir, cwd: quiet.cwd, now: soon, force: true });
	assert.equal(forced?.rolledBack, false, "force checks anyway");

	// Nothing promoted means nothing live to judge, and no state file is written.
	const bare = join(quiet.root, "bare");
	await mkdir(bare, { recursive: true });
	assert.equal(await regression.maybeSettleSkillRegression({ dir: bare, cwd: quiet.cwd }), undefined);
	assert.equal(await readFile(join(bare, regression.SKILL_WATCH_STATE), "utf8").catch(() => "absent"), "absent");
});

test("a skill edited after promotion is never overwritten", async (t) => {
	const { dir, cwd, skillPath } = await fixture(t);
	await writeFile(skillPath, "# Demo\nhand edit\n", "utf8");
	const outcome = await regression.settleSkillRegression({ dir, cwd });
	assert.equal(outcome.rolledBack, false);
	assert.match(outcome.reason, /changed since this promotion/);
	assert.equal(await readFile(skillPath, "utf8"), "# Demo\nhand edit\n");
});
