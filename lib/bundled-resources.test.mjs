import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
const { seedBundledResources, BUNDLED_PACKAGE_SOURCE, BUNDLED_PACKAGES, resolveBundledRoot } = await jiti.import("@/lib/bundled-resources.ts");
const { loadSkillsWithInstallInfo } = await jiti.import("@/lib/skills-service.ts");

const WORKBUDDY_SOURCE = "https://github.com/zs834581-stack/pi-WorkBuddy";
const WORKBUDDY_CACHE = join(agentDir, "git", "github.com", "zs834581-stack", "pi-WorkBuddy");
const KIMI_SOURCE = "https://github.com/zs834581-stack/pi-Kimi";
const KIMI_CACHE = join(agentDir, "git", "github.com", "zs834581-stack", "pi-Kimi");
const KIMI_CACHE_PARTS = ["git", "github.com", "zs834581-stack", "pi-Kimi"];
const WEB_ACCESS_CACHE_PARTS = ["git", "github.com", "panamini", "pi-tooling"];
const DOUBAO_SOURCE = "https://github.com/zs834581-stack/pi-doubao";
const DOUBAO_CACHE = join(agentDir, "git", "github.com", "zs834581-stack", "pi-doubao");
const QWEN_SOURCE = "https://github.com/zs834581-stack/pi-Qwen";
const QWEN_CACHE = join(agentDir, "git", "github.com", "zs834581-stack", "pi-Qwen");
const DEEPSEEK_SOURCE = "https://github.com/zs834581-stack/pi-deepseek";
const DEEPSEEK_CACHE = join(agentDir, "git", "github.com", "zs834581-stack", "pi-deepseek");
const WEB_ACCESS_SOURCE = "https://github.com/panamini/pi-tooling";
const WEB_ACCESS_CACHE = join(agentDir, "git", "github.com", "panamini", "pi-tooling");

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
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-workbuddy", "git-metadata", "config")), true,
    "the pi-WorkBuddy clone is stored the same way");
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-kimi", "git-metadata", "config")), true,
    "the pi-Kimi clone is stored the same way");
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-doubao", "git-metadata", "config")), true,
    "the pi-Doubao clone is stored the same way");
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-qwen", "git-metadata", "config")), true,
    "the pi-Qwen clone is stored the same way");
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-deepseek", "git-metadata", "config")), true,
    "the pi-DeepSeek clone is stored the same way");
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-web-access", "git-metadata", "config")), true,
    "the pi-web-access clone is stored the same way");
});

