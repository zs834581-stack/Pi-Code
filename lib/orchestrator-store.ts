/**
 * 编排任务持久化（P0）：把 mission 快照落到 agent 目录，重启后仍可查询。
 *
 * 诚实语义：重启只能"读到"历史，不能"续跑"——runMission 的协程随进程消失。
 * 因此加载时把 planning/running 的任务对账成 interrupted，并写明原因；
 * 已完成子任务的结果保留，用户可据此判断是否需要重跑。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { formatMissionSummary, type OrchestrationMission } from "./orchestrator.ts";

/** 一条落盘的 mission 记录；字段与内存中的 MissionRecord 对齐。 */
export interface MissionRecordSnapshot {
  mission: OrchestrationMission;
  parentSessionId: string;
  settled?: boolean;
}

/** 已结束任务保留 7 天（原内存实现只留 1 小时，重启后仍能查到）。 */
export const MISSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 硬上限，避免 result 很长时把文件撑得过大。 */
export const MAX_PERSISTED_MISSIONS = 200;
const STORE_VERSION = 1;
const INTERRUPTED_ERROR = "服务重启，编排已中断（子任务结果保留）";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidSnapshot(value: unknown): value is MissionRecordSnapshot {
  if (!isRecord(value)) return false;
  const mission = value.mission;
  if (!isRecord(mission)) return false;
  return typeof mission.id === "string"
    && typeof mission.goal === "string"
    && Array.isArray(mission.tasks);
}

/** 显式目录优先（测试隔离），其次环境变量，最后落在 agent 目录。 */
export function missionsDir(agentDir?: string): string {
  if (agentDir) return join(agentDir, "orchestrator");
  const override = process.env.PI_WEB_ORCHESTRATOR_DIR;
  if (override) return override;
  return join(getAgentDir(), "orchestrator");
}

export function missionsFilePath(agentDir?: string): string {
  return join(missionsDir(agentDir), "missions.json");
}

export function serializeMissionStore(records: readonly MissionRecordSnapshot[]): string {
  return JSON.stringify({ version: STORE_VERSION, missions: records }, null, 2);
}

/** 容错解析：文件损坏或格式漂移时返回空数组，绝不让编排因历史文件而起不来。 */
export function parseMissionStore(text: string): MissionRecordSnapshot[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.missions) ? data.missions : [];
  return list.filter(isValidSnapshot);
}

/**
 * 启动对账：把上次进程里没跑完的 mission 标为 interrupted。
 * 返回被纠正的 id，调用方可据此决定是否立即落盘。
 */
export function reconcileAfterRestart(
  records: readonly MissionRecordSnapshot[],
  now: Date = new Date(),
): { records: MissionRecordSnapshot[]; interrupted: string[] } {
  const interrupted: string[] = [];
  const reconciled = records.map((record) => {
    const { mission } = record;
    const unfinished = mission.status === "planning" || mission.status === "running";
    if (!unfinished) return record;
    interrupted.push(mission.id);
    const next: OrchestrationMission = {
      ...mission,
      status: "interrupted",
      error: mission.error ?? INTERRUPTED_ERROR,
      finishedAt: mission.finishedAt ?? now.toISOString(),
    };
    next.summary = mission.summary || formatMissionSummary(next);
    return { ...record, mission: next, settled: true };
  });
  return { records: reconciled, interrupted };
}

/** 按 TTL 与条数上限裁剪；运行中的任务永不裁剪。 */
export function pruneMissionRecords(
  records: readonly MissionRecordSnapshot[],
  now: number = Date.now(),
  ttlMs: number = MISSION_TTL_MS,
  max: number = MAX_PERSISTED_MISSIONS,
): MissionRecordSnapshot[] {
  const alive = records.filter((record) => {
    const { mission } = record;
    const running = !record.settled && !mission.finishedAt;
    if (running) return true;
    const end = mission.finishedAt ? Date.parse(mission.finishedAt) : now;
    if (Number.isNaN(end)) return true;
    return now - end <= ttlMs;
  });
  return alive
    .slice()
    .sort((a, b) => b.mission.createdAt.localeCompare(a.mission.createdAt))
    .slice(0, max);
}

/** 原子写：先写 .tmp 再 rename，避免中途崩溃留下半截 JSON。 */
export function writeMissionStore(records: readonly MissionRecordSnapshot[], agentDir?: string): void {
  const file = missionsFilePath(agentDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, serializeMissionStore(records), "utf8");
  renameSync(tmp, file);
}

export function readMissionStore(agentDir?: string): MissionRecordSnapshot[] {
  const file = missionsFilePath(agentDir);
  if (!existsSync(file)) return [];
  try {
    return parseMissionStore(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}
