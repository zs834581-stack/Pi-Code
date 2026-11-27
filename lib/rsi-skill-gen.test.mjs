import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const gen = await jiti.import("./rsi-skill-gen.ts");
const store = await jiti.import("./pi-rsi/store.ts");

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-skill-gen-"));
  const cwd = join(root, "project");
  const rsiDir = join(root, "rsi");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(rsiDir, { recursive: true });
  const previous = process.env.PI_RSI_DIR;
  process.env.PI_RSI_DIR = rsiDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_RSI_DIR;
    else process.env.PI_RSI_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return { cwd, rsiDir };
}

async function seed(rsiDir, experiences) {
  const file = store.experienceFilePath(rsiDir);
  for (const input of experiences) {
    await store.appendExperience(file, store.createExperience(input, new Date("2026-10-01T00:00:00Z")));
  }
  return file;
}

const sample = [
  {
    kind: "procedure",
    tags: ["build"],
    trigger: "Build fails after a dependency bump.",
    action: "Clear .next and node_modules/.cache before rebuilding.",
    evidence: "Seen in runs 12 and 18.",
    bounds: "Local dev only.",
  },
  {
    kind: "failure",
    tags: ["tests"],
    trigger: "Snapshot tests pass locally but fail in CI.",
    action: "Regenerate snapshots with the CI timezone.",
    evidence: "Two PRs.",
    bounds: "Only for snapshot suites.",
  },
];

test("a generated skill carries frontmatter, the managed block and the experiences", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);

  const result = await gen.generateSkill({ cwd, name: "build-recovery" });

  assert.equal(result.created, true);
  assert.equal(result.experiences.length, 2);
  assert.equal(result.path, join(cwd, ".pi", "skills", "build-recovery", "SKILL.md"));
  const text = readFileSync(result.path, "utf8");
  assert.match(text, /^---\nname: build-recovery\n/);
  assert.match(text, /<!-- rsi:begin -->/);
  assert.match(text, /<!-- rsi:end -->/);
  assert.match(text, /Clear \.next and node_modules\/\.cache before rebuilding\./);
  assert.match(text, /### 2\. Snapshot tests pass locally but fail in CI/);
  assert.match(text, /distilled from a failure episode/);
});

test("preview does not write and lists the same content", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);

  const preview = await gen.previewSkill({ cwd, name: "build-recovery", description: "Recover a broken build." });
  assert.equal(existsSync(preview.path), false);
  assert.match(preview.content, /description: Recover a broken build\./);
});

test("an existing skill is refused unless overwrite is asked for", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  await gen.generateSkill({ cwd, name: "build-recovery" });

  await assert.rejects(
    () => gen.generateSkill({ cwd, name: "build-recovery" }),
    (error) => error.code === "exists",
  );

  const refreshed = await gen.generateSkill({ cwd, name: "build-recovery", overwrite: true });
  assert.equal(refreshed.created, false);
});

test("overwriting rewrites only the managed block", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  const first = await gen.generateSkill({ cwd, name: "build-recovery" });

  const handEdited = first.content.replace(
    "## When to use",
    "## When to use\n\nHand-written guidance that must survive.",
  );
  writeFileSync(first.path, handEdited, "utf8");
  await seed(rsiDir, [
    {
      kind: "fact",
      tags: ["build"],
      trigger: "The bundler caches font subsets.",
      action: "Clear the font cache too.",
      evidence: "Run 31.",
      bounds: "",
    },
  ]);

  const refreshed = await gen.generateSkill({ cwd, name: "build-recovery", overwrite: true });
  const text = readFileSync(refreshed.path, "utf8");
  assert.match(text, /Hand-written guidance that must survive\./);
  assert.match(text, /Clear the font cache too\./);
});

test("filters narrow the selection", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);

  const byTag = await gen.previewSkill({ cwd, name: "tests-only", tag: "tests" });
  assert.equal(byTag.experiences.length, 1);

  const byKind = await gen.previewSkill({ cwd, name: "facts-only", kind: "fact" });
  assert.equal(byKind.experiences.length, 0);

  const limited = await gen.previewSkill({ cwd, name: "one", limit: 1 });
  assert.equal(limited.experiences.length, 1);
});

test("names that could escape the skills folder are rejected", async (t) => {
  const { cwd } = workspace(t);
  for (const name of ["../escape", "Bad Name", "", ".hidden"]) {
    await assert.rejects(
      () => gen.previewSkill({ cwd, name }),
      (error) => error.code === "invalid-name",
      name,
    );
  }
});

test("listing reports the generated skill and its managed block", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  await gen.generateSkill({ cwd, name: "build-recovery", description: "Recover a broken build." });

  const skills = await gen.listProjectSkills(cwd);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "build-recovery");
  assert.equal(skills[0].description, "Recover a broken build.");
  assert.equal(skills[0].hasBlock, true);
});

test("a project without skills lists nothing", async (t) => {
  const { cwd } = workspace(t);
  assert.deepEqual(await gen.listProjectSkills(cwd), []);
});

test("autoGenerateProjectSkill refreshes the managed block instead of failing on exists", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  const name = gen.deriveSkillName(cwd);
  assert.match(name, /^[a-z0-9][a-z0-9._-]*$/);

  const first = await gen.autoGenerateProjectSkill({ cwd, name: "auto-skill" });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.ok(existsSync(join(cwd, ".pi", "skills", "auto-skill", "SKILL.md")));

  const second = await gen.autoGenerateProjectSkill({ cwd, name: "auto-skill" });
  assert.equal(second.ok, true);
  assert.equal(second.created, false, "a second run rewrites the block, not errors");
});

test("autoGenerateProjectSkill skips a project with no experiences", async (t) => {
  const { cwd } = workspace(t);
  const result = await gen.autoGenerateProjectSkill({ cwd, name: "empty-skill" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "no-experiences");
  assert.equal(existsSync(join(cwd, ".pi", "skills", "empty-skill", "SKILL.md")), false);
});

test("deriveSkillName sanitizes the folder name and falls back", () => {
  assert.equal(gen.deriveSkillName("/x/Pi-261028"), "pi-261028");
  assert.equal(gen.deriveSkillName("/x/---"), "project-practices");
});

test("selectExperiences reads the agent dir when PI_RSI_DIR is unset", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-skill-agent-"));
  const previousRsi = process.env.PI_RSI_DIR;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_RSI_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previousRsi === undefined) delete process.env.PI_RSI_DIR;
    else process.env.PI_RSI_DIR = previousRsi;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(root, { recursive: true, force: true });
  });
  const rsiDir = join(root, "rsi");
  mkdirSync(rsiDir, { recursive: true });
  await seed(rsiDir, sample);

  const picked = await gen.selectExperiences({ limit: 2 });
  assert.equal(picked.length, 2, "the panel's store (agent dir) is the one read");
  assert.equal(gen.resolveExperienceDir(rsiDir), rsiDir, "an explicit dir always wins");
});