test("a fresh agent dir gets all built-in skills, seven package clones and their settings entries", async () => {
  const seeded = seedBundledResources({ agentDir, bundledRoot, force: true });
  assert.equal(seeded.error, undefined);
  assert.equal(seeded.skillsCopied.length, 13);
  assert.equal(seeded.packageSeeded, true);
  assert.equal(seeded.settingsUpdated, true);
  assert.deepEqual(seeded.packagesSeeded, BUNDLED_PACKAGES.map((pkg) => pkg.source));

  const cacheDir = join(agentDir, "git", "github.com", "obra", "superpowers");
  assert.equal(existsSync(join(cacheDir, ".git", "config")), true, "git-metadata is restored as .git");
  assert.equal(existsSync(join(cacheDir, "LICENSE")), true);
  assert.match(await readFile(join(cacheDir, ".git", "config"), "utf8"), /github\.com\/obra\/superpowers/);

  // pi-WorkBuddy is an extension package: clone present, skills count unchanged.
  assert.equal(existsSync(join(WORKBUDDY_CACHE, ".git", "config")), true);
  assert.equal(existsSync(join(WORKBUDDY_CACHE, "package.json")), true);
  assert.equal(skillFiles(join(WORKBUDDY_CACHE, "skills")).length, 0);
  const workbuddyPackage = JSON.parse(await readFile(join(WORKBUDDY_CACHE, "package.json"), "utf8"));
  assert.equal(workbuddyPackage.name, "pi-provider-workbuddy");
  assert.deepEqual(workbuddyPackage.pi.extensions, ["./src/index.ts"]);

  // pi-Kimi is a second provider extension: the built JS bundle and TS entry
  // must ship so a fresh install never needs to clone the private repository.
  assert.equal(existsSync(join(KIMI_CACHE, ".git", "config")), true);
  assert.equal(existsSync(join(KIMI_CACHE, ".git", "objects")), true,
    "the restore is a usable git repo, so update checks can resolve HEAD");
  assert.equal(existsSync(join(KIMI_CACHE, "src", "index.ts")), true);
  assert.equal(existsSync(join(KIMI_CACHE, "dist", "index.js")), true);
  assert.equal(skillFiles(join(KIMI_CACHE, "skills")).length, 0);
  const kimiPackage = JSON.parse(await readFile(join(KIMI_CACHE, "package.json"), "utf8"));
  assert.equal(kimiPackage.name, "pi-provider-kimi");
  assert.deepEqual(kimiPackage.pi.extensions, ["./src/index.ts"]);
  assert.match(await readFile(join(KIMI_CACHE, ".git", "config"), "utf8"), /github\.com\/zs834581-stack\/pi-Kimi/);

  // pi-Doubao imports playwright at module load time, so its two runtime
  // packages must ship with the bundle and survive staging.
  assert.equal(existsSync(join(DOUBAO_CACHE, ".git", "config")), true);
  assert.equal(existsSync(join(DOUBAO_CACHE, "src", "index.ts")), true);
  assert.equal(existsSync(join(DOUBAO_CACHE, "node_modules", "playwright", "package.json")), true);
  assert.equal(existsSync(join(DOUBAO_CACHE, "node_modules", "playwright-core", "package.json")), true);
  assert.equal(skillFiles(join(DOUBAO_CACHE, "skills")).length, 0);
  const doubaoPackage = JSON.parse(await readFile(join(DOUBAO_CACHE, "package.json"), "utf8"));
  assert.equal(doubaoPackage.name, "pi-provider-doubao");
  assert.deepEqual(doubaoPackage.pi.extensions, ["./src/index.ts"]);
  assert.match(await readFile(join(DOUBAO_CACHE, ".git", "config"), "utf8"), /github\.com\/zs834581-stack\/pi-doubao/);

  // pi-Qwen also imports playwright at module load time and ships the same
  // runtime packages; its Chrome profile login is driven from the bundled copy.
  assert.equal(existsSync(join(QWEN_CACHE, ".git", "config")), true);
  assert.equal(existsSync(join(QWEN_CACHE, "src", "index.ts")), true);
  assert.equal(existsSync(join(QWEN_CACHE, "dist", "index.js")), true);
  assert.equal(existsSync(join(QWEN_CACHE, "node_modules", "playwright", "package.json")), true);
  assert.equal(existsSync(join(QWEN_CACHE, "node_modules", "playwright-core", "package.json")), true);
  assert.equal(skillFiles(join(QWEN_CACHE, "skills")).length, 0);
  const qwenPackage = JSON.parse(await readFile(join(QWEN_CACHE, "package.json"), "utf8"));
  assert.equal(qwenPackage.name, "pi-provider-qwen");
  assert.deepEqual(qwenPackage.pi.extensions, ["./src/index.ts"]);
  assert.match(await readFile(join(QWEN_CACHE, ".git", "config"), "utf8"), /github\.com\/zs834581-stack\/pi-Qwen/);

  // pi-DeepSeek solves its PoW challenge via a bundled wasm file and uses
  // playwright only for the browser-based login script; both must survive
  // staging so a fresh install never clones or installs anything.
  assert.equal(existsSync(join(DEEPSEEK_CACHE, ".git", "config")), true);
  assert.equal(existsSync(join(DEEPSEEK_CACHE, "src", "index.ts")), true);
  assert.equal(existsSync(join(DEEPSEEK_CACHE, "dist", "index.js")), true);
  assert.equal(existsSync(join(DEEPSEEK_CACHE, "assets", "pow.wasm")), true,
    "the PoW solver's wasm must ship with the package");
  assert.equal(existsSync(join(DEEPSEEK_CACHE, "node_modules", "playwright", "package.json")), true);
  assert.equal(existsSync(join(DEEPSEEK_CACHE, "node_modules", "playwright-core", "package.json")), true);
  assert.equal(skillFiles(join(DEEPSEEK_CACHE, "skills")).length, 0);
  const deepseekPackage = JSON.parse(await readFile(join(DEEPSEEK_CACHE, "package.json"), "utf8"));
  assert.equal(deepseekPackage.name, "pi-provider-deepseek");
  assert.deepEqual(deepseekPackage.pi.extensions, ["./src/index.ts"]);
  assert.match(await readFile(join(DEEPSEEK_CACHE, ".git", "config"), "utf8"), /github\.com\/zs834581-stack\/pi-deepseek/);

  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.ok(settings.packages.includes(BUNDLED_PACKAGE_SOURCE));
  assert.ok(settings.packages.includes(WORKBUDDY_SOURCE));
  assert.ok(settings.packages.includes(KIMI_SOURCE));
  assert.ok(settings.packages.includes(DOUBAO_SOURCE));
  assert.ok(settings.packages.includes(QWEN_SOURCE));
  assert.ok(settings.packages.includes(DEEPSEEK_SOURCE));

  // 13 local skills + 16 package skills (superpowers 15 + pi-web-access 1)
  // = the 29 shown in the settings panel.
  const local = skillFiles(join(agentDir, "skills"));
  const superpowersSkills = skillFiles(join(cacheDir, "skills"));
  const toolingCache = join(agentDir, ...WEB_ACCESS_CACHE_PARTS);
  const webAccessSkills = skillFiles(join(toolingCache, "skills"));
  assert.equal(local.length, 13);
  assert.equal(superpowersSkills.length, 15);
  assert.equal(webAccessSkills.length, 1, "the librarian skill is staged with the pi-tooling clone");
  assert.equal(local.length + superpowersSkills.length + webAccessSkills.length, 29);
});

