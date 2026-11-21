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

// The five single-provider packages bundled before the merge. They no longer
// ship, but settings.json files written by earlier releases still list their
// URLs and must be migrated to the merged package on the next seed.
const WORKBUDDY_SOURCE = "https://github.com/zs834581-stack/pi-WorkBuddy";
const KIMI_SOURCE = "https://github.com/zs834581-stack/pi-Kimi";
const DOUBAO_SOURCE = "https://github.com/zs834581-stack/pi-doubao";
const QWEN_SOURCE = "https://github.com/zs834581-stack/pi-Qwen";
const DEEPSEEK_SOURCE = "https://github.com/zs834581-stack/pi-deepseek";
const SUPERSEDED_SOURCES = [WORKBUDDY_SOURCE, KIMI_SOURCE, DOUBAO_SOURCE, QWEN_SOURCE, DEEPSEEK_SOURCE];

const ALL_SOURCE = "https://github.com/zs834581-stack/pi-provider-all";
const ALL_CACHE = join(agentDir, "git", "github.com", "zs834581-stack", "pi-provider-all");
const ALL_CACHE_PARTS = ["git", "github.com", "zs834581-stack", "pi-provider-all"];
const WEB_ACCESS_SOURCE = "https://github.com/panamini/pi-tooling";
const WEB_ACCESS_CACHE_PARTS = ["git", "github.com", "panamini", "pi-tooling"];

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
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-provider-all", "git-metadata", "config")), true,
    "the pi-provider-all clone is stored the same way");
  assert.equal(existsSync(join(bundledRoot, "packages", "pi-web-access", "git-metadata", "config")), true,
    "the pi-web-access clone is stored the same way");
});

