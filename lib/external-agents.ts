/**
 * 外部 Agent 配置与解析（纯逻辑，无 I/O）。
 *
 * 把 codex / opencode 这类独立 CLI Agent 当成一种"外部执行体"接入编排：
 *   - 一条配置 = 一条命令模板（{task} {cwd} {model} 占位符）；
 *   - 角色名用 `ext:<name>` 前缀，与内部 profile 共存于同一个任务角色下拉；
 *   - 输出用 text 或 json 两种解析方式。
 *
 * 进程 spawn 与落盘在 external-agent-runner.ts，本模块只做可测的确定性部分。
 */

export type ExternalAgentOutput = "text" | "json";

export interface ExternalAgentConfig {
  /** 唯一标识，用于 `ext:<name>` 角色。 */
  name: string;
  displayName: string;
  /** `opencode` / `auto:codex` / 绝对路径。auto: 表示需要自动发现。 */
  command: string;
  /** 参数模板，支持 {task} {cwd} {model}。 */
  args: string[];
  output: ExternalAgentOutput;
  timeoutMs?: number;
  /** 无任何输出多久判失败（毫秒），默认 120s。 */
  idleTimeoutMs?: number;
  /** 可选默认模型，渲染进 {model}。 */
  model?: string;
  enabled?: boolean;
}

export interface ExternalAgentDescriptor extends ExternalAgentConfig {
  /** 解析后的可执行文件路径；null 表示未找到。 */
  resolvedCommand: string | null;
  found: boolean;
}

export const EXTERNAL_PROFILE_PREFIX = "ext:";

/** 内置默认清单：本机实测可用的两个 CLI。 */
export const DEFAULT_EXTERNAL_AGENTS: readonly ExternalAgentConfig[] = [
  {
    name: "opencode",
    displayName: "OpenCode",
    command: "opencode",
    args: ["run", "--format", "json", "--auto", "{task}"],
    output: "json",
    timeoutMs: 30 * 60 * 1000,
  },
  {
    name: "codex",
    displayName: "Codex",
    command: "auto:codex",
    args: ["exec", "--skip-git-repo-check", "{task}"],
    output: "text",
    timeoutMs: 30 * 60 * 1000,
  },
];

export function externalProfileName(name: string): string {
  return `${EXTERNAL_PROFILE_PREFIX}${name}`;
}

export function isExternalProfile(profile: string): boolean {
  return typeof profile === "string" && profile.startsWith(EXTERNAL_PROFILE_PREFIX);
}

export function externalAgentName(profile: string): string {
  return isExternalProfile(profile) ? profile.slice(EXTERNAL_PROFILE_PREFIX.length) : profile;
}

/** 把模板参数里的 {task} {cwd} {model} 替换成实际值。 */
export function renderArgs(
  args: readonly string[],
  vars: { task: string; cwd: string; model?: string },
): string[] {
  const map: Record<string, string> = {
    task: vars.task,
    cwd: vars.cwd,
    model: vars.model ?? "",
  };
  const rendered = args.map((arg) => arg.replace(/\{(task|cwd|model)\}/g, (_, key: string) => map[key] ?? ""));
  // 模板忘了写 {task} 时兜底追加，保证任务一定能传进去。
  if (!args.some((arg) => arg.includes("{task}"))) rendered.push(vars.task);
  return rendered;
}

/** 从任意 JSON 结构里递归收集文本片段（兼容未知的 CLI 事件结构）。 */
function collectText(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (value.trim()) out.push(value.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  if (type && /^(step_start|step_finish|tool|tool_call|tool_use|permission|error|status)$/i.test(type)) return;

  // 只认明确的文本字段与已知容器，避免把 type/sessionID 之类的元数据当正文。
  const TEXT_KEYS = ["text", "content", "message", "output", "result"] as const;
  const CONTAINER_KEYS = ["part", "parts", "data", "items", "delta", "blocks"] as const;

  for (const key of TEXT_KEYS) {
    const field = record[key];
    if (typeof field === "string" && field.trim()) {
      out.push(field.trim());
      return;
    }
    if (field && typeof field === "object") {
      collectText(field, out);
      return;
    }
  }
  for (const key of CONTAINER_KEYS) {
    const field = record[key];
    if (field !== undefined) collectText(field, out);
  }
}

/** 解析 `--format json` 的 NDJSON / 单 JSON 输出为纯文本；解析不出就原样返回。 */
export function parseJsonOutput(stdout: string): string {
  const text = stdout.trim();
  if (!text) return "";

  // 先尝试把整体当成一个 JSON 值（跨多行的单个对象/数组）。
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parts: string[] = [];
      collectText(JSON.parse(text), parts);
      const merged = [...new Set(parts)].join("\n").trim();
      if (merged) return merged;
    } catch {
      // 不是单个 JSON：继续按 NDJSON 逐行解析。
    }
  }

  const parts: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      parts.push(trimmed);
      continue;
    }
    try {
      collectText(JSON.parse(trimmed), parts);
    } catch {
      parts.push(trimmed);
    }
  }
  const deduped = [...new Set(parts)];
  return deduped.join("\n").trim() || text;
}

export function extractTextOutput(stdout: string, format: ExternalAgentOutput): string {
  return format === "json" ? parseJsonOutput(stdout) : stdout.trim();
}

/**
 * 解析可执行文件：
 *   - `auto:<name>` → 从候选路径里挑存在的一个（调用方传入，通常是按修改时间排序的列表）；
 *   - 其他 → 交给 lookup（PATH 查找）。
 */
export function resolveExternalCommand(
  command: string,
  lookup: (name: string) => string | null,
  candidatesFor: (name: string) => readonly string[],
): string | null {
  if (!command?.trim()) return null;
  const trimmed = command.trim();
  if (trimmed.startsWith("auto:")) {
    const name = trimmed.slice(5);
    const candidates = candidatesFor(name);
    return candidates.length > 0 ? candidates[0] : null;
  }
  if (/[\\/]/.test(trimmed)) return trimmed; // 显式路径，交给调用方判断存在性
  return lookup(trimmed);
}

/** 给 UI 用：把配置与解析结果合成描述。 */
export function describeExternalAgents(
  configs: readonly ExternalAgentConfig[],
  resolved: (config: ExternalAgentConfig) => string | null,
): ExternalAgentDescriptor[] {
  return configs.map((config) => {
    const resolvedCommand = resolved(config);
    return { ...config, resolvedCommand, found: Boolean(resolvedCommand || /[\\/]/.test(config.command)) };
  });
}
