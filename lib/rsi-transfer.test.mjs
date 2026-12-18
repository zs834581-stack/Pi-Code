import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  TRANSFER_VERSION,
  exportBundle,
  exportFileName,
  planMerge,
  readImportRows,
  sanitizeForTransfer,
  serializeJsonl,
  summarize,
} = await jiti.import("./rsi-transfer.ts");

const NOW = new Date("2026-10-28T12:00:00.000Z");

function experience(overrides = {}) {
  return {
    id: "exp_a",
    kind: "procedure",
    tags: ["build"],
    trigger: "flaky build fails on CI",
    action: "rerun pnpm install before the suite",
    evidence: "hit twice",
    bounds: "",
    aliases: [],
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    stats: { injected: 4, adopted: 2, succeeded: 1, failed: 1 },
    maxWeight: 1,
    weight: 0.7,
    ...overrides,
  };
}

test("an export bundle carries a version and timestamp, and never changes the rows", () => {
  const list = [experience()];
  const bundle = exportBundle(list, NOW);
  assert.equal(bundle.version, TRANSFER_VERSION);
  assert.equal(bundle.exportedAt, NOW.toISOString());
  assert.deepEqual(bundle.experiences, list);
  // The bundle is a copy: editing it must not touch the caller's store.
  bundle.experiences[0].trigger = "changed";
  assert.equal(list[0].trigger, "flaky build fails on CI");
});

test("text leaving the machine goes through the extractor's redaction rules", () => {
  const dirty = experience({
    trigger: "deploy with Authorization: Bearer abcdef123456 and sk-abcdefghijklmnopqrstuvwx",
    action: "mail ops@example.com",
    tags: ["build", "ghp_abcdefghijklmnopqrstuvwxyz01"],
    originCwd: "C:\\Users\\anyone\\repo",
  });
  const clean = sanitizeForTransfer(dirty);
  assert.match(clean.trigger, /Authorization: Bearer <redacted>/);
  assert.doesNotMatch(clean.trigger, /sk-abcdefghijklmnopqrstuvwx/);
  assert.equal(clean.action, "mail <email>");
  assert.ok(clean.tags.every((tag) => !tag.includes("ghp_")));
  assert.equal(clean.originCwd, "C:\\Users\\<user>\\repo");
  // Idempotent: importing an already-redacted row changes nothing.
  assert.deepEqual(sanitizeForTransfer(clean), clean);
});

test("JSONL round-trips through the reader", () => {
  const list = [experience(), experience({ id: "exp_b", trigger: "second" })];
  const text = serializeJsonl(exportBundle(list, NOW).experiences);
  assert.equal(text.split("\n").filter((line) => line.length > 0).length, 2);
  const { rows, skippedInvalid } = readImportRows(text);
  assert.equal(skippedInvalid, 0);
  assert.deepEqual(rows.map((row) => row.id), ["exp_a", "exp_b"]);
});

test("a truncated line is counted, not fatal", () => {
  const text = [
    JSON.stringify(experience({ id: "exp_a" })),
    '{"id":"exp_b","kind":"proc',
    JSON.stringify(experience({ id: "exp_c" })),
    "",
  ].join("\n");
  const { rows, skippedInvalid } = readImportRows(text);
  assert.equal(skippedInvalid, 1);
  assert.deepEqual(rows.map((row) => row.id), ["exp_a", "exp_c"]);
});

test("the reader accepts an envelope, a bare array, a single object and JSONL", () => {
  const row = experience();
  assert.deepEqual(readImportRows({ version: 1, experiences: [row] }).rows, [row]);
  assert.deepEqual(readImportRows([row]).rows, [row]);
  assert.deepEqual(readImportRows(JSON.stringify({ version: 1, experiences: [row] })).rows, [row]);
  assert.deepEqual(readImportRows(JSON.stringify([row])).rows, [row]);
  // One JSON object is the one-line JSONL case.
  assert.deepEqual(readImportRows(JSON.stringify(row)).rows, [row]);
  assert.deepEqual(readImportRows("").rows, []);
});

test("an export from a newer build is refused instead of half-read", () => {
  assert.throws(() => readImportRows({ version: TRANSFER_VERSION + 1, experiences: [] }), /newer than this build/);
  assert.throws(() => readImportRows(JSON.stringify({ version: TRANSFER_VERSION + 1, experiences: [] })), /newer than this build/);
  // Anything that is not rows at all is an error, not an empty import.
  assert.throws(() => readImportRows(42), /Expected an export object/);
});

