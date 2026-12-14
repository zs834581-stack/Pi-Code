/**
 * 外部 Agent 执行器（I/O）：spawn codex / opencode 这类 CLI，把任务交给它跑，
 * 收集输出并记录成一次可查询的 run。
 *
 * 与内部子 Agent 的区别：外部 Agent 没有 pi 会话文件，所以这里维护一份独立
 * 的运行记录（内存 + 落盘 JSON），群聊和编排都从这份记录读取任务/状态/结果。
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_EXTERNAL_AGENTS,
  externalProfileName,
  extractTextOutput,
  mergeExternalAgentLayers,
  parseExternalAgentDocument,
  removeExternalAgent,
  renderArgs,
  resolveExternalCommand,
  serializeExternalAgentDocument,
  upsertExternalAgent,
  type ExternalAgentConfig,
  type ExternalAgentEntry,
  type ExternalAgentScope,
  type ExternalAgentSource,
} from "./external-agents.ts";

export type ExternalRunStatus = "queued" | "running" | "completed" | "failed" | "aborted";

export interface ExternalRunRecord {
  id: string;
  agent: string;
  displayName: string;
  /** 角色名 `ext:<name>`，与编排里的 profile 对齐。 */
  profile: string;
  parentSessionId: string;
  task: string;
  cwd: string;
  command: string;
  args: string[];
  status: ExternalRunStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  output?: string;
  error?: string;
  exitCode?: number | null;
}

