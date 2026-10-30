import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  MANIFEST_FILE,
  PATCH_DIR,
  PATCH_MANIFEST_FILE,
  VENDOR_DIR,
  applyPatch,
  checkVendored,
  hashSource,
  parseUpstreamManifest,
  syncVendored,
  writePatches,
} from "./sync-pi-rsi.mjs";

const UPSTREAM_NOTES = "alpha\nbeta\ngamma\n";
const PATCHED_NOTES = "alpha\nbeta\ngamma\ndelta\n";
const NOTES_PATCH = [
  "--- a/notes.ts",
  "+++ b/notes.ts",
  "@@ -1,3 +1,4 @@",
  " alpha",
  " beta",
  " gamma",
  "+delta",
  "",
].join("\n");

test("the vendored copy matches UPSTREAM.md and its patches", async () => {
  const result = await checkVendored();
  assert.deepEqual(result.problems, []);
  assert.ok(result.ok);
  assert.ok(result.fileCount > 0);
  // Bump this when a patch is added on purpose; an accidental one should fail here.
  // 6 = extension.ts + improve/replay.ts + improve/evalset.ts (R1) +
  // improve/types.ts + improve/gate.ts + improve/run.ts (R8/R9/R10).
  assert.equal(result.patchCount, 6);
});

test("hashing ignores CRLF checkouts", () => {
  assert.equal(hashSource("a\r\nb\r\n"), hashSource("a\nb\n"));
});

test("applyPatch adds, removes, and keeps context", () => {
  assert.equal(applyPatch(NOTES_PATCH, UPSTREAM_NOTES, "notes.ts.patch"), PATCHED_NOTES);
  const removal = [
    "--- a/notes.ts",
    "+++ b/notes.ts",
    "@@ -1,4 +1,2 @@",
    " alpha",
    "-beta",
    "-gamma",
    "-delta",
    "+kept",
    "",
  ].join("\n");
  assert.equal(applyPatch(removal, PATCHED_NOTES, "remove"), "alpha\nkept\n");
});

test("applyPatch rejects context that does not match", () => {
  assert.throws(
    () => applyPatch(NOTES_PATCH, "alpha\nBETA\ngamma\n", "notes.ts.patch"),
    /notes\.ts\.patch: hunk context does not match line 2/,
  );
});

test("applyPatch writes a file without a trailing newline", () => {
  const patch = [
    "--- a/last.ts",
    "+++ b/last.ts",
    "@@ -1 +1 @@",
    "-old",
    "\\ No newline at end of file",
    "+new",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  assert.equal(applyPatch(patch, "old", "last.ts.patch"), "new");
});

test("applyPatch rejects hunks whose counts disagree with the body", () => {
  const patch = ["--- a/notes.ts", "+++ b/notes.ts", "@@ -1,3 +1,4 @@", " alpha", " beta", ""].join("\n");
  assert.throws(() => applyPatch(patch, UPSTREAM_NOTES, "broken.patch"), /hunk counts do not match/);
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-rsi-sync-"));
  const source = join(root, "upstream");
  await mkdir(join(root, VENDOR_DIR, "patches"), { recursive: true });
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "extension.ts"), "export const marker = true;\n");
  await writeFile(join(source, "notes.ts"), UPSTREAM_NOTES);
  await writeFile(join(source, "obsolete.ts"), "export const kept = 1;\n");
  await writeFile(join(root, VENDOR_DIR, "stale.ts"), "export const stale = 1;\n");
  await writeFile(join(root, VENDOR_DIR, "notes.ts"), PATCHED_NOTES);
  await writeFile(join(root, VENDOR_DIR, "patches", "notes.ts.patch"), NOTES_PATCH);
  await writeFile(
    join(root, PATCH_MANIFEST_FILE),
    `${JSON.stringify({ patches: [{ file: "notes.ts.patch", description: "Adds the delta line." }] }, null, 2)}\n`,
  );
  await writeFile(join(root, MANIFEST_FILE), "# placeholder\n");
  return { root, source, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a sync copies upstream, replays patches, and rewrites UPSTREAM.md", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);

  const result = await syncVendored({
    rootDir: root,
    source,
    sourceLabel: "fixture checkout",
    commit: "abc1234",
    date: "2026-01-02",
  });

  assert.equal(result.files, 3);
  assert.equal(result.patches, 1);
  assert.deepEqual(result.removed, ["stale.ts"]);
  assert.equal(await readFile(join(root, VENDOR_DIR, "notes.ts"), "utf8"), PATCHED_NOTES);
  assert.equal(await readFile(join(root, VENDOR_DIR, "obsolete.ts"), "utf8"), "export const kept = 1;\n");
  assert.equal(existsSync(join(root, VENDOR_DIR, "stale.ts")), false);

  const manifest = parseUpstreamManifest(await readFile(join(root, MANIFEST_FILE), "utf8"));
  assert.equal(manifest.source, "fixture checkout");
  assert.equal(manifest.commit, "abc1234");
  assert.equal(manifest.copied, "2026-01-02");
  assert.deepEqual([...manifest.files.keys()], ["extension.ts", "notes.ts", "obsolete.ts"]);
  assert.equal(manifest.files.get("notes.ts"), hashSource(PATCHED_NOTES));

  const check = await checkVendored({ rootDir: root });
  assert.deepEqual(check.problems, []);
});

