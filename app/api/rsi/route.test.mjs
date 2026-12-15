import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-route-test-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("./route.ts");
const { appendExperience, createExperience, experienceFilePath } = await jiti.import("@/lib/pi-rsi/store.ts");
const { allowFileRoot } = await jiti.import("@/lib/allowed-roots.ts");
allowFileRoot(dir);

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

test("rollback restores a harness promotion instead of failing on the vendored record shape", async () => {
  const cwd = join(dir, "project-harness");
  const skillPath = join(cwd, ".pi", "skills", "demo", "SKILL.md");
  await mkdir(dirname(skillPath), { recursive: true });
  await writeFile(skillPath, "# Demo\n<!-- rsi:begin -->\nnew body\n<!-- rsi:end -->\n", "utf8");

  const id = "imp_20261113000000_aaaaaaaa";
  const root = join(dir, "improvements", id);
  await mkdir(join(root, "backup"), { recursive: true });
  await writeFile(join(root, "backup", "skill.backup"),
    "# Demo\n<!-- rsi:begin -->\nold body\n<!-- rsi:end -->\n", "utf8");
  await writeFile(join(root, "applied.json"), JSON.stringify({
    id,
    at: "2026-11-13T00:00:00.000Z",
    components: [{ id: "skill", path: skillPath, hash: "x" }],
    score: 0.5,
    gate: "gain",
    authority: "aud-1",
  }), "utf8");

  const response = await POST(post(JSON.stringify({ action: "rollback", cwd, id })));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.kind, "harness");
  assert.equal(body.id, id);
  assert.match(await readFile(skillPath, "utf8"), /old body/, "the promoted component is restored");
  const applied = JSON.parse(await readFile(join(root, "applied.json"), "utf8"));
  assert.equal(applied.rolledBack, true);
  assert.equal(applied.score, 0.5, "the applied audit trail survives the rollback");
  assert.deepEqual(applied.components.map((component) => component.id), ["skill"]);
});

test("rollback without an id picks the latest harness promotion", async () => {
  const cwd = join(dir, "project-harness-latest");
  const skillPath = join(cwd, ".pi", "skills", "demo", "SKILL.md");
  await mkdir(dirname(skillPath), { recursive: true });
  await writeFile(skillPath, "# Demo\n<!-- rsi:begin -->\nnewest body\n<!-- rsi:end -->\n", "utf8");

  const id = "imp_20261113020000_bbbbbbbb";
  const root = join(dir, "improvements", id);
  await mkdir(join(root, "backup"), { recursive: true });
  await writeFile(join(root, "backup", "skill.backup"),
    "# Demo\n<!-- rsi:begin -->\nrestored newest\n<!-- rsi:end -->\n", "utf8");
  await writeFile(join(root, "applied.json"), JSON.stringify({
    id,
    at: "2026-11-13T02:00:00.000Z",
    components: [{ id: "skill", path: skillPath, hash: "y" }],
  }), "utf8");

  const response = await POST(post(JSON.stringify({ action: "rollback", cwd })));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, id, "the newest applied record is chosen");
  assert.match(await readFile(skillPath, "utf8"), /restored newest/);
});

