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
} from "./orchestrator.ts";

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
}

interface MissionRecord {
  mission: OrchestrationMission;
  parentSessionId: string;
  /** 进程内完成信号；重启后靠 collect 轮询兜底。 */
  settled?: boolean;
}

const missions = new Map<string, MissionRecord>();
const MISSION_TTL_MS = 60 * 60 * 1000;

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
    readExternalRun: (id) => {
      const run = getExternalRun(id);
      return run ? { id: run.id, status: run.status, output: run.output, error: run.error } : null;
    },
    listExternalAgents: (cwd) => {
      return listExternalAgents(cwd).filter((agent) => agent.found).map((agent) => agent.name);
    },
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
  return { goal, cwd: request.cwd, decomposition: plan.source, availableProfiles: profiles, tasks: plan.tasks };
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
  };
  const record: MissionRecord = { mission, parentSessionId: "" };
  missions.set(id, record);

  // 后台推进，不阻塞 POST 返回。
  void runMission(record, request, deps).catch((error) => {
    record.mission.status = "error";
    record.mission.stage = "failed";
    record.mission.error = error instanceof Error ? error.message : String(error);
    record.mission.finishedAt = new Date().toISOString();
    record.settled = true;
  });

  return mission;
}

const MISSION_DEADLINE_MS = 60 * 60 * 1000;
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

/** 派发一组任务并等待它们进入终态。 */
async function dispatchAndWait(
  record: MissionRecord,
  deps: OrchestratorDeps,
  parentContext: unknown,
  parentSessionId: string,
  ids: readonly string[],
  deadline: number,
): Promise<void> {
  const pending = ids
    .map((id) => currentTask(record, id))
    .filter((task): task is MissionTaskState => Boolean(task));

  const dispatches = await Promise.allSettled(pending.map((item, index) =>
    deps.dispatch({
      parentContext,
      parentSessionId,
      task: { description: item.description, task: item.task ?? item.description, profile: item.profile },
      index,
      cwd: record.mission.cwd,
    })));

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

  while (Date.now() < deadline) {
    await refreshRuns(record, deps, parentSessionId);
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

async function runMission(
  record: MissionRecord,
  request: StartMissionRequest,
  deps: OrchestratorDeps,
): Promise<void> {
  const { sessionId: parentSessionId, parentContext } = await deps.createRootSession(record.mission.goal, record.mission.cwd);
  record.parentSessionId = parentSessionId;
  record.mission.status = "running";
  record.mission.stage = "develop";
  const deadline = Date.now() + (deps.missionDeadlineMs ?? MISSION_DEADLINE_MS);

  // 1) 开发：并行派发所有子任务。
  await dispatchAndWait(record, deps, parentContext, parentSessionId, record.mission.tasks.map((task) => task.id), deadline);

  // 2) 测试 → 失败回派修复 → 复测，直到通过或用完轮次。
  const profiles = [...deps.listProfiles(record.mission.cwd), ...(deps.listExternalAgents?.(record.mission.cwd) ?? []).map((name) => `ext:${name}`)];
  const testProfile = pickTestProfile(profiles, request.testProfile);

  while (true) {
    record.mission.testRounds += 1;
    record.mission.stage = "test";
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
    if (report.passed) break;
    if (!canRetryTest(record.mission)) {
      record.mission.stage = "failed";
      break;
    }
    const fixes = buildFixTasks(record.mission, round);
    if (fixes.length === 0) {
      record.mission.stage = "failed";
      break;
    }
    record.mission.stage = "fix";
    record.mission.tasks.push(...fixes);
    await dispatchAndWait(record, deps, parentContext, parentSessionId, fixes.map((task) => task.id), deadline);
  }

  // 3) 提交：只有"测试通过且没有开发任务失败"才算完成，避免提交半成品。
  const developFailed = record.mission.tasks.some((task) => (
    (task.kind ?? "develop") === "develop"
    && (task.status === "failed" || task.status === "aborted" || task.status === "interrupted")
  ));
  if (record.mission.testReport?.passed && !developFailed) {
    record.mission.stage = "commit";
    const message = buildCommitMessage(record.mission);
    record.mission.commit = request.autoCommit === false
      ? { status: "pending", message }
      : await runCommit(record.mission.cwd, message, deps);
    record.mission.stage = "done";
    // 只有"提交失败"才是 partial；pending（等人工确认）与 skipped（无可提交）都算完成。
    record.mission.status = record.mission.commit.status === "failed" ? "partial" : "complete";
  } else {
    record.mission.stage = "failed";
    record.mission.status = "partial";
  }

  record.mission.summary = formatMissionSummary(record.mission);
  record.mission.finishedAt = new Date().toISOString();
  record.settled = true;
}

/** 人工确认后执行待提交的 mission。 */
export async function confirmMissionCommit(id: string, deps: OrchestratorDeps): Promise<OrchestrationMission | null> {
  const record = missions.get(id);
  if (!record) return null;
  const commit = record.mission.commit;
  if (!commit || commit.status !== "pending") return record.mission;
  record.mission.commit = await runCommit(record.mission.cwd, commit.message, deps);
  record.mission.stage = "done";
  record.mission.status = record.mission.commit.status === "failed" ? "partial" : "complete";
  record.mission.summary = formatMissionSummary(record.mission);
  record.mission.finishedAt = new Date().toISOString();
  record.settled = true;
  return record.mission;
}

/** 查询编排任务（同时刷新一次回收状态，避免进程内信号丢失）。 */
export async function getMission(id: string, deps?: OrchestratorDeps): Promise<OrchestrationMission | null> {
  const record = missions.get(id);
  if (!record) return null;
  if (!record.settled && deps && record.parentSessionId) {
    // 只刷新运行状态；阶段推进与最终状态由 runMission 决定，避免这里抢先 settle。
    await refreshRuns(record, deps, record.parentSessionId);
  }
  return record.mission;
}

/** 列出所有编排任务（最新在前），清理过期项。 */
export function listMissions(): OrchestrationMission[] {
  const now = Date.now();
  for (const [id, record] of missions) {
    if (record.settled && record.mission.finishedAt && now - Date.parse(record.mission.finishedAt) > MISSION_TTL_MS) {
      missions.delete(id);
    }
  }
  return [...missions.values()]
    .map((record) => record.mission)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
