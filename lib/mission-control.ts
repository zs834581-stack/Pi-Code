/**
 * Server-side composition for the Mission Control指挥台: every root session,
 * its dispatched subagents, each run's current status/result, and a per-family
 * aggregated report — in one call, so the UI never needs N+1 requests.
 *
 * Reuses the same primitives the existing subagent system uses:
 *   - listAllSessions / getSessionEntries for persisted sessions;
 *   - readSubagentRun for lifecycle + result entries;
 *   - a live-status provider for runs active in this process;
 *   - aggregateRuns for the fan-in summary.
 */

import { statSync } from "node:fs";
import { readSessionRelationEntries } from "./session-reader.ts";
import { listExternalRuns } from "./external-agent-runner.ts";
import { listSessionsForPolling } from "./session-list-polling.ts";
import { listSessionFamilies, type SessionFamily } from "./session-family.ts";
import { readSubagentRun, settleOrphanedSubagentStatus, type SubagentRunInfo } from "./subagents.ts";
import { aggregateRuns, type AggregatedReport } from "./subagent-aggregation.ts";
import type { SessionEntry, SessionInfo, SubagentSessionStatus } from "./types.ts";

export interface MissionSubagent extends SubagentRunInfo {
  /** Display status with orphaned running/queued settled, as the UI shows elsewhere. */
  displayStatus: SubagentSessionStatus;
  /** External CLI Agent run: no pi session file, so it cannot be opened or chatted with. */
  external?: boolean;
}

/** 外部 Agent 运行记录里，看板关心的最小字段（避免把 runner 的 I/O 类型带进纯逻辑）。 */
export interface MissionExternalRun {
  id: string;
  agent: string;
  displayName?: string;
  profile: string;
  task: string;
  status: string;
  createdAt: string;
  finishedAt?: string;
  output?: string;
  error?: string;
}

export interface MissionFamily {
  rootId: string;
  rootName: string;
  cwd: string;
  modified: string;
  subagents: MissionSubagent[];
  summary: AggregatedReport;
}

export interface MissionControlData {
  families: MissionFamily[];
  generatedAt: string;
  totals: {
    families: number;
    subagents: number;
    running: number;
    completed: number;
    failed: number;
  };
}

export interface MissionControlDeps {
  listSessions(): Promise<readonly SessionInfo[]>;
  readEntries(path: string): readonly import("./types.ts").SessionEntry[];
  /** Optional live status by session id (in-process controller). */
  getLiveStatus?(sessionId: string): SubagentSessionStatus | undefined;
  /** Overridable for tests; production uses the persisted-run reader. */
  readRun?: (entries: readonly import("./types.ts").SessionEntry[], sessionId: string, sessionPath: string) => SubagentRunInfo | null;
  /** External CLI runs dispatched under a root session (mirrors group-chat). */
  listExternalRuns?(rootId: string): readonly MissionExternalRun[];
}

function toMissionSubagent(
  run: SubagentRunInfo,
  liveStatus: SubagentSessionStatus | undefined,
): MissionSubagent {
  const status = liveStatus ?? settleOrphanedSubagentStatus(run.status);
  return { ...run, status, displayStatus: status };
}

/** 外部 CLI 运行映射成看板一行：状态原样映射（本就与 SubagentSessionStatus 同名），无会话文件。 */
function toMissionExternal(run: MissionExternalRun): MissionSubagent {
  const status = run.status as SubagentSessionStatus;
  return {
    sessionId: run.id,
    sessionPath: "",
    parentSessionId: "",
    parentToolCallId: `external:${run.id}`,
    profile: run.profile,
    description: run.displayName || run.agent,
    task: run.task,
    runInBackground: true,
    status,
    displayStatus: status,
    createdAt: run.createdAt,
    ...(run.finishedAt ? { completedAt: run.finishedAt } : {}),
    ...(run.output ? { result: run.output } : {}),
    ...(run.error ? { error: run.error } : {}),
    external: true,
  };
}

