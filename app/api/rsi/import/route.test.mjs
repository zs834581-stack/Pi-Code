import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-import-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { POST } = await jiti.import("./route.ts");
const exportRoute = await jiti.import("../export/route.ts");
const store = await jiti.import("@/lib/pi-rsi/store.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-10-28T12:00:00.000Z");

function makeExperience(overrides = {}) {
  return {
    ...store.createExperience(
      { kind: "procedure", tags: ["build"], trigger: "trigger", action: "action", evidence: "evidence", bounds: "" },
      NOW,
    ),
    ...overrides,
  };
}

const post = (body) => new Request("http://localhost/api/rsi/import", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

const exportAs = (query = "") => new Request(`http://localhost/api/rsi/export${query}`);

async function withDir(target, run) {
  process.env.PI_RSI_DIR = target;
  try {
    return await run();
  } finally {
    process.env.PI_RSI_DIR = dir;
  }
}

async function storeRows(target) {
  return store.loadExperiences(store.experienceFilePath(target));
}

test("round trip: export from one store, import into an empty one", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-rsi-rt-src-"));
  const target = await mkdtemp(join(tmpdir(), "pi-rsi-rt-dst-"));
  const seeded = [
    makeExperience({ id: "exp_one", trigger: "one", weight: 0.8 }),
    makeExperience({ id: "exp_two", trigger: "two", weight: 0.4 }),
  ];
  await store.rewriteExperiences(store.experienceFilePath(source), seeded);

  try {
    const exported = await withDir(source, async () => (await exportRoute.GET(exportAs())).json());
    const response = await withDir(target, () => POST(post({ experiences: exported.experiences })));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.added, 2);
    assert.equal(body.before, 0);
    assert.equal(body.after, 2);

    const landed = await storeRows(target);
    assert.deepEqual(landed.map((row) => row.id), seeded.map((row) => row.id));
    assert.deepEqual(landed.map((row) => row.weight), seeded.map((row) => row.weight));
    assert.deepEqual(landed.map((row) => row.trigger), seeded.map((row) => row.trigger));
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test("importing the same file twice reports the duplicates and leaves the file byte-identical", async () => {
  const text = `${JSON.stringify(makeExperience({ id: "exp_dup" }))}\n`;
  const first = await (await POST(post({ text }))).json();
  assert.equal(first.added, 1);

  const before = await readFile(store.experienceFilePath(dir), "utf8");
  const second = await (await POST(post({ text }))).json();
  assert.equal(second.added, 0);
  assert.equal(second.duplicate, 1);
  assert.equal(await readFile(store.experienceFilePath(dir), "utf8"), before);
});

test("a truncated line is skipped and the rest still imports", async () => {
  const text = [
    JSON.stringify(makeExperience({ id: "exp_ok_1", trigger: "first" })),
    '{"id":"exp_broken","kind":"proc',
    JSON.stringify(makeExperience({ id: "exp_ok_2", trigger: "second" })),
  ].join("\n");

  const body = await (await POST(post({ text }))).json();
  assert.equal(body.added, 2);
  assert.equal(body.skippedInvalid, 1);
  assert.ok((await storeRows(dir)).some((row) => row.id === "exp_ok_1"));
  assert.ok((await storeRows(dir)).some((row) => row.id === "exp_ok_2"));
});

test("an id clash with different content keeps both rows and reports the rename", async () => {
  const local = makeExperience({ id: "exp_clash", trigger: "what this machine learned" });
  await store.rewriteExperiences(store.experienceFilePath(dir), [local]);

  const body = await (await POST(post({
    experiences: [makeExperience({ id: "exp_clash", trigger: "what the other machine learned" })],
  }))).json();
  assert.equal(body.added, 0);
  assert.equal(body.duplicate, 0);
  assert.equal(body.renamed.length, 1);
  assert.equal(body.renamed[0].from, "exp_clash");

  const rows = await storeRows(dir);
  assert.equal(rows.length, 2);
  const localRow = rows.find((row) => row.id === "exp_clash");
  assert.equal(localRow.trigger, "what this machine learned", "the local lesson is never overwritten");
  const renamed = rows.find((row) => row.id === body.renamed[0].to);
  assert.equal(renamed.trigger, "what the other machine learned");
});

test("replace rebuilds the store from the file and archives what was there", async () => {
  await store.rewriteExperiences(store.experienceFilePath(dir), [
    makeExperience({ id: "exp_old_a", trigger: "old a" }),
    makeExperience({ id: "exp_old_b", trigger: "old b" }),
  ]);

  const body = await (await POST(post({
    mode: "replace",
    experiences: [makeExperience({ id: "exp_new", trigger: "new" })],
  }))).json();
  assert.equal(body.mode, "replace");
  assert.equal(body.before, 2);
  assert.equal(body.after, 1);
  assert.equal(typeof body.archivedTo, "string");

  const rows = await storeRows(dir);
  assert.deepEqual(rows.map((row) => row.id), ["exp_new"]);

  const archived = await readFile(body.archivedTo, "utf8");
  const ids = archived.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line).id);
  assert.deepEqual(ids, ["exp_old_a", "exp_old_b"], "the replaced store is recoverable");
  assert.ok((await readdir(join(dir, "archive"))).some((name) => name.startsWith("replaced-")));
});

test("dryRun answers with the same counts and writes nothing", async () => {
  const empty = await mkdtemp(join(tmpdir(), "pi-rsi-dry-"));
  try {
    const body = await withDir(empty, async () => (await POST(post({
      dryRun: true,
      text: JSON.stringify(makeExperience({ id: "exp_dry" })),
    }))).json());
    assert.equal(body.dryRun, true);
    assert.equal(body.added, 1);
    assert.deepEqual(await storeRows(empty), []);
    assert.deepEqual(await readdir(empty).catch(() => []), []);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test("a bad request is refused with a reason instead of an empty import", async () => {
  const noBody = await POST(post({}));
  assert.equal(noBody.status, 400);
  assert.match((await noBody.json()).error, /Expected \{ text \} or \{ experiences \}/);

  const badMode = await POST(post({ text: "", mode: "overwrite" }));
  assert.equal(badMode.status, 400);
  assert.match((await badMode.json()).error, /Unknown mode/);

  const badShape = await POST(post(42));
  assert.equal(badShape.status, 400);

  const notJson = await POST(post("not json"));
  assert.equal(notJson.status, 400);
  assert.match((await notJson.json()).error, /Invalid JSON body/);
});

test("an envelope from a newer build is refused, not partly imported", async () => {
  const response = await POST(post({ experiences: [{ version: 99 }] }));
  // `experiences` is an array here, so the version check does not apply; the row is
  // just invalid. The version guard is exercised through the text form below.
  assert.equal(response.status, 200);
  assert.equal((await response.json()).skippedInvalid, 1);

  const textForm = await POST(post({ text: JSON.stringify({ version: 99, experiences: [] }) }));
  assert.equal(textForm.status, 415);
  assert.match((await textForm.json()).error, /newer than this build/);
});