test("rollback refuses a promotion that belongs to another project", async () => {
  const projectA = join(dir, "project-a");
  const projectB = join(dir, "project-b");
  const skillA = join(projectA, ".pi", "skills", "demo", "SKILL.md");
  const skillB = join(projectB, ".pi", "skills", "demo", "SKILL.md");
  await mkdir(dirname(skillA), { recursive: true });
  await mkdir(dirname(skillB), { recursive: true });
  await writeFile(skillA, "# A\n<!-- rsi:begin -->\nnew A\n<!-- rsi:end -->\n", "utf8");
  await writeFile(skillB, "# B\n<!-- rsi:begin -->\nnew B\n<!-- rsi:end -->\n", "utf8");

  const id = "imp_20261113030000_cccccccc";
  const root = join(dir, "improvements", id);
  await mkdir(join(root, "backup"), { recursive: true });
  await writeFile(join(root, "backup", "skill.backup"),
    "# A\n<!-- rsi:begin -->\nold A\n<!-- rsi:end -->\n", "utf8");
  await writeFile(join(root, "applied.json"), JSON.stringify({
    id,
    at: "2026-11-13T03:00:00.000Z",
    components: [{ id: "skill", path: skillA, hash: "z" }],
  }), "utf8");

  const explicit = await POST(post(JSON.stringify({ action: "rollback", cwd: projectB, id })));
  assert.equal(explicit.status, 409, "explicitly rolling back another folder's promotion is refused");
  const implicit = await POST(post(JSON.stringify({ action: "rollback", cwd: projectB })));
  assert.equal(implicit.status, 400, "another folder's promotion is not 'the latest' here");
  assert.match(await readFile(skillA, "utf8"), /new A/, "A is untouched");
  assert.match(await readFile(skillB, "utf8"), /new B/, "B is untouched");
});

test("rollback refuses an older promotion while a newer one holds the bytes", async () => {
  const cwd = join(dir, "project-stale");
  const skillPath = join(cwd, ".pi", "skills", "demo", "SKILL.md");
  await mkdir(dirname(skillPath), { recursive: true });
  await writeFile(skillPath, "# Demo\n<!-- rsi:begin -->\nnewest body\n<!-- rsi:end -->\n", "utf8");

  const older = "imp_20261113040000_dddddddd";
  const newer = "imp_20261113050000_eeeeeeee";
  for (const [id, at, hash, backup] of [
    [older, "2026-11-13T04:00:00.000Z", "d", "oldest body"],
    [newer, "2026-11-13T05:00:00.000Z", "e", "previous body"],
  ]) {
    const root = join(dir, "improvements", id);
    await mkdir(join(root, "backup"), { recursive: true });
    await writeFile(join(root, "backup", "skill.backup"),
      `# Demo\n<!-- rsi:begin -->\n${backup}\n<!-- rsi:end -->\n`, "utf8");
    await writeFile(join(root, "applied.json"), JSON.stringify({
      id,
      at,
      components: [{ id: "skill", path: skillPath, hash }],
    }), "utf8");
  }

  const stale = await POST(post(JSON.stringify({ action: "rollback", cwd, id: older })));
  assert.equal(stale.status, 409, "an older run cannot overwrite a newer promotion");
  assert.match((await stale.json()).error, new RegExp(newer), "the conflict names the run to undo first");
  assert.match(await readFile(skillPath, "utf8"), /newest body/, "the newer bytes are untouched");

  const current = await POST(post(JSON.stringify({ action: "rollback", cwd, id: newer })));
  assert.equal(current.status, 200, "the champion itself is still rollable");
  assert.match(await readFile(skillPath, "utf8"), /previous body/);
});

test("GET reports an unknown improvement job instead of an empty list", async () => {
  const response = await GET(new Request("http://localhost/api/rsi?job=missing"));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "No improvement job missing" });
});

test("rollback allows two promotions that wrote different components", async () => {
  const cwd = join(dir, "project-disjoint");
  const rulesPath = join(cwd, "AGENTS.md");
  const promptPath = join(dir, "recall-prompt.md");
  await mkdir(cwd, { recursive: true });
  await writeFile(rulesPath, "rules v2\n", "utf8");
  await writeFile(promptPath, "prompt v2\n", "utf8");

  // The build is older, the prompt is newer, and they touch different files, so
  // undoing the build cannot restore stale bytes over the prompt.
  const older = "imp_20261113060000_ffffffff";
  const newer = "imp_20261113070000_99999999";
  for (const [id, at, component] of [
    [older, "2026-11-13T06:00:00.000Z", { id: "project-rules", path: rulesPath, hash: "a" }],
    [newer, "2026-11-13T07:00:00.000Z", { id: "recall-prompt", path: promptPath, hash: "b" }],
  ]) {
    const root = join(dir, "improvements", id);
    await mkdir(join(root, "backup"), { recursive: true });
    await writeFile(join(root, "backup", `${component.id}.backup`), `${component.id} v1\n`, "utf8");
    await writeFile(join(root, "applied.json"), JSON.stringify({ id, at, components: [component] }), "utf8");
  }

  const response = await POST(post(JSON.stringify({ action: "rollback", cwd, id: older })));
  assert.equal(response.status, 200, await response.json().then((body) => body.error ?? ""));
  assert.equal(await readFile(rulesPath, "utf8"), "project-rules v1\n", "the build rollback restores only its own file");
  assert.equal(await readFile(promptPath, "utf8"), "prompt v2\n", "the newer prompt promotion is untouched");
});