test("the SDK resource loader sees the staged skills without any network install", async () => {
  const result = await loadSkillsWithInstallInfo(agentDir);
  assert.ok(result.skills.length >= 29, `expected all 29 built-in skills, got ${result.skills.length}`);
  const names = new Set(result.skills.map((skill) => skill.name));
  assert.ok(names.has("mermaid"));
  assert.ok(names.has("officecli-docx"));
  assert.ok(names.has("pdf-io"));
});

test("the plugins panel lists every built-in package as installed, without cloning", async () => {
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

  // pi-WorkBuddy ships as a provider extension, so it must be listed and found
  // without adding any skills.
  const workbuddy = body.packages.find((pkg) => pkg.source === WORKBUDDY_SOURCE);
  assert.ok(workbuddy, "pi-WorkBuddy is configured");
  assert.equal(workbuddy.status !== "missing", true, "its staged clone is found");
  assert.equal(workbuddy.counts.skills, 0);

  // pi-Kimi is likewise a provider-only package.
  const kimi = body.packages.find((pkg) => pkg.source === KIMI_SOURCE);
  assert.ok(kimi, "pi-Kimi is configured");
  assert.equal(kimi.status !== "missing", true, "its staged clone is found");
  assert.equal(kimi.counts.skills, 0);

  // pi-Doubao is likewise provider-only (its node_modules is not a skill).
  const doubao = body.packages.find((pkg) => pkg.source === DOUBAO_SOURCE);
  assert.ok(doubao, "pi-Doubao is configured");
  assert.equal(doubao.status !== "missing", true, "its staged clone is found");
  assert.equal(doubao.counts.skills, 0);

  // pi-Qwen is likewise provider-only (its node_modules is not a skill).
  const qwen = body.packages.find((pkg) => pkg.source === QWEN_SOURCE);
  assert.ok(qwen, "pi-Qwen is configured");
  assert.equal(qwen.status !== "missing", true, "its staged clone is found");
  assert.equal(qwen.counts.skills, 0);

  // pi-DeepSeek is likewise provider-only.
  const deepseek = body.packages.find((pkg) => pkg.source === DEEPSEEK_SOURCE);
  assert.ok(deepseek, "pi-DeepSeek is configured");
  assert.equal(deepseek.status !== "missing", true, "its staged clone is found");
  assert.equal(deepseek.counts.skills, 0);

  // pi-web-access is a research extension that registers its own librarian
  // skill, so exactly one package skill is expected.
  const webAccess = body.packages.find((pkg) => pkg.source === WEB_ACCESS_SOURCE);
  assert.ok(webAccess, "pi-web-access is configured");
  assert.equal(webAccess.status !== "missing", true, "its staged clone is found");
  assert.equal(webAccess.counts.skills, 1);
});