interface LiveRun extends ExternalRunRecord {
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_OUTPUT = 200 * 1024;

function runs(): Map<string, LiveRun> {
  const key = "__piExternalRuns";
  const store = globalThis as unknown as Record<string, Map<string, LiveRun> | undefined>;
  if (!store[key]) store[key] = new Map();
  return store[key]!;
}

function statePath(): string {
  return join(getAgentDir(), "external-runs.json");
}

function serializable(run: LiveRun): ExternalRunRecord {
  // 显式挑字段：child/timer 是进程内的活对象，不能落盘也不能外泄。
  return {
    id: run.id,
    agent: run.agent,
    displayName: run.displayName,
    profile: run.profile,
    parentSessionId: run.parentSessionId,
    task: run.task,
    cwd: run.cwd,
    command: run.command,
    args: run.args,
    status: run.status,
    createdAt: run.createdAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.output ? { output: run.output } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
  };
}

/** 落盘（忽略失败：运行记录不是关键数据）。 */
function persist(): void {
  try {
    const path = statePath();
    mkdirSync(dirname(path), { recursive: true });
    const all = [...runs().values()].map(serializable).slice(-200);
    writeFileSync(path, JSON.stringify(all, null, 2));
  } catch { /* noop */ }
}

/** 启动时恢复历史；上次进程退出时仍在 running 的标记为 failed。 */
function ensureLoaded(): void {
  const store = runs();
  if ((store as unknown as { loaded?: boolean }).loaded) return;
  (store as unknown as { loaded?: boolean }).loaded = true;
  try {
    const path = statePath();
    if (!existsSync(path)) return;
    const list = JSON.parse(readFileSync(path, "utf8")) as ExternalRunRecord[];
    for (const record of list) {
      if (record.status === "running" || record.status === "queued") {
        record.status = "failed";
        record.error = record.error ?? "进程重启，外部 Agent 运行已中断";
      }
      store.set(record.id, record);
    }
  } catch { /* noop */ }
}

function pathLookup(name: string): string | null {
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext.toLowerCase()}`);
      if (existsSync(candidate)) return candidate;
      const upper = join(dir, `${name}${ext.toUpperCase()}`);
      if (existsSync(upper)) return upper;
    }
  }
  return null;
}

/** Codex 装在 %LOCALAPPDATA%/OpenAI/Codex/bin/<hash>/codex.exe，哈希会变，取最新。 */
function codexCandidates(): string[] {
  const roots = [process.env.LOCALAPPDATA, join(homedir(), "AppData", "Local"), join(homedir(), ".local", "share")]
    .filter((root): root is string => Boolean(root));
  const found: string[] = [];
  for (const root of roots) {
    const base = join(root, "OpenAI", "Codex", "bin");
    if (!existsSync(base)) continue;
    try {
      for (const dir of readdirSync(base)) {
        const exe = join(base, dir, "codex.exe");
        if (existsSync(exe)) found.push(exe);
      }
    } catch { /* noop */ }
  }
  return found.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
}

export function externalConfigPaths(cwd: string): string[] {
  return [join(getAgentDir(), "external-agents.json"), join(cwd, ".pi", "external-agents.json")];
}

/** 设置页用：可写作用域 → 实际文件路径。 */
export function externalConfigPathForScope(cwd: string, scope: ExternalAgentScope): string {
  return scope === "global" ? join(getAgentDir(), "external-agents.json") : join(cwd, ".pi", "external-agents.json");
}

function readScopeConfig(path: string): ExternalAgentConfig[] {
  if (!existsSync(path)) return [];
  try {
    return parseExternalAgentDocument(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/** 设置页用：按文件读取某一层的原始条目。 */
export function readExternalAgentScope(cwd: string, scope: ExternalAgentScope): ExternalAgentConfig[] {
  return readScopeConfig(externalConfigPathForScope(cwd, scope));
}

function writeScopeConfig(path: string, agents: readonly ExternalAgentConfig[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeExternalAgentDocument(agents), "utf8");
}

/**
 * 设置页用：列出全部条目（含被停用的），并标注生效来源与可执行文件是否找到。
 * 与 `listExternalAgents` 的区别是不过滤 enabled:false —— 设置页要能重新启用它们。
 */
export function listExternalAgentEntries(cwd: string): ExternalAgentEntry[] {
  const global = readScopeConfig(externalConfigPathForScope(cwd, "global"));
  const project = readScopeConfig(externalConfigPathForScope(cwd, "project"));
  const merged = mergeExternalAgentLayers(DEFAULT_EXTERNAL_AGENTS, global, project);
  return merged.map((config) => {
    const fromProject = project.some((item) => item.name === config.name);
    const fromGlobal = global.some((item) => item.name === config.name);
    const source: ExternalAgentSource = fromProject ? "project" : fromGlobal ? "global" : "builtin";
    const resolvedCommand = resolveExternalCommand(config.command, pathLookup, codexCandidates);
    return {
      ...config,
      source,
      filePath: source === "builtin" ? "" : externalConfigPathForScope(cwd, source),
      resolvedCommand,
      found: Boolean(resolvedCommand && existsSync(resolvedCommand)),
    };
  });
}

/** 新增或修改一条配置：写到目标作用域文件，同名覆盖。 */
export function saveExternalAgentEntry(
  cwd: string,
  scope: ExternalAgentScope,
  config: ExternalAgentConfig,
): ExternalAgentEntry[] {
  const path = externalConfigPathForScope(cwd, scope);
  const current = readScopeConfig(path);
  writeScopeConfig(path, upsertExternalAgent(current, config));
  return listExternalAgentEntries(cwd);
}

/**
 * 删除一条配置。
 * - 来自文件的条目：从 global + project 两层都清掉同名项（避免项目层删掉后全局层又冒出来）。
 * - 内置条目：无法删除文件，改为写一条 `enabled:false` 的墓碑到目标层来隐藏它。
 */
export function removeExternalAgentEntry(
  cwd: string,
  scope: ExternalAgentScope,
  name: string,
): ExternalAgentEntry[] {
  const globalPath = externalConfigPathForScope(cwd, "global");
  const projectPath = externalConfigPathForScope(cwd, "project");
  const isBuiltin = DEFAULT_EXTERNAL_AGENTS.some((item) => item.name === name);
  if (isBuiltin) {
    const base = DEFAULT_EXTERNAL_AGENTS.find((item) => item.name === name)!;
    const path = externalConfigPathForScope(cwd, scope);
    writeScopeConfig(path, upsertExternalAgent(readScopeConfig(path), { ...base, enabled: false }));
  } else {
    for (const path of [globalPath, projectPath]) {
      if (!existsSync(path)) continue;
      const current = readScopeConfig(path);
      const next = removeExternalAgent(current, name);
      if (next.length !== current.length) writeScopeConfig(path, next);
    }
  }
  return listExternalAgentEntries(cwd);
}

/** 启用/停用：写一条带 enabled 的覆盖项到目标层。 */
export function setExternalAgentEnabled(
  cwd: string,
  scope: ExternalAgentScope,
  name: string,
  enabled: boolean,
): ExternalAgentEntry[] {
  const entries = listExternalAgentEntries(cwd);
  const entry = entries.find((item) => item.name === name);
  if (!entry) return entries;
  const { source: _source, filePath: _filePath, resolvedCommand: _resolved, found: _found, ...config } = entry;
  const path = externalConfigPathForScope(cwd, scope);
  writeScopeConfig(path, upsertExternalAgent(readScopeConfig(path), { ...config, enabled }));
  return listExternalAgentEntries(cwd);
}

/** 默认清单 ← 全局配置 ← 项目配置（后者覆盖前者，按 name 合并）。 */
export function loadExternalAgentConfigs(cwd: string): ExternalAgentConfig[] {
  const byName = new Map<string, ExternalAgentConfig>(DEFAULT_EXTERNAL_AGENTS.map((config) => [config.name, config]));
  for (const path of externalConfigPaths(cwd)) {
    if (!existsSync(path)) continue;
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
      const list = Array.isArray(data)
        ? data
        : (data && typeof data === "object" ? (data as { agents?: unknown }).agents : undefined);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const record = item as Partial<ExternalAgentConfig>;
        if (typeof record.name !== "string" || !record.name.trim()) continue;
        const base = byName.get(record.name);
        byName.set(record.name, {
          ...(base ?? { name: record.name, displayName: record.name, command: record.name, args: ["{task}"], output: "text" as const }),
          ...record,
          name: record.name,
        });
      }
    } catch { /* 坏配置跳过，不影响默认清单 */ }
  }
  return [...byName.values()].filter((config) => config.enabled !== false);
}

/** 供 UI：每个外部 Agent 是否找到可执行文件。 */
export function listExternalAgents(cwd: string): Array<ExternalAgentConfig & { resolvedCommand: string | null; found: boolean }> {
  return loadExternalAgentConfigs(cwd).map((config) => {
    const resolvedCommand = resolveExternalCommand(config.command, pathLookup, codexCandidates);
    // 显式路径也可能指向已删除的文件：必须真的存在才算可用，否则 UI 会显示可用、运行却报错。
    return { ...config, resolvedCommand, found: Boolean(resolvedCommand && existsSync(resolvedCommand)) };
  });
}

function quoteWin(arg: string): string {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

export interface StartExternalRunInput {
  /** `ext:<name>` 或直接 name。 */
  profile: string;
  task: string;
  cwd: string;
  parentSessionId: string;
  model?: string;
}

/** 启动一次外部 Agent 运行；立即返回记录，后台收集输出。 */
export function startExternalRun(input: StartExternalRunInput): ExternalRunRecord {
  ensureLoaded();
  const name = input.profile.startsWith("ext:") ? input.profile.slice(4) : input.profile;
  const config = loadExternalAgentConfigs(input.cwd).find((item) => item.name === name);
  if (!config) throw new Error(`Unknown external agent: ${name}`);

  const command = resolveExternalCommand(config.command, pathLookup, codexCandidates);
  if (!command) throw new Error(`External agent executable not found: ${config.command}`);
  // 显式路径不经过 PATH 查找，需要单独确认真实存在，否则 spawn 只会给出难懂的 ENOENT。
  if (!existsSync(command)) throw new Error(`External agent executable not found: ${command}`);
  if (!existsSync(input.cwd)) throw new Error(`Working directory not found: ${input.cwd}`);

  const args = renderArgs(config.args, {
    task: input.task,
    cwd: input.cwd,
    ...(input.model ?? config.model ? { model: input.model ?? config.model } : {}),
  });

  const id = `ext-${randomUUID()}`;
  const record: LiveRun = {
    id,
    agent: config.name,
    displayName: config.displayName,
    profile: externalProfileName(config.name),
    parentSessionId: input.parentSessionId,
    task: input.task,
    cwd: input.cwd,
    command,
    args,
    status: "queued",
    createdAt: new Date().toISOString(),
  };
  runs().set(id, record);

  const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  // stdio[0] 必须是 ignore：codex/opencode 在 stdin 未关闭时会一直等输入。
  const spawnOptions: SpawnOptions = {
    cwd: input.cwd,
    env: process.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  };
  let child: ChildProcess;
  try {
    child = useShell
      ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", [command, ...args].map(quoteWin).join(" ")], spawnOptions)
      : spawn(command, args, spawnOptions);
  } catch (error) {
    record.status = "failed";
    record.error = error instanceof Error ? error.message : String(error);
    record.finishedAt = new Date().toISOString();
    persist();
    return serializable(record);
  }

  record.child = child;
  record.status = "running";
  record.startedAt = new Date().toISOString();

  let stdout = "";
  let stderr = "";
  let lastActivity = Date.now();
  const append = (target: "out" | "err", chunk: Buffer) => {
    lastActivity = Date.now();
    const text = chunk.toString("utf8");
    if (target === "out") { if (stdout.length < MAX_OUTPUT) stdout += text; }
    else if (stderr.length < MAX_OUTPUT) stderr += text;
  };
  child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
  child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));

  const timeoutMs = config.timeoutMs ?? 30 * 60 * 1000;
  record.timer = setTimeout(() => {
    if (record.status !== "running") return;
    record.status = "failed";
    record.error = `外部 Agent 超时（${Math.round(timeoutMs / 1000)}s）`;
    record.finishedAt = new Date().toISOString();
    try { child.kill(); } catch { /* noop */ }
    persist();
  }, timeoutMs);
  if (typeof record.timer === "object" && record.timer && "unref" in record.timer) record.timer.unref();

  // 空闲保护：CLI 卡在登录/审批/网络时不会一直占着 run。
  const idleMs = config.idleTimeoutMs ?? 180_000;
  const idleTimer = setInterval(() => {
    if (record.status !== "running") { clearInterval(idleTimer); return; }
    if (Date.now() - lastActivity < idleMs) return;
    record.status = "failed";
    record.error = `外部 Agent ${Math.round(idleMs / 1000)}s 无输出，已终止`;
    record.finishedAt = new Date().toISOString();
    try { child.kill(); } catch { /* noop */ }
    clearInterval(idleTimer);
    persist();
  }, 10_000);
  idleTimer.unref?.();

  child.on("error", (error) => {
    if (record.timer) clearTimeout(record.timer);
    clearInterval(idleTimer);
    record.status = "failed";
    record.error = error.message;
    record.output = extractTextOutput(stdout, config.output) || undefined;
    record.finishedAt = new Date().toISOString();
    persist();
  });

  child.on("close", (code) => {
    if (record.timer) clearTimeout(record.timer);
    clearInterval(idleTimer);
    if (record.status !== "aborted" && record.status !== "failed") {
      record.status = code === 0 ? "completed" : "failed";
      if (code !== 0) record.error = stderr.trim() || `退出码 ${code}`;
    }
    record.exitCode = code;
    const output = extractTextOutput(stdout, config.output);
    if (output) record.output = output;
    else if (!record.error && stderr.trim()) record.error = stderr.trim();
    record.finishedAt = new Date().toISOString();
    persist();
  });

  persist();
  return serializable(record);
}

export function getExternalRun(id: string): ExternalRunRecord | null {
  ensureLoaded();
  const run = runs().get(id);
  return run ? serializable(run) : null;
}

/** 列出运行记录；传 parentSessionId 只看某个群主下的。 */
export function listExternalRuns(parentSessionId?: string): ExternalRunRecord[] {
  ensureLoaded();
  const all = [...runs().values()]
    .map(serializable)
    .filter((run) => !parentSessionId || run.parentSessionId === parentSessionId);
  return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function abortExternalRun(id: string): boolean {
  ensureLoaded();
  const run = runs().get(id);
  if (!run) return false;
  if (run.status !== "running" && run.status !== "queued") return false;
  run.status = "aborted";
  run.finishedAt = new Date().toISOString();
  if (run.timer) clearTimeout(run.timer);
  try { run.child?.kill(); } catch { /* noop */ }
  persist();
  return true;
}
