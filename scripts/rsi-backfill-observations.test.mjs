import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./rsi-backfill-observations.mjs", import.meta.url));

function transcript({ id, cwd, model, harness, firstCall, lastError }) {
	const lines = [
		{ type: "session", id, timestamp: "2026-12-02T04:00:00.000Z", cwd },
		{ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-02T04:00:01.000Z", provider: model[0], modelId: model[1] },
		{
			type: "message",
			id: "sys",
			timestamp: "2026-12-02T04:00:02.000Z",
			message: { role: "system", content: "", sections: harness === undefined ? {} : { "rsi-harness": harness } },
		},
		{ type: "message", id: "u1", timestamp: "2026-12-02T04:00:03.000Z", message: { role: "user", content: "do it" } },
		{
			type: "message",
			id: "a1",
			timestamp: "2026-12-02T04:00:04.000Z",
			message: { role: "assistant", content: [{ type: "toolCall", name: firstCall, arguments: { path: ".pi/skills/project-practices/SKILL.md", command: "ls" } }] },
		},
		{ type: "message", id: "t1", timestamp: "2026-12-02T04:00:05.000Z", message: { role: "toolResult", toolName: firstCall, isError: lastError, content: lastError ? "failed" : "ok" } },
	];
	return lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
}

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "rsi-backfill-"));
	const sessions = join(root, "sessions", "--D--repo--");
	const rsiDir = join(root, "rsi");
	await mkdir(sessions, { recursive: true });
	await mkdir(rsiDir, { recursive: true });
	await writeFile(
		join(sessions, "2026-12-02T04-00-00-000Z_aaa.jsonl"),
		transcript({ id: "sess-old", cwd: "D:\\repo", model: ["澜砥", "N2.6"], firstCall: "bash", lastError: true }),
		"utf8",
	);
	await writeFile(
		join(sessions, "2026-12-02T05-00-00-000Z_bbb.jsonl"),
		transcript({ id: "sess-new", cwd: "D:\\repo", model: ["澜砥", "N2.6"], harness: "# 前置动作（强制）\n先读 SKILL.md", firstCall: "read", lastError: false }),
		"utf8",
	);
	return { root, sessions, rsiDir };
}

async function backfill({ rsiDir, sessions }, ...args) {
	const { stdout } = await run(process.execPath, [SCRIPT, "--dir", rsiDir, "--sessions", sessions, "--json", ...args], {
		maxBuffer: 4 * 1024 * 1024,
	});
	return JSON.parse(stdout);
}

test("backfill turns existing transcripts into a baseline and a candidate cohort", async () => {
	const paths = await fixture();
	try {
		const report = await backfill(paths);
		assert.equal(report.files, 2);
		assert.equal(report.written, 2);
		const old = report.rows.find((row) => row.sessionId === "sess-old");
		const fresh = report.rows.find((row) => row.sessionId === "sess-new");
		assert.equal(old.promptHash, undefined, "a session that predates the prompt is the baseline cohort");
		assert.equal(old.compliance, false);
		assert.equal(old.outcome, "error");
		assert.equal(old.toolErrors, 1);
		assert.equal(old.model, "澜砥/N2.6");
		assert.match(fresh.promptHash, /^[0-9a-f]{64}$/, "the injected bytes are hashed, not the file");
		assert.equal(fresh.compliance, true, "first tool call read the skill");
		assert.equal(fresh.outcome, "completed");

		// Read-only on rerun: a session already observed is skipped, so the file
		// does not accumulate one copy per invocation.
		const again = await backfill(paths);
		assert.equal(again.written, 0);
		assert.equal(again.skipped, 2);
	} finally {
		await rm(paths.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("backfill: --dry reports without writing, and cohorts pool by prompt and model", async () => {
	const paths = await fixture();
	try {
		const report = await backfill(paths, "--dry");
		assert.equal(report.written, 0);
		assert.equal(report.rows.length, 2);
		assert.equal(report.cohorts.length, 2, "one cohort without the prompt, one with it");
		const none = report.cohorts.find((cohort) => cohort.key.startsWith("none|"));
		assert.equal(none.sessions, 1);
		assert.equal(none.errorRate, 1);
		const promoted = report.cohorts.find((cohort) => !cohort.key.startsWith("none|"));
		assert.equal(promoted.sessions, 1);
		assert.equal(promoted.complianceRate, 1);
	} finally {
		await rm(paths.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