test("re-seeding never overwrites a user's skill or existing settings", async () => {
  const ownSkill = join(agentDir, "skills", "mermaid", "SKILL.md");
  await writeFile(ownSkill, "# my edited skill\n", "utf8");
  await writeFile(join(agentDir, "settings.json"), `${JSON.stringify({
    defaultProvider: "Agnes",
    packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
  }, null, 2)}\n`, "utf8");

  const again = seedBundledResources({ agentDir, bundledRoot, force: true });
  assert.equal(again.error, undefined);
  assert.deepEqual(again.skillsCopied, []);
  assert.equal(again.packageSeeded, false);
  assert.deepEqual(again.packagesSeeded, []);
  assert.equal(again.settingsUpdated, false);
  assert.equal(await readFile(ownSkill, "utf8"), "# my edited skill\n");
  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.defaultProvider, "Agnes");
});

test("settings written by the previous release gain the newest built-in package on upgrade", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundled-upgrade-"));
  try {
    // A settings.json from before pi-web-access was bundled lists six packages.
    await writeFile(join(dir, "settings.json"), `${JSON.stringify({
      defaultProvider: "Agnes",
      packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE],
    }, null, 2)}\n`, "utf8");
    const seeded = seedBundledResources({ agentDir: dir, bundledRoot, force: true });
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(join(dir, "settings.json"), "utf8"));
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
      "the new built-in package is appended without reordering the user's list");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a legacy local pi-Kimi path is migrated to the built-in source exactly once", async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), "pi-bundled-kimi-"));
  try {
    const legacyWindowsPath = String.raw`D:\AI代理插件\pi-provider-kimi`;
    await writeFile(join(legacyDir, "settings.json"), `${JSON.stringify({
      defaultProvider: "Agnes",
      packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, legacyWindowsPath, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
    }, null, 2)}\n`, "utf8");

    const seeded = seedBundledResources({ agentDir: legacyDir, bundledRoot, force: true });
    assert.equal(seeded.error, undefined);
    assert.equal(seeded.settingsUpdated, true);
    const settings = JSON.parse(await readFile(join(legacyDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, "Agnes", "unrelated settings are preserved");
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
      "the local dev path is replaced in place and the duplicate URL collapses");
    assert.equal(existsSync(join(legacyDir, ...KIMI_CACHE_PARTS, ".git", "config")), true,
      "the bundled clone is staged for the migrated entry");
    assert.equal(existsSync(join(legacyDir, ...KIMI_CACHE_PARTS, "dist", "index.js")), true);
  } finally {
    await rm(legacyDir, { recursive: true, force: true });
  }
});

test("a legacy local pi-doubao path is migrated to the built-in source exactly once", async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), "pi-bundled-doubao-"));
  try {
    const legacyWindowsPath = String.raw`D:\AI代理插件\pi-provider-doubao`;
    await writeFile(join(legacyDir, "settings.json"), `${JSON.stringify({
      defaultProvider: "Agnes",
      packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, legacyWindowsPath, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
    }, null, 2)}\n`, "utf8");

    const seeded = seedBundledResources({ agentDir: legacyDir, bundledRoot, force: true });
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(join(legacyDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, "Agnes", "unrelated settings are preserved");
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
      "the local dev path is replaced in place and the duplicate URL collapses");
    const cache = join(legacyDir, "git", "github.com", "zs834581-stack", "pi-doubao");
    assert.equal(existsSync(join(cache, ".git", "config")), true);
    assert.equal(existsSync(join(cache, "src", "index.ts")), true);
    assert.equal(existsSync(join(cache, "node_modules", "playwright", "package.json")), true,
      "the playwright runtime is staged for the migrated entry");
  } finally {
    await rm(legacyDir, { recursive: true, force: true });
  }
});

