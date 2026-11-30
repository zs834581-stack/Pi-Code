/**
 * Orchestrator 服务层（I/O）：把总任务拆解、派发给多个子 Agent、回收汇总。
 *
 * 复用现有 subagent 系统，不重写派发/生命周期：
 *   - 根会话用 startRpcSession 真实创建（registry 可见、发 prompt 落盘）；
 *   - 派发用 rpc-manager 的 dispatchSubagentFromOrchestrator 薄封装；
 *   - 回收用 collectSubagentRuns + aggregateRuns；
 *   - 拆解用 openRsiCompletion（可选），失败/无模型则机械降级。
 *
 * mission 状态存进程内（照 rsi-jobs：桌面端单 Node 进程，重启只丢看板，
 * 子任务结果本身已持久化在各自 JSONL 里）。
 */

import { randomUUID } from "node:crypto";
import { openRsiCompletion } from "./rsi-runtime.ts";
import { listSubagentProfiles } from "./subagents.ts";
import { collectSubagentRuns } from "./subagent-collection.ts";
import { getExternalRun, listExternalAgents, startExternalRun } from "./external-agent-runner.ts";
import { commitAll } from "./git-commit.ts";
import {
  buildCommitMessage,
  buildFixTasks,
  buildTaskPlan,
  buildTestPlanTask,
  canRetryTest,
  formatMissionSummary,
  isInfrastructureFailure,
  mergeExternalRunsIntoTasks,
  mergeRunsIntoTasks,
  parseDecomposition,
  parseTestVerdict,
  type ExternalTaskRun,
  type MissionCommit,
  type OrchestratedTask,
  type OrchestrationMission,
  type MissionTaskState,
  type MissionStageSpec,
} from "./orchestrator.ts";
import {
  pruneMissionRecords,
  readMissionStore,
  reconcileAfterRestart,
  writeMissionStore,
} from "./orchestrator-store.ts";
import { applyControlAction, controlState } from "./orchestrator-control.ts";
import { buildGateTask, resolveStages } from "./orchestrator-stages.ts";
import { GRILL_SYSTEM_PROMPT, buildGrillPrompt, parseGrillQuestions } from "./orchestrator-grill.ts";
import {
  appendGroupMemory as appendGroupMemoryFile,
  formatMissionMemory as formatMissionMemoryText,
  readGroupMemory as readGroupMemoryFile,
} from "./group-memory.ts";

const SYSTEM_PROMPT = `You are a task decomposer for a multi-agent orchestrator.
Split the user's goal into independent, parallelizable subtasks that different specialized agents can work on simultaneously.
Rules:
- Each subtask must be self-contained (include all context it needs; agents do not share conversation history).
- Prefer 2-6 subtasks. Do not split if the goal is already a single atomic task.
- Assign each subtask a "profile" chosen from the available profiles list.
- Never assign a subtask that creates or edits files to a read-only profile (explore, plan, reviewer, code-reviewer); use a development profile for implementation.
- Profiles prefixed with "ext:" are external CLI agents (e.g. ext:opencode, ext:codex). Use one when the subtask is better handled by that independent agent; otherwise prefer a built-in profile.
- Reply with ONLY a JSON object: {"tasks":[{"description":"short label","task":"full self-contained instruction","profile":"profile-name"}]}
- No markdown, no prose, no code fences.`;

export interface StartMissionRequest {
  goal: string;
  cwd: string;
  /** 用户显式给出的子任务列表（跳过 LLM 拆解）。 */
  tasks?: Array<{ description?: string; task: string; profile?: string }>;
  /** 拆解/根会话使用的模型 spec（provider/model），可选。 */
  model?: string;
  /** 最大子任务数。 */
  maxTasks?: number;
  /** 测试 Agent 使用的 profile；缺省自动挑选。 */
  testProfile?: string;
  /** 最大测试-修复轮次，默认 3。 */
  maxTestRounds?: number;
  /** 测试通过后是否自动 git commit；false 转人工确认（默认 true）。 */
  autoCommit?: boolean;
  /** 自定义阶段；缺省走内置 develop → test。 */
  stages?: MissionStageSpec[];
  /** 所属群（root 会话 id）；用于读写群级记忆。 */
  groupId?: string;
}

