#!/usr/bin/env node
/**
 * Vendors `packages/pi-rsi/src` from a pi checkout into `lib/pi-rsi/`.
 *
 * The vendored tree must stay replaceable: every local change is a unified diff
 * in `lib/pi-rsi/patches/`, applied in filename order after the upstream copy is
 * pulled. `lib/pi-rsi/UPSTREAM.md` records the source, the commit, and the
 * SHA-256 of every vendored file, so a hand edit that skipped its patch fails
 * the check instead of surviving quietly in the copy.
 *
 * Usage:
 *   node scripts/sync-pi-rsi.mjs --source <pi checkout | source archive> \
 *     [--commit <sha>] [--source-label <text>] [--date <YYYY-MM-DD>]
 *   node scripts/sync-pi-rsi.mjs --source <...> --write-patches
 *   node scripts/sync-pi-rsi.mjs --check
 *
 * `--source` accepts the pi repository root, `packages/pi-rsi/src` itself, or a
 * `.tar` / `.tar.gz` archive of the pi sources (the archive is extracted to a
 * temporary directory first).
 *
 * `--write-patches` does not copy anything: it rewrites `patches/` and
 * `patches/manifest.json` from the difference between the current vendored
 * files and the given upstream tree. Use it after editing a vendored file by
 * hand, then run a normal sync to prove the patch replays.
 *
 * `--check` needs no upstream tree. It is the CI gate: it proves the vendored
 * files match UPSTREAM.md, that no file was added or removed without updating
 * the manifest, and that every patch on disk is declared in the patch manifest.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultRootDir = dirname(dirname(fileURLToPath(import.meta.url)));

export const VENDOR_DIR = "lib/pi-rsi";
export const PATCH_DIR = "lib/pi-rsi/patches";
export const MANIFEST_FILE = "lib/pi-rsi/UPSTREAM.md";
export const PATCH_MANIFEST_FILE = "lib/pi-rsi/patches/manifest.json";

function toPosix(path) {
  return path.split(/[\\/]/).join("/");
}

/** Hash LF-normalized text so a Windows checkout with autocrlf matches CI. */
export function hashSource(text) {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

function normalizeText(text) {
  return text.replace(/\r\n/g, "\n");
}

async function listFiles(directory, predicate) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path, predicate));
    else if (predicate(entry.name)) files.push(path);
  }
  return files;
}

/** Every vendored `.ts` file, relative to lib/pi-rsi and slash-separated. */
export async function listVendored(rootDir = defaultRootDir) {
  const directory = join(rootDir, VENDOR_DIR);
  if (!existsSync(directory)) return [];
  const files = await listFiles(directory, (name) => name.endsWith(".ts"));
  return files.map((path) => toPosix(relative(directory, path))).sort();
}

function parseBullet(text, label) {
  const match = new RegExp(`^- ${label}: (.*)$`, "m").exec(text);
  if (!match) return undefined;
  return match[1].trim().replace(/^`(.*)`$/, "$1");
}

/** Parse the generated sections of UPSTREAM.md: bullets plus the hash table. */
export function parseUpstreamManifest(rawText) {
  // A Windows checkout with core.autocrlf=true stores every line ending as
  // CRLF; the hash regex below anchors on `$`, which cannot match before a
  // stray `\r`, so normalize first (as hashSource already does for file text).
  const text = normalizeText(rawText);
  const marker = text.indexOf("## SHA-256");
  if (marker < 0) throw new Error(`${MANIFEST_FILE} has no "## SHA-256" section`);
  const files = new Map();
  for (const line of text.slice(marker).split("\n")) {
    const match = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
    if (match) files.set(toPosix(match[2].trim()), match[1]);
  }
  return {
    source: parseBullet(text, "Source"),
    commit: parseBullet(text, "Commit"),
    copied: parseBullet(text, "Copied"),
    declaredFiles: Number(parseBullet(text, "Files")),
    files,
  };
}

/**
 * Read `patches/manifest.json`. A tree that has `.patch` files but no manifest
 * still works (descriptions default); `--check` reports the missing manifest.
 */
