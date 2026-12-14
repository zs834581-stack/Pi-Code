/**
 * Orchestrator 编排核心（纯逻辑，无 I/O）。
 *
 * 目标能力：用户下发一个总任务 → 自动拆解为多个子任务 → 分配到不同
 * profile 的子 Agent → 并行派发 → 回收汇总、结果对比。
 *
 * 本模块只负责「可测试的确定性部分」：
 *   - 解析 LLM 的拆解结果为干净的子任务列表（容错，绝不因解析失败挂死）；
 *   - 当 LLM 不可用时，用确定性规则做机械拆解（降级路径）；
 *   - 把子任务分配到 profile（轮询 / 指定 / 按能力关键词）；
 *   - 聚合子任务运行状态，与现有 aggregateRuns 的诚实语义一致
 *     （有失败绝不全报成功）。
 *
 * 真正的派发 / LLM 调用在 orchestrator-service.ts，通过注入完成，便于测试。
 */

import type { SubagentRunInfo } from "./subagents.ts";
import type { SubagentSessionStatus } from "./types.ts";

/** 一个拆解后的子任务。 */
export interface OrchestratedTask {
  description: string;
  task: string;
  profile: string;
}

/** 编排任务的状态。interrupted = 服务重启导致中断；stopped = 用户手动停止。 */
export type MissionStatus = "planning" | "running" | "complete" | "partial" | "error" | "interrupted" | "stopped";

/** 用户对 mission 的控制状态；暂停只冻结后续推进，不中断已派发的子 Agent。 */
export type MissionControlState = "running" | "paused" | "stopping";

export interface MissionControl {
  state: MissionControlState;
  /** 最近一次暂停时间。 */
  pausedAt?: string;
  /** 目标修订（revise）次数。 */
  revision: number;
}

/** 一个子任务的运行记录（对应一次 subagent run）。 */
export interface MissionTaskState {
  id: string;
  description: string;
  profile: string;
  sessionId: string | null;
  status: SubagentSessionStatus | "not-started";
  result?: string;
  error?: string;
  /** 任务类型；缺省视为 develop。 */
  kind?: "develop" | "fix" | "test";
  /** 修复任务指向的原始任务 id。 */
  fixFor?: string;
  /** 派发用的完整指令（修复任务需要）。 */
  task?: string;
}

/** 编排阶段：开发 → 测试 → 修复 → 再测 → 提交/完成；gate 是自定义验收阶段。 */
export type MissionStage = "planning" | "develop" | "test" | "fix" | "gate" | "commit" | "done" | "failed";

/** 自定义阶段的类型：派发开发、跑测试修复、或按验收标准检查。 */
export type MissionStageKind = "develop" | "test" | "gate";

/** 一个用户定义的阶段；不传 stages 时使用内置的两阶段默认值。 */
export interface MissionStageSpec {
  id: string;
  /** 展示名，用户可自定义。 */
  name: string;
  kind: MissionStageKind;
  /** 验收标准（gate / test 阶段使用）。 */
  doneWhen?: string;
  /** gate 的验收方式：auto 由 Agent 判定，manual 等人工确认。 */
  gate?: "auto" | "manual";
}

/** 测试发现的一条问题。 */
export interface TestIssue {
  description: string;
  /** 1-based，对应开发任务序号。 */
  taskIndex?: number;
  taskId?: string;
}

export interface TestReport {
  passed: boolean;
  summary: string;
  issues: TestIssue[];
  round: number;
  raw?: string;
  /** 测试本身无法进行（模型限流/网络错误），不是产品缺陷。 */
  unavailable?: boolean;
}

export type CommitStatus = "none" | "pending" | "committed" | "failed" | "skipped";

export interface MissionCommit {
  status: CommitStatus;
  message: string;
  sha?: string;
  error?: string;
  at?: string;
}

