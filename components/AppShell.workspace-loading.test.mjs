import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (name) => (await readFile(new URL(name, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const shell = await read("./AppShell.tsx");
const terminal = await read("./LazyTerminalPanel.tsx");
const page = await read("../app/page.tsx");
// The fork's own styles live in native-theme.css: app/globals.css has to stay
// byte-identical to pi-web upstream (scripts/upstream-css-baseline.test.mjs).
const css = await read("../app/native-theme.css");

test("懒加载的工作台视图都有可见 loading，不再闪整块空白", () => {
  const dynamics = shell.match(/dynamic\([\s\S]*?\{ ssr: false[^}]*\}/g) ?? [];
  assert.equal(dynamics.length, 6, "六个动态视图都应该被检查");
  for (const dynamic of dynamics) {
    assert.match(dynamic, /loading: ViewLoading/, dynamic.slice(0, 80));
  }
  assert.match(shell, /function ViewLoading\(\)/);
  assert.match(shell, /className="view-loading"/);
});

test("view 切换的 URL 更新放在 transition 中，避免根 Suspense 白屏", () => {
  assert.match(shell, /startTransition\(\(\) => \{ router\.replace\(`\?view=\$\{view\}`/);
  assert.match(shell, /import \{[^}]*startTransition[^}]*\} from "react"/);
});

test("所有 router.replace 都包在 transition 中", () => {
  const calls = shell.match(/router\.replace\(/g) ?? [];
  const wrapped = shell.match(/startTransition\(\(\) => \{ router\.replace\(/g) ?? [];
  assert.ok(calls.length >= 9, `期望至少 9 处 replace，实际 ${calls.length}`);
  assert.equal(wrapped.length, calls.length, "任何裸 replace 都可能让根 Suspense 闪白");
});

test("冷启动恢复会话与终端预加载都有可见占位", () => {
  assert.match(shell, /\) : !initialSessionRestored \? \([\s\S]*?className="app-loading"/);
  assert.match(terminal, /Component \? <Component \{\.\.\.props\} \/> : <div className="app-loading"/);
});

test("根 Suspense 与 loading 占位都有可见 fallback", () => {
  assert.match(page, /<Suspense fallback=\{<div className="app-loading"/);
  assert.match(css, /\.app-loading,\s*\.view-loading/);
  assert.match(css, /\.view-loading::after/);
});
