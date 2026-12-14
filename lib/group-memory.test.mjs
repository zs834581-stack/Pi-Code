import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const memory = await jiti.import("./group-memory.ts");

function mission(overrides = {}) {
  return {
    id: "m1",
    goal: "ship billing",
    cwd: "/p",
    status: "complete",
    stage: "done",
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-02T00:00:00.000Z",
    decomposition: "llm",
    tasks: [],
    summary: "全部完成",
    testRounds: 1,
    maxTestRounds: 3,
    autoCommit: true,
    ...overrides,
  };
}

test("group memory: path is namespaced and sanitized", () => {
  const path = memory.groupMemoryPath("orch/a b", "C:/agent");
  assert.match(path, /groups/);
  assert.match(path, /orch_a_b/);
  assert.equal(memory.groupMemoryPath("x", "C:/agent"), join("C:/agent", "groups", "x", "MEMORY.md"));
});

test("group memory: append then read returns the entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "group-memory-"));
  try {
    memory.appendGroupMemory("g1", memory.formatMissionMemory(mission()), dir);
    const text = memory.readGroupMemory("g1", dir);
    assert.match(text, /ship billing/);
    assert.match(text, /complete/);
    assert.match(text, /全部完成/);
    assert.match(readFileSync(memory.groupMemoryPath("g1", dir), "utf8"), /ship billing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("group memory: missing group returns empty and empty writes are ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "group-memory-"));
  try {
    assert.equal(memory.readGroupMemory("", dir), "");
    assert.equal(memory.readGroupMemory("nope", dir), "");
    memory.appendGroupMemory("g2", "   ", dir);
    assert.equal(memory.readGroupMemory("g2", dir), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("group memory: trim keeps the most recent tail", () => {
  const text = `${"a".repeat(100)}\nTAIL`;
  const trimmed = memory.trimMemory(text, 20);
  assert.ok(trimmed.endsWith("TAIL"));
  assert.ok(trimmed.length <= 22);
});

test("group memory: format marks the commit when present", () => {
  const entry = memory.formatMissionMemory(mission({ commit: { status: "committed", message: "m", sha: "abcdef1234567" } }));
  assert.match(entry, /提交 abcdef12/);
});
