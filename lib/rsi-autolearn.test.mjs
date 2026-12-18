import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const auto = await jiti.import("@/lib/rsi-autolearn.ts");
const presets = await jiti.import("@/lib/rsi-autolearn-presets.ts");

const {
	sanitizeAutoLearn,
	shouldRunRule,
	buildAutoLearnTask,
	runAutoLearnRule,
	loadAutoLearnState,
	saveAutoLearnState,
	mergedAutoLearnRules,
} = auto;
const { DEFAULT_AUTO_LEARN_RULES } = presets;

const ctx = (over = {}) => ({
	dir: "/tmp/rsi",
	cwd: "/proj",
	sessionId: "sess-1",
	hasEvals: true,
	now: new Date("2026-10-29T12:00:00Z"),
	...over,
});

test("sanitize drops rules with unknown trigger/action and empty id", () => {
	const s = sanitizeAutoLearn({
		rules: [
			{ id: "a", enabled: true, on: "bogus", action: "extract" },
			{ id: "b", enabled: true, on: "task_complete", action: "extract" },
			{ id: "", enabled: true, on: "task_complete", action: "extract" },
			{ id: "c", enabled: true, on: "task_complete", action: "improve", proposalOnly: true, requireEvals: true, rsiSkill: "  myskill  " },
		],
	});
	assert.equal(s.rules.length, 2);
	const c = s.rules.find((r) => r.id === "c");
	assert.equal(c.proposalOnly, true);
	assert.equal(c.requireEvals, true);
	assert.equal(c.rsiSkill, "myskill");
});

test("skillCwd is the guardrail scope for every session that writes its skill", () => {
	const rule = { id: "r1", enabled: true, on: "task_complete", action: "improve", cooldownMin: 30 };
	const state = { [auto.autoLearnStateKey("r1", "/skill-workspace")]: { lastRunAt: "2026-10-29T11:45:00Z", day: "2026-10-29", count: 1 } };
	assert.equal(
		shouldRunRule(rule, { rules: [] }, state, ctx({ cwd: "/session-folder", skillCwd: "/skill-workspace" })),
		false,
		"the cooldown follows the skill workspace, not the folder the session opened in",
	);
	assert.equal(
		shouldRunRule(rule, { rules: [] }, state, ctx({ cwd: "/another-session", skillCwd: "/skill-workspace" })),
		false,
		"two session folders sharing one skill share the budget",
	);
	assert.equal(shouldRunRule(rule, { rules: [] }, state, ctx({ cwd: "/session-folder" })), true);
});

test("sanitize only keeps improve-only fields on improve rules", () => {
	const s = sanitizeAutoLearn({
		rules: [{ id: "x", enabled: true, on: "task_complete", action: "extract", proposalOnly: true, rsiSkill: "s" }],
	});
	assert.equal(s.rules[0].proposalOnly, undefined);
	assert.equal(s.rules[0].rsiSkill, undefined);
});

test("mergedAutoLearnRules overlays stored rules over the four presets", () => {
	const merged = mergedAutoLearnRules({
		rules: [{ id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: false }],
	});
	assert.equal(merged.length, DEFAULT_AUTO_LEARN_RULES.length);
	const imp = merged.find((r) => r.id === "improve-on-session");
	assert.equal(imp.enabled, true);
	assert.equal(imp.requireEvals, false);
});