/** 注入的依赖，便于测试与避免硬编码运行时。 */
export interface OrchestratorDeps {
  createRootSession(goal: string, cwd: string): Promise<{ sessionId: string; parentContext: unknown }>;
  dispatch(input: {
    parentContext: unknown;
    parentSessionId: string;
    task: OrchestratedTask;
    index: number;
    /** 外部 Agent 需要工作目录。 */
    cwd: string;
  }): Promise<{ sessionId: string; runId?: string }>;
  /** 续聊已有成员会话；缺省表示不支持复用（每次新建）。 */
  resumeSession?(sessionId: string, task: string, cwd: string): Promise<{ sessionId: string } | null>;
  collect(parentSessionId: string): ReturnType<typeof collectSubagentRuns>;
  decompose?(goal: string, profiles: string[], model?: string): Promise<OrchestratedTask[] | undefined>;
  listProfiles(cwd: string): string[];
  /** 外部 Agent（ext: 前缀）的启动与查询；缺省表示不支持。 */
  runExternal?(input: {
    profile: string;
    task: string;
    cwd: string;
    parentSessionId: string;
  }): { id: string };
  readExternalRun?(id: string): ExternalTaskRun | null;
  /** 可用的外部 Agent 名（不含 ext: 前缀）。 */
  listExternalAgents?(cwd: string): string[];
  /** 执行 git 提交；缺省表示不支持自动提交。 */
  commit?(cwd: string, message: string): Promise<{ sha?: string; error?: string; skipped?: boolean }>;
  /** 轮询间隔（毫秒），默认 2000；测试可调小。 */
  pollIntervalMs?: number;
  /** 整个 mission 的等待预算（毫秒），默认 60 分钟；测试可调小。 */
  missionDeadlineMs?: number;
  /** 多久没有进展算停滞（毫秒），默认 10 分钟；测试可调小。 */
  nudgeAfterMs?: number;
  /** 群级记忆读取；缺省表示不注入。 */
  readGroupMemory?(groupId: string): string;
  /** 群级记忆追加；缺省表示不记录。 */
  appendGroupMemory?(groupId: string, text: string): void;
}

interface MissionRecord {
  mission: OrchestrationMission;
  parentSessionId: string;
  /** 进程内完成信号；重启后靠 collect 轮询兜底。 */
  settled?: boolean;
}

let missionRecords: Map<string, MissionRecord> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let storeDirty = false;
const PERSIST_DEBOUNCE_MS = 500;

/** 懒加载：首次访问读盘，并把上次进程没跑完的 mission 对账成 interrupted。 */
function missionMap(): Map<string, MissionRecord> {
  if (missionRecords) return missionRecords;
  const { records, interrupted } = reconcileAfterRestart(readMissionStore());
  missionRecords = new Map(records.map((record) => [record.mission.id, record]));
  if (interrupted.length > 0) persistSoon();
  return missionRecords;
}

function flushMissions(): void {
  const map = missionMap();
  const kept = pruneMissionRecords([...map.values()]);
  const keepIds = new Set(kept.map((record) => record.mission.id));
  for (const id of [...map.keys()]) {
    if (!keepIds.has(id)) map.delete(id);
  }
  try {
    writeMissionStore(kept);
  } catch {
    // 落盘失败不影响编排本身：内存状态仍然可用。
  }
}

/** 状态变更后合并写盘，避免轮询期间频繁写。 */
function persistSoon(): void {
  storeDirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!storeDirty) return;
    storeDirty = false;
    flushMissions();
  }, PERSIST_DEBOUNCE_MS);
  flushTimer.unref?.();
}

/** 关键节点（mission 结束、人工确认）立即落盘。 */
export function persistMissionsNow(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  storeDirty = false;
  flushMissions();
}

