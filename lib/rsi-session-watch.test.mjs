import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const watch = await jiti.import("./rsi-session-watch.ts");

function assistant(...blocks) {
	return { type: "message", id: `a${Math.random()}`, message: { role: "assistant", content: blocks } };
}

function toolResult(isError) {
	return {
		type: "message",
		id: `t${Math.random()}`,
		message: { role: "toolResult", toolName: "read", isError, content: "ok" },
	};
}

function call(name, args) {
	return { type: "toolCall", name, arguments: args };
}

test("summarize: the first tool call decides compliance, and only a skill read counts", () => {
	const readFirst = [
		{ type: "message", id: "u", message: { role: "user", content: "go" } },
		assistant(call("read", { path: "D:/repo/.pi/skills/project-practices/SKILL.md" })),
		toolResult(false),
		assistant(call("bash", { command: "ls" })),
		toolResult(false),
	];
	const ok = watch.summarizeSession(readFirst);
	assert.equal(ok.compliance, true);
	assert.equal(ok.toolCalls, 2);
	assert.equal(ok.toolErrors, 0);
	assert.equal(ok.turns, 2);
	assert.equal(ok.outcome, "completed");

	// The failure mode the promoted prompt names: the first call is `ls`.
	const listingFirst = [
		assistant(call("bash", { command: "ls D:/repo" })),
		toolResult(false),
	];
	assert.equal(watch.summarizeSession(listingFirst).compliance, false);

	// A read that is not the skill is not compliance either — otherwise the
	// metric would count `package.json` as obeying the precondition.
	const readOther = [assistant(call("read", { path: "D:/repo/package.json" })), toolResult(false)];
	assert.equal(watch.summarizeSession(readOther).compliance, false);
});

test("summarize: an unresolved tail error is an error run, a recovered one is not", () => {
	const unresolved = [assistant(call("bash", { command: "false" })), toolResult(true)];
	assert.equal(watch.summarizeSession(unresolved).outcome, "error");
	assert.equal(watch.summarizeSession(unresolved).toolErrors, 1);

	const recovered = [
		assistant(call("bash", { command: "false" })),
		toolResult(true),
		assistant(call("bash", { command: "true" })),
		toolResult(false),
	];
	assert.equal(watch.summarizeSession(recovered).outcome, "completed");
	assert.equal(watch.summarizeSession(recovered).toolErrors, 1);
});