test("a legacy local pi-Qwen path is migrated to the built-in source exactly once", async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), "pi-bundled-qwen-"));
  try {
    const legacyWindowsPath = String.raw`D:\AI代理插件\pi-provider-Qwen`;
    await writeFile(join(legacyDir, "settings.json"), `${JSON.stringify({
      defaultProvider: "Agnes",
      packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, legacyWindowsPath],
    }, null, 2)}\n`, "utf8");

    const seeded = seedBundledResources({ agentDir: legacyDir, bundledRoot, force: true });
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(join(legacyDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, "Agnes", "unrelated settings are preserved");
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
      "the local dev path is replaced in place and the duplicate URL collapses");
    const cache = join(legacyDir, "git", "github.com", "zs834581-stack", "pi-Qwen");
    assert.equal(existsSync(join(cache, ".git", "config")), true);
    assert.equal(existsSync(join(cache, "src", "index.ts")), true);
    assert.equal(existsSync(join(cache, "node_modules", "playwright", "package.json")), true,
      "the playwright runtime is staged for the migrated entry");
  } finally {
    await rm(legacyDir, { recursive: true, force: true });
  }
});

test("a legacy local pi-DeepSeek path is migrated to the built-in source exactly once", async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), "pi-bundled-deepseek-"));
  try {
    const legacyWindowsPath = String.raw`D:\AI代理插件\pi-provider-DeepSeek`;
    await writeFile(join(legacyDir, "settings.json"), `${JSON.stringify({
      defaultProvider: "Agnes",
      packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, legacyWindowsPath],
    }, null, 2)}\n`, "utf8");

    const seeded = seedBundledResources({ agentDir: legacyDir, bundledRoot, force: true });
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(join(legacyDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, "Agnes", "unrelated settings are preserved");
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
      "the local dev path is replaced in place and the duplicate URL collapses");
    const cache = join(legacyDir, "git", "github.com", "zs834581-stack", "pi-deepseek");
    assert.equal(existsSync(join(cache, ".git", "config")), true);
    assert.equal(existsSync(join(cache, "src", "index.ts")), true);
    assert.equal(existsSync(join(cache, "assets", "pow.wasm")), true);
    assert.equal(existsSync(join(cache, "node_modules", "playwright", "package.json")), true);
  } finally {
    await rm(legacyDir, { recursive: true, force: true });
  }
});

async function seedWithSettings(content) {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundled-settings-"));
  const settingsPath = join(dir, "settings.json");
  await writeFile(settingsPath, content, "utf8");
  const seeded = seedBundledResources({ agentDir: dir, bundledRoot, force: true });
  return { dir, settingsPath, seeded };
}

