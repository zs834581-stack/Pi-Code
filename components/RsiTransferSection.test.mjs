import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./RsiTransferSection.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const settings = (await readFile(new URL("./RsiSettingsSection.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("mounts in the experiences section and refreshes the panel after an import", () => {
  assert.match(settings, /import \{ RsiTransferSection \} from "\.\/RsiTransferSection";/);
  assert.match(settings, /<h3 className="settings-general-heading">\{t\("rsi\.experiences"\)\}<\/h3>\s*<RsiTransferSection onImported=\{refreshAfterImport\} \/>/);
  // The observation cards fetch their own numbers, so an import has to remount them.
  assert.match(settings, /<RsiObservationSection key=\{dataVersion\} \/>/);
});

test("export downloads the JSONL the import side accepts", () => {
  assert.match(source, /fetch\("\/api\/rsi\/export", \{ cache: "no-store" \}\)/);
  // One name, one source: the panel and the route must agree on what the file is
  // called, or a download is not recognisable as an import.
  assert.match(source, /import \{ exportFileName \} from "@\/lib\/rsi-transfer-name";/);
  assert.match(source, /downloadUrlAsFile\("\/api\/rsi\/export\?format=jsonl", exportFileName\(\)\)/);
  assert.match(source, /t\("rsi\.transferExported", \{ count: bundle\.experiences\.length \}\)/);
  // Cancelling the save dialog must not claim a write happened.
  assert.match(source, /if \(!saved\) return;/);
});

test("import always previews a dry run before it writes", () => {
  const previewCall = source.slice(source.indexOf("const previewFile"), source.indexOf("const apply"));
  assert.match(previewCall, /dryRun: true/);
  assert.match(previewCall, /mode: "merge"/);
  const applyCall = source.slice(source.indexOf("const apply"), source.indexOf("return ("));
  assert.match(applyCall, /dryRun: false/);
  assert.match(applyCall, /mode, dryRun: false/);
  // Nothing is written without the user confirming a mode.
  assert.match(source, /void apply\("merge"\)/);
  assert.match(source, /void apply\("replace"\)/);
});

test("the file picker accepts what export writes and resets so the same file can be re-picked", () => {
  assert.match(source, /type="file"/);
  assert.match(source, /accept="\.jsonl,\.json,application\/json,application\/x-ndjson"/);
  assert.match(source, /event\.target\.value = "";/);
});

test("a preview with nothing to add cannot be merged, and the rename list is shown", () => {
  assert.match(source, /disabled=\{busy !== "" \|\| preview\.added === 0\}/);
  assert.match(source, /preview\.renamed\.map/);
  assert.match(source, /t\("rsi\.transferPreview", \{/);
  // Replace is the destructive path, so it explains what happens to the current rows.
  assert.match(source, /t\("rsi\.transferReplaceHint", \{ count: preview\.before \}\)/);
});

test("keeps the panel on shared controls and translated strings", () => {
  assert.match(source, /from "\.\/SettingsUi"/);
  assert.doesNotMatch(source, /style=\{\{/);
  // Guard against a hardcoded English label sneaking in beside the translated ones.
  const jsx = source.slice(source.indexOf("return ("));
  const literals = [...jsx.matchAll(/>([A-Za-z][^<>{}]{3,})</g)].map((match) => match[1].trim());
  assert.deepEqual(literals, [], "every visible string goes through t()");
});
