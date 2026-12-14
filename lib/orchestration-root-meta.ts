/**
 * 编排根会话的隐形标记。
 *
 * 每次编排都会创建一个"协调容器"会话：它是子 Agent 的 parent，必须真实落盘，
 * 但它不承载对话，出现在侧边栏里只会让用户困惑（点进去只有一句目标、没有回复）。
 * 所以创建时写一条 custom entry，会话列表据此把它隐藏；群聊与指挥台仍能看到它，
 * 因为它们的 family 需要这个 root。
 */

import type { SessionEntry, SessionInfo } from "./types.ts";

export const ORCHESTRATION_ROOT_META_TYPE = "pi-web:orchestration-root";

export function isOrchestrationRootEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && (entry as { customType?: string }).customType === ORCHESTRATION_ROOT_META_TYPE;
}

/** 从会话 entries 判断它是不是编排容器会话。 */
export function hasOrchestrationRootMeta(entries: readonly SessionEntry[]): boolean {
  return entries.some(isOrchestrationRootEntry);
}

/** 会话列表行是否已被标记为编排容器（侧边栏据此隐藏）。 */
export function isOrchestrationRootSession(session: Pick<SessionInfo, "orchestrationRoot">): boolean {
  return session.orchestrationRoot === true;
}