/** 整个编排任务的可序列化状态（持久化 + UI 轮询）。 */
export interface OrchestrationMission {
  id: string;
  goal: string;
  cwd: string;
  status: MissionStatus;
  stage: MissionStage;
  createdAt: string;
  finishedAt?: string;
  decomposition: "llm" | "fallback" | "explicit";
  tasks: MissionTaskState[];
  summary: string;
  error?: string;
  /** 当前进行中的测试任务（不进入 tasks，避免污染开发任务统计）。 */
  testTask?: MissionTaskState;
  testReport?: TestReport;
  testRounds: number;
  maxTestRounds: number;
  /** 测试通过后是否自动提交；false 时转人工确认。 */
  autoCommit: boolean;
  commit?: MissionCommit;
  /** 用户控制状态；旧记录缺省视为 running。 */
  control?: MissionControl;
  /** 自定义阶段；缺省走内置 develop → test。 */
  stages?: MissionStageSpec[];
  /** 当前阶段索引，配合 stages 展示进度。 */
  stageIndex?: number;
  /** 正在等待人工确认的 gate 阶段名。 */
  waitingGate?: string;
  /** 长时间没有进展时的时间戳；恢复进展后清除。 */
  stalledAt?: string;
  /** 每个 profile 最近一次使用的会话；同批只有一个任务时优先续聊，保持成员连续性。 */
  memberSessions?: Record<string, string>;
  /** 所属群（root 会话 id）；用于群级记忆。 */
  groupId?: string;
}

/** 拆解来源：用户显式列表优先，其次 LLM，最后机械降级。 */
export interface DecompositionRequest {
  goal: string;
  /** 用户显式给出的子任务（不再走 LLM）。 */
  explicitTasks?: Array<{ description?: string; task: string; profile?: string }>;
  /** 可用 profile 名（用于分配与校验）。 */
  availableProfiles: string[];
  /** 默认 profile（当分配不出来时）。 */
  defaultProfile?: string;
  /** 最大子任务数。 */
  maxTasks?: number;
}

const DEFAULT_MAX_TASKS = 6;
const DEFAULT_PROFILE = "general-purpose";

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 从 LLM 文本里提取 JSON 子任务列表。
 * 兼容三种常见形状：裸数组、{tasks:[...]}、{"subtasks":[...]}。
 * 任何解析失败都返回空数组，交给降级路径，绝不抛错给调用方。
 */
/**
 * 只产出文本、没有写权限的内置角色。LLM 拆解有时会把"写测试/写文档"这类
 * 实现任务分给 explore/plan/reviewer，派发后子 Agent 只能读，任务必然失败。
 * 但审查/分析类任务交给只读角色是**正确**的，所以只在任务要求产出文件时才纠正。
 */
const READ_ONLY_PROFILE_NAMES: ReadonlySet<string> = new Set([
  "explore",
  "plan",
  "reviewer",
  "review",
  "code-reviewer",
]);

const WRITE_INTENT =
  /(创建|新建|新增|实现|编写|写|修改|更新|重构|修复|生成|添加|删除|导出|补全|create|add|implement|write|edit|modify|update|refactor|fix|generate|build|append|delete)/i;

/** 实现类子任务不该落在只读角色上；有可写候选时改派给它。 */
export function ensureDeveloperProfile(
  profile: string,
  availableProfiles: readonly string[],
  taskText?: string,
): string {
  if (!READ_ONLY_PROFILE_NAMES.has(profile.toLowerCase())) return profile;
  // 没有任务文本，或任务只是审查/分析：尊重原分配。
  if (taskText !== undefined && !WRITE_INTENT.test(taskText)) return profile;
  const fallback = availableProfiles.find((candidate) => !READ_ONLY_PROFILE_NAMES.has(candidate.toLowerCase()));
  return fallback ?? profile;
}