/** 生产依赖：真实会话 + 真实派发 + 真实回收。 */
export function productionOrchestratorDeps(): OrchestratorDeps {
  // 惰性 require，避免本模块在纯逻辑测试里加载 Next 服务端运行时。
  return {
    listProfiles: (cwd) => listSubagentProfiles(cwd).filter((p) => p.enabled).map((p) => p.name),
    createRootSession: async (goal, cwd) => {
      const { createOrchestrationRoot } = await import("./orchestrator-root.ts");
      return createOrchestrationRoot(goal, cwd);
    },
    dispatch: async ({ parentContext, parentSessionId, task, index, cwd }) => {
      // 外部 CLI Agent（profile 形如 ext:opencode）走独立执行器，不创建 pi 子会话。
      if (task.profile.startsWith("ext:")) {
        const run = startExternalRun({
          profile: task.profile,
          task: task.task,
          cwd,
          parentSessionId,
        });
        return { sessionId: run.id };
      }
      const { dispatchSubagentFromOrchestrator } = await import("./rpc-manager.ts");
      const execution = await dispatchSubagentFromOrchestrator({
        parentContext: parentContext as never,
        parentToolCallId: `orchestrator-${index}`,
        profile: task.profile,
        task: task.task,
        description: task.description,
        runInBackground: true,
      });
      return { sessionId: execution.run.sessionId };
    },
    resumeSession: async (sessionId, task, cwd) => {
      const { resolveSessionPath } = await import("./session-reader.ts");
      const filePath = await resolveSessionPath(sessionId);
      if (!filePath) return null;
      const { startRpcSession } = await import("./rpc-manager.ts");
      const { session } = await startRpcSession(sessionId, filePath, cwd);
      await session.send({ type: "prompt", message: task });
      return { sessionId };
    },
    readExternalRun: (id) => {
      const run = getExternalRun(id);
      return run ? { id: run.id, status: run.status, output: run.output, error: run.error } : null;
    },
    listExternalAgents: (cwd) => {
      return listExternalAgents(cwd).filter((agent) => agent.found).map((agent) => agent.name);
    },
    readGroupMemory: (groupId) => readGroupMemoryFile(groupId),
    appendGroupMemory: (groupId, text) => appendGroupMemoryFile(groupId, text),
    commit: async (cwd, message) => {
      return commitAll(cwd, message);
    },
    collect: async (parentSessionId) => {
      const { getSubagentRun } = await import("./rpc-manager.ts");
      const { listAllSessions, getSessionEntries } = await import("./session-reader.ts");
      const { readSubagentRun } = await import("./subagents.ts");
      return collectSubagentRuns(parentSessionId, {
        listSessions: () => listAllSessions(),
        readEntries: (path) => getSessionEntries(path),
        readRun: (id, path) => readSubagentRun(getSessionEntries(path), id, path),
        getLive: (id) => getSubagentRun(id).then((run) => run?.status).catch(() => undefined) as never,
      });
    },
    decompose: async (goal, profiles, model) => {
      const completion = await openRsiCompletion(model).catch(() => undefined);
      if (!completion) return undefined;
      const text = await completion.complete({
        systemPrompt: SYSTEM_PROMPT,
        prompt: `Goal:\n${goal}\n\nAvailable profiles:\n${profiles.join(", ")}\n\nReturn only the JSON object.`,
        signal: new AbortController().signal,
      });
      return parseDecomposition(text, profiles);
    },
  };
}

/** 一份只拆解、不派发的计划草稿，供群聊里可视化确认/调整。 */
export interface MissionPlan {
  goal: string;
  cwd: string;
  decomposition: "llm" | "fallback" | "explicit";
  availableProfiles: string[];
  tasks: OrchestratedTask[];
  /** 自定义阶段；群聊确认计划时原样带回 /api/orchestrate。 */
  stages?: MissionStageSpec[];
}

/**
 * 只拆解总任务为子任务草稿，不创建会话、不派发。群聊「派发计划」用它先出计划，
 * 用户调整后把 tasks 交给 startMission（显式路径）执行。
 */
export async function planMission(request: StartMissionRequest, deps: OrchestratorDeps): Promise<MissionPlan> {
  const goal = request.goal?.trim();
  if (!goal) throw new Error("goal is required");
  if (!request.cwd) throw new Error("cwd is required");

  // 外部 Agent 以 `ext:<name>` 角色参与，可被显式选或自动轮询分配到。
  const external = (deps.listExternalAgents?.(request.cwd) ?? []).map((name) => `ext:${name}`);
  const profiles = [...deps.listProfiles(request.cwd), ...external];
  let llmTasks: OrchestratedTask[] | undefined;
  if (!request.tasks || request.tasks.length === 0) {
    llmTasks = await deps.decompose?.(goal, profiles, request.model).catch(() => undefined);
  }
  const plan = buildTaskPlan(
    {
      goal,
      explicitTasks: request.tasks,
      availableProfiles: profiles,
      defaultProfile: profiles[0],
      maxTasks: request.maxTasks,
    },
    llmTasks,
  );
  if (plan.tasks.length === 0) throw new Error("could not decompose the goal into any subtasks");
  return {
    goal,
    cwd: request.cwd,
    decomposition: plan.source,
    availableProfiles: profiles,
    tasks: plan.tasks,
    ...(request.stages && request.stages.length > 0 ? { stages: request.stages } : {}),
  };
}