export async function readPatchManifest(rootDir = defaultRootDir) {
  const manifestPath = join(rootDir, PATCH_MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    const parsed = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!Array.isArray(parsed.patches)) throw new Error(`${PATCH_MANIFEST_FILE}: "patches" must be an array`);
    return parsed;
  }
  return { patches: await discoverPatchFiles(rootDir) };
}

async function discoverPatchFiles(rootDir) {
  const directory = join(rootDir, PATCH_DIR);
  if (!existsSync(directory)) return [];
  const files = await listFiles(directory, (name) => name.endsWith(".patch"));
  return files
    .map((path) => toPosix(relative(directory, path)))
    .sort()
    .map((file) => ({ file, description: "Local patch (no description recorded)." }));
}

/** The `/dev/null`-free target of a single-file unified diff. */
function patchTarget(patchText, name) {
  for (const line of patchText.split("\n")) {
    if (!line.startsWith("+++ ")) continue;
    const path = line.slice(4).trim();
    if (path === "/dev/null") throw new Error(`${name}: patches that delete a file are not supported`);
    return toPosix(path.replace(/^b\//, ""));
  }
  throw new Error(`${name}: no "+++ " header found`);
}

/**
 * Apply one unified diff. Supports context, additions, deletions, several
 * hunks, and "\ No newline at end of file"; anything that does not line up is
 * an error rather than a partial write.
 */
export function applyPatch(patchText, original, name = "patch") {
  const hunks = [];
  let current = null;
  for (const line of patchText.split("\n")) {
    if (line.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) throw new Error(`${name}: malformed hunk header: ${line}`);
      current = {
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        ops: [],
      };
      hunks.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("\\")) {
      const last = current.ops.at(-1);
      if (!last) throw new Error(`${name}: "no newline" marker without a line`);
      last.noEol = true;
      continue;
    }
    if (line === "") continue;
    const op = line[0];
    if (op !== " " && op !== "+" && op !== "-") {
      throw new Error(`${name}: unsupported diff line: ${JSON.stringify(line)}`);
    }
    current.ops.push({ op, content: line.slice(1) });
  }
  if (hunks.length === 0) throw new Error(`${name}: no hunks found`);

  // Each chunk keeps its trailing newline; the last chunk may lack one.
  const chunks = original.split(/(?<=\n)/);
  if (chunks.at(-1) === "") chunks.pop();

  const output = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const oldLines = hunk.ops.filter((op) => op.op !== "+").length;
    const newLines = hunk.ops.filter((op) => op.op !== "-").length;
    if (oldLines !== hunk.oldCount || newLines !== hunk.newCount) {
      throw new Error(
        `${name}: hunk counts do not match its body (expected -${hunk.oldCount}/+${hunk.newCount}, ` +
          `found -${oldLines}/+${newLines})`,
      );
    }
    const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < cursor) throw new Error(`${name}: hunks overlap or are out of order`);
    output.push(...chunks.slice(cursor, start));
    cursor = start;
    for (const op of hunk.ops) {
      const text = op.noEol ? op.content : `${op.content}\n`;
      if (op.op === "+") {
        output.push(text);
        continue;
      }
      if (chunks[cursor] !== text) {
        throw new Error(
          `${name}: hunk context does not match line ${cursor + 1}: ` +
            `expected ${JSON.stringify(text)}, found ${JSON.stringify(chunks[cursor])}`,
        );
      }
      if (op.op === " ") output.push(chunks[cursor]);
      cursor += 1;
    }
  }
  output.push(...chunks.slice(cursor));
  return output.join("");
}

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

async function resolveSource(input) {
  if (!input) throw new Error("--source is required");
  const resolved = resolve(process.cwd(), input);
  const info = await stat(resolved).catch(() => undefined);
  if (!info) throw new Error(`--source not found: ${input}`);

  if (info.isDirectory()) {
    return { directory: await findSourceDirectory(resolved), cleanup: undefined };
  }

  const extracted = await mkdtemp(join(tmpdir(), "pi-rsi-source-"));
  const tar = run("tar", ["-xf", resolved, "-C", extracted], { cwd: extracted });
  if (tar.status !== 0) {
    await rm(extracted, { recursive: true, force: true });
    throw new Error(`could not extract ${input}: ${(tar.stderr || "").trim()}`);
  }
  let directory;
  try {
    directory = await findSourceDirectory(extracted);
  } catch (error) {
    await rm(extracted, { recursive: true, force: true });
    throw error;
  }
  return { directory, cleanup: () => rm(extracted, { recursive: true, force: true }) };
}