export function parseDecomposition(text: string, availableProfiles: string[], maxTasks = DEFAULT_MAX_TASKS): OrchestratedTask[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const start = text.indexOf("[");
  const objStart = text.indexOf("{");
  // 数组优先；若对象在前且更早出现则取对象。
  let candidate: string | undefined;
  if (start >= 0 && (objStart < 0 || start < objStart)) {
    candidate = text.slice(start, text.lastIndexOf("]") + 1);
  } else if (objStart >= 0) {
    candidate = text.slice(objStart, text.lastIndexOf("}") + 1);
  }
  if (!candidate) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return [];
  }

  let items: unknown;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    items = record.tasks ?? record.subtasks ?? record.steps;
  }
  if (!Array.isArray(items)) return [];

  const profiles = availableProfiles.length > 0 ? availableProfiles : [DEFAULT_PROFILE];
  const out: OrchestratedTask[] = [];
  for (const item of items) {
    if (out.length >= maxTasks) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const task = asNonEmptyString(record.task) ?? asNonEmptyString(record.description) ?? asNonEmptyString(record.prompt);
    if (!task) continue;
    const description = asNonEmptyString(record.description) ?? asNonEmptyString(record.title) ?? task;
    const requestedProfile = asNonEmptyString(record.profile) ?? asNonEmptyString(record.agent) ?? asNonEmptyString(record.role);
    const profile = requestedProfile && profiles.some((p) => p.toLowerCase() === requestedProfile.toLowerCase())
      ? ensureDeveloperProfile(requestedProfile, profiles, `${description} ${task}`)
      : assignProfile(out.length, profiles);
    out.push({ description: description.slice(0, 200), task: task.slice(0, 4000), profile });
  }
  return out;
}

/** 轮询分配 profile，保证多家 Agent 都被用到。 */
export function assignProfile(index: number, availableProfiles: string[]): string {
  if (availableProfiles.length === 0) return DEFAULT_PROFILE;
  return availableProfiles[index % availableProfiles.length];
}

/**
 * 确定性降级拆解：按换行 / 编号 / 分号把总任务机械切成若干子任务。
 * 不调用任何 LLM，保证即使无模型凭证也能推进。
 */
export function fallbackDecompose(goal: string, availableProfiles: string[], maxTasks = DEFAULT_MAX_TASKS): OrchestratedTask[] {
  if (typeof goal !== "string") return [];
  const profiles = availableProfiles.length > 0 ? availableProfiles : [DEFAULT_PROFILE];
  const lines = goal
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, "").trim())
    .filter((line) => line.length > 0);

  let parts: string[];
  if (lines.length >= 2) {
    parts = lines;
  } else {
    // 单行：按中文/英文分号与句号切。
    parts = goal.split(/[;；。]|(?<=\.)\s+/).map((p) => p.trim()).filter((p) => p.length > 0);
  }
  if (parts.length <= 1) {
    // 无法切分：保留单个任务，明确标注是一次性整体执行而非拆解。
    return [{
      description: "整体执行",
      task: goal.trim(),
      profile: ensureDeveloperProfile(profiles[0], profiles, goal),
    }];
  }

  return parts.slice(0, maxTasks).map((part, index) => ({
    description: part.length > 60 ? `${part.slice(0, 57)}…` : part,
    task: part,
    // 降级拆解也是"实现任务"，别轮转到 explore/plan 这类只读角色上。
    profile: ensureDeveloperProfile(assignProfile(index, profiles), profiles, part),
  }));
}

/**
 * 统一拆解入口：显式 > LLM 结果 > 机械降级。
 */
export function buildTaskPlan(request: DecompositionRequest, llmTasks?: OrchestratedTask[]): { tasks: OrchestratedTask[]; source: "llm" | "fallback" | "explicit" } {
  const max = request.maxTasks ?? DEFAULT_MAX_TASKS;
  const profiles = request.availableProfiles.length > 0 ? request.availableProfiles : [DEFAULT_PROFILE];

  if (request.explicitTasks && request.explicitTasks.length > 0) {
    const tasks = request.explicitTasks.slice(0, max).map((item, index) => {
      const requested = asNonEmptyString(item.profile);
      const profile = requested && profiles.some((p) => p.toLowerCase() === requested.toLowerCase())
        ? requested
        : assignProfile(index, profiles);
      return {
        description: (asNonEmptyString(item.description) ?? asNonEmptyString(item.task) ?? `子任务 ${index + 1}`).slice(0, 200),
        task: item.task.slice(0, 4000),
        profile,
      };
    });
    return { tasks, source: "explicit" };
  }

  if (llmTasks && llmTasks.length > 0) {
    return { tasks: llmTasks.slice(0, max), source: "llm" };
  }

  return { tasks: fallbackDecompose(request.goal, profiles, max), source: "fallback" };
}

