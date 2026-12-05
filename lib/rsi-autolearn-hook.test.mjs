import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
const autolearn = await jiti.import("./rsi-autolearn.ts");
const events = await jiti.import("./rsi-autolearn-events.ts");

/**
 * Drive the *hook*, not the rule function.
 *
 * Every existing test calls `runAutoLearnRule` directly, which proves the action
 * works when something calls it. That is a different claim from "a real session
 * ends and a round starts", and the second one is the one that was never
 * observed: `improve-on-session` had not fired since 12-03 and nothing on disk
 * could say why.
 */
async function harness({ rules, onImprove, cwd = "D:/repo" }) {
	const root = await mkdtemp(join(tmpdir(), "rsi-alhook-"));
	const dataDir = join(root, "rsi");
	await mkdir(dataDir, { recursive: true });
	// The config is merged over the built-in presets, so the other session_end
	// rules must be switched off explicitly — otherwise every firing logs three
	// events and the assertion stops being about this rule.
	const merged = new Map();
	for (const preset of autolearn.DEFAULT_AUTO_LEARN_RULES) merged.set(preset.id, { ...preset, enabled: false });
	for (const rule of rules) merged.set(rule.id, rule);
	await writeFile(
		join(dataDir, "rsi-config.json"),
		`${JSON.stringify({ autoLearn: { rules: [...merged.values()] } }, null, 2)}\n`,
		"utf8",
	);
	const handlers = new Map();
	const pi = {
		on(name, handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
	};
	const improveCalls = [];
	createPiWebRsiExtension({
		env: { PI_RSI_DIR: dataDir },
		agentDir: root,
		cwd,
		autoLearnDeps: {
			actionDeps: {
				runRsiTask: async () => ({ ok: true, summary: "", detail: {} }),
				runImprove: async (options) => {
					improveCalls.push(options.cwd);
					return onImprove(options);
				},
				solidify: async () => ({ id: "e", prompt: "", check: {} }),
				loadState: (dir) => autolearn.loadAutoLearnState(dir),
				saveState: (dir, state) => autolearn.saveAutoLearnState(dir, state),
			},
		},
	}).factory(pi);
	const fire = async (hook, sessionCwd) => {
		const before = (await events.readAutoLearnEvents(dataDir)).length;
		for (const handler of handlers.get(hook) ?? []) {
			await handler({}, { cwd: sessionCwd, sessionManager: { getSessionId: () => `s-${Math.random()}` } });
		}
		// The rule runs fire-and-forget; wait for *a new* row instead of sleeping,
		// and count from the pre-dispatch length so a previous row cannot satisfy
		// the wait for this one.
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			const rows = await events.readAutoLearnEvents(dataDir);
			if (rows.length > before) return rows;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return events.readAutoLearnEvents(dataDir);
	};
	return { root, dataDir, fire, improveCalls };
}

const RULE = {
	id: "improve-on-session",
	enabled: true,
	on: "session_end",
	action: "improve",
	cooldownMin: 60,
	requireEvals: false,
};

test("session_end fires the rule and leaves a record that it ran", async () => {
	const h = await harness({
		rules: [RULE],
		onImprove: async () => ({ ok: true, status: "accepted", message: "promoted — gain +33.3%", improvementId: "harness-9" }),
	});
	try {
		const rows = await h.fire("session_shutdown", "D:/repo");
		assert.equal(h.improveCalls.length, 1, "the hook reached the real action");
		assert.equal(h.improveCalls[0], "D:/repo");
		assert.equal(rows.length, 1);
		assert.equal(rows[0].decision, "ran");
		assert.equal(rows[0].trigger, "session_end");
		assert.equal(rows[0].status, "accepted");
		assert.equal(rows[0].roundId, "harness-9");
	} finally {
		await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a skipped trigger records which guardrail fired, with the remaining wait", async () => {
	const h = await harness({
		rules: [RULE],
		onImprove: async () => ({ ok: true, status: "accepted", message: "promoted" }),
	});
	try {
		await h.fire("session_shutdown", "D:/repo");
		const rows = await events.readAutoLearnEvents(h.dataDir);
		await h.fire("session_shutdown", "D:/repo");
		const all = await events.readAutoLearnEvents(h.dataDir);
		assert.equal(h.improveCalls.length, 1, "the cooldown held");
		assert.equal(all.length, rows.length + 1);
		const skipped = all.at(-1);
		assert.equal(skipped.decision, "guardrail");
		assert.equal(skipped.reason, "cooldown");
		assert.ok(skipped.waitMin > 0, "the report can say how long the wait is");
	} finally {
		await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a cooldown in one project does not silence another project", async () => {
	const h = await harness({
		rules: [RULE],
		onImprove: async () => ({ ok: true, status: "accepted", message: "promoted" }),
	});
	try {
		await h.fire("session_shutdown", "D:/repo");
		await h.fire("session_shutdown", "D:/other-project");
		assert.equal(h.improveCalls.length, 2, "the second project has its own window");
		assert.deepEqual(h.improveCalls, ["D:/repo", "D:/other-project"]);
		const all = await events.readAutoLearnEvents(h.dataDir);
		assert.deepEqual(all.map((row) => row.decision), ["ran", "ran"]);
	} finally {
		await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("an action failure is recorded as an error, not as a silent skip", async () => {
	const h = await harness({
		rules: [RULE],
		onImprove: async () => {
			throw new Error("model endpoint refused the request");
		},
	});
	try {
		const rows = await h.fire("session_shutdown", "D:/repo");
		assert.equal(rows.at(-1).decision, "ran", "the rule did run; the action failed inside it");
		assert.match(rows.at(-1).summary ?? "", /refused/);
	} finally {
		await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("a disabled rule is configuration, not a failed trigger", async () => {
	const h = await harness({
		rules: [{ ...RULE, enabled: false }],
		onImprove: async () => ({ ok: true, status: "accepted", message: "promoted" }),
	});
	try {
		const rows = await h.fire("session_shutdown", "D:/repo");
		assert.equal(rows.length, 0, "no attempt, so no row: the status panel already shows enabled=false");
		assert.equal(h.improveCalls.length, 0);
	} finally {
		await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("summarizeRuleTriggers separates 'never ran' from 'skipped with a reason'", async () => {
	const now = new Date("2026-12-05T12:00:00.000Z");
	const rows = [
		{ at: "2026-12-03T10:00:00.000Z", ruleId: "a", action: "improve", trigger: "session_end", decision: "guardrail", reason: "cooldown", waitMin: 40 },
		{ at: "2026-12-04T10:00:00.000Z", ruleId: "a", action: "improve", trigger: "session_end", decision: "guardrail", reason: "no-evals" },
		{ at: "2026-12-05T09:00:00.000Z", ruleId: "a", action: "improve", trigger: "session_end", decision: "ran", status: "accepted" },
		{ at: "2026-12-05T10:00:00.000Z", ruleId: "b", action: "extract", trigger: "task_complete", decision: "error", reason: "boom" },
	];
	const [a, b] = events.summarizeRuleTriggers(rows, now);
	assert.equal(a.lastRanAt, "2026-12-05T09:00:00.000Z");
	assert.equal(a.lastSkippedReason, "no-evals");
	assert.deepEqual(a.last7d, { ran: 1, guardrail: 2, disabled: 0, error: 0 });
	assert.equal(b.lastRanAt, undefined, "a rule that only errored has never run");
	assert.equal(b.lastSkippedReason, "boom");
	assert.equal(b.last7d.error, 1);
});

test("the trigger log is bounded and keeps the newest lines", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-alevents-"));
	try {
		const pad = "x".repeat(400);
		for (let index = 0; index < 1600; index += 1) {
			await events.recordAutoLearnEvent(root, {
				at: `2026-12-0${(index % 5) + 1}T00:00:00.000Z`,
				ruleId: `r${index}`,
				action: "improve",
				trigger: "session_end",
				decision: "ran",
				summary: pad,
			});
		}
		const text = await readFile(events.autoLearnEventsPath(root), "utf8");
		assert.ok(text.length <= 512 * 1024, "the log does not grow without bound");
		const rows = await events.readAutoLearnEvents(root);
		assert.ok(rows.some((row) => row.ruleId === "r1599"), "the newest record survived rotation");
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