test("summarize: a chat with no tool calls is neither compliant nor work", () => {
	const chat = [
		{ type: "message", id: "u", message: { role: "user", content: "hi" } },
		{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
	];
	const signals = watch.summarizeSession(chat);
	assert.equal(signals.toolCalls, 0);
	assert.equal(signals.compliance, false);
	assert.equal(signals.turns, 1);
});

test("the injected prompt is remembered per session and bounded", () => {
	const hash = watch.promptFingerprint("# rules\nread the skill first\n");
	assert.equal(hash.length, 64);
	assert.equal(watch.promptFingerprint("# rules\nread the skill first\n"), hash);
	assert.notEqual(watch.promptFingerprint("# rules\nsomething else\n"), hash);

	watch.noteInjectedPrompt("s1", hash);
	assert.equal(watch.injectedPromptFor("s1"), hash);
	assert.equal(watch.injectedPromptFor("s2"), undefined);

	// A later turn with different bytes replaces the previous fingerprint, so a
	// session that straddled a promotion is attributed to what it last received.
	watch.noteInjectedPrompt("s1", "b".repeat(64));
	assert.equal(watch.injectedPromptFor("s1"), "b".repeat(64));

	// Neither an empty id nor an empty fingerprint is a usable join key.
	watch.noteInjectedPrompt("", hash);
	assert.equal(watch.injectedPromptFor(""), undefined);
});

test("observations round-trip and the last row of a session wins", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-watch-"));
	try {
		const base = { cwd: "D:/repo", model: "澜砥/N2.6", promptHash: "a".repeat(64), source: "live" };
		await watch.observeSession(dir, {
			...base,
			at: "2026-12-05T10:00:00.000Z",
			sessionId: "s1",
			turns: 1,
			toolCalls: 1,
			toolErrors: 0,
			outcome: "completed",
			compliance: false,
		});
		await watch.observeSession(dir, {
			...base,
			at: "2026-12-05T10:05:00.000Z",
			sessionId: "s1",
			turns: 4,
			toolCalls: 9,
			toolErrors: 2,
			outcome: "error",
			compliance: true,
		});
		const rows = await watch.readObservations(dir);
		assert.equal(rows.length, 2);
		const latest = watch.latestObservations(rows);
		assert.equal(latest.length, 1);
		assert.equal(latest[0].turns, 4);
		assert.equal(latest[0].toolErrors, 2);
		assert.equal(latest[0].outcome, "error");
		assert.equal(latest[0].source, "live");
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("observations: a session without an id cannot be deduped and is never dropped", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-watch-"));
	try {
		const row = { at: "2026-12-05T10:00:00.000Z", turns: 1, toolCalls: 1, toolErrors: 0, outcome: "completed", compliance: false, source: "backfill" };
		await watch.observeSession(dir, row);
		await watch.observeSession(dir, { ...row, at: "2026-12-05T11:00:00.000Z", turns: 2 });
		const rows = await watch.readObservations(dir);
		assert.equal(watch.latestObservations(rows).length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("the extension writes the row from the real settle hook, with the injected hash", async () => {
	const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
	const dir = await mkdtemp(join(tmpdir(), "rsi-watch-ext-"));
	try {
		const handlers = new Map();
		const pi = {
			on(name, handler) {
				handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			},
			registerCommand() {},
			registerTool() {},
			appendEntry() {},
		};
		createPiWebRsiExtension({ env: { PI_RSI_DIR: dir }, agentDir: dir, cwd: "D:/repo" }).factory(pi);

		const prompt = "# 前置动作（强制）\n1. 第一条工具调用必须是读取 SKILL.md。\n";
		await writeFile(join(dir, "recall-prompt.md"), prompt, "utf8");

		const branch = [
			{ type: "message", id: "u1", message: { role: "user", content: "go" } },
			{
				type: "message",
				id: "a1",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", name: "read", arguments: { path: ".pi/skills/project-practices/SKILL.md" } }],
				},
			},
			{ type: "message", id: "t1", message: { role: "toolResult", toolName: "read", isError: false, content: "ok" } },
		];
		const ctx = {
			cwd: "D:/repo",
			model: { provider: "澜砥", id: "N2.6" },
			sessionManager: { getSessionId: () => "sess-1", getBranch: () => branch },
			modelRegistry: { hasConfiguredAuth: () => false, getAvailable: () => [], find: () => undefined },
		};
		for (const handler of handlers.get("before_agent_start") ?? []) {
			await handler({ systemPromptOptions: { sections: {} } }, ctx);
		}
		for (const handler of handlers.get("agent_settled") ?? []) {
			await handler({}, ctx);
		}

		const rows = watch.latestObservations(await watch.readObservations(dir));
		assert.equal(rows.length, 1, "one session, one observation");
		assert.equal(rows[0].sessionId, "sess-1");
		assert.equal(rows[0].cwd, "D:/repo");
		assert.equal(rows[0].model, "澜砥/N2.6");
		assert.equal(rows[0].promptHash, watch.promptFingerprint(prompt.trim()), "the hash is of what was injected");
		assert.equal(rows[0].compliance, true);
		assert.equal(rows[0].toolCalls, 1);
		assert.equal(rows[0].outcome, "completed");
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("latestObservations compares timestamps instead of trusting append order", () => {
	const newer = { at: "2026-12-05T10:10:00.000Z", sessionId: "s1", cwd: "D:/repo", turns: 5, toolCalls: 2, toolErrors: 0, outcome: "completed", compliance: true, source: "live" };
	const older = { ...newer, at: "2026-12-05T10:00:00.000Z", turns: 1, outcome: "error", compliance: false };
	const [row] = watch.latestObservations([newer, older]);
	assert.equal(row.at, newer.at);
	assert.equal(row.turns, 5, "a late-arriving older backfill row must not overwrite the newer live row");
});