/** Build the full picture from sessions. Pure apart from injected deps. */
export async function buildMissionControlData(
  deps: MissionControlDeps,
  families?: readonly SessionFamily[],
): Promise<MissionControlData> {
  const resolvedFamilies = families ?? listSessionFamilies(await deps.listSessions());
  const readRun = deps.readRun ?? readSubagentRun;
  const missions: MissionFamily[] = [];
  const totals = { families: 0, subagents: 0, running: 0, completed: 0, failed: 0 };

  for (const family of resolvedFamilies) {
    const subagents: MissionSubagent[] = [];
    for (const child of family.subagents) {
      if (child.relation?.kind !== "subagent") continue;
      const run = readRun(deps.readEntries(child.path), child.id, child.path);
      if (!run) continue;
      const live = deps.getLiveStatus?.(child.id);
      subagents.push(toMissionSubagent(run, live));
    }
    // 外部 CLI Agent 不是会话文件，按 parentSessionId 从运行记录并入同一任务族。
    // 与编排面板口径一致：看板也计入 ext: 成员的结果与状态。
    for (const run of deps.listExternalRuns?.(family.root.id) ?? []) {
      subagents.push(toMissionExternal(run));
    }
    // Families with no dispatched subagents are not指挥台 work.
    if (subagents.length === 0) continue;

    const summary = aggregateRuns(subagents);
    missions.push({
      rootId: family.root.id,
      rootName: family.root.name || family.root.firstMessage || family.root.id,
      cwd: family.root.cwd,
      modified: family.latestModified,
      subagents: subagents.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sessionId.localeCompare(b.sessionId)),
      summary,
    });

    totals.subagents += subagents.length;
    totals.running += summary.counts.running + summary.counts.queued + summary.counts.starting;
    totals.completed += summary.counts.completed;
    totals.failed += summary.counts.failed;
  }

  missions.sort((a, b) => b.modified.localeCompare(a.modified));
  totals.families = missions.length;

  return { families: missions, generatedAt: new Date().toISOString(), totals };
}

/**
 * 看板 4 秒轮询一次；每个子会话只要开头一条子 Agent 元数据 + 结尾一条结果。
 * 原来的 getSessionEntries() 会走 SessionManager.open() 反序列化整份 JSONL
 * （用户目录里最大 17.7MB / 14MB 的会话尤其明显），首次打开指挥台因此卡顿。
 * 这里改用定长头尾读取，并按 size+mtime  fingerprint 缓存，文件未变时后续轮询
 * 连磁盘都不再读。缓存条目只保留看板需要的少量条目，且有数量上限。
 */
const MISSION_ENTRY_CACHE_LIMIT = 256;
const missionEntryCache = new Map<string, { fingerprint: string; entries: readonly SessionEntry[] }>();

function readMissionEntries(path: string): readonly SessionEntry[] {
  let fingerprint = "";
  try {
    const stats = statSync(path);
    fingerprint = `${stats.size}:${stats.mtimeMs}`;
  } catch {
    missionEntryCache.delete(path);
    return [];
  }
  const cached = missionEntryCache.get(path);
  if (cached?.fingerprint === fingerprint) return cached.entries;
  try {
    const entries = readSessionRelationEntries(path);
    missionEntryCache.set(path, { fingerprint, entries });
    if (missionEntryCache.size > MISSION_ENTRY_CACHE_LIMIT) {
      const oldest = missionEntryCache.keys().next().value;
      if (oldest !== undefined) missionEntryCache.delete(oldest);
    }
    return entries;
  } catch {
    missionEntryCache.delete(path);
    return [];
  }
}

/** Production deps: disk sessions + this process's live subagent status. */
export function productionMissionControlDeps(
  getLiveStatus?: (sessionId: string) => SubagentSessionStatus | undefined,
): MissionControlDeps {
  return {
    listSessions: () => listSessionsForPolling(),
    readEntries: readMissionEntries,
    ...(getLiveStatus ? { getLiveStatus } : {}),
    listExternalRuns: (rootId) => listExternalRuns(rootId),
  };
}