test("shouldRunRule respects enabled, cooldown, maxPerDay and requireEvals", () => {
	const rule = { id: "r1", enabled: true, on: "task_complete", action: "consolidate", cooldownMin: 30 };
	assert.equal(shouldRunRule(rule, { rules: [] }, {}, ctx()), true);
	const recent = { r1: { lastRunAt: "2026-10-29T11:45:00Z", day: "2026-10-29", count: 1 } };
	assert.equal(shouldRunRule(rule, { rules: [] }, recent, ctx()), false);
	assert.equal(shouldRunRule(rule, { rules: [] }, recent, ctx({ now: new Date("2026-10-29T12:30:00Z") })), true);

	const capped = { [auto.autoLearnStateKey("rm", ctx().cwd)]: { day: "2026-10-29", count: 2 } };
	assert.equal(
		shouldRunRule({ id: "rm", enabled: true, on: "task_complete", action: "extract", maxPerDay: 2 }, { rules: [] }, capped, ctx()),
		false,
	);

	// The daily budget is per project: a second project's session on the same day
	// must not be capped by the first project's count.
	const otherProject = { [auto.autoLearnStateKey("rm", "/other")]: { day: "2026-10-29", count: 2 } };
	assert.equal(
		shouldRunRule({ id: "rm", enabled: true, on: "task_complete", action: "extract", maxPerDay: 2 }, { rules: [] }, otherProject, ctx()),
		true,
	);
	// ...and a cooldown in another project does not block this one either.
	const otherCooldown = { [auto.autoLearnStateKey("r1", "/other")]: { lastRunAt: "2026-10-29T11:45:00Z", day: "2026-10-29", count: 1 } };
	assert.equal(shouldRunRule(rule, { rules: [] }, otherCooldown, ctx()), true);

	// A pre-upgrade entry (bare rule id) still acts as a migration floor.
	assert.equal(shouldRunRule(rule, { rules: [] }, { r1: { lastRunAt: "2026-10-29T11:45:00Z" } }, ctx()), false);

	const improve = { id: "ri", enabled: true, on: "session_end", action: "improve", requireEvals: true };
	assert.equal(shouldRunRule(improve, { rules: [] }, {}, ctx({ hasEvals: false })), false);
	assert.equal(shouldRunRule(improve, { rules: [] }, {}, ctx({ hasEvals: true })), true);

	// A clock rollback leaves lastRunAt in the future; that must not freeze the
	// rule until wall time catches up.
	const future = { r1: { lastRunAt: "2026-10-30T12:00:00Z", day: "2026-10-30", count: 1 } };
	assert.equal(
		shouldRunRule(rule, { rules: [] }, future, ctx({ now: new Date("2026-10-29T12:00:00Z") })),
		true,
	);
});

test("buildAutoLearnTask maps action to rsiIntent and carries cwd/skill", () => {
	const t = buildAutoLearnTask({ id: "c1", enabled: true, on: "task_complete", action: "consolidate" }, ctx(), "2026-10-29T12:00:00Z");
	assert.equal(t.rsiIntent, "consolidate");
	assert.equal(t.toolPreset, "none");
	assert.equal(t.cwd, "/proj");
	const ti = buildAutoLearnTask({ id: "i1", enabled: true, on: "session_end", action: "improve", rsiSkill: "sk" }, ctx(), "x");
	assert.equal(ti.rsiIntent, "improve");
	assert.equal(ti.rsiSkill, "sk");
});

test("runAutoLearnRule dispatches each action through the right dependency", async () => {
	const calls = [];
	const deps = {
		runRsiTask: async (task, dir, _signal, model) => {
			calls.push(["rsi", task.rsiIntent, dir, model]);
			return { ok: true, summary: "ok", detail: {} };
		},
		runImprove: async (opts) => {
			calls.push(["improve", opts]);
			return { ok: true, status: "promoted", message: "m" };
		},
		solidify: async (dir, opts) => {
			calls.push(["solidify", dir, opts]);
			return { id: "eval-1", prompt: "p", check: {} };
		},
		loadState: () => ({}),
		saveState: () => {},
	};
	const base = { dir: "/d", cwd: "/x", sessionId: "s", hasEvals: false, now: new Date() };

	const r1 = await runAutoLearnRule({ id: "e", enabled: true, on: "task_complete", action: "extract" }, { rules: [] }, base, deps);
	assert.equal(r1.ran, true);
	assert.deepEqual(calls[0], ["rsi", "extract", "/d", undefined]);

	const r2 = await runAutoLearnRule(
		{ id: "i", enabled: true, on: "session_end", action: "improve", proposalOnly: true },
		{ rules: [] },
		{ ...base, hasEvals: true, model: "sess/model" },
		deps,
	);
	assert.equal(calls[1][0], "improve");
	assert.equal(calls[1][1].proposalOnly, true);
	assert.equal(calls[1][1].model, "sess/model", "session model reaches the improve round so it follows the session when unset in settings");

	const r3 = await runAutoLearnRule(
		{ id: "sld", enabled: true, on: "session_end", action: "eval_solidify" },
		{ rules: [] },
		base,
		deps,
	);
	assert.equal(calls[2][0], "solidify");
	assert.equal(calls[2][2].sessionId, "s");
	assert.equal(calls[2][2].autoRubric, true);

	const sessionExtract = await runAutoLearnRule(
		{ id: "ex", enabled: true, on: "task_complete", action: "extract" },
		{ rules: [] },
		{ ...base, model: "sess/model" },
		deps,
	);
	assert.equal(sessionExtract.ran, true);
	assert.equal(calls.at(-1)[3], "sess/model", "session model reaches scheduled/auto-learn extract too");
});

