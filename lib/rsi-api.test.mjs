import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { rsiArchive, rsiDelete, rsiList, rsiRunConsolidate, rsiStatus, rsiUpdate } = await jiti.import("./rsi-api.ts");
const { appendExperience, createExperience, experienceFilePath, listPending, loadArchive, saveArchive, writePending } = await jiti.import(
  "./pi-rsi/store.ts",
);

const NOW = new Date("2026-01-01T00:00:00.000Z");
const CONSOLIDATE_CONFIG = {
  maxActive: 500,
  mergeThreshold: 0.65,
  pendingTtlDays: 7,
  pendingMax: 50,
  maxPerSession: 3,
  timeoutMs: 1_000,
};
const REPLAY_JSON =
  '[{"kind":"fact","tags":["replay"],"trigger":"replayed trigger","action":"replayed action","evidence":"","bounds":"only in replay"}]';

function makeExperience(overrides = {}) {
  const base = createExperience(
    {
      kind: "procedure",
      tags: [],
      trigger: "trigger",
      action: "action",
      evidence: "evidence",
      bounds: "bounds",
    },
    NOW,
  );
  return { ...base, ...overrides };
}

async function seed(dir, experiences) {
  for (const experience of experiences) await appendExperience(experienceFilePath(dir), experience);
}

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), "rsi-api-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("rsiStatus counts active, archived, and pending work", async () => {
  await withStore(async (dir) => {
    const strong = makeExperience({ trigger: "strong", weight: 0.9 });
    const weak = makeExperience({ trigger: "weak", weight: 0.3 });
    const inactive = { ...makeExperience({ trigger: "inactive" }), weight: 0 };
    await seed(dir, [strong, weak, inactive]);
    await saveArchive(dir, [makeExperience({ trigger: "archived" })]);
    await writePending(dir, {
      digest: "digest",
      errors: [],
      cwd: dir,
      reason: "network",
      origin: "test",
      createdAt: NOW.toISOString(),
    });

    const status = await rsiStatus(dir);
    assert.equal(status.total, 3);
    assert.equal(status.active, 2);
    assert.equal(status.archived, 1);
    assert.equal(status.pending, 1);
    assert.deepEqual(
      status.top.map((experience) => experience.id),
      [strong.id, weak.id],
    );
  });
});

test("rsiList filters by kind, tag, query, and limit", async () => {
  await withStore(async (dir) => {
    const build = makeExperience({
      kind: "procedure",
      tags: ["Windows", "build"],
      trigger: "clean the next cache before build",
      weight: 0.8,
    });
    const failure = makeExperience({
      kind: "failure",
      tags: ["build"],
      trigger: "symlink creation fails on Windows",
      weight: 0.6,
    });
    const fact = makeExperience({ kind: "fact", tags: ["misc"], trigger: "unrelated note", weight: 0.4 });
    const inactive = { ...makeExperience({ kind: "fact", tags: ["build"], trigger: "old build note" }), weight: 0 };
    await seed(dir, [build, failure, fact, inactive]);

    assert.deepEqual(
      (await rsiList(dir)).map((experience) => experience.id),
      [build.id, failure.id, fact.id],
    );
    assert.deepEqual(
      (await rsiList(dir, { kind: "failure" })).map((experience) => experience.id),
      [failure.id],
    );
    assert.deepEqual(
      (await rsiList(dir, { tag: "windows" })).map((experience) => experience.id),
      [build.id],
    );
    assert.deepEqual(
      (await rsiList(dir, { query: "cache" })).map((experience) => experience.id),
      [build.id],
    );
    assert.deepEqual(
      (await rsiList(dir, { tag: "build", limit: 1 })).map((experience) => experience.id),
      [build.id],
    );
    assert.equal((await rsiList(dir, { includeInactive: true, limit: 10 })).length, 4);
    assert.deepEqual(await rsiList(dir, { query: "no-such-token" }), []);
  });
});

test("rsiUpdate redacts text fields and clamps weight", async () => {
  await withStore(async (dir) => {
    const experience = makeExperience();
    await seed(dir, [experience]);
    const secret = "sk-abcdefghijklmnopqrstuvwx1234";

    const updated = await rsiUpdate(
      dir,
      experience.id,
      {
        trigger: `Use ${secret} to authenticate`,
        tags: [secret, "auth"],
        action: "Authorization: Bearer abcdef",
        weight: 7,
      },
      new Date("2026-02-02T00:00:00.000Z"),
    );
    assert.ok(updated);
    assert.equal(updated.id, experience.id);
    assert.equal(updated.weight, 1);
    assert.equal(updated.updatedAt, "2026-02-02T00:00:00.000Z");
    assert.match(updated.trigger, /<redacted:key>/);
    assert.deepEqual(updated.tags, ["<redacted:key>", "auth"]);
    assert.equal(updated.action, "Authorization: Bearer <redacted>");

    const stored = await readFile(experienceFilePath(dir), "utf8");
    assert.ok(!stored.includes(secret));
    assert.match(stored, /<redacted:key>/);

    assert.equal(await rsiUpdate(dir, "missing", { weight: 0.5 }), undefined);
    await assert.rejects(() => rsiUpdate(dir, experience.id, { kind: "bogus" }), /invalid experience kind/);
  });
});

test("rsiUpdate resolves aliases and keeps stats", async () => {
  await withStore(async (dir) => {
    const experience = makeExperience({ aliases: ["old-name"] });
    experience.stats = { injected: 2, adopted: 1, succeeded: 3, failed: 1 };
    await seed(dir, [experience]);

    const updated = await rsiUpdate(dir, "old-name", { bounds: "only on Windows" });
    assert.ok(updated);
    assert.equal(updated.id, experience.id);
    assert.deepEqual(updated.stats, { injected: 2, adopted: 1, succeeded: 3, failed: 1 });
    assert.equal((await rsiList(dir))[0].bounds, "only on Windows");
  });
});