test("a fresh agent dir gets all built-in skills, three package clones and their settings entries", async () => {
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

  // pi-provider-all is a five-in-one provider bundle: one clone whose
  // package.json loads each provider's src/index.ts as a separate extension.
  assert.equal(existsSync(join(ALL_CACHE, ".git", "config")), true);
  assert.equal(existsSync(join(ALL_CACHE, ".git", "objects")), true,
    "the restore is a usable git repo, so update checks can resolve HEAD");
  const allPackage = JSON.parse(await readFile(join(ALL_CACHE, "package.json"), "utf8"));
  assert.equal(allPackage.name, "pi-provider-all");
  assert.deepEqual(allPackage.pi.extensions, [
    "./providers/workbuddy/src/index.ts",
    "./providers/kimi/src/index.ts",
    "./providers/deepseek/src/index.ts",
    "./providers/qwen/src/index.ts",
    "./providers/doubao/src/index.ts",
  ]);
  for (const provider of ["workbuddy", "kimi", "deepseek", "qwen", "doubao"]) {
    assert.equal(existsSync(join(ALL_CACHE, "providers", provider, "src", "index.ts")), true,
      `the ${provider} extension ships with the bundle`);
    assert.equal(skillFiles(join(ALL_CACHE, "providers", provider, "skills")).length, 0);
  }
  // The provider extensions import playwright at module load time and the
  // DeepSeek PoW solver reads its wasm from providers/deepseek/assets/, so
  // all of these must survive staging.
  assert.equal(existsSync(join(ALL_CACHE, "node_modules", "playwright", "package.json")), true);
  assert.equal(existsSync(join(ALL_CACHE, "node_modules", "playwright-core", "package.json")), true);
  assert.equal(existsSync(join(ALL_CACHE, "providers", "deepseek", "assets", "pow.wasm")), true,
    "the PoW solver's wasm must ship with the package");
  assert.equal(skillFiles(join(ALL_CACHE, "skills")).length, 0);
  assert.match(await readFile(join(ALL_CACHE, ".git", "config"), "utf8"),
    /github\.com\/zs834581-stack\/pi-provider-all/);

  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.ok(settings.packages.includes(BUNDLED_PACKAGE_SOURCE));
  assert.ok(settings.packages.includes(ALL_SOURCE));
  assert.ok(settings.packages.includes(WEB_ACCESS_SOURCE));
  assert.equal(settings.packages.length, 3, "only the bundled sources are registered");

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

  // pi-provider-all is provider-only (its node_modules is not a skill).
  const all = body.packages.find((pkg) => pkg.source === ALL_SOURCE);
  assert.ok(all, "pi-provider-all is configured");
  assert.equal(all.status !== "missing", true, "its staged clone is found");
  assert.equal(all.counts.skills, 0);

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
    packages: [BUNDLED_PACKAGE_SOURCE, ALL_SOURCE, WEB_ACCESS_SOURCE],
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

test("settings written by the previous release migrate to the merged package on upgrade", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundled-upgrade-"));
  try {
    // A settings.json from before the five single-provider packages were
    // merged into pi-provider-all.
    await writeFile(join(dir, "settings.json"), `${JSON.stringify({
      defaultProvider: "Agnes",
      packages: [BUNDLED_PACKAGE_SOURCE, ...SUPERSEDED_SOURCES, WEB_ACCESS_SOURCE],
    }, null, 2)}\n`, "utf8");
    const seeded = seedBundledResources({ agentDir: dir, bundledRoot, force: true });
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(join(dir, "settings.json"), "utf8"));
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, ALL_SOURCE, WEB_ACCESS_SOURCE],
      "every superseded URL is migrated in place and the duplicates collapse");
    const cache = join(dir, ...ALL_CACHE_PARTS);
    assert.equal(existsSync(join(cache, "providers", "kimi", "src", "index.ts")), true,
      "the merged clone is staged for the migrated entry");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a legacy local provider path is migrated to the merged package exactly once", async () => {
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
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, ALL_SOURCE, WEB_ACCESS_SOURCE],
      "the local dev path and the old URLs all collapse into the merged package");
    assert.equal(existsSync(join(legacyDir, ...ALL_CACHE_PARTS, ".git", "config")), true,
      "the bundled clone is staged for the migrated entry");
    assert.equal(existsSync(join(legacyDir, ...ALL_CACHE_PARTS, "providers", "kimi", "src", "index.ts")), true);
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
    assert.ok(settings.packages.includes(ALL_SOURCE));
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
    packages: [BUNDLED_PACKAGE_SOURCE, legacy],
  }, null, 2)}\n`);
  try {
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    const all = settings.packages.filter((entry) =>
      (typeof entry === "string" ? entry : entry?.source) === ALL_SOURCE);
    assert.equal(all.length, 1, "the provider is registered exactly once");
    assert.equal(all[0].autoload, false, "autoload is preserved");
    assert.deepEqual(all[0].extensions, ["./src/index.ts"], "extension filters are preserved");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote-looking sources are never rewritten as legacy local paths", async () => {
  const remote = [
    "git@github.com:zs834581-stack/pi-provider-all",
    "gitlab.com/zs834581-stack/pi-provider-all",
    "ssh://git@github.com/zs834581-stack/pi-provider-all",
    "npm:pi-provider-all",
  ];
  const { dir, settingsPath, seeded } = await seedWithSettings(`${JSON.stringify({
    packages: [BUNDLED_PACKAGE_SOURCE, ...remote],
  }, null, 2)}\n`);
  try {
    assert.equal(seeded.error, undefined);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    for (const source of remote) {
      assert.ok(settings.packages.includes(source), `${source} survived migration`);
    }
    assert.ok(settings.packages.includes(ALL_SOURCE), "the built-in source is still registered");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("URL variants of a built-in source do not create a second package entry", async () => {
  for (const variant of [
    "https://GITHUB.COM/zs834581-stack/pi-provider-all.git/",
    "https://github.com/zs834581-stack/pi-provider-all/",
    "https://github.com/zs834581-stack/pi-provider-all?ref=main",
  ]) {
    const { dir, settingsPath } = await seedWithSettings(`${JSON.stringify({
      packages: [BUNDLED_PACKAGE_SOURCE, variant],
    }, null, 2)}\n`);
    try {
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      const all = settings.packages.filter((entry) => typeof entry === "string" && /pi-provider-all/i.test(entry));
      assert.equal(all.length, 1, `${variant} must not be joined by a second clone`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Win32 trailing spaces and dots still match a legacy local path", async () => {
  const legacy = String.raw`D:\AI代理插件\pi-provider-kimi. `;
  const { dir, settingsPath } = await seedWithSettings(`${JSON.stringify({
    packages: [BUNDLED_PACKAGE_SOURCE, legacy, DOUBAO_SOURCE, DEEPSEEK_SOURCE],
  }, null, 2)}\n`);
  try {
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(settings.packages, [BUNDLED_PACKAGE_SOURCE, ALL_SOURCE, WEB_ACCESS_SOURCE],
      "the trailing-space path and the old URLs collapse into the merged package");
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
    if (pkg.dir === "pi-provider-all") {
      const url = execFileSync("git", ["--git-dir=" + meta, "config", "--get", "remote.origin.url"],
        { encoding: "utf8" }).trim();
      assert.match(url, /github\.com\/zs834581-stack\/pi-provider-all/, "update checks point at the right remote");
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
    const srcFile = join(dir, ...ALL_CACHE_PARTS, "providers", "kimi", "src", "index.ts");
    await rm(srcFile);
    assert.equal(existsSync(srcFile), false);
    const again = seedBundledResources({ agentDir: dir, bundledRoot, force: true });
    assert.equal(again.error, undefined);
    assert.equal(existsSync(srcFile), true, "a package update that removed a file cannot strand the provider");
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
