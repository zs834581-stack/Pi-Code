/**
 * mission 级控制的纯逻辑：pause / resume / stop / revise 的前置校验与状态迁移。
 *
 * 不含 I/O：实际的推进冻结发生在 orchestrator-service 的检查点。
 * 语义边界——pause 只冻结"后续阶段推进"，不中断已派发的子 Agent；
 * stop 让编排不再派发新任务，已跑的子 Agent 不强制终止（跨进程杀不干净）。
 */

import type { MissionControlState, OrchestrationMission } from "./orchestrator.ts";

export type MissionAction = "pause" | "resume" | "stop" | "revise";

export interface ControlResult {
  changed: boolean;
  /** 失败原因代码，由 API 层翻译成用户可读文案。 */
  error?: string;
  state?: MissionControlState;
}

const TERMINAL: ReadonlySet<string> = new Set([
  "complete", "partial", "error", "interrupted", "stopped",
]);
const PENDING: ReadonlySet<string> = new Set(["running", "queued", "starting", "not-started"]);

export function isTerminalMission(mission: Pick<OrchestrationMission, "status">): boolean {
  return TERMINAL.has(mission.status);
}

/** 旧记录没有 control 字段，视为正常运行。 */
export function controlState(mission: Pick<OrchestrationMission, "control">): MissionControlState {
  return mission.control?.state ?? "running";
}

/** 已派发但未收尾的任务：revise 必须等它们结束，否则同一任务会被派两次。 */
export function hasPendingTasks(
  mission: Pick<OrchestrationMission, "tasks" | "testTask">,
): boolean {
  const all = mission.testTask ? [...mission.tasks, mission.testTask] : mission.tasks;
  return all.some((task) => PENDING.has(task.status));
}

/** 原地迁移 mission.control；revise 只做前置校验，不改状态。 */
export function applyControlAction(
  mission: OrchestrationMission,
  action: MissionAction,
  now: Date = new Date(),
): ControlResult {
  const current = controlState(mission);
  if (isTerminalMission(mission)) {
    return { changed: false, error: "mission_already_finished" };
  }

  switch (action) {
    case "pause":
      if (current !== "running") return { changed: false, error: "not_running" };
      mission.control = {
        ...(mission.control ?? { revision: 0 }),
        state: "paused",
        pausedAt: now.toISOString(),
      };
      return { changed: true, state: "paused" };

    case "resume":
      if (current !== "paused") return { changed: false, error: "not_paused" };
      mission.control = {
        ...(mission.control ?? { revision: 0 }),
        state: "running",
        pausedAt: undefined,
      };
      return { changed: true, state: "running" };

    case "stop":
      if (current === "stopping") return { changed: false, error: "already_stopping" };
      mission.control = {
        ...(mission.control ?? { revision: 0 }),
        state: "stopping",
      };
      return { changed: true, state: "stopping" };

    case "revise":
      if (current !== "paused") return { changed: false, error: "revise_needs_pause" };
      if (mission.stage !== "develop") return { changed: false, error: "revise_needs_develop" };
      if (hasPendingTasks(mission)) return { changed: false, error: "revise_needs_idle" };
      return { changed: true, state: current };
  }
}

/** UI 判断「改目标」按钮是否可点。 */
export function canRevise(mission: OrchestrationMission): boolean {
  return applyControlAction(mission, "revise").changed;
}
