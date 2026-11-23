/**
 * 群级记忆：每个群一份 MEMORY.md，记录完成过的目标与结论。
 *
 * 与"会话历史"不同：新派发的子 Agent 看不到 root 会话的上下文，
 * 派发时把这小段摘要注入任务，成员就知道这个群之前做过什么。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { OrchestrationMission } from "./orchestrator.ts";

/** 注入任务时的上限，避免把任务提示撑大。 */
export const MEMORY_INJECT_CHARS = 2000;
/** 磁盘上保留的上限，超出时只留最近的部分。 */
const MEMORY_KEEP_CHARS = 8000;

function safeGroupId(groupId: string): string {
  return groupId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
}

export function groupMemoryPath(groupId: string, agentDir?: string): string {
  const base = process.env.PI_WEB_GROUPS_DIR
    ?? (agentDir ? join(agentDir, "groups") : join(getAgentDir(), "groups"));
  return join(base, safeGroupId(groupId), "MEMORY.md");
}

/** 只保留最近的片段：记忆按时间追加，越靠后越相关。 */
export function trimMemory(text: string, keep = MEMORY_KEEP_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= keep) return trimmed;
  return `…\n${trimmed.slice(trimmed.length - keep)}`;
}

export function readGroupMemory(groupId: string, agentDir?: string): string {
  if (!groupId) return "";
  const path = groupMemoryPath(groupId, agentDir);
  if (!existsSync(path)) return "";
  try {
    return trimMemory(readFileSync(path, "utf8")).slice(-MEMORY_INJECT_CHARS);
  } catch {
    return "";
  }
}

export function appendGroupMemory(groupId: string, entry: string, agentDir?: string): void {
  if (!groupId || !entry.trim()) return;
  const path = groupMemoryPath(groupId, agentDir);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `\n${entry.trim()}\n`, "utf8");
}

/** 把一次 mission 的结果压成一条记忆。 */
export function formatMissionMemory(mission: OrchestrationMission): string {
  const date = (mission.finishedAt ?? mission.createdAt).slice(0, 10);
  const summary = mission.summary.replace(/\s+/g, " ").slice(0, 400);
  const files = mission.commit?.sha ? `（提交 ${mission.commit.sha.slice(0, 8)}）` : "";
  return [
    `## ${date} · ${mission.status}${files}`,
    `- 目标：${mission.goal.replace(/\s+/g, " ").slice(0, 200)}`,
    `- 结果：${summary || "(无摘要)"}`,
  ].join("\n");
}