/** 启动一个编排任务，立即返回 mission（状态 planning/running），后台推进。 */
export async function startMission(request: StartMissionRequest, deps: OrchestratorDeps): Promise<OrchestrationMission> {
  const goal = request.goal?.trim();
  if (!goal) throw new Error("goal is required");
  if (!request.cwd) throw new Error("cwd is required");

  const id = `orch-${randomUUID()}`;
  const plan = await planMission(request, deps);

  const taskStates: MissionTaskState[] = plan.tasks.map((task, index) => ({
    id: `${id}-t${index + 1}`,
    description: task.description,
    profile: task.profile,
    sessionId: null,
    status: "not-started",
  }));

  const mission: OrchestrationMission = {
    id,
    goal,
    cwd: request.cwd,
    status: "planning",
    stage: "planning",
    createdAt: new Date().toISOString(),
    decomposition: plan.decomposition,
    tasks: taskStates,
    summary: "",
    testRounds: 0,
    maxTestRounds: request.maxTestRounds && request.maxTestRounds > 0 ? request.maxTestRounds : 3,
    autoCommit: request.autoCommit !== false,
    control: { state: "running", revision: 0 },
    ...(request.stages && request.stages.length > 0 ? { stages: request.stages } : {}),
    ...(request.groupId ? { groupId: request.groupId } : {}),
  };
  const record: MissionRecord = { mission, parentSessionId: "", settled: false };
  missionMap().set(id, record);
  persistSoon();

  // 后台推进，不阻塞 POST 返回。
  void runMission(record, request, deps).catch((error) => {
    if (error instanceof MissionStoppedError) {
      // 手动停止：保留中断位置（stage 不动），状态如实标 stopped。
      record.mission.status = "stopped";
      record.mission.error = record.mission.error ?? "已手动停止";
    } else {
      record.mission.status = "error";
      record.mission.stage = "failed";
      record.mission.error = error instanceof Error ? error.message : String(error);
    }
    record.mission.finishedAt = new Date().toISOString();
    record.mission.summary = formatMissionSummary(record.mission);
    record.mission.waitingGate = undefined;
    record.settled = true;
    persistMissionsNow();
  });

  return mission;
}

const MISSION_DEADLINE_MS = 60 * 60 * 1000;
/** 超过这个时长没有任何状态变化，就标记 stalled（只提醒，不自动重派）。 */
const DEFAULT_NUDGE_MS = 10 * 60 * 1000;
const PENDING_STATUSES: ReadonlySet<string> = new Set(["running", "queued", "starting", "not-started"]);

function currentTask(record: MissionRecord, id: string): MissionTaskState | undefined {
  if (record.mission.testTask?.id === id) return record.mission.testTask;
  return record.mission.tasks.find((task) => task.id === id);
}

function refreshOne(task: MissionTaskState, runs: Awaited<ReturnType<typeof collectSubagentRuns>>, deps: OrchestratorDeps): MissionTaskState {
  const [updated] = mergeRunsIntoTasks([task], runs);
  if (task.sessionId?.startsWith("ext-") && deps.readExternalRun) {
    const run = deps.readExternalRun(task.sessionId);
    if (run) {
      return {
        ...updated,
        status: run.status as MissionTaskState["status"],
        result: run.output ?? updated.result,
        error: run.error ?? updated.error,
      };
    }
  }
  return updated;
}

/** 刷新一次所有运行状态（任务 + 测试任务 + 外部运行）。 */
async function refreshRuns(record: MissionRecord, deps: OrchestratorDeps, parentSessionId: string): Promise<void> {
  const runs = await deps.collect(parentSessionId).catch(() => [] as Awaited<ReturnType<typeof collectSubagentRuns>>);
  record.mission.tasks = mergeRunsIntoTasks(record.mission.tasks, runs);
  if (record.mission.testTask) {
    record.mission.testTask = refreshOne(record.mission.testTask, runs, deps);
  }
  if (deps.readExternalRun) {
    const sessions = [...record.mission.tasks, ...(record.mission.testTask ? [record.mission.testTask] : [])]
      .map((task) => task.sessionId)
      .filter((id): id is string => Boolean(id && id.startsWith("ext-")));
    const externalRuns = sessions
      .map((id) => deps.readExternalRun!(id))
      .filter((run): run is ExternalTaskRun => Boolean(run));
    if (externalRuns.length > 0) {
      record.mission.tasks = mergeExternalRunsIntoTasks(record.mission.tasks, externalRuns);
      if (record.mission.testTask?.sessionId) {
        const run = externalRuns.find((item) => item.id === record.mission.testTask!.sessionId);
        if (run) {
          record.mission.testTask = {
            ...record.mission.testTask,
            status: run.status as MissionTaskState["status"],
            result: run.output ?? record.mission.testTask.result,
            error: run.error ?? record.mission.testTask.error,
          };
        }
      }
    }
  }
}

/** 用户停止时抛出：runMission 的 catch 据此标 stopped，而不是 error。 */
export class MissionStoppedError extends Error {
  constructor() {
    super("编排已被手动停止");
    this.name = "MissionStoppedError";
  }
}

