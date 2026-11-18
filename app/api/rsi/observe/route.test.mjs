import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-observe-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");
const { summarizeExperiences } = await jiti.import("@/lib/rsi-observe.ts");
const store = await jiti.import("@/lib/pi-rsi/store.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

// Fixtures must be relative to the real clock: the route aggregates with
// `new Date()`, so hard-coded dates drift out of the week/month decay buckets.
const NOW = new Date();
const daysAgo = (days) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

function makeExperience(overrides = {}) {
  const base = store.createExperience(
    { kind: "procedure", tags: [], trigger: "trigger", action: "action", evidence: "evidence", bounds: "bounds" },
    NOW,
  );
  return { ...base, ...overrides };
}

test("GET on an empty store reports zeroes", async () => {
  const body = await (await GET()).json();
  assert.equal(body.totals.active, 0);
  assert.equal(body.totals.conversion, 0);
  assert.deepEqual(body.zombies, []);
});

test("GET returns exactly what the pure aggregator computes", async () => {
  const used = {
    ...makeExperience({ trigger: "used", updatedAt: daysAgo(1) }),
    stats: { injected: 10, adopted: 4, succeeded: 3, failed: 1 },
  };
  const zombie = {
    ...makeExperience({ trigger: "zombie", updatedAt: daysAgo(60) }),
    stats: { injected: 5, adopted: 0, succeeded: 0, failed: 0 },
  };
  await store.rewriteExperiences(store.experienceFilePath(dir), [used, zombie]);

  const body = await (await GET()).json();

  assert.equal(body.totals.active, 2);
  assert.equal(body.totals.injected, 15);
  assert.equal(body.totals.adopted, 4);
  assert.deepEqual(body.zombies.map((row) => row.trigger), ["zombie"]);
  assert.deepEqual(body.thresholds, { minInjected: 3, zombieAfter: 3 });
  // Buckets are age-based: the fresh row lands in "week", the untouched one in "older".
  assert.deepEqual(body.decay.map((bucket) => bucket.bucket), ["week", "older"]);

  // Same numbers as the function the panel's unit tests exercise (modulo `now`).
  const expected = summarizeExperiences([used, zombie], { now: new Date() });
  assert.deepEqual(
    { ...body.totals },
    { ...expected.totals },
  );
  assert.deepEqual(body.zombies.map((row) => row.id), expected.zombies.map((row) => row.id));
});
