/**
 * I/O side of subagent result aggregation: find every subagent session under a
 * given parent session and read its run info. Kept separate from the pure
 * aggregation logic so both halves are independently testable.
 *
 * Dependencies are injected to avoid importing the RPC manager (which owns the
 * live controller) into a module that unit tests load directly.
 */

import type { SessionInfo } from "./types.ts";
import type { SubagentRunInfo } from "./subagents.ts";

export interface CollectionDeps {
  listSessions(): Promise<readonly SessionInfo[]>;
  readEntries(sessionPath: string): readonly import("./types.ts").SessionEntry[];
  readRun(sessionId: string, sessionPath: string): SubagentRunInfo | null;
  /** Live status override from the in-memory controller, when available. */
  getLive?(sessionId: string): Promise<SubagentRunInfo | null>;
}

/** True when a session is a subagent whose direct parent is `parentId`. */
export function isChildSubagent(session: SessionInfo, parentId: string): boolean {
  const relation = session.relation;
  return relation?.kind === "subagent" && relation.parentSessionId === parentId;
}

/**
 * Collect all subagent runs directly dispatched by `parentId`.
 *
 * Persistent data is authoritative for finished runs; the live controller may
 * upgrade a persisted queued/running status to its real current value, so we
 * overlay it when present. Runs with no readable metadata are skipped rather
 * than fabricated.
 */
export async function collectSubagentRuns(
  parentId: string,
  deps: CollectionDeps,
): Promise<SubagentRunInfo[]> {
  const sessions = await deps.listSessions();
  const children = sessions.filter((session) => isChildSubagent(session, parentId));
  const runs: SubagentRunInfo[] = [];

  for (const child of children) {
    const persisted = deps.readRun(child.id, child.path);
    if (!persisted) continue;
    let run = persisted;
    if (deps.getLive) {
      const live = await deps.getLive(child.id);
      if (live) run = preferLiveRun(persisted, live);
    }
    runs.push(run);
  }

  return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sessionId.localeCompare(b.sessionId));
}

/** A live run wins only for active status; a finished live result is also authoritative. */
export function preferLiveRun(persisted: SubagentRunInfo, live: SubagentRunInfo): SubagentRunInfo {
  const liveActive = live.status === "running" || live.status === "queued" || live.status === "starting";
  if (liveActive) return { ...persisted, status: live.status };
  if (live.completedAt && (live.result !== undefined || live.error !== undefined || live.status !== "running")) {
    return live;
  }
  return persisted;
}
