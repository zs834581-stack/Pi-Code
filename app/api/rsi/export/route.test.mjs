import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-export-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");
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

const get = (query = "") => new Request(`http://localhost/api/rsi/export${query}`);

test("GET returns the envelope the import side accepts", async () => {
  const first = makeExperience({ id: "exp_one", trigger: "one" });
  const second = makeExperience({ id: "exp_two", trigger: "two" });
  await store.rewriteExperiences(store.experienceFilePath(dir), [first, second]);

  const body = await (await GET(get())).json();
  assert.equal(body.version, 1);
  assert.match(body.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(body.experiences.map((row) => row.id), ["exp_one", "exp_two"]);
});

test("?ids= narrows the export to a selection", async () => {
  const body = await (await GET(get("?ids=exp_two"))).json();
  assert.deepEqual(body.experiences.map((row) => row.id), ["exp_two"]);
  // Unknown ids are simply absent rather than an error.
  const empty = await (await GET(get("?ids=nope"))).json();
  assert.deepEqual(empty.experiences, []);
});

test("?archived=1 adds the archive, which is otherwise excluded", async () => {
  await store.saveArchive(dir, [makeExperience({ id: "exp_dead", trigger: "dead" })]);
  const without = await (await GET(get())).json();
  assert.ok(!without.experiences.some((row) => row.id === "exp_dead"));
  const withArchive = await (await GET(get("?archived=1"))).json();
  assert.ok(withArchive.experiences.some((row) => row.id === "exp_dead"));
});

test("?format=jsonl is a download: one row per line, attachment headers", async () => {
  const response = await GET(get("?format=jsonl"));
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/);
  assert.match(response.headers.get("content-disposition") ?? "", /attachment; filename="pi-rsi-experiences-\d{8}-\d{6}\.jsonl"/);
  const lines = (await response.text()).split("\n").filter((line) => line.length > 0);
  assert.deepEqual(lines.map((line) => JSON.parse(line).id), ["exp_one", "exp_two"]);
});

test("an unreadable store is a 500 with the reason, not a silent empty export", async () => {
  const broken = await mkdtemp(join(tmpdir(), "pi-rsi-export-broken-"));
  // A directory where the store file should be: reading it throws, and an export
  // that quietly returned zero experiences would look like "the store is empty".
  await mkdir(join(broken, "experience.jsonl"));
  process.env.PI_RSI_DIR = broken;
  try {
    const response = await GET(get());
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(typeof body.error, "string");
    assert.ok(body.error.length > 0, "the reason travels with the failure");
    assert.deepEqual(Object.keys(body), ["error"]);
  } finally {
    process.env.PI_RSI_DIR = dir;
    await rm(broken, { recursive: true, force: true });
  }
});

test("an empty store exports an empty list, not an error", async () => {
  const empty = await mkdtemp(join(tmpdir(), "pi-rsi-export-empty-"));
  process.env.PI_RSI_DIR = empty;
  try {
    const body = await (await GET(get())).json();
    assert.deepEqual(body.experiences, []);
    const response = await GET(get("?format=jsonl"));
    assert.equal(await response.text(), "");
  } finally {
    process.env.PI_RSI_DIR = dir;
    await rm(empty, { recursive: true, force: true });
  }
});
