import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const store = await jiti.import("./orchestrator-store.ts");

function mission(overrides = {}) {
  return {
    id: "orch-1",
    goal: "ship it",
    cwd: "/proj",
    status: "running",
    stage: "develop",
    createdAt: "2026-01-01T00:00:00.000Z",
    decomposition: "llm",
    tasks: [
      { id: "t1", description: "d", profile: "general-purpose", sessionId: null, status: "completed", result: "ok" },
    ],
    summary: "",
    testRounds: 0,
    maxTestRounds: 3,
    autoCommit: true,
    ...overrides,
  };
}

test("store: serialize/parse roundtrip keeps record fields", () => {
  const records = [{ mission: mission(), parentSessionId: "root-1", settled: false }];
  const parsed = store.parseMissionStore(store.serializeMissionStore(records));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].mission.id, "orch-1");
  assert.equal(parsed[0].parentSessionId, "root-1");
  assert.equal(parsed[0].mission.tasks[0].result, "ok");
});

test("store: parse tolerates broken and foreign payloads", () => {
  assert.deepEqual(store.parseMissionStore("{not json"), []);
  assert.deepEqual(store.parseMissionStore("{}"), []);
  assert.deepEqual(store.parseMissionStore('[{"mission":{"id":"x"}}]'), []);
});

test("store: reconcile marks unfinished missions interrupted", () => {
  const now = new Date("2026-02-01T00:00:00.000Z");
  const { records, interrupted } = store.reconcileAfterRestart([
    { mission: mission({ id: "a", status: "running" }), parentSessionId: "r" },
    { mission: mission({ id: "b", status: "planning" }), parentSessionId: "r" },
    { mission: mission({ id: "c", status: "complete", finishedAt: "2026-01-02T00:00:00.000Z" }), parentSessionId: "r", settled: true },
  ], now);

  assert.deepEqual(interrupted, ["a", "b"]);
  for (const id of ["a", "b"]) {
    const record = records.find((item) => item.mission.id === id);
    assert.equal(record.mission.status, "interrupted");
    assert.equal(record.settled, true);
    assert.equal(record.mission.finishedAt, now.toISOString());
    assert.match(record.mission.error, /重启/);
    assert.ok(record.mission.summary.length > 0);
  }
  const done = records.find((item) => item.mission.id === "c");
  assert.equal(done.mission.status, "complete");
  assert.equal(done.settled, true);
});

test("store: prune drops expired, keeps running, caps count and sorts newest first", () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const day = 86_400_000;
  const make = (id, finishedAgoDays, running = false) => ({
    mission: mission({
      id,
      status: running ? "running" : "complete",
      createdAt: new Date(now - finishedAgoDays * day).toISOString(),
      ...(running ? {} : { finishedAt: new Date(now - finishedAgoDays * day).toISOString() }),
    }),
    parentSessionId: "r",
    settled: !running,
  });

  const kept = store.pruneMissionRecords([make("old", 30), make("fresh", 1), make("live", 0, true)], now);
  assert.deepEqual(kept.map((item) => item.mission.id).sort(), ["fresh", "live"]);

  const capped = store.pruneMissionRecords(Array.from({ length: 5 }, (_, i) => make(`m${i}`, i)), now, Infinity, 3);
  assert.equal(capped.length, 3);
  assert.deepEqual(capped.map((item) => item.mission.id), ["m0", "m1", "m2"]);
});

test("store: write then read returns same missions and tolerates corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-store-"));
  try {
    const records = [{ mission: mission({ id: "p" }), parentSessionId: "root", settled: true }];
    store.writeMissionStore(records, dir);
    const back = store.readMissionStore(dir);
    assert.equal(back.length, 1);
    assert.equal(back[0].mission.id, "p");

    writeFileSync(store.missionsFilePath(dir), "garbage", "utf8");
    assert.deepEqual(store.readMissionStore(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
