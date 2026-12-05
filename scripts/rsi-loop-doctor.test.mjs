import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./rsi-loop-doctor.mjs", import.meta.url));

async function fixture({ models, rsiConfig, ledger, applied, promptText }) {
	const agentDir = await mkdtemp(join(tmpdir(), "rsi-doctor-agent-"));
	const rsiDir = join(agentDir, "rsi");
	await mkdir(join(rsiDir, "improvements", "harness-1"), { recursive: true });
	await writeFile(join(agentDir, "settings.json"), `${JSON.stringify({ packages: [] })}\n`, "utf8");
	await writeFile(join(agentDir, "models.json"), `${JSON.stringify({ providers: models })}\n`, "utf8");
	await writeFile(join(rsiDir, "rsi-config.json"), `${JSON.stringify(rsiConfig)}\n`, "utf8");
	if (ledger !== undefined) {
		await writeFile(join(rsiDir, "ledger.jsonl"), ledger.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
	}
	if (applied !== undefined) {
		await writeFile(join(rsiDir, "improvements", "harness-1", "applied.json"), `${JSON.stringify(applied)}\n`, "utf8");
	}
	if (promptText !== undefined) {
		await writeFile(join(rsiDir, "recall-prompt.md"), promptText, "utf8");
	}
	return { agentDir, rsiDir };
}

async function doctor(agentDir) {
	const { stdout } = await run(process.execPath, [SCRIPT, "--json"], {
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_RSI_DIR: join(agentDir, "rsi") },
		maxBuffer: 4 * 1024 * 1024,
	});
	return JSON.parse(stdout);
}

