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

/**
 * Lessons are seeded as "survived use" by default: a generated skill only
 * admits lessons the store has evidence for (`experienceQualifies`), and these
 * tests are about the file mechanics rather than the admission rule. The rule
 * itself is covered by the gate tests below.
 */
const SURVIVED = { injected: 3, adopted: 1, succeeded: 1, failed: 0 };

function survived(experience, stats = SURVIVED) {
  experience.stats = { ...stats };
  return experience;
}

async function seed(rsiDir, experiences, stats = SURVIVED) {
  const file = store.experienceFilePath(rsiDir);
  for (const input of experiences) {
    const experience = store.createExperience(input, new Date("2026-10-01T00:00:00Z"));
    experience.stats = { ...stats, ...(input.stats ?? {}) };
    await store.appendExperience(file, experience);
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
  assert.match(text, /<!-- rsi:digest:begin -->/);
  assert.match(text, /<!-- rsi:digest:end -->/);
  assert.doesNotMatch(text, /<!-- rsi:begin -->/, "a digest does not claim the measured region");
  assert.match(text, /Clear \.next and node_modules\/\.cache before rebuilding\./);
  assert.match(text, /### 2\. Snapshot tests pass locally but fail in CI/);
  assert.match(text, /distilled from a failure episode/);
});

test("an explicit skills root writes outside the project's .pi/skills", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  const globalRoot = join(rsiDir, "agent", "skills");

  const result = await gen.generateSkill({ cwd, name: "shared-practices", skillsRoot: globalRoot });

  assert.equal(result.created, true);
  assert.equal(result.path, join(globalRoot, "shared-practices", "SKILL.md"));
  assert.equal(existsSync(join(cwd, ".pi", "skills", "shared-practices", "SKILL.md")), false);
  const listed = await gen.listProjectSkills(cwd, globalRoot);
  assert.ok(listed.some((skill) => skill.name === "shared-practices"));
  // Project scope must stay untouched when the global root is used.
  assert.deepEqual(await gen.listProjectSkills(cwd), []);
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

test("listing reports the generated skill and whether it has a measured block", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  await gen.generateSkill({ cwd, name: "build-recovery", description: "Recover a broken build." });

  const skills = await gen.listProjectSkills(cwd);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "build-recovery");
  assert.equal(skills[0].description, "Recover a broken build.");
  assert.equal(skills[0].hasBlock, false, "a digest region is not a measured block");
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

test("a measured skill keeps its block and receives the digest in a separate region", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  const path = join(cwd, ".pi", "skills", "auto-skill", "SKILL.md");
  const measured = [
    "---",
    "name: auto-skill",
    "description: Workspace contract.",
    "---",
    "",
    "# auto-skill",
    "",
    "<!-- rsi:begin -->",
    "## Project contract",
    "",
    "contract-epoch: 2",
    "",
    "- `npm test` runs vitest — evidence: `package.json`",
    "<!-- rsi:end -->",
    "",
  ].join("\n");
  mkdirSync(join(cwd, ".pi", "skills", "auto-skill"), { recursive: true });
  writeFileSync(path, measured, "utf8");

  const result = await gen.autoGenerateProjectSkill({ cwd, name: "auto-skill" });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = readFileSync(path, "utf8");
  assert.ok(after.startsWith(measured), "the measured block is byte-identical and still comes first");
  assert.match(after, /<!-- rsi:digest:begin -->/);
  assert.match(after, /## Proven practices/);
  assert.match(after, /Clear \.next and node_modules\/\.cache before rebuilding\./);

  // Two owners, two regions: a second run refreshes the digest and cannot stack
  // a third region or disturb the measured block.
  const again = await gen.autoGenerateProjectSkill({ cwd, name: "auto-skill" });
  assert.equal(again.ok, true);
  assert.equal(readFileSync(path, "utf8"), after);
});

test("an empty selection never rewrites an existing skill", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample);
  const first = await gen.generateSkill({ cwd, name: "build-recovery" });
  const before = readFileSync(first.path, "utf8");
  rmSync(join(rsiDir, "experience.jsonl"), { force: true });

  const skipped = await gen.autoGenerateProjectSkill({ cwd, name: "build-recovery" });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.code, "no-experiences");
  assert.equal(readFileSync(first.path, "utf8"), before, "a zero-experience digest must not blank the block");
});