test("rollback finds and restores a real harness promotion (shared recall-prompt + recorded cwd)", async () => {
  const cwd = join(dir, "project-harness-default");
  const skillPath = join(cwd, ".pi", "skills", "demo", "SKILL.md");
  const promptPath = join(dir, "recall-prompt.md");
  await mkdir(dirname(skillPath), { recursive: true });
  await writeFile(skillPath, "# Demo\n<!-- rsi:begin -->\nnew body\n<!-- rsi:end -->\n", "utf8");
  await writeFile(promptPath, "new prompt\n", "utf8");

  const id = "harness-202611270318-iqy8q7";
  const root = join(dir, "improvements", id);
  await mkdir(join(root, "backup"), { recursive: true });
  await writeFile(join(root, "backup", "skill.backup"),
    "# Demo\n<!-- rsi:begin -->\nold body\n<!-- rsi:end -->\n", "utf8");
  await writeFile(join(root, "backup", "recall-prompt.backup"), "old prompt\n", "utf8");
  await writeFile(join(root, "applied.json"), JSON.stringify({
    id,
    at: "2026-11-27T03:18:00.000Z",
    components: [
      { id: "skill", path: skillPath, hash: "a" },
      { id: "recall-prompt", path: promptPath, hash: "b" },
    ],
    score: 0.5,
    gate: "gain",
    authority: "aud-1",
    cwd,
  }), "utf8");

  const response = await POST(post(JSON.stringify({ action: "rollback", cwd })));
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.kind, "harness");
  assert.equal(body.id, id, "the default rollback selects the harness round");
  assert.match(await readFile(skillPath, "utf8"), /old body/, "the project skill is restored");
  assert.equal(await readFile(promptPath, "utf8"), "old prompt\n", "the shared recall prompt is restored");
});

test("rollback accepts an explicit harness-* id and scopes it by the recorded cwd", async () => {
  const cwd = join(dir, "project-harness-explicit");
  const other = join(dir, "project-harness-other");
  const skillPath = join(cwd, ".pi", "skills", "demo", "SKILL.md");
  await mkdir(dirname(skillPath), { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(skillPath, "# Demo\n<!-- rsi:begin -->\nnew body\n<!-- rsi:end -->\n", "utf8");

  const id = "harness-202611270319-abcd12";
  const root = join(dir, "improvements", id);
  await mkdir(join(root, "backup"), { recursive: true });
  await writeFile(join(root, "backup", "skill.backup"),
    "# Demo\n<!-- rsi:begin -->\nold body\n<!-- rsi:end -->\n", "utf8");
  await writeFile(join(root, "applied.json"), JSON.stringify({
    id,
    at: "2026-11-27T03:19:00.000Z",
    components: [{ id: "skill", path: skillPath, hash: "a" }],
    cwd,
  }), "utf8");

  const wrongProject = await POST(post(JSON.stringify({ action: "rollback", cwd: other, id })));
  assert.equal(wrongProject.status, 409, "another project cannot roll back a harness round recorded elsewhere");
  assert.match(await readFile(skillPath, "utf8"), /new body/, "the other project's rollback attempt changes nothing");

  const explicit = await POST(post(JSON.stringify({ action: "rollback", cwd, id })));
  assert.equal(explicit.status, 200, await explicit.clone().text());
  const body = await explicit.json();
  assert.equal(body.kind, "harness");
  assert.equal(body.id, id);
  assert.match(await readFile(skillPath, "utf8"), /old body/);
});