/**
 * 控制检查点：暂停时挂起等待 resume/stop；stopping 时抛错退出。
 * 放在每次派发与等待之前，保证暂停后不再产生新的子任务。
 */
async function checkpoint(record: MissionRecord, pollMs: number): Promise<void> {
  while (controlState(record.mission) === "paused") {
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 200)));
  }
  if (controlState(record.mission) === "stopping") throw new MissionStoppedError();
}

/** 派发一组任务并等待它们进入终态。 */
async function dispatchAndWait(
  record: MissionRecord,
  deps: OrchestratorDeps,
  parentContext: unknown,
  parentSessionId: string,
  ids: readonly string[],
  deadline: number,
): Promise<void> {
  await checkpoint(record, deps.pollIntervalMs ?? 2000);

  const pending = ids
    .map((id) => currentTask(record, id))
    .filter((task): task is MissionTaskState => Boolean(task));

  const memory = record.mission.groupId ? deps.readGroupMemory?.(record.mission.groupId) ?? "" : "";
  const memoryPrefix = memory ? `【群记忆 · 这个群之前做过的事】\n${memory}\n\n---\n\n` : "";

  const profileCounts = new Map<string, number>();
  for (const item of pending) {
    profileCounts.set(item.profile, (profileCounts.get(item.profile) ?? 0) + 1);
  }

  const dispatches = await Promise.allSettled(pending.map((item, index) => (async () => {
    const taskText = memoryPrefix + (item.task ?? item.description);
    const reusable = record.mission.memberSessions?.[item.profile];
    const single = (profileCounts.get(item.profile) ?? 0) === 1;

    // 同一 profile 只有这一件活时，续聊它上次的会话：成员记得之前做过什么。
    // 多任务仍各自新建，避免并行被串行化；测试任务也保持独立（验收不该带开发上下文）。
    if (reusable && single && deps.resumeSession && item.kind !== "test" && !item.profile.startsWith("ext:")) {
      const resumed = await deps.resumeSession(reusable, taskText, record.mission.cwd).catch(() => null);
      if (resumed) return resumed;
    }

    const created = await deps.dispatch({
      parentContext,
      parentSessionId,
      task: { description: item.description, task: taskText, profile: item.profile },
      index,
      cwd: record.mission.cwd,
    });
    if (created.sessionId && item.kind !== "test" && !item.profile.startsWith("ext:")) {
      record.mission.memberSessions ??= {};
      record.mission.memberSessions[item.profile] = created.sessionId;
    }
    return created;
  })()));

  dispatches.forEach((result, index) => {
    const state = currentTask(record, pending[index].id);
    if (!state) return;
    if (result.status === "fulfilled") {
      state.sessionId = result.value.sessionId;
      state.status = "queued";
    } else {
      state.status = "failed";
      state.error = result.reason instanceof Error ? result.reason.message : String(result.reason);
    }
  });

  let lastSignature = "";
  let lastProgressAt = Date.now();
  const nudgeAfterMs = deps.nudgeAfterMs ?? DEFAULT_NUDGE_MS;

  while (Date.now() < deadline) {
    await checkpoint(record, deps.pollIntervalMs ?? 2000);
    await refreshRuns(record, deps, parentSessionId);

    // 停滞检测：只看状态签名，不看结果文本；恢复进展时自动清除标记。
    const signature = ids.map((id) => currentTask(record, id)?.status ?? "missing").join("|");
    if (signature !== lastSignature) {
      lastSignature = signature;
      lastProgressAt = Date.now();
      if (record.mission.stalledAt) {
        record.mission.stalledAt = undefined;
        persistSoon();
      }
    } else if (!record.mission.stalledAt && Date.now() - lastProgressAt > nudgeAfterMs) {
      // 只标记停滞，不静默重派：同一任务跑成两份比卡住更难收拾。
      record.mission.stalledAt = new Date().toISOString();
      persistSoon();
    }

    const allSettled = ids.every((id) => {
      const task = currentTask(record, id);
      return !task || !PENDING_STATUSES.has(task.status);
    });
    if (allSettled) return;
    await new Promise((resolve) => setTimeout(resolve, deps.pollIntervalMs ?? 2000));
  }

  // 超时：仍挂起的任务如实标失败。否则它们会带着 running 状态进入测试/提交，
  // 让"测试通过"变成一个建立在未完成产出上的假结论。
  for (const id of ids) {
    const task = currentTask(record, id);
    if (!task || !PENDING_STATUSES.has(task.status)) continue;
    task.status = "failed";
    task.error = "编排等待超时";
  }
}

