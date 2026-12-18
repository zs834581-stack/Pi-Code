import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
		assert.equal(records.get("probe-trace-skill-first").kind, "trace-policy");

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

test("a wildcard case with no rule fails closed instead of passing", async () => {
	// The cases live in `evals/`, the rules in `contracts/`: the rule store can be
	// lost on its own, and the wildcard placeholder then reached `evaluateCheck`,
	// which passes unconditionally — so every arm "won" a case that decided
	// nothing, and the gate read no measurable gain forever.
	const dir = await mkdtemp(join(tmpdir(), "rsi-trace-"));
	try {
		const rules = await trace.readTraceRules(dir);
		assert.equal(rules.size, 0);
		const verdict = await trace.evaluateWithTrace(
			{ id: "probe-trace-skill-first", prompt: "p", check: { type: "regex", pattern: "[\\s\\S]*" }, split: "gate" },
			{ exitCode: 0, stdout: "anything at all", stderr: "", timedOut: false, durationMs: 1 },
			{ async judge() { return { pass: true, reason: "unused" }; } },
			rules,
		);
		assert.equal(verdict.pass, false);
		assert.match(verdict.reason, /wildcard/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

/**
 * The probe file is written once and then skipped forever. Provenance was not
 * skipped-because-stable: it was deleted by the contract refresh (which drops
 * every `contract-policy` record whose case is not a text probe), so the four
 * trace cases were demoted to `train` on every round and the measured surface
 * collapsed to the two text probes. A repair pass keeps the file byte-identical
 * and restores only the evidence.
 */
test("trace provenance is repaired on an existing file and survives a contract refresh", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-trace-"));
	try {
		const input = { cwd: "/repo", hasSkill: true, verifier: "typecheck" };
		const first = await trace.ensureTraceEvals(dir, input);
		assert.equal(first.written, 4);
		const before = await readFile(join(dir, "evals", "trace-probes.jsonl"), "utf8");

		const contractTask = { id: "probe-cmd-build", prompt: "build?", check: { type: "regex", pattern: "npm" }, split: "gate" };
		await provenance.recordProvenance(dir, [
			{ taskId: contractTask.id, kind: "contract-policy", at: "2026-01-01T00:00:00.000Z", artifactHash: provenance.artifactHash(contractTask), evidence: "package.json" },
		]);
		await provenance.recordContractProvenance(dir, { tasks: [contractTask], cwd: "/repo" });
		const afterRefresh = await provenance.readProvenance(dir);
		assert.equal(afterRefresh.size, 5, "the contract refresh must not reap trace evidence");

		await provenance.recordContractProvenance(dir, { tasks: [], cwd: "/repo" });
		const emptied = await provenance.readProvenance(dir);
		assert.equal(emptied.size, 4, "a dropped contract case does not take the trace records with it");

		await rm(join(dir, "contracts", "provenance.jsonl"), { force: true });
		const repaired = await trace.ensureTraceEvals(dir, input);
		assert.equal(repaired.skipped, "exists");
		assert.equal(repaired.repaired, 4);
		assert.equal(await readFile(join(dir, "evals", "trace-probes.jsonl"), "utf8"), before, "repair must not rewrite the cases");
		const restored = await provenance.readProvenance(dir);
		assert.equal(restored.size, 4);
		for (const record of restored.values()) assert.equal(record.kind, "trace-policy");

		const again = await trace.ensureTraceEvals(dir, input);
		assert.equal(again.repaired, undefined, "a second pass adds nothing");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("repair refuses a case the workspace would not derive today", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-trace-"));
	try {
		const input = { cwd: "/repo", hasSkill: true, verifier: "typecheck" };
		await trace.ensureTraceEvals(dir, input);
		const path = join(dir, "evals", "trace-probes.jsonl");
		const tampered = (await readFile(path, "utf8"))
			.trim()
			.split("\n")
			.map((line) => line.replace('"prompt":"', '"prompt":"EDITED '))
			.join("\n");
		await writeFile(path, `${tampered}\n`, "utf8");
		await rm(join(dir, "contracts", "provenance.jsonl"), { force: true });

		const repaired = await trace.ensureTraceEvals(dir, input);
		assert.equal(repaired.repaired, undefined);
		assert.equal((await provenance.readProvenance(dir)).size, 0, "an edited case has to earn admission again");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a tool call without a result is not counted as successful", () => {
	const summary = trace.summarizeTrajectory([
		assistant(call("bash", { command: "npm run typecheck" }, "c1")),
		// no toolResult for c1: truncated record / crashed runner
		assistant(call("read", { path: "x" }, "c2")),
		result("c2"),
	]);
	assert.equal(summary.toolCalls[0].ok, false);
	assert.equal(summary.toolCalls[1].ok, true);
	const rule = { id: "t", mustCall: "typecheck", evidence: "x" };
	assert.equal(trace.evaluateTrace(rule, summary, "").pass, false);
	const anonymous = trace.summarizeTrajectory([assistant(call("bash", { command: "npm run typecheck" }))]);
	assert.equal(anonymous.toolCalls[0].ok, false);
});

test("a rule store that exists but cannot be read is reported, not treated as empty", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-trace-"));
	try {
		await mkdir(join(dir, "contracts", "trace.jsonl"), { recursive: true });
		await assert.rejects(() => trace.readTraceRules(dir));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