test("a UTF-8 BOM in settings.json is parsed, not treated as malformed", async () => {
  const { dir, settingsPath, seeded } = await seedWithSettings(
    `\uFEFF${JSON.stringify({ defaultProvider: "Agnes", theme: "dark", packages: [BUNDLED_PACKAGE_SOURCE] }, null, 2)}\n`,
  );
  try {
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(settings.defaultProvider, "Agnes", "unrelated settings survive");
    assert.equal(settings.theme, "dark");
    assert.ok(settings.packages.includes(KIMI_SOURCE));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable settings.json is never overwritten", async () => {
  const broken = '{"defaultProvider":"Agnes", /* hand-edited */ "theme":"dark"}';
  const { dir, settingsPath, seeded } = await seedWithSettings(broken);
  try {
    assert.match(seeded.settingsError, /not valid JSON/);
    assert.equal(await readFile(settingsPath, "utf8"), broken, "the user's bytes are untouched");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an object-form legacy package is migrated without losing its other fields", async () => {
  const legacy = {
    source: String.raw`D:\AI代理插件\pi-provider-kimi`,
    autoload: false,
    extensions: ["./src/index.ts"],
  };
  const { dir, settingsPath, seeded } = await seedWithSettings(`${JSON.stringify({
    defaultProvider: "Agnes",
    packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, legacy],
  }, null, 2)}\n`);
  try {
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    const kimi = settings.packages.filter((entry) =>
      (typeof entry === "string" ? entry : entry?.source) === KIMI_SOURCE);
    assert.equal(kimi.length, 1, "the provider is registered exactly once");
    assert.equal(kimi[0].autoload, false, "autoload is preserved");
    assert.deepEqual(kimi[0].extensions, ["./src/index.ts"], "extension filters are preserved");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote-looking sources are never rewritten as legacy local paths", async () => {
  const remote = [
    "git@github.com:zs834581-stack/pi-Kimi",
    "gitlab.com/zs834581-stack/pi-Kimi",
    "ssh://git@github.com/zs834581-stack/pi-Kimi",
    "npm:pi-provider-kimi",
  ];
  const { dir, settingsPath, seeded } = await seedWithSettings(`${JSON.stringify({
    packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, ...remote],
  }, null, 2)}\n`);
  try {
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    for (const source of remote) {
      assert.ok(settings.packages.includes(source), `${source} survived migration`);
    }
    assert.ok(settings.packages.includes(KIMI_SOURCE), "the built-in source is still registered");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("URL variants of a built-in source do not create a second package entry", async () => {
  for (const variant of [
    "https://GITHUB.COM/zs834581-stack/pi-Kimi.git/",
    "https://github.com/zs834581-stack/pi-Kimi/",
    "https://github.com/zs834581-stack/pi-Kimi?ref=main",
  ]) {
    const { dir, settingsPath } = await seedWithSettings(`${JSON.stringify({
      packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, variant],
    }, null, 2)}\n`);
    try {
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      const kimi = settings.packages.filter((entry) => typeof entry === "string" && /pi-Kimi/i.test(entry));
      assert.equal(kimi.length, 1, `${variant} must not be joined by a second clone`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Win32 trailing spaces and dots still match a legacy local path", async () => {
  const legacy = String.raw`D:\AI代理插件\pi-provider-kimi. `;
  const { dir, settingsPath } = await seedWithSettings(`${JSON.stringify({
    packages: [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, legacy, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE],
  }, null, 2)}\n`);
  try {
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE, WEB_ACCESS_SOURCE]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every bundled clone has a complete git object database", () => {
  for (const pkg of BUNDLED_PACKAGES) {
    const meta = join(bundledRoot, "packages", pkg.dir, "git-metadata");
    const output = execFileSync("git", ["--git-dir=" + meta, "fsck", "--no-progress"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(output.trim(), "", `${pkg.dir} has broken git objects`);
    const head = execFileSync("git", ["--git-dir=" + meta, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    assert.match(head, /^[0-9a-f]{40}$/, `${pkg.dir} resolves a real HEAD`);
    if (pkg.dir === "pi-kimi") {
      const url = execFileSync("git", ["--git-dir=" + meta, "config", "--get", "remote.origin.url"],
        { encoding: "utf8" }).trim();
      assert.match(url, /github\.com\/zs834581-stack\/pi-Kimi/, "update checks point at the right remote");
    }
    if (pkg.dir === "pi-doubao") {
      const url = execFileSync("git", ["--git-dir=" + meta, "config", "--get", "remote.origin.url"],
        { encoding: "utf8" }).trim();
      assert.match(url, /github\.com\/zs834581-stack\/pi-doubao/, "update checks point at the right remote");
    }
    if (pkg.dir === "pi-qwen") {
      const url = execFileSync("git", ["--git-dir=" + meta, "config", "--get", "remote.origin.url"],
        { encoding: "utf8" }).trim();
      assert.match(url, /github\.com\/zs834581-stack\/pi-Qwen/, "update checks point at the right remote");
    }
    if (pkg.dir === "pi-deepseek") {
      const url = execFileSync("git", ["--git-dir=" + meta, "config", "--get", "remote.origin.url"],
        { encoding: "utf8" }).trim();
      assert.match(url, /github\.com\/zs834581-stack\/pi-deepseek/, "update checks point at the right remote");
    }
    if (pkg.dir === "pi-web-access") {
      const url = execFileSync("git", ["--git-dir=" + meta, "config", "--get", "remote.origin.url"],
        { encoding: "utf8" }).trim();
      assert.match(url, /github\.com\/panamini\/pi-tooling/, "update checks point at the right remote");
    }
  }
});

test("a deleted bundled package file is repaired even when .git already exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundled-repair-"));
  try {
    assert.equal(seedBundledResources({ agentDir: dir, bundledRoot, force: true }).error, undefined);
    const distFile = join(dir, ...KIMI_CACHE_PARTS, "dist", "index.js");
    await rm(distFile);
    assert.equal(existsSync(distFile), false);
    const again = seedBundledResources({ agentDir: dir, bundledRoot, force: true });
    assert.equal(again.error, undefined);
    assert.equal(existsSync(distFile), true, "a package update that removed a file cannot strand the provider");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
