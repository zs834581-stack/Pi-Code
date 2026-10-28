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

test("keeps the panel on shared settings controls and CSS classes", () => {
  assert.match(source, /from "\.\/SettingsUi"/);
  assert.match(source, /className="settings-rsi settings-general"/);
  assert.doesNotMatch(source, /style=\{\{/);
});
