import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundledRoot = join(repoRoot, "bundled");
// Isolate the SDK agent dir BEFORE importing anything that calls getAgentDir().
const agentDir = await mkdtemp(join(tmpdir(), "pi-bundled-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { seedBundledResources, BUNDLED_PACKAGE_SOURCE, resolveBundledRoot } = await jiti.import("@/lib/bundled-resources.ts");
const { loadSkillsWithInstallInfo } = await jiti.import("@/lib/skills-service.ts");

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

const skillFiles = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "SKILL.md")))
    .map((entry) => entry.name);
};

test("bundled root is discoverable from the source tree", () => {
  assert.equal(resolveBundledRoot(), bundledRoot);
  assert.equal(existsSync(join(bundledRoot, "packages", "superpowers", "git-metadata", "config")), true,
    "the upstream .git directory is stored under a committable name");
});

test("a fresh agent dir gets all built-in skills, the package clone and its settings entry", async () => {
  const seeded = seedBundledResources({ agentDir, bundledRoot, force: true });
  assert.equal(seeded.error, undefined);
  assert.equal(seeded.skillsCopied.length, 12);
  assert.equal(seeded.packageSeeded, true);
  assert.equal(seeded.settingsUpdated, true);

  const cacheDir = join(agentDir, "git", "github.com", "obra", "superpowers");
  assert.equal(existsSync(join(cacheDir, ".git", "config")), true, "git-metadata is restored as .git");
  assert.equal(existsSync(join(cacheDir, "LICENSE")), true);
  assert.match(await readFile(join(cacheDir, ".git", "config"), "utf8"), /github\.com\/obra\/superpowers/);

  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.ok(settings.packages.includes(BUNDLED_PACKAGE_SOURCE));

  // 12 local skills + 15 package skills = the 27 shown in the settings panel.
  const local = skillFiles(join(agentDir, "skills"));
  const packaged = skillFiles(join(cacheDir, "skills"));
  assert.equal(local.length, 12);
  assert.equal(packaged.length, 15);
  assert.equal(local.length + packaged.length, 27);
});

test("the SDK resource loader sees the staged skills without any network install", async () => {
  const result = await loadSkillsWithInstallInfo(agentDir);
  assert.ok(result.skills.length >= 27, `expected all 27 built-in skills, got ${result.skills.length}`);
  const names = new Set(result.skills.map((skill) => skill.name));
  assert.ok(names.has("mermaid"));
  assert.ok(names.has("officecli-docx"));
  assert.ok(names.has("pdf-io"));
});

test("the plugins panel lists the built-in package as installed, without cloning", async () => {
  const { allowFileRoot } = await jiti.import("@/lib/allowed-roots.ts");
  allowFileRoot(repoRoot);
  const { GET } = await jiti.import("@/app/api/plugins/route.ts");
  const response = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(repoRoot)}`));
  assert.equal(response.status, 200);
  const body = await response.json();
  const builtin = body.packages.find((pkg) => pkg.source === BUNDLED_PACKAGE_SOURCE);
  assert.ok(builtin, "the built-in package is configured");
  assert.equal(builtin.status !== "missing", true, "its staged clone is found");
  assert.ok(builtin.counts.skills >= 15, `expected package skills to load, got ${builtin.counts.skills}`);
});

test("re-seeding never overwrites a user's skill or existing settings", async () => {
  const ownSkill = join(agentDir, "skills", "mermaid", "SKILL.md");
  await writeFile(ownSkill, "# my edited skill\n", "utf8");
  await writeFile(join(agentDir, "settings.json"), `${JSON.stringify({
    defaultProvider: "Agnes",
    packages: [BUNDLED_PACKAGE_SOURCE],
  }, null, 2)}\n`, "utf8");

  const again = seedBundledResources({ agentDir, bundledRoot, force: true });
  assert.equal(again.error, undefined);
  assert.deepEqual(again.skillsCopied, []);
  assert.equal(again.packageSeeded, false);
  assert.equal(again.settingsUpdated, false);
  assert.equal(await readFile(ownSkill, "utf8"), "# my edited skill\n");
  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.defaultProvider, "Agnes");
});

test("a missing bundle reports an error instead of breaking startup", () => {
  const cwd = process.cwd();
  process.chdir(agentDir); // no ./bundled here
  try {
    const missing = seedBundledResources({ agentDir: join(agentDir, "other"), force: true });
    assert.equal(missing.skipped, true);
    assert.match(missing.error, /not found/);
  } finally {
    process.chdir(cwd);
  }
});
