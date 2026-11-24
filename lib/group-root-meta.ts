/**
 * 群聊根会话标记。
 *
 * 群聊是会话 family 的视图：有子 Agent 时天然会被列表收录；但刚在群聊里
 * 新建、还没派发任何成员的群只有一个根会话。没有标记时它会被 `listGroupChats`
 * 过滤掉，用户看到"只有任务、没有群聊"。
 *
 * 创建群时写一条 custom entry，群列表据此把这种单根 family 也当作群；
 * 标记不影响会话内容，也不会唤醒模型。
 */

import type { SessionEntry, SessionInfo } from "./types.ts";

export const GROUP_ROOT_META_TYPE = "pi-web:group-root";

export function isGroupRootEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && (entry as { customType?: string }).customType === GROUP_ROOT_META_TYPE;
}

/** 从会话 entries 判断它是否由群聊创建。 */
export function hasGroupRootMeta(entries: readonly SessionEntry[]): boolean {
  return entries.some(isGroupRootEntry);
}

/** 会话列表行是否已标记为群聊根会话。 */
export function isGroupRootSession(session: Pick<SessionInfo, "groupRoot">): boolean {
  return session.groupRoot === true;
}
