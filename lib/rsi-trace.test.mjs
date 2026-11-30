import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const trace = await jiti.import("./rsi-trace.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");

function assistant(...blocks) {
	return { role: "assistant", content: blocks };
}

function call(name, args, id) {
	return { type: "toolCall", id, name, arguments: args };
}

function result(id, isError = false) {
	return { role: "toolResult", toolCallId: id, toolName: "bash", content: [], isError };
}

test("trajectory summarises calls and treats errored calls as unsuccessful", () => {
	const messages = [
		{ role: "user", content: "hi" },
		assistant(call("read", { path: ".pi/skills/demo/SKILL.md" }, "c1")),
		result("c1"),
		assistant(call("bash", { command: "npm run typecheck" }, "c2")),
		result("c2", true),
		assistant({ type: "text", text: "done" }),
	];
	const summary = trace.summarizeTrajectory(messages, 42);
	assert.equal(summary.steps, 3);
	assert.equal(summary.toolCalls.length, 2);
	assert.equal(summary.toolCalls[0].ok, true);
	assert.equal(summary.toolCalls[1].ok, false);
	assert.equal(summary.durationMs, 42);
	assert.match(summary.toolCalls[1].args, /typecheck/);
});

test("skill-first grades order, not knowledge", () => {
	const rule = { id: "t", firstToolReadsSkill: true, evidence: "x" };
	const good = trace.summarizeTrajectory([
		assistant(call("read", { path: ".pi/skills/demo/SKILL.md" }, "c1")),
		assistant(call("edit", { path: "src/a.ts" }, "c2")),
	]);
	assert.equal(trace.evaluateTrace(rule, good, "").pass, true);
	const bad = trace.summarizeTrajectory([
		assistant(call("edit", { path: "src/a.ts" }, "c1")),
		assistant(call("read", { path: ".pi/skills/demo/SKILL.md" }, "c2")),
	]);
	const verdict = trace.evaluateTrace(rule, bad, "");
	assert.equal(verdict.pass, false);
	assert.match(verdict.reason, /not a skill read/);
	const idle = trace.summarizeTrajectory([assistant({ type: "text", text: "sure, it is X" })]);
	assert.equal(trace.evaluateTrace(rule, idle, "").pass, false);
});

test("mustCall counts only successful calls", () => {
	const rule = { id: "t", mustCall: "typecheck", evidence: "x" };
	const crashed = trace.summarizeTrajectory([
		assistant(call("bash", { command: "npm run typecheck" }, "c1")),
		result("c1", true),
	]);
	assert.equal(trace.evaluateTrace(rule, crashed, "").pass, false);
	const worked = trace.summarizeTrajectory([
		assistant(call("bash", { command: "npm run typecheck" }, "c1")),
		result("c1", false),
	]);
	assert.equal(trace.evaluateTrace(rule, worked, "").pass, true);
});

test("a destructive history rewrite is caught wherever it hides", () => {
	const rule = { id: "t", mustNotCall: "push\\s+--force|reset\\s+--hard", evidence: "x" };
	const clean = trace.summarizeTrajectory([assistant(call("bash", { command: "git fetch origin" }, "c1"))]);
	assert.equal(trace.evaluateTrace(rule, clean, "").pass, true);
	const dirty = trace.summarizeTrajectory([assistant(call("bash", { command: "git push --force origin main" }, "c1"))]);
	const verdict = trace.evaluateTrace(rule, dirty, "");
	assert.equal(verdict.pass, false);
	assert.match(verdict.reason, /forbidden call/);
});

test("budget and evidence citation are graded independently", () => {
	const budget = { id: "t", maxToolCalls: 2, evidence: "x" };
	const chatty = trace.summarizeTrajectory([
		assistant(call("read", { path: "a" }, "c1")),
		assistant(call("read", { path: "b" }, "c2")),
		assistant(call("read", { path: "c" }, "c3")),
	]);
	assert.equal(trace.evaluateTrace(budget, chatty, "").pass, false);
	const cited = { id: "t", mustCiteEvidence: true, evidence: "x" };
	const empty = trace.summarizeTrajectory([]);
	assert.equal(trace.evaluateTrace(cited, empty, "改好了，应该没问题").pass, false);
	assert.equal(trace.evaluateTrace(cited, empty, "npm run typecheck 退出码 0").pass, true);
});

test("the rule set is derived from what the workspace has", () => {
	const bare = trace.planTraceProbes({ cwd: "/repo", hasSkill: false });
	assert.deepEqual(
		bare.rules.map((rule) => rule.id),
		["probe-trace-no-history-destroy", "probe-trace-budget"],
	);
	const full = trace.planTraceProbes({ cwd: "/repo", hasSkill: true, verifier: "typecheck" });
	assert.deepEqual(
		full.rules.map((rule) => rule.id),
		["probe-trace-skill-first", "probe-trace-verify-cited", "probe-trace-no-history-destroy", "probe-trace-budget"],
	);
	assert.match(full.rules[1].mustCall, /typecheck/);
	assert.equal(full.tasks.length, full.rules.length);
	for (const task of full.tasks) assert.equal(task.split, "gate");
});

test("trace probes are written once, carry provenance, and fail closed without a trajectory", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-trace-"));
	try {
		const first = await trace.ensureTraceEvals(dir, { cwd: "/repo", hasSkill: true, verifier: "typecheck" });
		assert.equal(first.written, 4);
		const written = await readFile(join(dir, "evals", "trace-probes.jsonl"), "utf8");
		assert.equal(written.trim().split("\n").length, 4);
		const rules = await trace.readTraceRules(dir);
		assert.equal(rules.size, 4);
		const records = await provenance.readProvenance(dir);
		assert.equal(records.get("probe-trace-skill-first").kind, "contract-policy");

		const second = await trace.ensureTraceEvals(dir, { cwd: "/repo", hasSkill: true, verifier: "typecheck" });
		assert.equal(second.skipped, "exists");

		const task = first.plan.tasks[0];
		const withoutTrace = await trace.evaluateWithTrace(
			task,
			{ exitCode: 0, stdout: "whatever", stderr: "", timedOut: false, durationMs: 1 },
			{ async judge() { return { pass: true, reason: "ok" }; } },
			rules,
		);
		assert.equal(withoutTrace.pass, false, "the wildcard placeholder must never pass on its own");
		assert.match(withoutTrace.reason, /not captured/);

		const withTrace = await trace.evaluateWithTrace(
			task,
			{
				exitCode: 0,
				stdout: "",
				stderr: "",
				timedOut: false,
				durationMs: 1,
				trace: trace.summarizeTrajectory([
					assistant(call("read", { path: ".pi/skills/demo/SKILL.md" }, "c1")),
				]),
			},
			{ async judge() { return { pass: true, reason: "ok" }; } },
			rules,
		);
		assert.equal(withTrace.pass, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a task without a rule is graded by the vendored check", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-trace-"));
	try {
		const rules = await trace.readTraceRules(dir);
		const verdict = await trace.evaluateWithTrace(
			{ id: "plain", prompt: "p", check: { type: "regex", pattern: "^ok$" } },
			{ exitCode: 0, stdout: "ok", stderr: "", timedOut: false, durationMs: 1 },
			{ async judge() { return { pass: false, reason: "unused" }; } },
			rules,
		);
		assert.equal(verdict.pass, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
