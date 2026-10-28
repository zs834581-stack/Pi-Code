import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./RsiSettingsSection.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const panelSource = (await readFile(new URL("./SettingsPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("mounts the RSI panel as its own settings section without a project", () => {
  assert.match(panelSource, /import \{ RsiSettingsSection \} from "\.\/RsiSettingsSection";/);
  assert.match(panelSource, /\{ id: "rsi", labelKey: "settings\.rsi", requiresProject: false \}/);
  assert.match(panelSource, /sectionHost\("rsi", <RsiSettingsSection key=\{cwd \?\? ""\} cwd=\{cwd\} \/>\)/);
  assert.match(panelSource, /if \(section === "rsi"\) return <svg \{\.\.\.common\}>/);
});

test("loads status and config from the RSI routes", () => {
  assert.match(source, /fetch\(`\/api\/rsi\?limit=\$\{MAX_RENDERED\}`\)/);
  assert.match(source, /fetch\("\/api\/rsi\/config"\)/);
  assert.match(source, /method: "PUT"/);
});

test("offers consolidate, pending replay, improve, rollback, and delete actions", () => {
  for (const action of ["consolidate", "retryPending", "improve", "rollback"]) {
    assert.match(source, new RegExp(`runAction\\("${action}"\\)`), action);
  }
  assert.match(source, /\{ action: "delete", id \}/);
  assert.match(source, /body\.cwd = cwd/);
  assert.match(source, /disabled=\{busyAction \|\| !cwd\}/);
});

test("shows per-experience stats, the top list, editing, and the improve form", () => {
  assert.match(source, /list\.status\.top\.map/);
  assert.match(source, /experience\.stats\.injected/);
  assert.match(source, /\{ action: "update", id, patch \}/);
  assert.match(source, /update\(experience\.id, \{ weight: 1 \}\)/);
  assert.match(source, /t\("rsi\.improveSkill"\)/);
  assert.match(source, /t\("rsi\.improveProposalOnly"\)/);
  assert.match(source, /body\.background = true/);
  assert.match(source, /body\.runs = runs/);
  assert.match(source, /fetch\(`\/api\/rsi\?job=\$\{encodeURIComponent\(id\)\}`\)/);
  assert.match(source, /JOB_POLL_MS/);
});

test("picks the extraction model from /api/models and browses for the pi executable", () => {
  assert.match(source, /fetch\(`\/api\/models\?cwd=\$\{encodeURIComponent\(cwd \?\? ""\)\}`/);
  assert.match(source, /options=\{modelOptions\}/);
  assert.match(source, /t\("rsi\.modelUnknown", \{ model: wanted \}\)/);
  assert.match(source, /<AppCombobox/);
  assert.match(source, /options=\{config\.piBinCandidates\}/);
  assert.match(source, /selectFilesNative\(\{ multiple: false, title: t\("rsi\.piBinBrowse"\) \}\)/);
  assert.match(source, /isTauriDesktop\(\) &&/);
});

test("keeps the panel on shared settings controls and CSS classes", () => {
  assert.match(source, /from "\.\/SettingsUi"/);
  assert.match(source, /className="settings-rsi settings-general"/);
  assert.doesNotMatch(source, /style=\{\{/);
});
