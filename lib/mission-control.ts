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

import { getSessionEntries } from "./session-reader.ts";
import { listExternalRuns } from "./external-agent-runner.ts";
import { listSessionsForPolling } from "./session-list-polling.ts";
import { listSessionFamilies, type SessionFamily } from "./session-family.ts";
import { readSubagentRun, settleOrphanedSubagentStatus, type SubagentRunInfo } from "./subagents.ts";
import { aggregateRuns, type AggregatedReport } from "./subagent-aggregation.ts";
import type { SessionInfo } from "./types.ts";
import type { SubagentSessionStatus } from "./types.ts";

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

/** Production deps: disk sessions + this process's live subagent status. */
export function productionMissionControlDeps(
  getLiveStatus?: (sessionId: string) => SubagentSessionStatus | undefined,
): MissionControlDeps {
  return {
    listSessions: () => listSessionsForPolling(),
    readEntries: (path) => getSessionEntries(path),
    ...(getLiveStatus ? { getLiveStatus } : {}),
    listExternalRuns: (rootId) => listExternalRuns(rootId),
  };
}
