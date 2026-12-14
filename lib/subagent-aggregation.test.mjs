import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateRuns,
  formatAggregatedReport,
  statusOrder,
  summarizeRuns,
} from "./subagent-aggregation.ts";

function run(overrides = {}) {
  return {
    sessionId: "s1",
    sessionPath: "/tmp/s1.jsonl",
    parentSessionId: "root",
    parentToolCallId: "tc1",
    profile: "general-purpose",
    description: "Task A",
    task: "do A",
    runInBackground: false,
    status: "completed",
    createdAt: "2026-01-01T00:00:00Z",
    completedAt: "2026-01-01T00:01:00Z",
    result: "A done",
    ...overrides,
  };
}

test("empty batch reports empty honestly", () => {
  const report = aggregateRuns([]);
  assert.equal(report.status, "empty");
  assert.equal(report.total, 0);
  assert.match(formatAggregatedReport(report), /No subagent runs were found/);
});

test("all completed => complete, results attributable and ordered by completion time", () => {
  const runs = [
    run({ sessionId: "s2", description: "Task B", result: "B done", completedAt: "2026-01-01T00:03:00Z" }),
    run({ sessionId: "s1", description: "Task A", result: "A done", completedAt: "2026-01-01T00:02:00Z" }),
  ];
  const report = aggregateRuns(runs);
  assert.equal(report.status, "complete");
  assert.equal(report.counts.completed, 2);
  assert.deepEqual(report.finished.map((r) => r.sessionId), ["s1", "s2"]);

  const text = summarizeRuns(runs);
  assert.match(text, /2 completed/);
  assert.ok(text.indexOf("Task A") < text.indexOf("Task B"), "A finishes first");
  assert.match(text, /A done/);
  assert.match(text, /B done/);
  assert.match(text, /All delegated tasks succeeded/);
});

test("success + failure => partial, never claims full success", () => {
  const runs = [
    run({ sessionId: "s1", description: "OK task" }),
    run({ sessionId: "s2", status: "failed", description: "Bad task", error: "boom", completedAt: "2026-01-01T00:02:00Z" }),
  ];
  const report = aggregateRuns(runs);
  assert.equal(report.status, "partial");
  assert.equal(report.counts.failed, 1);
  assert.deepEqual(report.flags, ["1 failed"]);
  const text = formatAggregatedReport(report);
  assert.match(text, /Error: boom/);
  assert.match(text, /do not claim full success/);
});

test("aborted and interrupted are counted and surfaced", () => {
  const runs = [
    run({ sessionId: "s1", status: "aborted", completedAt: "2026-01-01T00:02:00Z" }),
    run({ sessionId: "s2", status: "interrupted", completedAt: "2026-01-01T00:03:00Z" }),
  ];
  const report = aggregateRuns(runs);
  assert.equal(report.status, "partial");
  assert.equal(report.counts.aborted, 1);
  assert.equal(report.counts.interrupted, 1);
  assert.match(formatAggregatedReport(report), /Aborted before completion/);
  assert.match(formatAggregatedReport(report), /Interrupted \(session ended mid-run\)/);
});

test("running/queued/starting count as pending and block 'done'", () => {
  const runs = [
    run({ sessionId: "s1" }),
    run({ sessionId: "s2", status: "running", completedAt: undefined, result: undefined }),
    run({ sessionId: "s3", status: "queued", completedAt: undefined, result: undefined }),
    run({ sessionId: "s4", status: "starting", completedAt: undefined, result: undefined }),
  ];
  const report = aggregateRuns(runs);
  assert.equal(report.status, "in-progress");
  assert.equal(report.pending.length, 3);
  assert.equal(report.finished.length, 1);
  const text = formatAggregatedReport(report);
  assert.match(text, /3 still running/);
  assert.match(text, /do not claim the work is done/);
  assert.match(text, /Call collect_subagent_results again/);
});

test("no-result completed run does not fabricate content", () => {
  const text = summarizeRuns([run({ result: "" })]);
  assert.match(text, /\(no result text\)/);
});

test("statusOrder is a total order over terminal-before-pending", () => {
  assert.ok(statusOrder("failed") < statusOrder("completed"));
  assert.ok(statusOrder("completed") < statusOrder("running"));
  assert.ok(statusOrder("running") < statusOrder("queued"));
});