test("runAutoLearnRule does not dispatch when guardrails block", async () => {
	const calls = [];
	const deps = {
		runRsiTask: async () => {
			calls.push("rsi");
			return { ok: true, summary: "", detail: {} };
		},
		runImprove: async () => {
			calls.push("improve");
			return { ok: true, status: "noop", message: "" };
		},
		solidify: async () => {
			calls.push("solidify");
			return { id: "e", prompt: "", check: {} };
		},
		loadState: () => ({}),
		saveState: () => {},
	};
	const res = await runAutoLearnRule({ id: "g", enabled: false, on: "task_complete", action: "extract" }, { rules: [] }, ctx(), deps);
	assert.equal(res.ran, false);
	assert.equal(res.reason, "disabled");
	assert.equal(calls.length, 0);
});

test("runAutoLearnRule records state before running", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-autolearn-state-"));
	const deps = {
		runRsiTask: async () => ({ ok: true, summary: "", detail: {} }),
		runImprove: async () => ({ ok: true, status: "noop", message: "" }),
		solidify: async () => ({ id: "e", prompt: "", check: {} }),
		loadState: (d) => loadAutoLearnState(d),
		saveState: (d, s) => saveAutoLearnState(d, s),
	};
	await runAutoLearnRule(
		{ id: "st", enabled: true, on: "task_complete", action: "extract" },
		{ rules: [] },
		{ dir, cwd: "/x", sessionId: "s", hasEvals: false, now: new Date("2026-10-29T08:00:00Z") },
		deps,
	);
	const state = loadAutoLearnState(dir);
	const scoped = state[auto.autoLearnStateKey("st", "/x")];
	assert.ok(scoped, "the run is recorded against the project, not the rule alone");
	assert.equal(scoped.day, "2026-10-29");
	assert.equal(scoped.count, 1);
	assert.ok(scoped.lastRunAt);
	assert.equal(state.st?.lastStatus, "ok", "the outcome stays visible under the rule id");
	await rm(dir, { recursive: true, force: true });
});

test("summarizeAutoLearnOutcome covers errors, scheduled results and eval ids", () => {
	assert.deepEqual(auto.summarizeAutoLearnOutcome({ error: "boom" }), { status: "error", summary: "boom" });
	assert.deepEqual(auto.summarizeAutoLearnOutcome({ ok: true, summary: "ok" }), { status: "ok", summary: "ok" });
	assert.deepEqual(auto.summarizeAutoLearnOutcome({ ok: false, summary: "bad" }), { status: "error", summary: "bad" });
	assert.deepEqual(auto.summarizeAutoLearnOutcome({ evalId: "eval-1" }), { status: "ok", summary: "eval eval-1" });
	const unknown = auto.summarizeAutoLearnOutcome({});
	assert.equal(unknown.status, "error", "an unrecognized shape must not count as success");
	assert.match(unknown.summary, /unrecognized auto-learn result/);
});