/** 测试 Agent 角色：优先 tester/qa，其次 code-reviewer，最后 general-purpose。 */
function pickTestProfile(profiles: readonly string[], requested?: string): string {
  if (requested && profiles.some((profile) => profile.toLowerCase() === requested.toLowerCase())) return requested;
  // 测试需要实际运行命令/读文件，plan/reviewer 只产出文字，放在最后兜底。
  const preferred = ["tester", "test-writer", "qa", "general-purpose", "code-reviewer", "reviewer"];
  for (const name of preferred) {
    const found = profiles.find((profile) => profile.toLowerCase() === name);
    if (found) return found;
  }
  return profiles[0] ?? "general-purpose";
}

async function runCommit(cwd: string, message: string, deps: OrchestratorDeps): Promise<MissionCommit> {
  const at = new Date().toISOString();
  if (!deps.commit) return { status: "skipped", message, error: "自动提交未启用", at };
  try {
    const result = await deps.commit(cwd, message);
    // skipped 必须优先：commitAll 的 "没有可提交的改动" 同时带 error 文案。
    if (result.skipped) return { status: "skipped", message, error: result.error, at };
    if (result.error) return { status: "failed", message, error: result.error, at };
    return { status: "committed", message, sha: result.sha, at };
  } catch (error) {
    return { status: "failed", message, error: error instanceof Error ? error.message : String(error), at };
  }
}

/** 开发阶段：动态派发未开始的开发任务，直到没有剩余（可被 revise 追加）。 */
async function runDevelopPhase(
  record: MissionRecord,
  deps: OrchestratorDeps,
  parentContext: unknown,
  parentSessionId: string,
  deadline: number,
): Promise<void> {
  while (true) {
    await checkpoint(record, deps.pollIntervalMs ?? 2000);
    const pendingIds = record.mission.tasks
      .filter((task) => (task.kind ?? "develop") === "develop" && task.status === "not-started")
      .map((task) => task.id);
    if (pendingIds.length === 0) return;
    await dispatchAndWait(record, deps, parentContext, parentSessionId, pendingIds, deadline);
  }
}

/** 测试阶段：测试 → 失败回派修复 → 复测；返回是否通过。 */
async function runTestPhase(
  record: MissionRecord,
  deps: OrchestratorDeps,
  parentContext: unknown,
  parentSessionId: string,
  deadline: number,
  testProfile: string,
): Promise<boolean> {
  while (true) {
    await checkpoint(record, deps.pollIntervalMs ?? 2000);
    record.mission.testRounds += 1;
    record.mission.stage = "test";
    persistSoon();
    const round = record.mission.testRounds;
    const planTask = buildTestPlanTask(record.mission, round, testProfile);
    record.mission.testTask = {
      id: `${record.mission.id}-test-${round}`,
      description: planTask.description,
      profile: planTask.profile,
      sessionId: null,
      status: "not-started",
      kind: "test",
      task: planTask.task,
    };
    await dispatchAndWait(record, deps, parentContext, parentSessionId, [record.mission.testTask.id], deadline);

    const testState = record.mission.testTask;
    // 测试 Agent 自身没跑起来（派发失败/会话失败且无输出）时，不是"产品有问题"，
    // 不该回派修复任务；直接判本轮验收无法进行。
    const testFailedToRun = testState?.status === "failed" && !testState.result;
    const failureText = testState?.error ?? "";
    const report = testFailedToRun
      ? {
        passed: false,
        summary: failureText || "测试 Agent 未能运行",
        issues: [],
        round,
        ...(isInfrastructureFailure(failureText) ? { unavailable: true } : {}),
      }
      : parseTestVerdict(testState?.result ?? testState?.error ?? "", round);
    record.mission.testReport = report;
    if (report.passed) return true;
    if (!canRetryTest(record.mission)) {
      record.mission.stage = "failed";
      return false;
    }
    const fixes = buildFixTasks(record.mission, round);
    if (fixes.length === 0) {
      record.mission.stage = "failed";
      return false;
    }
    record.mission.stage = "fix";
    record.mission.tasks.push(...fixes);
    persistSoon();
    await dispatchAndWait(record, deps, parentContext, parentSessionId, fixes.map((task) => task.id), deadline);
  }
}