test("importing into an empty store adds every valid row", () => {
  const plan = planMerge([], [experience({ id: "exp_a" }), experience({ id: "exp_b" })], { now: NOW });
  assert.equal(plan.added, 2);
  assert.equal(plan.duplicate, 0);
  assert.deepEqual(plan.next.map((row) => row.id), ["exp_a", "exp_b"]);
  assert.deepEqual(summarize(plan), { added: 2, duplicate: 0, skippedInvalid: 0, renamed: [] });
});

test("importing the same file twice adds nothing and leaves the store alone", () => {
  const first = planMerge([], [experience()], { now: NOW });
  const second = planMerge(first.next, [experience()], { now: NOW });
  assert.equal(second.added, 0);
  assert.equal(second.duplicate, 1);
  assert.deepEqual(second.next, first.next);
});

test("a duplicate keeps the higher weight but never overwrites local counters", () => {
  const local = experience({ weight: 0.3 });
  const remote = experience({ weight: 0.9 });
  const plan = planMerge([local], [remote], { now: NOW });
  assert.equal(plan.added, 0);
  assert.equal(plan.duplicate, 1);
  assert.equal(plan.next[0].weight, 0.9);
  // Our stats describe what happened here; the remote counters must not replace them.
  assert.deepEqual(plan.next[0].stats, local.stats);

  // The other direction: a weaker remote row must not lower a strong local weight.
  const weaker = planMerge([experience({ weight: 1 })], [experience({ weight: 0.2 })], { now: NOW });
  assert.equal(weaker.next[0].weight, 1);
});

test("same id, different lesson: the incoming row is renamed and both survive", () => {
  const local = experience({ trigger: "local lesson" });
  const remote = experience({ trigger: "remote lesson" });
  const plan = planMerge([local], [remote], { now: NOW, newId: () => "exp_renamed" });
  assert.equal(plan.added, 0);
  assert.equal(plan.duplicate, 0);
  assert.deepEqual(plan.renamed, [{ from: "exp_a", to: "exp_renamed" }]);
  assert.deepEqual(plan.next.map((row) => row.id), ["exp_a", "exp_renamed"]);
  // The local row is untouched and the renamed copy carries the remote content.
  assert.equal(plan.next[0].trigger, "local lesson");
  assert.equal(plan.next[1].trigger, "remote lesson");
  assert.deepEqual(plan.next[1].aliases, []);
});

test("a rename allocator that keeps colliding still terminates with a free id", () => {
  let attempt = 0;
  const plan = planMerge([experience({ trigger: "local lesson" })], [experience({ trigger: "remote lesson" })], {
    now: NOW,
    // First offer is already taken; the second one is free.
    newId: () => (attempt++ === 0 ? "exp_a" : "exp_free"),
  });
  assert.equal(plan.renamed.length, 1);
  assert.deepEqual(plan.renamed[0], { from: "exp_a", to: "exp_free" });
  assert.deepEqual(plan.next.map((row) => row.id), ["exp_a", "exp_free"]);
});

test("rows that are not experiences are counted, not fatal", () => {
  const plan = planMerge([], [experience(), { id: "exp_broken" }, null, "nope"], { now: NOW });
  assert.equal(plan.added, 1);
  assert.equal(plan.skippedInvalid, 3);
});

test("the download name is stable, filesystem-safe and matches what import reads", () => {
  const name = exportFileName(NOW);
  assert.match(name, /^pi-rsi-experiences-\d{8}-\d{6}\.jsonl$/);
  assert.equal(name, "pi-rsi-experiences-20261028-120000.jsonl");
});

test("an incoming id that collides with a local alias is detected as that lesson", () => {
  const local = experience({ id: "exp_a", aliases: ["legacy_a"], trigger: "local lesson" });
  const same = experience({ id: "legacy_a", trigger: "local lesson" });
  const dup = planMerge([local], [same], { now: NOW });
  assert.equal(dup.duplicate, 1, "the alias names the existing lesson, so equal content is a duplicate");
  assert.equal(dup.added, 0);

  const other = experience({ id: "legacy_a", trigger: "different lesson" });
  const renamed = planMerge([local], [other], { now: NOW, newId: () => "exp_fresh" });
  assert.equal(renamed.duplicate, 0);
  assert.deepEqual(renamed.renamed, [{ from: "legacy_a", to: "exp_fresh" }], "different content is renamed off the alias");
  assert.deepEqual(renamed.next.map((row) => row.id), ["exp_a", "exp_fresh"]);
});