test("runAutoLearnRule persists a rejected improve outcome instead of hiding it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-autolearn-outcome-"));
	try {
		const deps = {
			runRsiTask: async () => ({ ok: true, summary: "", detail: {} }),
			runImprove: async () => ({ ok: false, status: "rejected", message: "no measurable gain (+0.0%)" }),
			solidify: async () => ({ id: "e", prompt: "", check: {} }),
			loadState: (d) => loadAutoLearnState(d),
			saveState: (d, s) => saveAutoLearnState(d, s),
		};
		const res = await runAutoLearnRule(
			{ id: "improve-on-session", enabled: true, on: "session_end", action: "improve" },
			{ rules: [] },
			{ ...ctx(), dir, now: new Date() },
			deps,
		);
		assert.equal(res.ran, true);
		const all = loadAutoLearnState(dir);
		const scoped = all[auto.autoLearnStateKey("improve-on-session", ctx().cwd)];
		assert.equal(scoped.count, 1);
		const state = all["improve-on-session"];
		assert.equal(state.lastStatus, "rejected", "a silent background rejection is now recorded");
		assert.match(state.lastSummary, /no measurable gain/);
		assert.ok(state.lastFinishedAt);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runAutoLearnRule records an action error as a visible outcome", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-autolearn-error-"));
	try {
		const deps = {
			runRsiTask: async () => { throw new Error("disk unavailable"); },
			runImprove: async () => ({ ok: true, status: "promoted", message: "" }),
			solidify: async () => ({ id: "e", prompt: "", check: {} }),
			loadState: (d) => loadAutoLearnState(d),
			saveState: (d, s) => saveAutoLearnState(d, s),
		};
		await runAutoLearnRule(
			{ id: "extract-on-task", enabled: true, on: "task_complete", action: "extract" },
			{ rules: [] },
			{ ...ctx(), dir, now: new Date() },
			deps,
		);
		const state = loadAutoLearnState(dir)["extract-on-task"];
		assert.equal(state.lastStatus, "error");
		assert.match(state.lastSummary, /disk unavailable/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("recordAutoLearnOutcome re-reads state so sibling rules keep their counts", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-autolearn-merge-"));
	try {
		saveAutoLearnState(dir, {
			"solidify-on-session": { day: "2026-10-29", count: 2, lastRunAt: "2026-10-29T08:00:00.000Z" },
		});
		auto.recordAutoLearnOutcome(
			dir,
			"improve-on-session",
			{ status: "error", summary: "state I/O failed" },
			new Date("2026-10-29T09:00:00Z"),
		);
		const state = loadAutoLearnState(dir);
		assert.equal(state["solidify-on-session"].count, 2, "concurrent sibling state is not clobbered");
		assert.equal(state["improve-on-session"].lastStatus, "error");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runAutoLearnRule dispatches generate_skill to the skill generator", async () => {
	const calls = [];
	const deps = {
		runRsiTask: async () => ({ ok: true, summary: "", detail: {} }),
		runImprove: async () => ({ ok: true, status: "promoted", message: "" }),
		solidify: async () => ({ id: "e", prompt: "", check: {} }),
		generateSkill: async (opts) => {
			calls.push(opts);
			return { ok: true, name: "proj", path: "/p/.pi/skills/proj/SKILL.md", created: true, experiences: 3 };
		},
		loadState: () => ({}),
		saveState: () => {},
	};
	const res = await runAutoLearnRule(
		{ id: "skill-on-session", enabled: true, on: "session_end", action: "generate_skill" },
		{ rules: [] },
		{ dir: "/d", cwd: "/p", sessionId: "s", hasEvals: true, now: new Date() },
		deps,
	);
	assert.equal(res.ran, true);
	assert.deepEqual(calls[0], { cwd: "/p", dir: "/d" });
	assert.equal(res.detail.status, "generated");
	assert.match(res.detail.summary, /3 experiences/);
});

test("generate_skill reports a skip when the store has nothing to distil", async () => {
	const deps = {
		runRsiTask: async () => ({}),
		runImprove: async () => ({}),
		solidify: async () => ({}),
		generateSkill: async () => ({ ok: false, code: "no-experiences", message: "no experiences matched the filter" }),
		loadState: () => ({}),
		saveState: () => {},
	};
	const res = await runAutoLearnRule(
		{ id: "skill-on-session", enabled: true, on: "session_end", action: "generate_skill" },
		{ rules: [] },
		{ dir: "/d", cwd: "/p", sessionId: "s", hasEvals: false, now: new Date() },
		deps,
	);
	assert.equal(res.detail.ok, true, "an empty store is not a failed round");
	assert.equal(res.detail.status, "skipped");
});

test("runtime rules keep presets a stored block predates", () => {
  const stored = {
    rules: [
      { id: "extract-on-task", enabled: false, on: "task_complete", action: "extract", cooldownMin: 15 },
      { id: "custom-rule", enabled: true, on: "session_end", action: "consolidate", cooldownMin: 90 },
    ],
  };
  const merged = presets.mergeAutoLearnRules(stored);
  const ids = merged.rules.map((rule) => rule.id);
  assert.ok(ids.includes("skill-on-session"), "a preset added later still runs");
  assert.ok(ids.includes("improve-on-session"));
  assert.ok(ids.includes("custom-rule"), "custom rules survive the merge");
  assert.equal(merged.rules.find((rule) => rule.id === "extract-on-task").enabled, false, "stored overrides win");
});

test("two improve rules share one capability cooldown", () => {
	const task = { id: "improve-on-task", enabled: true, on: "task_complete", action: "improve", requireEvals: true, cooldownMin: 30 };
	const session = { id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: true, cooldownMin: 30 };
	const ran = "2026-10-29T11:50:00Z";
	// Only the session rule ran, and it stamped both its own entry and the shared
	// one. A per-rule window would leave the task rule free to start a second
	// round ten minutes later against the same eval set.
	const state = {
		[auto.autoLearnStateKey("improve-on-session", ctx().cwd)]: { lastRunAt: ran, day: "2026-10-29", count: 1 },
		[auto.autoLearnCooldownKey("improve-on-session", "improve", ctx().cwd)]: { lastRunAt: ran },
	};
	assert.equal(shouldRunRule(task, { rules: [] }, state, ctx()), false);
	assert.equal(shouldRunRule(session, { rules: [] }, state, ctx()), false);
	assert.equal(shouldRunRule(task, { rules: [] }, state, ctx({ now: new Date("2026-10-29T12:21:00Z") })), true);

	// The daily cap stays per rule: one rule's runs must not spend the other's
	// budget, or the second trigger is starved into never firing.
	const capped = {
		[auto.autoLearnCooldownKey("x", "improve", ctx().cwd)]: { lastRunAt: "2026-10-29T11:00:00Z" },
		[auto.autoLearnStateKey("improve-on-task", ctx().cwd)]: { lastRunAt: "2026-10-29T11:00:00Z", day: "2026-10-29", count: 3 },
	};
	assert.equal(shouldRunRule({ ...task, maxPerDay: 3 }, { rules: [] }, capped, ctx()), false);
	assert.equal(shouldRunRule({ ...session, maxPerDay: 3 }, { rules: [] }, capped, ctx()), true);

	// Every other action keeps a window of its own.
	assert.equal(
		shouldRunRule(
			{ id: "consolidate-on-task", enabled: true, on: "task_complete", action: "consolidate", cooldownMin: 30 },
			{ rules: [] },
			state,
			ctx(),
		),
		true,
	);
});

test("recording an improve run closes the other improve rule's window", async () => {
	// The outcome write reloads the store after the guardrail write, so the fake
	// has to persist between the two calls or the last write hides the first.
	let store = {};
	const deps = {
		runRsiTask: async () => ({ ok: true, summary: "ok", detail: {} }),
		runImprove: async () => ({ ok: true, status: "promoted", message: "m" }),
		solidify: async () => ({ id: "e" }),
		loadState: () => store,
		saveState: (_dir, state) => {
			store = state;
		},
	};
	const rule = { id: "improve-on-session", enabled: true, on: "session_end", action: "improve" };
	const res = await runAutoLearnRule(rule, { rules: [] }, ctx({ hasEvals: true }), deps);
	assert.equal(res.ran, true);
	const shared = store[auto.autoLearnCooldownKey(rule.id, "improve", ctx().cwd)];
	assert.equal(shared.lastRunAt, ctx().now.toISOString());
	// The rule's own entry keeps the count the daily cap reads.
	assert.equal(store[auto.autoLearnStateKey(rule.id, ctx().cwd)].count, 1);
	assert.equal(store[auto.autoLearnStateKey(rule.id, ctx().cwd)].lastRunAt, ctx().now.toISOString());
});

test("sanitize keeps an explicit false and leaves a missing key unset", () => {
	const s = sanitizeAutoLearn({
		rules: [
			{ id: "off", enabled: true, on: "session_end", action: "improve", requireEvals: false, proposalOnly: false },
			{ id: "unset", enabled: true, on: "session_end", action: "improve" },
		],
	});
	const off = s.rules.find((r) => r.id === "off");
	// The panel renders `requireEvals !== false`; dropping the field flipped the
	// switch back on after every reload.
	assert.equal(off.requireEvals, false);
	assert.equal(off.proposalOnly, false);
	// Unset must stay unset so the preset can still supply its default.
	const unset = s.rules.find((r) => r.id === "unset");
	assert.equal("requireEvals" in unset, false);
	assert.equal("proposalOnly" in unset, false);
});


test("generate_skill maps path and name faults to errors instead of skips", async () => {
	for (const code of ["unsafe-path", "invalid-name"]) {
		const deps = {
			runRsiTask: async () => ({}),
			runImprove: async () => ({}),
			solidify: async () => ({}),
			generateSkill: async () => ({ ok: false, code, message: `bad ${code}` }),
			loadState: () => ({}),
			saveState: () => {},
		};
		const res = await runAutoLearnRule(
			{ id: "skill-on-session", enabled: true, on: "session_end", action: "generate_skill" },
			{ rules: [] },
			{ dir: "/d", cwd: "/p", sessionId: "s", hasEvals: false, now: new Date() },
			deps,
		);
		assert.equal(res.detail.ok, false);
		assert.equal(res.detail.status, "error");
		assert.match(res.detail.error, new RegExp(code));
	}
});
