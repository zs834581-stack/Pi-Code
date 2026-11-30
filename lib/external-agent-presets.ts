/**
 * 外部 Agent 快速模板（纯数据，无 I/O）。
 *
 * 从设置页抽出来是为了可测：新增/调整模板时只需改这里，UI 与单测共用同一份定义。
 * 每个 patch 只预填配置字段，用户点选后仍可在设置页里逐项修改。
 *
 * 约定：
 *   - 有官方无头 CLI 的（claude / qwen / grok）走各自的 -p + 输出格式；
 *   - 没有官方 CLI 的模型服务（deepseek / kimi）继续走 opencode 的 --model；
 *   - 桌面客户端（workbuddy 等）走「本地桥接」：command 指向用户自己写的包装脚本，
 *     脚本首个参数是任务文本，把客户端的回复打印到 stdout 即可（见操作指引）。
 */

import type { ExternalAgentConfig, ExternalAgentScope } from "./external-agents";

export interface ExternalAgentPreset {
  /** 按钮上显示的短名，同时作为模板 id。 */
  key: string;
  patch: Partial<ExternalAgentConfig>;
}

const THIRTY_MINUTES = 30 * 60 * 1000;

export const EXTERNAL_AGENT_PRESETS: readonly ExternalAgentPreset[] = [
  {
    key: "opencode",
    patch: {
      name: "opencode",
      displayName: "OpenCode",
      command: "opencode",
      args: ["run", "--format", "json", "--auto", "{task}"],
      output: "json",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "codex",
    patch: {
      name: "codex",
      displayName: "Codex",
      command: "auto:codex",
      args: ["exec", "--skip-git-repo-check", "{task}"],
      output: "text",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "deepseek",
    patch: {
      name: "deepseek",
      displayName: "DeepSeek (via OpenCode)",
      command: "opencode",
      args: ["run", "--format", "json", "--auto", "--model", "deepseek/deepseek-chat", "{task}"],
      output: "json",
      model: "deepseek/deepseek-chat",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "kimi",
    patch: {
      name: "kimi",
      displayName: "Kimi (via OpenCode)",
      command: "opencode",
      args: ["run", "--format", "json", "--auto", "--model", "moonshot/kimi-k2", "{task}"],
      output: "json",
      model: "moonshot/kimi-k2",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "claude",
    patch: {
      name: "claude",
      displayName: "Claude Code",
      command: "claude",
      args: ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "{task}"],
      output: "json",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "qwen",
    patch: {
      name: "qwen",
      displayName: "千问 Qwen Code",
      command: "qwen",
      // headless 下默认会拒绝需要审批的工具调用；auto-edit 允许改文件，与 claude 的 acceptEdits 对齐。
      args: ["-p", "--approval-mode", "auto-edit", "{task}"],
      output: "text",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "doubao",
    patch: {
      name: "doubao",
      displayName: "豆包 (doubao-cli)",
      command: "npx",
      args: ["-y", "doubao-cli@latest", "headless", "sessions", "create", "{task}", "--mode", "chat", "--wait", "--json"],
      output: "json",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "grok",
    patch: {
      name: "grok",
      displayName: "Grok Build",
      command: "grok",
      args: ["-p", "--output-format", "json", "--no-auto-update", "--always-approve", "{task}"],
      output: "json",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "workbuddy",
    patch: {
      name: "workbuddy",
      displayName: "WorkBuddy 桌面客户端 (桥接)",
      // 占位命令：保存前必须改成用户自己的桥接脚本绝对路径（.cmd/.bat/.sh）。
      command: "workbuddy-bridge",
      args: ["{task}"],
      output: "text",
      timeoutMs: THIRTY_MINUTES,
    },
  },
  {
    key: "bridge",
    patch: {
      name: "desktop-bridge",
      displayName: "桌面客户端通用桥接",
      command: "agent-bridge",
      args: ["{task}"],
      output: "text",
      timeoutMs: THIRTY_MINUTES,
    },
  },
];

/**
 * 把模板转成一份「全新」的可写草稿：以 newAgent 默认值为底，覆盖模板字段。
 *
 * 关键点：绝不能用 UI 里正在编辑的旧 draft 做底（即 `{...current, ...patch}`），
 * 否则切模板时会残留上一项的 `enabled:false`、`model`、`idleTimeoutMs` 等字段，
 * 导致新条目被静默停用或带着别人的模型参数保存。每次都从干净默认值开始。
 */
export function presetToDraft(
  preset: ExternalAgentPreset,
  scope: ExternalAgentScope,
): ExternalAgentConfig & { scope: ExternalAgentScope } {
  const base: ExternalAgentConfig = {
    name: "custom-agent",
    displayName: "custom-agent",
    command: "opencode",
    args: ["run", "--format", "json", "--auto", "{task}"],
    output: "json",
    timeoutMs: THIRTY_MINUTES,
    enabled: true,
  };
  return { ...base, ...preset.patch, scope };
}

/** 给单测用：模板 id 是否唯一。 */
export function presetKeys(presets: readonly ExternalAgentPreset[] = EXTERNAL_AGENT_PRESETS): string[] {
  return presets.map((preset) => preset.key);
}
