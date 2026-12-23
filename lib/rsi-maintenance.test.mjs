import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  pendingReportPath,
  readPendingReport,
  retryPendingExperiences,
  writePendingReport,
} = await jiti.import("./rsi-maintenance.ts");
const { createExperience, appendExperience, experienceFilePath, listPending, writePending } = await jiti.import(
  "./pi-rsi/store.ts",
);

const NOW = new Date("2026-03-01T00:00:00.000Z");
const CONFIG = {
  maxPerSession: 3,
  timeoutMs: 1_000,
  mergeThreshold: 0.65,
  pendingTtlDays: 7,
  pendingMax: 50,
};
const REPLAY_JSON =
  '[{"kind":"procedure","tags":["replay"],"trigger":"replayed trigger","action":"replayed action","evidence":"","bounds":"only in replay"}]';

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "rsi-maintenance-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function queue(dir, digest, createdAt) {
  return writePending(dir, {
    digest,
    errors: [],
    cwd: dir,
    reason: "network",
    origin: "test",
    createdAt,
  });
}

test("replays pending extractions, removes successes, and keeps failures", async () => {
  await withDir(async (dir) => {
    await queue(dir, "good", "2026-03-01T00:00:00.000Z");
    await queue(dir, "bad", "2026-03-01T00:00:01.000Z");

    const result = await retryPendingExperiences(dir, {
      config: CONFIG,
      complete: async ({ prompt }) => {
        if (prompt.includes("bad")) throw new Error("model down");
        return REPLAY_JSON;
      },
    }, NOW);

    assert.equal(result.attempted, 2);
    assert.equal(result.processed, 1);
    assert.equal(result.kept, 1);
    assert.equal(result.failures?.length, 1, "a kept entry carries the reason it failed");
    assert.equal(result.failures[0].createdAt, "2026-03-01T00:00:01.000Z");
    assert.match(result.failures[0].error, /model down/);
    assert.equal(result.experiences, 1);
    assert.equal((await listPending(dir)).length, 1);
  });
});

test("bounds one run with max and leaves no-model queues untouched", async () => {
  await withDir(async (dir) => {
    await queue(dir, "one", "2026-03-01T00:00:00.000Z");
    await queue(dir, "two", "2026-03-01T00:00:01.000Z");
    await queue(dir, "three", "2026-03-01T00:00:02.000Z");

    const noModel = await retryPendingExperiences(dir, { config: CONFIG }, NOW);
    assert.equal(noModel.error, "no model available for extraction");
    assert.equal(noModel.kept, 3);
    assert.equal((await listPending(dir)).length, 3);

    const limited = await retryPendingExperiences(dir, {
      config: CONFIG,
      max: 1,
      complete: async () => REPLAY_JSON,
    }, NOW);
    assert.equal(limited.attempted, 1);
    assert.equal(limited.processed, 1);
    assert.equal(limited.skipped, 2);
    assert.equal((await listPending(dir)).length, 2);
  });
});

test("an extraction with no usable experience is archived instead of retried", async () => {
  await withDir(async (dir) => {
    await queue(dir, "empty", "2026-03-01T00:00:00.000Z");
    const result = await retryPendingExperiences(dir, {
      config: CONFIG,
      complete: async () => "[]",
    }, NOW);
    assert.equal(result.attempted, 1);
    assert.equal(result.processed, 1);
    assert.equal(result.kept, 0);
    assert.equal(result.experiences, 0);
    assert.equal(result.noExperience, 1);
    assert.equal(result.failures, undefined);
    assert.equal((await listPending(dir)).length, 0, "a valid empty verdict is settled, not left in the queue");
    const archived = await readdir(join(dir, "archive", "pending"));
    assert.equal(archived.length, 1, "the episode is preserved in the archive");
    assert.equal(JSON.parse(await readFile(join(dir, "archive", "pending", archived[0]), "utf8")).digest, "empty");
  });
});

test("replay merges into the store instead of appending duplicates", async () => {
  await withDir(async (dir) => {
    const existing = createExperience(
      {
        kind: "procedure",
        tags: ["replay"],
        trigger: "replayed trigger",
        action: "replayed action",
        evidence: "",
        bounds: "only in replay",
        originCwd: dir,
      },
      NOW,
    );
    await appendExperience(experienceFilePath(dir), existing);
    await queue(dir, "good", NOW.toISOString());

    const result = await retryPendingExperiences(dir, {
      config: CONFIG,
      complete: async () => REPLAY_JSON,
    }, NOW);

    assert.equal(result.processed, 1);
    const { loadExperiences } = await jiti.import("./pi-rsi/store.ts");
    const list = await loadExperiences(experienceFilePath(dir));
    assert.equal(list.length, 1);
    assert.equal(list[0].id, existing.id);
  });
});

test("writes and reads the pending report atomically", async () => {
  await withDir(async (dir) => {
    assert.equal(await readPendingReport(dir), undefined);
    const report = await writePendingReport(
      dir,
      {
        attempted: 2,
        processed: 1,
        kept: 1,
        skipped: 0,
        experiences: 3,
        failures: [{ createdAt: "2026-03-01T00:00:01.000Z", error: "model down" }],
      },
      NOW,
    );
    assert.equal(pendingReportPath(dir), join(dir, "rsi-pending-report.json"));
    assert.deepEqual(await readPendingReport(dir), report);
    assert.deepEqual((await readPendingReport(dir))?.failures, [
      { createdAt: "2026-03-01T00:00:01.000Z", error: "model down" },
    ]);
    assert.equal(report.at, NOW.toISOString());
  });
});
