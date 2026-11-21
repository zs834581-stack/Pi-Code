/**
 * 群聊 @提及 解析纯逻辑（无 I/O）。
 *
 * 群里可以 `@某成员 指令` 直接给某个 Agent 派活或追加指令：
 *   - @群主 / 无@ → 发给主会话（默认）；
 *   - @某成员 → 目标为该子 Agent（运行中追加指令、否则续聊）。
 * 只解析消息开头的 @，按名字最长优先匹配，避免短名抢先。
 */

import type { ChatSpeaker } from "./group-chat.ts";

export interface MentionParse {
  /** 目标发言人 id；null 表示群主 / 主会话。 */
  targetId: string | null;
  /** 去掉 @提及后的正文，用于发送给 Agent。 */
  cleanMessage: string;
  /** 命中的名字（用于 UI 回显）。 */
  mentionedName: string | null;
}

/** 只解析消息开头的 @name，返回目标与去掉提名的正文。 */
export function parseMention(text: string, members: readonly ChatSpeaker[]): MentionParse {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw.startsWith("@")) {
    return { targetId: null, cleanMessage: raw, mentionedName: null };
  }

  // 候选：排除"我"（自己），按名字长度降序保证最长匹配优先。
  const candidates = members
    .filter((member) => member.id !== "me" && member.name && member.name.trim())
    .slice()
    .sort((a, b) => b.name.length - a.name.length);

  for (const member of candidates) {
    const name = member.name.trim();
    if (!raw.slice(1).startsWith(name)) continue;
    const rest = raw.slice(1 + name.length).replace(/^[\s:：,，]+/, "").trim();
    return { targetId: member.id, cleanMessage: rest, mentionedName: name };
  }

  // @了但没匹配到成员：当成普通消息交给群主，保留原文（不吞掉用户的字）。
  return { targetId: null, cleanMessage: raw, mentionedName: null };
}