test("the doctor probes the model the loop runs, not a key this build never writes", async () => {
	// `settings.defaultProvider` is not written by this build; reading only it
	// made the health check report "no provider configured" on a machine with
	// three working providers. The loop runs `improve.model` (`provider/model`).
	const { agentDir } = await fixture({
		models: { Agnes: { baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "agnes" }] } },
		rsiConfig: { improve: { model: "Agnes/agnes-2.5-pro" }, config: { model: "Agnes/agnes" } },
	});
	try {
		const report = await doctor(agentDir);
		assert.equal(report.provider.name, "Agnes");
		assert.equal(report.provider.model, "agnes-2.5-pro");
		assert.equal(report.provider.source, "rsi-config improve.model");
		assert.equal(report.provider.host, "127.0.0.1:9");
		assert.match(report.provider.status, /no apiKey/, "a provider without a key is named as such, not probed");
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("the doctor names the loop's own gaps instead of leaving them to guesswork", async () => {
	const prompt = "# rules\nread the skill first\n";
	const hash = createHash("sha256").update(prompt, "utf8").digest("hex");
	const { agentDir } = await fixture({
		models: { A: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "a" }] } },
		rsiConfig: {
			improve: { model: "A/a" },
			autoLearn: { rules: [{ id: "improve-on-session", enabled: true, on: "session_end", action: "improve" }] },
		},
		ledger: [
			{ id: "harness-0", round: 3, accepted: false, score: 0, reason: "wins: 1 < 3" },
			{ id: "harness-1", round: 4, accepted: true, score: 0.7, reason: "gain +30.0% on 12 cases; wins 5, regressions 0" },
		],
		promptText: prompt,
	});
	try {
		await writeFile(
			join(agentDir, "rsi", "improvements", "harness-1", "applied.json"),
			`${JSON.stringify({
				id: "harness-1",
				at: "2026-12-05T12:00:00.000Z",
				components: [{ id: "recall-prompt", path: join(agentDir, "rsi", "recall-prompt.md"), hash }],
			})}\n`,
			"utf8",
		);
		await writeFile(join(agentDir, "rsi", "auto-learn-retry-queue.json"), `${JSON.stringify({ version: 1, jobs: [{ status: "dead" }, { status: "pending" }] })}\n`, "utf8");
		const report = await doctor(agentDir);
		assert.equal(report.loop.lastRound.round, 4);
		assert.equal(report.loop.lastRound.accepted, true);
		assert.equal(report.loop.acceptedRounds, 1);
		assert.equal(report.loop.retryQueue.dead, 1);
		assert.equal(report.loop.retryQueue.pending, 1);
		assert.equal(report.loop.improveRules[0].id, "improve-on-session");
		const [component] = report.loop.drift.components;
		assert.equal(component.matches, true, "the live prompt still hashes to what was applied");
		assert.equal(component.kind, "prompt");

		// The point of the check: an edited prompt must read as drift, not as health.
		await writeFile(join(agentDir, "rsi", "recall-prompt.md"), `${prompt}\nhand-edited tail\n`, "utf8");
		const drifted = await doctor(agentDir);
		assert.equal(drifted.loop.drift.components[0].matches, false);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("the doctor can say why a rule did not run, and whether the live prompt was ever used", async () => {
	const prompt = "# rules\nread the skill first\n";
	// The injected bytes are trimmed, so the fingerprint must be taken the same
	// way or every session looks like it ran without the prompt.
	const hash = createHash("sha256").update(prompt.trim(), "utf8").digest("hex");
	const { agentDir } = await fixture({
		models: { A: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "a" }] } },
		rsiConfig: {
			improve: { model: "A/a" },
			autoLearn: { rules: [{ id: "improve-on-session", enabled: true, on: "session_end", action: "improve" }] },
		},
		promptText: prompt,
	});
	const rsiDir = join(agentDir, "rsi");
	try {
		const now = new Date();
		const iso = (minutesAgo) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
		// Guardrail state is per project now: a run recorded under `<rule>@<cwd>`
		// must still show up as "when did this rule last run".
		await writeFile(
			join(rsiDir, "auto-learn-state.json"),
			`${JSON.stringify({ "improve-on-session@d:\\repo": { lastRunAt: iso(90), day: "x", count: 1 }, "improve-on-session": { lastStatus: "accepted", lastSummary: "promoted" } })}\n`,
			"utf8",
		);
		await writeFile(
			join(rsiDir, "auto-learn-events.jsonl"),
			[
				{ at: iso(180), ruleId: "improve-on-session", action: "improve", trigger: "session_end", decision: "guardrail", reason: "cooldown", waitMin: 40 },
				{ at: iso(90), ruleId: "improve-on-session", action: "improve", trigger: "session_end", decision: "ran", status: "accepted", roundId: "harness-9" },
			].map((row) => JSON.stringify(row)).join("\n") + "\n",
			"utf8",
		);
		await writeFile(
			join(rsiDir, "session-observations.jsonl"),
			[
				{ at: iso(300), sessionId: "old", model: "A/a", turns: 3, toolCalls: 20, toolErrors: 1, outcome: "completed", compliance: false, source: "backfill" },
				{ at: iso(60), sessionId: "new-1", promptHash: hash, model: "A/a", turns: 4, toolCalls: 30, toolErrors: 6, outcome: "error", compliance: true, source: "live" },
				{ at: iso(30), sessionId: "new-2", promptHash: hash, model: "A/a", turns: 5, toolCalls: 30, toolErrors: 2, outcome: "completed", compliance: false, source: "live" },
			].map((row) => JSON.stringify(row)).join("\n") + "\n",
			"utf8",
		);

		const report = await doctor(agentDir);
		assert.equal(report.loop.improveRules[0].lastRunAt, iso(90), "a per-project run is reported, not hidden by the scoped key");
		assert.equal(report.trigger.events, 2);
		assert.equal(report.trigger.rules[0].lastRanAt, iso(90));
		assert.equal(report.trigger.rules[0].lastSkippedReason, "cooldown");
		assert.deepEqual(report.trigger.rules[0].last7d, { ran: 1, guardrail: 1, error: 0 });

		assert.equal(report.sessions.observed, 3);
		assert.equal(report.sessions.withLivePrompt, 2);
		const live = report.sessions.cohorts.find((cohort) => cohort.live);
		assert.equal(live.sessions, 2);
		assert.equal(live.complianceRate, 0.5, "one of the two sessions obeyed the precondition");
		assert.equal(live.toolErrorRate, 8 / 60);
		assert.equal(live.errorRate, 0.5);
		const baseline = report.sessions.cohorts.find((cohort) => !cohort.live);
		assert.equal(baseline.sessions, 1);
		assert.equal(baseline.complianceRate, 0, "the baseline never read the skill first");
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