/** 验收阶段：manual 暂停等人工确认；auto 派验收 Agent 按 doneWhen 判定。 */
async function runGatePhase(
  record: MissionRecord,
  stage: MissionStageSpec,
  deps: OrchestratorDeps,
  parentContext: unknown,
  parentSessionId: string,
  deadline: number,
  profile: string,
): Promise<boolean> {
  if (stage.gate === "manual") {
    record.mission.waitingGate = stage.name;
    record.mission.control = {
      ...(record.mission.control ?? { revision: 0 }),
      state: "paused",
      pausedAt: new Date().toISOString(),
    };
    persistSoon();
    // 用户点「继续」= 确认该阶段；点「停止」由 checkpoint 抛错终止整条编排。
    await checkpoint(record, deps.pollIntervalMs ?? 2000);
    record.mission.waitingGate = undefined;
    persistSoon();
    return true;
  }

  const gateTask = buildGateTask(record.mission, stage, profile);
  record.mission.testTask = {
    id: gateTask.id,
    description: gateTask.description,
    profile: gateTask.profile,
    sessionId: null,
    status: "not-started",
    kind: "test",
    task: gateTask.task,
  };
  persistSoon();
  await dispatchAndWait(record, deps, parentContext, parentSessionId, [gateTask.id], deadline);

  const state = record.mission.testTask;
  const verdict = parseTestVerdict(state?.result ?? state?.error ?? "", record.mission.testRounds + 1);
  record.mission.testReport = verdict;
  if (!verdict.passed) record.mission.stage = "failed";
  return verdict.passed;
}

async function runMission(
  record: MissionRecord,
  request: StartMissionRequest,
  deps: OrchestratorDeps,
): Promise<void> {
  const { sessionId: parentSessionId, parentContext } = await deps.createRootSession(record.mission.goal, record.mission.cwd);
  record.parentSessionId = parentSessionId;
  record.mission.status = "running";
  record.mission.stage = "develop";
  persistSoon();
  const deadline = Date.now() + (deps.missionDeadlineMs ?? MISSION_DEADLINE_MS);

  const profiles = [
    ...deps.listProfiles(record.mission.cwd),
    ...(deps.listExternalAgents?.(record.mission.cwd) ?? []).map((name) => `ext:${name}`),
  ];
  const testProfile = pickTestProfile(profiles, request.testProfile);
  const stages = resolveStages(record.mission.stages);
  let testPassed = false;
  let aborted = false;

  // 按阶段推进：默认 develop → test；自定义阶段可以是任意 N 段 + 逐段验收。
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index];
    record.mission.stageIndex = index;
    if (stage.kind === "develop") {
      record.mission.stage = "develop";
      persistSoon();
      await runDevelopPhase(record, deps, parentContext, parentSessionId, deadline);
    } else if (stage.kind === "test") {
      record.mission.stage = "test";
      persistSoon();
      testPassed = await runTestPhase(record, deps, parentContext, parentSessionId, deadline, testProfile);
      if (!testPassed) {
        aborted = true;
        break;
      }
    } else {
      record.mission.stage = "gate";
      persistSoon();
      const passed = await runGatePhase(record, stage, deps, parentContext, parentSessionId, deadline, testProfile);
      if (!passed) {
        aborted = true;
        break;
      }
    }
  }

  // 3) 提交：只有"测试通过且没有开发任务失败"才算完成，避免提交半成品。
  const developFailed = record.mission.tasks.some((task) => (
    (task.kind ?? "develop") === "develop"
    && (task.status === "failed" || task.status === "aborted" || task.status === "interrupted")
  ));
  if (!aborted && testPassed && record.mission.testReport?.passed && !developFailed) {
    await checkpoint(record, deps.pollIntervalMs ?? 2000);
    record.mission.stage = "commit";
    persistSoon();
    const message = buildCommitMessage(record.mission);
    record.mission.commit = request.autoCommit === false
      ? { status: "pending", message }
      : await runCommit(record.mission.cwd, message, deps);
    record.mission.stage = "done";
    // 只有"提交失败"才是 partial；pending（等人工确认）与 skipped（无可提交）都算完成。
    record.mission.status = record.mission.commit.status === "failed" ? "partial" : "complete";
  } else {
    // 有失败（阶段未通过或开发任务失败）才算 failed；仅"没有 test 阶段"只算未验证。
    record.mission.stage = aborted || developFailed ? "failed" : "done";
    record.mission.status = "partial";
  }

  record.mission.summary = formatMissionSummary(record.mission);
  record.mission.finishedAt = new Date().toISOString();
  if (record.mission.groupId && deps.appendGroupMemory) {
    deps.appendGroupMemory(record.mission.groupId, formatMissionMemoryText(record.mission));
  }
  record.settled = true;
  persistMissionsNow();
}

