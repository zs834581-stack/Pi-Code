/**
 * 看板轮询用的会话目录快照。
 *
 * 指挥台看板（mission-control）和群聊（group-chat）每 3–4 秒轮询一次，
 * 两者都调用 listAllSessions()：只要 Agent 活动使目录缓存失效，每次轮询都会
 * 重扫整个会话目录。会话越积越多时这会明显变慢。
 *
 * 这里给两个只读轮询视图共用一个短 TTL 快照：
 *   - TTL 窗口内多次调用直接复用同一份结果（跨视图也复用），
 *     把每秒多次的全量扫描降到至多一次/窗口；
 *   - 底层用 allowStale，缓存失效时请求不阻塞在重建路径上；
 *   - 并发调用共享同一个 in-flight promise，不会叠加扫描。
 *
 * 快照只用于展示，任务状态仍由各视图的 live status 提供，所以最多滞后一个
 * TTL 窗口，不影响运行态判断。
 */

import { listAllSessions } from "./session-reader.ts";
import type { SessionInfo } from "./types.ts";

export const POLL_SNAPSHOT_TTL_MS = 2_000;

export function createPollingSessionLister(
  load: () => Promise<readonly SessionInfo[]>,
  options: { now?: () => number; ttlMs?: number } = {},
): () => Promise<readonly SessionInfo[]> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? POLL_SNAPSHOT_TTL_MS;
  let snapshot: { data: readonly SessionInfo[]; at: number } | undefined;
  let inFlight: Promise<readonly SessionInfo[]> | undefined;

  return () => {
    const time = now();
    if (snapshot && time - snapshot.at < ttlMs) return Promise.resolve(snapshot.data);
    if (inFlight) return inFlight;
    inFlight = load()
      .then((data) => {
        snapshot = { data, at: now() };
        return data;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}

let productionLister: (() => Promise<readonly SessionInfo[]>) | undefined;

/** 所有只读轮询视图共享的一个短 TTL 快照 lister。 */
export function listSessionsForPolling(): Promise<readonly SessionInfo[]> {
  productionLister ??= createPollingSessionLister(() => listAllSessions({ allowStale: true }));
  return productionLister();
}