test("rsiDelete removes active experiences only once", async () => {
  await withStore(async (dir) => {
    const keep = makeExperience({ trigger: "keep" });
    const drop = makeExperience({ trigger: "drop", aliases: ["drop-alias"] });
    await seed(dir, [keep, drop]);

    assert.equal(await rsiDelete(dir, "drop-alias"), true);
    assert.deepEqual(
      (await rsiList(dir)).map((experience) => experience.id),
      [keep.id],
    );
    assert.equal(await rsiDelete(dir, drop.id), false);
  });
});

test("concurrent updates do not lose each other", async () => {
  await withStore(async (dir) => {
    const first = makeExperience({ trigger: "first" });
    const second = makeExperience({ trigger: "second" });
    await seed(dir, [first, second]);

    await Promise.all([
      rsiUpdate(dir, first.id, { weight: 0.5 }),
      rsiUpdate(dir, second.id, { weight: 0.5 }),
    ]);

    const list = await rsiList(dir);
    assert.equal(list.length, 2);
    const weights = new Map(list.map((experience) => [experience.id, experience.weight]));
    assert.equal(weights.get(first.id), 0.5);
    assert.equal(weights.get(second.id), 0.5);
  });
});

test("rsiRunConsolidate previews without touching pending work or the store", async () => {
  await withStore(async (dir) => {
    const experience = makeExperience({ trigger: "keep me" });
    await seed(dir, [experience]);
    await writePending(dir, {
      digest: "digest",
      errors: [],
      cwd: dir,
      reason: "network",
      origin: "test",
      createdAt: NOW.toISOString(),
    });
    let called = false;

    const result = await rsiRunConsolidate(dir, {
      config: CONSOLIDATE_CONFIG,
      dryRun: true,
      complete: async () => {
        called = true;
        return REPLAY_JSON;
      },
    });

    assert.equal(called, false);
    assert.deepEqual(result.pending, { attempted: 0, processed: 0, kept: 1, skipped: 0, experiences: 0 });
    assert.equal(result.plan.active, 1);
    assert.equal((await listPending(dir)).length, 1);
    assert.deepEqual((await rsiList(dir)).map((item) => item.id), [experience.id]);
  });
});

test("rsiRunConsolidate replays pending work before merging, and keeps failures queued", async () => {
  await withStore(async (dir) => {
    await seed(dir, [makeExperience({ trigger: "existing" })]);
    await writePending(dir, {
      digest: "ok",
      errors: [],
      cwd: dir,
      reason: "network",
      origin: "test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await writePending(dir, {
      digest: "bad",
      errors: [],
      cwd: dir,
      reason: "parse",
      origin: "test",
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    const result = await rsiRunConsolidate(dir, {
      config: CONSOLIDATE_CONFIG,
      now: () => new Date("2026-01-05T00:00:00.000Z"),
      complete: async ({ prompt }) => {
        if (prompt.includes("bad")) throw new Error("model down");
        return REPLAY_JSON;
      },
    });

    assert.equal(result.pending.attempted, 2);
    assert.equal(result.pending.processed, 1);
    assert.equal(result.pending.kept, 1);
    assert.equal(result.pending.experiences, 1);
    assert.equal(result.plan.active, 2);
    const remaining = await listPending(dir);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].item.digest, "bad");
    assert.ok((await rsiList(dir)).some((item) => item.trigger === "replayed trigger"));
  });
});

test("rsiRunConsolidate keeps pending work when no model is available", async () => {
  await withStore(async (dir) => {
    await seed(dir, [makeExperience({ trigger: "existing" })]);
    await writePending(dir, {
      digest: "digest",
      errors: [],
      cwd: dir,
      reason: "no-model",
      origin: "test",
      createdAt: NOW.toISOString(),
    });

    const result = await rsiRunConsolidate(dir, { config: CONSOLIDATE_CONFIG });
    assert.equal(result.pending.error, "no model available for extraction");
    assert.equal(result.pending.kept, 1);
    assert.equal((await listPending(dir)).length, 1);
  });
});

test("rsiArchive moves one experience to the archive and keeps its counters", async () => {
  await withStore(async (dir) => {
    const keep = makeExperience({ trigger: "keep" });
    const zombie = {
      ...makeExperience({ trigger: "zombie" }),
      stats: { injected: 9, adopted: 0, succeeded: 0, failed: 0 },
    };
    await seed(dir, [keep, zombie]);
    await saveArchive(dir, [makeExperience({ trigger: "already-archived" })]);

    const archived = await rsiArchive(dir, zombie.id, new Date("2026-02-01T00:00:00.000Z"));

    assert.equal(archived?.id, zombie.id);
    assert.deepEqual(archived?.stats, { injected: 9, adopted: 0, succeeded: 0, failed: 0 });
    const active = await rsiList(dir);
    assert.deepEqual(active.map((item) => item.trigger), ["keep"]);
    const archive = await loadArchive(dir);
    assert.deepEqual(archive.map((item) => item.trigger).sort(), ["already-archived", "zombie"]);
  });
});

test("rsiArchive reports an unknown id instead of writing", async () => {
  await withStore(async (dir) => {
    await seed(dir, [makeExperience({ trigger: "keep" })]);
    assert.equal(await rsiArchive(dir, "no-such-id"), undefined);
    assert.equal((await rsiList(dir)).length, 1);
    assert.deepEqual(await loadArchive(dir), []);
  });
});
