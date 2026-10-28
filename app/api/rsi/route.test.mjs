import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-route-test-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("./route.ts");
const { appendExperience, createExperience, experienceFilePath } = await jiti.import("@/lib/pi-rsi/store.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

const post = (body) => new Request("http://localhost/api/rsi", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body,
});

test("GET reports status and the experience list", async () => {
  const empty = await (await GET(new Request("http://localhost/api/rsi"))).json();
  assert.equal(empty.status.active, 0);
  assert.equal(empty.status.total, 0);
  assert.deepEqual(empty.experiences, []);
  assert.equal(empty.pending.count, 0);

  const experience = createExperience({
    kind: "fact",
    tags: ["route"],
    trigger: "route trigger",
    action: "route action",
    evidence: "",
    bounds: "tests",
  });
  await appendExperience(experienceFilePath(dir), experience);

  const listed = await (await GET(new Request("http://localhost/api/rsi?kind=fact&query=route"))).json();
  assert.equal(listed.status.active, 1);
  assert.equal(listed.experiences.length, 1);
  assert.equal(listed.experiences[0].id, experience.id);
});

test("POST updates and deletes experiences", async () => {
  const experience = createExperience({
    kind: "procedure",
    tags: [],
    trigger: "mutable trigger",
    action: "mutable action",
    evidence: "",
    bounds: "tests",
  });
  await appendExperience(experienceFilePath(dir), experience);

  const updated = await POST(post(JSON.stringify({
    action: "update",
    id: experience.id,
    patch: { bounds: "updated bounds", weight: 0.4 },
  })));
  assert.equal(updated.status, 200);
  const body = await updated.json();
  assert.equal(body.experience.bounds, "updated bounds");
  assert.equal(body.experience.weight, 0.4);

  const deleted = await POST(post(JSON.stringify({ action: "delete", id: experience.id })));
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true });
  const missing = await POST(post(JSON.stringify({ action: "delete", id: experience.id })));
  assert.equal(missing.status, 404);
});

test("POST rejects malformed and unknown requests", async () => {
  assert.equal((await POST(post("{"))).status, 400);
  assert.equal((await POST(post("null"))).status, 400);
  assert.equal((await POST(post(JSON.stringify({})))).status, 400);
  assert.equal((await POST(post(JSON.stringify({ action: "nope" })))).status, 400);
  assert.equal((await POST(post(JSON.stringify({ action: "update", id: "x" })))).status, 400);
  assert.equal((await POST(post(JSON.stringify({ action: "improve" })))).status, 400);
});

test("GET reports an unknown improvement job instead of an empty list", async () => {
  const response = await GET(new Request("http://localhost/api/rsi?job=missing"));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "No improvement job missing" });
});