test("lessons from another project are not distilled into this project's skill", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  const file = store.experienceFilePath(rsiDir);
  await store.appendExperience(
    file,
    survived(store.createExperience(
      { kind: "procedure", tags: ["build"], trigger: "The other repo uses pnpm.", action: "Run pnpm build.", evidence: "", bounds: "", originCwd: join(cwd, "..", "elsewhere") },
      new Date("2026-10-01T00:00:00Z"),
    )),
  );
  await store.appendExperience(
    file,
    survived(store.createExperience(
      { kind: "procedure", tags: ["build"], trigger: "This repo uses npm.", action: "Run npm run build.", evidence: "", bounds: "", originCwd: cwd },
      new Date("2026-10-01T00:00:00Z"),
    )),
  );

  const picked = await gen.previewSkill({ cwd, name: "project-only" });
  assert.equal(picked.experiences.length, 1);
  assert.match(picked.experiences[0].action, /npm run build/);
});

test("skillCwd treats lessons from any session folder as this project's own", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  writeFileSync(join(rsiDir, "rsi-config.json"), JSON.stringify({ skillCwd: cwd }));
  const file = store.experienceFilePath(rsiDir);
  await store.appendExperience(
    file,
    survived(store.createExperience(
      { kind: "procedure", tags: ["build"], trigger: "Build fails after a cache reuse.", action: "Clear the cache first.", evidence: "", bounds: "", originCwd: join(cwd, "..", "session") },
      new Date("2026-10-01T00:00:00Z"),
    )),
  );
  const picked = await gen.previewSkill({ cwd, name: "skill-cwd-digest" });
  assert.deepEqual(picked.experiences.map((exp) => exp.action), ["Clear the cache first."]);
});

test("a graduated lesson is not repeated in the digest", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  const file = store.experienceFilePath(rsiDir);
  const lesson = survived(store.createExperience(
    { kind: "procedure", tags: ["build"], trigger: "Build fails after a cache reuse.", action: "Clear the cache first.", evidence: "", bounds: "", originCwd: cwd },
    new Date("2026-10-01T00:00:00Z"),
  ));
  await store.appendExperience(file, lesson);
  const other = survived(store.createExperience(
    { kind: "procedure", tags: ["build"], trigger: "Snapshots differ in CI.", action: "Regenerate with the CI timezone.", evidence: "", bounds: "", originCwd: cwd },
    new Date("2026-10-02T00:00:00Z"),
  ));
  await store.appendExperience(file, other);

  const graduations = await jiti.import("./rsi-graduation.ts");
  await graduations.recordGraduations(rsiDir, [
    { experienceId: lesson.id, cwd, skill: "demo", version: 3, improvementId: "harness-1" },
  ]);

  const digest = await gen.previewSkill({ cwd, name: "digest" });
  assert.deepEqual(digest.experiences.map((exp) => exp.id), [other.id], "the landed lesson is already in the skill");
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


/* ------------------------------------------------- experience admission gate */

test("gate: a lesson nobody has used yet is not written into a skill", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample, { injected: 0, adopted: 0, succeeded: 0, failed: 0 });
  const picked = await gen.previewSkill({ cwd, name: "unused" });
  assert.deepEqual(picked.experiences, [], "weight alone is not evidence: every lesson starts at 1");
  assert.equal(gen.experienceQualifies({ stats: { injected: 0, adopted: 0, succeeded: 0, failed: 0 } }), false);
});

test("gate: one success is enough, and repeated unblamed recall is enough", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, [{ ...sample[0], stats: { injected: 0, adopted: 0, succeeded: 1, failed: 0 } }]);
  await seed(rsiDir, [{ ...sample[1], stats: { injected: 2, adopted: 0, succeeded: 0, failed: 1 } }]);
  const picked = await gen.previewSkill({ cwd, name: "earned" });
  assert.equal(picked.experiences.length, 2);
  assert.equal(gen.experienceQualifies({ stats: { injected: 0, adopted: 1, succeeded: 0, failed: 0 } }), true);
  assert.equal(gen.experienceQualifies({ stats: { injected: 5, adopted: 0, succeeded: 0, failed: 1 } }), true);
});

test("gate: a lesson blamed on most of its exposures stays out", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, [{ ...sample[0], stats: { injected: 2, adopted: 0, succeeded: 0, failed: 2 } }], { injected: 2, adopted: 0, succeeded: 0, failed: 2 });
  const picked = await gen.previewSkill({ cwd, name: "blamed" });
  assert.deepEqual(picked.experiences, []);
  assert.equal(gen.experienceQualifies({ stats: { injected: 1, adopted: 0, succeeded: 0, failed: 1 } }), false, "one exposure, one failure");
  assert.equal(gen.experienceQualifies({ stats: { injected: 3, adopted: 0, succeeded: 0, failed: 2 } }), false, "2 of 3 exposures blamed");
});