const PENDING_STATUSES: ReadonlySet<string> = new Set(["running", "queued", "starting", "not-started"]);

/** 由子任务状态推导整个 mission 的诚实状态。 */
export function deriveMissionStatus(tasks: readonly MissionTaskState[]): MissionStatus {
  if (tasks.length === 0) return "error";
  if (tasks.some((task) => PENDING_STATUSES.has(task.status))) return "running";
  const failed = tasks.some((task) => task.status === "failed" || task.status === "aborted" || task.status === "interrupted");
  if (failed) return "partial";
  if (tasks.every((task) => task.status === "completed")) return "complete";
  return "partial";
}

/** 生成给主 Agent / UI 的汇总文本，逐条标注来源，失败不谎报成功。 */
export function formatMissionSummary(mission: OrchestrationMission): string {
  const lines: string[] = [
    `编排任务：${mission.goal}`,
    `阶段：${mission.stage} · 状态：${mission.status}（${mission.tasks.length} 个子任务，拆解来源：${mission.decomposition}）`,
  ];
  mission.tasks.forEach((task, index) => {
    const head = `${index + 1}. [${task.status}] ${task.description}（profile: ${task.profile}）`;
    const body = task.status === "completed"
      ? (task.result?.trim() || "(无结果文本)")
      : task.status === "failed"
        ? `错误：${task.error?.trim() || "(无错误详情)"}`
        : task.status === "aborted"
          ? "已中止。"
          : task.status === "interrupted"
            ? "会话中途结束。"
            : "尚未完成。";
    lines.push(head, body.split("\n").map((line) => `   ${line}`).join("\n"));
  });

  if (mission.testReport) {
    const report = mission.testReport;
    lines.push("", `测试（第 ${report.round} 轮）：${report.passed ? "通过" : "未通过"}`);
    if (report.summary) lines.push(report.summary);
    for (const issue of report.issues) lines.push(`- ${issue.description}`);
  }
  if (mission.commit && mission.commit.status !== "none") {
    const sha = mission.commit.sha ? ` ${mission.commit.sha.slice(0, 8)}` : "";
    const error = mission.commit.error ? `（${mission.commit.error}）` : "";
    lines.push("", `提交：${mission.commit.status}${sha}${error}`);
  }
  return lines.join("\n");
}

/** 外部 Agent 运行记录里，编排关心的最小字段。 */
export interface ExternalTaskRun {
  id: string;
  status: string;
  output?: string;
  error?: string;
}

