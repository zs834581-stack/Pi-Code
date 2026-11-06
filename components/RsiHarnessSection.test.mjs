import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (name) => (await readFile(new URL(name, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const harness = await read("./RsiHarnessSection.tsx");
const panel = await read("./RsiSettingsSection.tsx");
const autolearn = await read("./RsiAutoLearnSection.tsx");

test("the harness evidence panel is mounted in the RSI settings section", () => {
  assert.match(panel, /import \{ RsiHarnessSection \} from "\.\/RsiHarnessSection";/);
  assert.match(panel, /<RsiHarnessSection config=\{config\} onSaved=\{load\} cwd=\{cwd\} \/>/);
});

test("every config form preserves sections it does not own on save", () => {
  // Each PUT replaces the whole rsi-config.json. Without the file snapshot as
  // the payload base, saving one form silently erased the others' settings.
  for (const [name, source] of [["RsiSettingsSection", panel], ["RsiAutoLearnSection", autolearn], ["RsiHarnessSection", harness]]) {
    assert.match(source, /\.\.\.config\.file,/, `${name} must spread the file snapshot`);
  }
  assert.match(harness, /harness: draft/);
});

test("the panel exposes the evidence status and the review approval endpoint", () => {
  assert.match(harness, /fetch\(`\/api\/rsi\/status\$\{query\}`/);
  assert.match(harness, /fetch\("\/api\/rsi\/approvals"/);
  assert.match(harness, /action: "approve"/);
  assert.match(harness, /status\.capabilities\.map/);
  assert.match(harness, /status\.harnessRanEver/);
  assert.match(harness, /status\.surface\.skipped/);
  assert.match(harness, /t\("rsi\.harnessApprovalsHint"\)/);
});

test("all seven regularizers plus cold exploration are editable", () => {
  for (const key of ["leakage", "noise", "cost", "edits", "ledger", "prune", "exploration", "authority"]) {
    assert.match(harness, new RegExp(`patch\\("${key}"`), `${key} must be editable`);
  }
  assert.match(harness, /harnessAuthorityReview/);
  assert.match(harness, /draft\.components\.map/);
});

test("the panel stays on shared settings controls", () => {
  assert.doesNotMatch(harness, /<ConfigSwitch\b/, "switches go through LabeledSwitch");
  assert.doesNotMatch(harness, /style=\{\{/);
  assert.match(harness, /from "\.\/SettingsUi"/);
});
