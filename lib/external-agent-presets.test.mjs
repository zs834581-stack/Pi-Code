import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { EXTERNAL_AGENT_PRESETS, presetKeys, presetToDraft } = await jiti.import("./external-agent-presets.ts");
const {
  isValidExternalAgentName,
  validateExternalAgentConfig,
  renderArgs,
} = await jiti.import("./external-agents.ts");

/** 模拟设置页点选模板后的结果，与组件共用 presetToDraft。 */
function resolved(preset) {
  // 与组件 presetToDraft 保持一致：从干净基底叠加，不继承上一条 draft。
  return presetToDraft(preset, "global");
}

test("quick templates: keys are unique and include all requested agents", () => {
  const keys = presetKeys();
  assert.equal(new Set(keys).size, keys.length, "模板 key 不能重复");
  for (const required of ["opencode", "codex", "deepseek", "kimi", "claude", "qwen", "doubao", "grok", "workbuddy", "bridge"]) {
    assert.ok(keys.includes(required), `缺少模板 ${required}`);
  }
});

test("quick templates: every patch resolves to a valid external agent config", () => {
  for (const preset of EXTERNAL_AGENT_PRESETS) {
    const config = resolved(preset);
    assert.equal(validateExternalAgentConfig(config), null, `${preset.key} 模板配置非法：${validateExternalAgentConfig(config)}`);
    assert.ok(isValidExternalAgentName(config.name), `${preset.key} 角色名非法：${config.name}`);
    assert.ok(config.args.length > 0, `${preset.key} 缺少参数模板`);
  }
});

test("quick templates: each patch embeds {task} so the task is delivered", () => {
  for (const preset of EXTERNAL_AGENT_PRESETS) {
    const config = resolved(preset);
    assert.ok(
      config.args.some((arg) => arg.includes("{task}")),
      `${preset.key} 模板参数里没有 {task}`,
    );
    const rendered = renderArgs(config.args, { task: "修复登录", cwd: "D:/demo", model: config.model });
    assert.ok(rendered.includes("修复登录"), `${preset.key} 渲染后未带入任务文本`);
  }
});

test("quick templates: native CLI presets use headless flags", () => {
  const byKey = Object.fromEntries(EXTERNAL_AGENT_PRESETS.map((item) => [item.key, resolved(item)]));
  assert.equal(byKey.claude.command, "claude");
  assert.ok(byKey.claude.args.includes("-p"));
  assert.equal(byKey.grok.command, "grok");
  assert.ok(byKey.grok.args.includes("-p"));
  assert.equal(byKey.qwen.command, "qwen");
  assert.ok(byKey.qwen.args.includes("-p"));
  assert.ok(byKey.qwen.args.includes("auto-edit"), "qwen headless 需要允许改文件，否则静默只读");
  assert.equal(byKey.doubao.command, "npx");
  assert.ok(byKey.doubao.args.includes("doubao-cli@latest"));
});

test("presetToDraft: starts from clean defaults so no stale fields leak between templates", () => {
  const byKey = Object.fromEntries(EXTERNAL_AGENT_PRESETS.map((item) => [item.key, item]));
  const qwen = presetToDraft(byKey.qwen, "global");
  // 默认必须启用；不残留别的模型的 model / idleTimeoutMs。
  assert.equal(qwen.enabled, true);
  assert.equal(qwen.model, undefined);
  assert.equal(qwen.idleTimeoutMs, undefined);
  assert.equal(qwen.scope, "global");
  // 带 model 的模板仍正确带入。
  const deepseek = presetToDraft(byKey.deepseek, "project");
  assert.equal(deepseek.model, "deepseek/deepseek-chat");
  assert.equal(deepseek.scope, "project");
  // 桥接模板 text 输出且作用域正确。
  const bridge = presetToDraft(byKey.bridge, "global");
  assert.equal(bridge.output, "text");
  assert.equal(bridge.enabled, true);
});

test("quick templates: desktop bridge presets keep text output and placeholder command", () => {
  const byKey = Object.fromEntries(EXTERNAL_AGENT_PRESETS.map((item) => [item.key, resolved(item)]));
  for (const key of ["workbuddy", "bridge"]) {
    assert.equal(byKey[key].output, "text", `${key} 桥接应使用 text 输出`);
    assert.ok(!byKey[key].command.includes("/") && !byKey[key].command.includes("\\"), `${key} 桥接命令应为占位名，由用户改成绝对路径`);
  }
  assert.equal(byKey.bridge.name, "desktop-bridge");
  assert.equal(byKey.workbuddy.name, "workbuddy");
});