/** 用外部 Agent 的运行记录更新对应子任务（sessionId 即外部 run id）。 */
export function mergeExternalRunsIntoTasks(
  tasks: MissionTaskState[],
  runs: readonly ExternalTaskRun[],
): MissionTaskState[] {
  const byId = new Map(runs.map((run) => [run.id, run]));
  return tasks.map((task) => {
    if (!task.sessionId) return task;
    const run = byId.get(task.sessionId);
    if (!run) return task;
    return {
      ...task,
      status: run.status as MissionTaskState["status"],
      result: run.output ?? task.result,
      error: run.error ?? task.error,
    };
  });
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 从可能夹带说明文字的输出里抠出第一个 JSON 值。 */
function extractJsonValue(text: string): unknown {
  if (typeof text !== "string") return undefined;
  const start = text.search(/[{\[]/);
  if (start < 0) return undefined;
  const candidate = text.slice(start);
  const lastBrace = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
  if (lastBrace > 0) {
    try { return JSON.parse(candidate.slice(0, lastBrace + 1)); } catch { /* try whole */ }
  }
  try { return JSON.parse(candidate); } catch { return undefined; }
}

function toTestIssue(value: unknown): TestIssue | null {
  if (typeof value === "string") return value.trim() ? { description: value.trim() } : null;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const description = asString(record.description) ?? asString(record.issue) ?? asString(record.message) ?? asString(record.title);
  if (!description) return null;
  const rawIndex = record.taskIndex ?? record.index;
  const taskIndex = typeof rawIndex === "number" && Number.isFinite(rawIndex) ? rawIndex : undefined;
  const taskId = asString(record.taskId);
  return {
    description,
    ...(taskIndex ? { taskIndex } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

/**
 * 解析测试 Agent 的结论。优先 JSON；否则关键字兜底；都无法判定时判失败（绝不谎报通过）。
 */
/** 模型限流/网络/服务不可用：测试没跑成，不是产品缺陷。 */
export function isInfrastructureFailure(text: string): boolean {
  const lower = String(text ?? "").toLowerCase();
  return /rate limit|too many requests|econn|etimedout|socket hang up|service unavailable|api error|agnesai_error|"code":\s*429|\b429\b|\b50[234]\b/.test(lower);
}

export function parseTestVerdict(text: string, round: number): TestReport {
  const raw = typeof text === "string" ? text : "";
  const json = extractJsonValue(raw);
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const record = json as Record<string, unknown>;
    const passedRaw = record.passed ?? record.success ?? record.ok;
    if (typeof passedRaw === "boolean") {
      const issuesRaw = record.issues ?? record.problems ?? record.failures;
      const issues = Array.isArray(issuesRaw)
        ? issuesRaw.map(toTestIssue).filter((issue): issue is TestIssue => Boolean(issue))
        : [];
      // 有明确问题就不算通过，即使模型写了 passed:true（防止自相矛盾时误判）。
      return {
        passed: passedRaw === true && issues.length === 0,
        summary: asString(record.summary) ?? "",
        issues,
        round,
        raw,
      };
    }
  }

  // 没有可解析的 JSON 结论时，先判断是不是测试基础设施挂了（限流/网络）。
  if (isInfrastructureFailure(raw)) {
    return { passed: false, unavailable: true, summary: raw.trim().slice(0, 300), issues: [], round, raw };
  }

  const lower = raw.toLowerCase();
  const looksFail = /\b(fail|failed|failure|failing|error)\b/.test(lower) || /测试失败|未通过|不通过|失败/.test(raw);
  const looksPass = /\b(pass|passed|passing|success|ok)\b/.test(lower) || /测试通过|全部通过|已通过|通过/.test(raw);
  if (looksPass && !looksFail) {
    return { passed: true, summary: raw.trim().slice(0, 500), issues: [], round, raw };
  }
  return {
    passed: false,
    summary: raw.trim().slice(0, 500),
    issues: [{ description: raw.trim() ? "测试未通过，详见原始输出" : "测试 Agent 未给出结论" }],
    round,
    raw,
  };
}

/** 把测试问题映射回责任任务：序号 > 任务 id > 描述匹配 > 兜底第一个开发任务。 */
export function mapIssuesToTasks(
  issues: readonly TestIssue[],
  tasks: readonly MissionTaskState[],
): Array<{ task: MissionTaskState; issue: TestIssue }> {
  const develop = tasks.filter((task) => (task.kind ?? "develop") === "develop");
  const pool = develop.length > 0 ? develop : tasks;
  const out: Array<{ task: MissionTaskState; issue: TestIssue }> = [];
  for (const issue of issues) {
    let target: MissionTaskState | undefined;
    if (issue.taskIndex && issue.taskIndex >= 1 && issue.taskIndex <= pool.length) {
      target = pool[issue.taskIndex - 1];
    }
    if (!target && issue.taskId) target = tasks.find((task) => task.id === issue.taskId);
    if (!target) {
      const needle = issue.description.toLowerCase();
      target = pool.find((task) => {
        const hay = task.description.toLowerCase();
        return hay.length > 2 && (needle.includes(hay) || hay.includes(needle));
      });
    }
    if (!target) target = pool[0];
    if (target) out.push({ task: target, issue });
  }
  return out;
}

/** 根据测试问题生成修复任务（保留原任务的 profile，便于外部 Agent 也参与修复）。 */
export function buildFixTasks(mission: OrchestrationMission, round: number): MissionTaskState[] {
  const mapped = mapIssuesToTasks(mission.testReport?.issues ?? [], mission.tasks);
  return mapped.map(({ task, issue }, index) => ({
    id: `${mission.id}-fix-r${round}-${index + 1}`,
    description: `修复：${issue.description.slice(0, 58)}`,
    profile: task.profile,
    sessionId: null,
    status: "not-started" as const,
    kind: "fix" as const,
    fixFor: task.id,
    task: [
      `测试第 ${round} 轮发现的问题，请修复：`,
      issue.description,
      "",
      `原任务：${task.description}`,
      task.result ? `原结果：\n${task.result.slice(0, 2000)}` : "",
      "",
      "修复后请简要说明改了哪些文件、如何验证。",
    ].filter(Boolean).join("\n"),
  }));
}

/** 构造给测试 Agent 的任务：附上全部开发产出，要求实际验证并输出 JSON 结论。 */
export function buildTestPlanTask(mission: OrchestrationMission, round: number, profile: string): OrchestratedTask {
  // 编号必须和 mapIssuesToTasks 的候选池一致：两处都只用 develop 任务。
  // 若这里把上一轮的 fix 任务也编进去，测试报 taskIndex 指向修复任务时，
  // 映射会越界并回退到第一个任务，把修复派给错误的责任人。
  const develop = mission.tasks.filter((task) => (task.kind ?? "develop") === "develop");
  const pool = develop.length > 0 ? develop : mission.tasks;
  const outputs = pool.map((task, index) => {
    const body = task.status === "completed"
      ? (task.result?.slice(0, 1500) || "(无结果文本)")
      : task.status === "failed"
        ? `失败：${task.error?.slice(0, 500) || "无详情"}`
        : `状态：${task.status}`;
    return `${index + 1}. [${task.status}] ${task.description}（角色：${task.profile}）\n${body}`;
  });
  return {
    description: `测试与验收（第 ${round} 轮）`,
    profile,
    task: [
      "你是测试 Agent，负责验收这次多 Agent 协作的产出，不要修改业务代码。",
      `项目目录：${mission.cwd}`,
      `总目标：${mission.goal}`,
      `测试轮次：第 ${round} 轮`,
      "",
      "开发 Agent 的产出：",
      outputs.join("\n\n"),
      "",
      "请实际检查项目：运行现有测试 / 类型检查 / 构建，或验证关键路径。",
      "只输出一个 JSON，不要输出其它内容：",
      '{"passed":true|false,"summary":"简要结论","issues":[{"taskIndex":1,"description":"具体问题与涉及模块"}]}',
      "没有问题则 issues 为空数组。",
    ].join("\n"),
  };
}

/** 测试是否还能再来一轮。 */
export function canRetryTest(mission: Pick<OrchestrationMission, "testRounds" | "maxTestRounds">): boolean {
  return mission.testRounds < mission.maxTestRounds;
}

export function buildCommitMessage(mission: OrchestrationMission): string {
  const firstLine = mission.goal.replace(/\s+/g, " ").slice(0, 72);
  return [
    `feat: ${firstLine}`,
    "",
    `Orchestrated by pi · ${mission.tasks.filter((t) => (t.kind ?? "develop") === "develop").length} tasks · test rounds: ${mission.testRounds}`,
  ].join("\n");
}

/** 由一组 subagent run 更新 mission 里的子任务状态（回收路径复用）。 */
export function mergeRunsIntoTasks(tasks: MissionTaskState[], runs: readonly SubagentRunInfo[]): MissionTaskState[] {
  const byId = new Map(runs.map((run) => [run.sessionId, run]));
  return tasks.map((task) => {
    if (!task.sessionId) return task;
    const run = byId.get(task.sessionId);
    if (!run) return task;
    return {
      ...task,
      status: run.status,
      result: run.result ?? task.result,
      error: run.error ?? task.error,
    };
  });
}