async function findSourceDirectory(directory) {
  if (existsSync(join(directory, "extension.ts"))) return directory;
  const nested = join(directory, "packages", "pi-rsi", "src");
  if (existsSync(join(nested, "extension.ts"))) return nested;
  const archives = existsSync(directory)
    ? (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory())
    : [];
  for (const entry of archives) {
    const nestedArchive = join(directory, entry.name, "packages", "pi-rsi", "src");
    if (existsSync(join(nestedArchive, "extension.ts"))) return nestedArchive;
  }
  throw new Error(`no packages/pi-rsi/src found under ${directory}`);
}

async function listSourceFiles(directory) {
  const files = await listFiles(directory, (name) => name.endsWith(".ts"));
  return files.map((path) => toPosix(relative(directory, path))).sort();
}

function gitCommit(directory) {
  const result = run("git", ["rev-parse", "HEAD"], { cwd: directory });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function isoDate(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function renderManifest({ source, commit, date, files, patches }) {
  const lines = [
    "# pi-rsi upstream copy",
    "",
    "`lib/pi-rsi/` vendors `packages/pi-rsi/src` from the pi checkout. The files",
    "below are verbatim upstream copies except for the patches in `patches/`,",
    "which are applied in filename order. Do not hand-edit a vendored file",
    "without regenerating its patch: `node scripts/sync-pi-rsi.mjs --check`",
    "fails when a hash here no longer matches the file.",
    "",
    "Fork-only behavior stays outside this directory, in `lib/rsi-*.ts`. That",
    "includes the RSI settings panel and API, pending replay plus consolidation,",
    "and the in-process replay runner used when no `pi` CLI exists. Those files",
    "are not compared against upstream and need no patch.",
    "",
    `- Source: \`${source}\``,
    `- Commit: \`${commit}\``,
    `- Copied: ${date}`,
    `- Files: ${files.size}`,
    `- Patches: ${patches.length}`,
    "",
    "## Local patches",
    "",
    "Each patch is a unified diff against the upstream file. Keep it small enough",
    "to replay on the next pi release; fork-only behavior belongs in `lib/rsi-*.ts`.",
    "",
    ...patches.map((patch) => `- \`patches/${patch.file}\` - ${patch.description}`),
    "",
    "## SHA-256",
    "",
    ...[...files.entries()].map(([path, hash]) => `${hash}  ${path}`),
    "",
  ];
  return lines.join("\n");
}

/** The CI gate: vendored tree, hash table, and patch manifest agree. */
export async function checkVendored({ rootDir = defaultRootDir } = {}) {
  const problems = [];
  const manifestPath = join(rootDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    return { ok: false, problems: [`${MANIFEST_FILE} is missing`], fileCount: 0, patchCount: 0 };
  }
  const manifest = parseUpstreamManifest(await readFile(manifestPath, "utf8"));
  const vendored = await listVendored(rootDir);

  for (const path of manifest.files.keys()) {
    if (!vendored.includes(path)) problems.push(`${path}: recorded in UPSTREAM.md but missing from ${VENDOR_DIR}`);
  }
  for (const path of vendored) {
    if (!manifest.files.has(path)) {
      problems.push(`${path}: vendored without an UPSTREAM.md hash (run a sync instead of copying by hand)`);
    }
  }
  for (const [path, expected] of manifest.files) {
    if (!vendored.includes(path)) continue;
    const actual = hashSource(await readFile(join(rootDir, VENDOR_DIR, path), "utf8"));
    if (actual !== expected) {
      problems.push(
        `${path}: vendored file changed (expected ${expected}, found ${actual}); ` +
          "edit the upstream copy and regenerate its patch, or run a sync",
      );
    }
  }
  if (Number.isFinite(manifest.declaredFiles) && manifest.declaredFiles !== manifest.files.size) {
    problems.push(`UPSTREAM.md says ${manifest.declaredFiles} files but lists ${manifest.files.size} hashes`);
  }

  const patchManifestPath = join(rootDir, PATCH_MANIFEST_FILE);
  let patches = [];
  if (!existsSync(patchManifestPath)) {
    problems.push(`${PATCH_MANIFEST_FILE} is missing`);
  } else {
    patches = (await readPatchManifest(rootDir)).patches;
    const declared = new Set();
    for (const patch of patches) {
      if (!patch.file || typeof patch.file !== "string") {
        problems.push(`${PATCH_MANIFEST_FILE}: every entry needs a "file"`);
        continue;
      }
      declared.add(patch.file);
      const path = join(rootDir, PATCH_DIR, patch.file);
      if (!existsSync(path)) {
        problems.push(`patches/${patch.file}: declared in ${PATCH_MANIFEST_FILE} but missing`);
        continue;
      }
      if (typeof patch.description !== "string" || patch.description.trim() === "") {
        problems.push(`patches/${patch.file}: a description is required so UPSTREAM.md explains the patch`);
      }
    }
    for (const file of await discoverPatchFiles(rootDir)) {
      if (!declared.has(file.file)) problems.push(`patches/${file.file}: on disk but missing from ${PATCH_MANIFEST_FILE}`);
    }
  }

  return { ok: problems.length === 0, problems, fileCount: manifest.files.size, patchCount: patches.length };
}

/**
 * Pull the upstream tree into lib/pi-rsi, replay every patch, and rewrite
 * UPSTREAM.md. Throws, leaving the tree untouched, when a patch does not apply.
 */
export async function syncVendored({
  rootDir = defaultRootDir,
  source,
  sourceLabel,
  commit,
  date,
} = {}) {
  const resolved = await resolveSource(source);
  try {
    const upstream = await listSourceFiles(resolved.directory);
    if (upstream.length === 0) throw new Error(`no TypeScript files under ${resolved.directory}`);
    const patches = await readPatchManifest(rootDir);
    const target = join(rootDir, VENDOR_DIR);

    const removals = (await listVendored(rootDir)).filter((path) => !upstream.includes(path));
    for (const path of removals) await rm(join(target, path));

    const additions = upstream.filter((path) => !existsSync(join(target, path)));
    for (const path of upstream) {
      const destination = join(target, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, await readFile(join(resolved.directory, path)));
    }

    for (const patch of patches.patches) {
      const patchText = await readFile(join(rootDir, PATCH_DIR, patch.file), "utf8");
      const path = patchTarget(patchText, patch.file);
      const filePath = join(target, path);
      if (!existsSync(filePath)) throw new Error(`${patch.file}: target ${path} is not in the upstream tree`);
      const original = await readFile(filePath, "utf8");
      await writeFile(filePath, applyPatch(patchText, original, patch.file));
    }

    const files = new Map();
    for (const path of upstream) {
      files.set(path, hashSource(await readFile(join(target, path), "utf8")));
    }
    const label = sourceLabel ?? toPosix(source);
    const resolvedCommit = commit ?? gitCommit(resolved.directory) ?? "unknown";
    const text = renderManifest({
      source: label,
      commit: resolvedCommit,
      date: date ?? isoDate(),
      files,
      patches: patches.patches,
    });
    await writeFile(join(rootDir, MANIFEST_FILE), text);

    return { files: upstream.length, patches: patches.patches.length, added: additions, removed: removals };
  } finally {
    if (resolved.cleanup) await resolved.cleanup();
  }
}

/**
 * Rewrite `patches/` from the difference between the vendored tree and the
 * given upstream tree. Descriptions of existing patches are preserved.
 */
export async function writePatches({ rootDir = defaultRootDir, source } = {}) {
  const resolved = await resolveSource(source);
  try {
    const upstreamFiles = await listSourceFiles(resolved.directory);
    const vendored = await listVendored(rootDir);
    for (const path of vendored) {
      if (!upstreamFiles.includes(path)) {
        throw new Error(`${path}: vendored file has no upstream counterpart; remove it instead of patching it`);
      }
    }
    const previous = await readPatchManifest(rootDir);
    const descriptions = new Map(previous.patches.map((patch) => [patch.file, patch.description]));
    const written = [];
    const scratch = await mkdtemp(join(tmpdir(), "pi-rsi-diff-"));
    try {
      for (const path of vendored) {
        const upstreamText = normalizeText(await readFile(join(resolved.directory, path), "utf8"));
        const vendoredText = normalizeText(await readFile(join(rootDir, VENDOR_DIR, path), "utf8"));
        const patchFile = `${path}.patch`;
        if (upstreamText === vendoredText) continue;
        await mkdir(dirname(join(scratch, "a", path)), { recursive: true });
        await mkdir(dirname(join(scratch, "b", path)), { recursive: true });
        await writeFile(join(scratch, "a", path), upstreamText);
        await writeFile(join(scratch, "b", path), vendoredText);
        const diff = run(
          "git",
          [
            "-c",
            "core.autocrlf=false",
            "diff",
            "--no-index",
            "--no-color",
            "--src-prefix=",
            "--dst-prefix=",
            "--",
            toPosix(join("a", path)),
            toPosix(join("b", path)),
          ],
          { cwd: scratch },
        );
        if (diff.status !== 1) {
          throw new Error(`git diff failed for ${path}: ${(diff.stderr || "").trim() || `exit ${diff.status}`}`);
        }
        const patchPath = join(rootDir, PATCH_DIR, patchFile);
        await mkdir(dirname(patchPath), { recursive: true });
        await writeFile(patchPath, diff.stdout);
        descriptions.set(patchFile, descriptions.get(patchFile) ?? `Local patch for ${path}.`);
        written.push(patchFile);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }

    const directory = join(rootDir, PATCH_DIR);
    if (existsSync(directory)) {
      for (const file of await discoverPatchFiles(rootDir)) {
        if (written.includes(file.file)) continue;
        await rm(join(directory, file.file));
        descriptions.delete(file.file);
      }
    }
    const patches = written
      .sort()
      .map((file) => ({ file, description: descriptions.get(file) ?? `Local patch for ${file}.` }));
    await writeFile(join(rootDir, PATCH_MANIFEST_FILE), `${JSON.stringify({ patches }, null, 2)}\n`);
    return { patches: patches.map((patch) => patch.file) };
  } finally {
    if (resolved.cleanup) await resolved.cleanup();
  }
}

function parseArgs(argv) {
  const options = { check: false, writePatches: false };
  const named = { "--source": "source", "--commit": "commit", "--source-label": "sourceLabel", "--date": "date" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--write-patches") options.writePatches = true;
    else if (named[argument]) {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${argument} needs a value`);
      options[named[argument]] = value;
      index += 1;
    } else if (argument.startsWith("--") && argument.includes("=")) {
      const [flag, ...rest] = argument.split("=");
      if (!named[flag]) throw new Error(`unknown option: ${flag}`);
      options[named[flag]] = rest.join("=");
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.check) {
    const result = await checkVendored();
    if (!result.ok) {
      console.error(`pi-rsi copy drifted from ${MANIFEST_FILE}:`);
      for (const problem of result.problems) console.error(`  - ${problem}`);
      console.error("Run a sync from the pi sources, or restore the file and its patch.");
      process.exitCode = 1;
      return;
    }
    console.log(`pi-rsi copy matches UPSTREAM.md (${result.fileCount} files, ${result.patchCount} patches).`);
    return;
  }
  if (!options.source) throw new Error("--source is required unless --check is used");
  if (options.writePatches) {
    const result = await writePatches(options);
    console.log(`Wrote ${result.patches.length} patch(es): ${result.patches.join(", ") || "(none)"}`);
    return;
  }
  const result = await syncVendored(options);
  console.log(
    `Synced ${result.files} files with ${result.patches} patch(es)` +
      (result.added.length > 0 ? `; added ${result.added.join(", ")}` : "") +
      (result.removed.length > 0 ? `; removed ${result.removed.join(", ")}` : "") +
      ".",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`sync-pi-rsi failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