test("a CRLF checkout still parses the manifest's hash table", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);
  await syncVendored({ rootDir: root, source, sourceLabel: "fixture checkout", commit: "abc1234", date: "2026-01-02" });

  const written = await readFile(join(root, MANIFEST_FILE), "utf8");
  const manifest = parseUpstreamManifest(written.replace(/\n/g, "\r\n"));
  assert.equal(manifest.declaredFiles, 3);
  assert.deepEqual([...manifest.files.keys()], ["extension.ts", "notes.ts", "obsolete.ts"]);
  assert.equal(manifest.files.get("notes.ts"), hashSource(PATCHED_NOTES));
});

test("check reports a hand edit that skipped its patch", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);
  await syncVendored({ rootDir: root, source, sourceLabel: "fixture", commit: "abc1234", date: "2026-01-02" });

  await writeFile(join(root, VENDOR_DIR, "notes.ts"), `${PATCHED_NOTES}hand edit\n`);

  const check = await checkVendored({ rootDir: root });
  assert.equal(check.ok, false);
  assert.match(check.problems.join("\n"), /notes\.ts: vendored file changed/);
});

test("check reports files and patches that the manifest does not know", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);
  await syncVendored({ rootDir: root, source, sourceLabel: "fixture", commit: "abc1234", date: "2026-01-02" });

  await writeFile(join(root, VENDOR_DIR, "extra.ts"), "export const extra = 1;\n");
  await writeFile(join(root, PATCH_DIR, "extra.ts.patch"), NOTES_PATCH);

  const check = await checkVendored({ rootDir: root });
  assert.equal(check.ok, false);
  assert.match(check.problems.join("\n"), /extra\.ts: vendored without an UPSTREAM\.md hash/);
  assert.match(check.problems.join("\n"), /patches\/extra\.ts\.patch: on disk but missing/);
});

test("a sync refuses to write when a patch no longer applies", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);
  await writeFile(join(source, "notes.ts"), "alpha\nchanged\ngamma\n");

  await assert.rejects(
    () => syncVendored({ rootDir: root, source, sourceLabel: "fixture", commit: "abc1234", date: "2026-01-02" }),
    /notes\.ts\.patch: hunk context does not match line 2/,
  );
});

test("writePatches records a hand edit, and the next sync replays it", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);

  await rm(join(root, VENDOR_DIR, "stale.ts"));
  await writeFile(join(root, VENDOR_DIR, "obsolete.ts"), "export const kept = 1;\nexport const added = 2;\n");
  const written = await writePatches({ rootDir: root, source });
  assert.deepEqual(written.patches, ["notes.ts.patch", "obsolete.ts.patch"]);

  const manifest = JSON.parse(await readFile(join(root, PATCH_MANIFEST_FILE), "utf8"));
  assert.deepEqual(
    manifest.patches.map((patch) => patch.file),
    ["notes.ts.patch", "obsolete.ts.patch"],
  );
  assert.equal(manifest.patches[0].description, "Adds the delta line.");
  assert.match(await readFile(join(root, PATCH_DIR, "obsolete.ts.patch"), "utf8"), /\+export const added = 2;/);

  await syncVendored({ rootDir: root, source, sourceLabel: "fixture", commit: "abc1234", date: "2026-01-02" });
  assert.equal(
    await readFile(join(root, VENDOR_DIR, "obsolete.ts"), "utf8"),
    "export const kept = 1;\nexport const added = 2;\n",
  );
  assert.deepEqual((await checkVendored({ rootDir: root })).problems, []);
});

test("writePatches drops a patch whose upstream file now matches", async (t) => {
  const { root, source, cleanup } = await fixture();
  t.after(cleanup);

  await rm(join(root, VENDOR_DIR, "stale.ts"));
  await writeFile(join(root, VENDOR_DIR, "notes.ts"), UPSTREAM_NOTES);
  const written = await writePatches({ rootDir: root, source });
  assert.deepEqual(written.patches, []);
  assert.equal(existsSync(join(root, PATCH_DIR, "notes.ts.patch")), false);
  const manifest = JSON.parse(await readFile(join(root, PATCH_MANIFEST_FILE), "utf8"));
  assert.deepEqual(manifest.patches, []);
});