test("gate: a skill with nothing earned refuses to be generated", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  await seed(rsiDir, sample, { injected: 0, adopted: 0, succeeded: 0, failed: 0 });
  await assert.rejects(
    () => gen.generateSkill({ cwd, name: "empty-digest" }),
    /no experiences matched the filter/,
  );
  assert.equal(existsSync(join(cwd, ".pi", "skills", "empty-digest", "SKILL.md")), false);
});

test("a failed skill listing never overwrites an existing contract block", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  const skills = join(cwd, ".pi", "skills");
  mkdirSync(join(skills, "demo"), { recursive: true });
  const file = join(skills, "demo", "SKILL.md");
  const original = "---\nname: demo\ndescription: d\n---\n\n<!-- rsi:begin -->\n## Project contract\n\nKEEP ME\n<!-- rsi:end -->\n";
  writeFileSync(file, original, "utf8");
  // A unreadable entry makes listProjectSkills fail with a real read error.
  mkdirSync(join(skills, "zz-broken", "SKILL.md"), { recursive: true });
  const result = await gen.ensureProjectSkill({ cwd, dir: rsiDir });
  assert.equal(result.generated, false);
  assert.match(result.reason ?? "", /listing failed/);
  assert.equal(readFileSync(file, "utf8"), original, "the measured contract must stay byte-identical");
});

test("contract seeding never picks the first of several user-written skills", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo", scripts: { typecheck: "tsc --noEmit" } }), "utf8");
  const skills = join(cwd, ".pi", "skills");
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n\n# ${name}\n`, "utf8");
  }
  const seeded = await gen.ensureContractSkill({ cwd, dir: rsiDir, epoch: 0 });
  assert.equal(seeded.seeded, true);
  assert.match(readFileSync(join(skills, "alpha", "SKILL.md"), "utf8"), /# alpha$/m);
  assert.equal(readFileSync(join(skills, "alpha", "SKILL.md"), "utf8").includes("## Project contract"), false);
  assert.equal(readFileSync(join(skills, "beta", "SKILL.md"), "utf8").includes("## Project contract"), false);
});

test("a contract block without an epoch marker gets one instead of appending forever", async (t) => {
  const { cwd, rsiDir } = workspace(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo", scripts: { typecheck: "tsc --noEmit" } }), "utf8");
  const skill = join(cwd, ".pi", "skills", "demo", "SKILL.md");
  mkdirSync(join(cwd, ".pi", "skills", "demo"), { recursive: true });
  writeFileSync(
    skill,
    "---\nname: demo\ndescription: d\n---\n\n<!-- rsi:begin -->\n## Project contract\n\nhand written fact\n<!-- rsi:end -->\n",
    "utf8",
  );
  const first = await gen.ensureContractSkill({ cwd, dir: rsiDir, epoch: 2 });
  assert.equal(first.seeded, true);
  const text = readFileSync(skill, "utf8");
  assert.match(text, /contract-epoch: 2/);
  assert.match(text, /hand written fact/);
  const second = await gen.ensureContractSkill({ cwd, dir: rsiDir, epoch: 2 });
  assert.equal(second.seeded, false, "the written epoch marker makes the next call a no-op");
});

test("the digest region uses the first marker pair and leaves no orphaned marker", () => {
  const text = [
    "# demo",
    "",
    "<!-- rsi:digest:begin -->",
    "old one",
    "<!-- rsi:digest:end -->",
    "",
    "middle",
    "",
    "<!-- rsi:digest:begin -->",
    "old two",
    "<!-- rsi:digest:end -->",
    "",
  ].join("\n");
  const next = gen.replaceDigestRegion(text, "new body");
  assert.match(next, /new body/);
  assert.match(next, /old two/, "the second region is left alone, not merged over the first");
  assert.equal((next.match(/rsi:digest:begin/g) ?? []).length, 2);
  assert.equal((next.match(/rsi:digest:end/g) ?? []).length, 2);
});

test("a name truncated at the size limit is trimmed again so it cannot end in a dash", () => {
  const name = gen.deriveSkillName(`/x/${"a".repeat(59)}-bb`);
  assert.equal(name, "a".repeat(59));
  assert.equal(name.endsWith("-"), false);
});