/** 人工确认后执行待提交的 mission。 */
export async function confirmMissionCommit(id: string, deps: OrchestratorDeps): Promise<OrchestrationMission | null> {
  const record = missionMap().get(id);
  if (!record) return null;
  const commit = record.mission.commit;
  if (!commit || commit.status !== "pending") return record.mission;
  record.mission.commit = await runCommit(record.mission.cwd, commit.message, deps);
  record.mission.stage = "done";
  record.mission.status = record.mission.commit.status === "failed" ? "partial" : "complete";
  record.mission.summary = formatMissionSummary(record.mission);
  record.mission.finishedAt = new Date().toISOString();
  record.settled = true;
  persistMissionsNow();
  return record.mission;
}

/** 查询编排任务（同时刷新一次回收状态，避免进程内信号丢失）。 */
export async function getMission(id: string, deps?: OrchestratorDeps): Promise<OrchestrationMission | null> {
  const record = missionMap().get(id);
  if (!record) return null;
  if (!record.settled && deps && record.parentSessionId) {
    // 只刷新运行状态；阶段推进与最终状态由 runMission 决定，避免这里抢先 settle。
    await refreshRuns(record, deps, record.parentSessionId);
    persistSoon();
  }
  return record.mission;
}

/** 列出所有编排任务（最新在前），按 TTL 清理过期项。 */
export function listMissions(): OrchestrationMission[] {
  const map = missionMap();
  const kept = pruneMissionRecords([...map.values()]);
  const keepIds = new Set(kept.map((record) => record.mission.id));
  for (const id of [...map.keys()]) {
    if (!keepIds.has(id)) map.delete(id);
  }
  return kept.map((record) => record.mission);
}

/** 暂停/继续/停止：只改控制状态，runMission 在检查点响应。 */
export function setMissionControl(
  id: string,
  action: "pause" | "resume" | "stop",
): { mission: OrchestrationMission } | { error: string } {
  const record = missionMap().get(id);
  if (!record) return { error: "mission_not_found" };
  const result = applyControlAction(record.mission, action);
  if (!result.changed) return { error: result.error ?? "control_failed" };
  if (action === "stop") {
    record.mission.error = record.mission.error ?? "已手动停止，不再派发新任务";
    record.mission.summary = formatMissionSummary(record.mission);
  }
  persistSoon();
  return { mission: record.mission };
}

/** 改目标：必须已暂停且无在跑任务；保留已完成任务，其余按新目标重新规划。 */
export async function reviseMission(
  id: string,
  goal: string,
  deps: OrchestratorDeps,
): Promise<{ mission: OrchestrationMission } | { error: string }> {
  const record = missionMap().get(id);
  if (!record) return { error: "mission_not_found" };
  const nextGoal = goal?.trim();
  if (!nextGoal) return { error: "goal_required" };
  const allowed = applyControlAction(record.mission, "revise");
  if (!allowed.changed) return { error: allowed.error ?? "revise_failed" };

  const plan = await planMission({ goal: nextGoal, cwd: record.mission.cwd }, deps);
  const done = record.mission.tasks.filter((task) => task.status === "completed");
  const revision = (record.mission.control?.revision ?? 0) + 1;
  const fresh: MissionTaskState[] = plan.tasks.map((task, index) => ({
    id: `${record.mission.id}-r${revision}-t${index + 1}`,
    description: task.description,
    profile: task.profile,
    sessionId: null,
    status: "not-started",
    task: task.task,
  }));
  record.mission.goal = nextGoal;
  record.mission.tasks = [...done, ...fresh];
  record.mission.decomposition = plan.decomposition;
  record.mission.control = {
    ...(record.mission.control ?? { state: "paused", revision: 0 }),
    revision,
  };
  record.mission.summary = "";
  persistSoon();
  return { mission: record.mission };
}

/** 拆解前澄清：返回需要用户补充的关键决策；模型不可用或目标已清晰时返回空。 */
export async function grillGoal(
  goal: string,
  cwd: string,
  model: string | undefined,
  deps: OrchestratorDeps,
): Promise<{ questions: string[] }> {
  const trimmed = goal?.trim();
  if (!trimmed) return { questions: [] };
  const completion = await openRsiCompletion(model).catch(() => undefined);
  if (!completion) return { questions: [] };

  const profiles = [
    ...deps.listProfiles(cwd),
    ...(deps.listExternalAgents?.(cwd) ?? []).map((name) => `ext:${name}`),
  ];
  const text = await completion
    .complete({
      systemPrompt: GRILL_SYSTEM_PROMPT,
      prompt: buildGrillPrompt(trimmed, profiles),
      signal: new AbortController().signal,
    })
    .catch(() => "");
  return { questions: parseGrillQuestions(text) };
}
