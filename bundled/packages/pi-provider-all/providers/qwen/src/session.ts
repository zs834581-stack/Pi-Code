/**
 * session.ts — Pi 会话 ↔ 千问网页会话 的同步策略
 *
 * 背景：Pi 的 TranscriptContext 不提供会话 ID，无法直接感知"新建会话"。
 * 我们用一个可靠代理信号：
 *   Pi 新建会话时，消息历史会从 0/很短开始；续聊时历史单调增长。
 *   因此用「本次 history 长度 vs 上次 history 长度」判断：
 *     - 若本次长度 < 上次长度（或上次为空而本次有） → 判定为"新会话"→ 千问也新建
 *     - 否则 → 续聊，留在当前千问会话
 *
 * 状态落盘（%LOCALAPPDATA%\pi-provider-qwen\session-map.json），
 * 使 Pi 重启后仍能延续判断。
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

export interface QwenSessionMap {
  /** Pi 上次的消息条数 */
  lastPiMessageCount: number;
  /** Pi 上次最后一条 user 文本（用于二次确认是否同一会话） */
  lastUserText?: string;
  /** 千问侧的会话 id（URL 里的 /chat/<id>） */
  qwenSessionId?: string;
  updatedAt: string;
}

function stateDir(): string {
  const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-qwen");
}

export function sessionMapPath(): string {
  return path.join(stateDir(), "session-map.json");
}

export function loadSessionMap(): QwenSessionMap {
  try {
    const raw = fs.readFileSync(sessionMapPath(), "utf8");
    const p = JSON.parse(raw) as Partial<QwenSessionMap>;
    return {
      lastPiMessageCount: typeof p.lastPiMessageCount === "number" ? p.lastPiMessageCount : -1,
      lastUserText: typeof p.lastUserText === "string" ? p.lastUserText : undefined,
      qwenSessionId: typeof p.qwenSessionId === "string" ? p.qwenSessionId : undefined,
      updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : "",
    };
  } catch {
    return { lastPiMessageCount: -1, updatedAt: "" };
  }
}

export function saveSessionMap(m: QwenSessionMap): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(sessionMapPath(), JSON.stringify(m, null, 2), "utf8");
  } catch {
    /* 写不进不影响主流程 */
  }
}

/**
 * 判断本次调用是否应开启千问新会话。
 *
 * 规则：
 *   1. 首次调用（无历史记录）→ 新会话
 *   2. 本次 Pi 消息数 <= 上次 → 说明 Pi 重置/新建了会话 → 新会话
 *   3. 其余 → 续聊
 *
 * 注意：Pi 每次请求会带上**完整**历史，所以续聊时长度会单调增长。
 */
export function shouldStartNewSession(
  piMessageCount: number,
  userText: string
): { isNew: boolean; reason: string } {
  const prev = loadSessionMap();
  if (prev.lastPiMessageCount < 0) {
    return { isNew: true, reason: "首次调用，建立千问会话" };
  }
  if (piMessageCount <= prev.lastPiMessageCount) {
    return {
      isNew: true,
      reason:
        "Pi 历史从 " + prev.lastPiMessageCount + " 条变为 " + piMessageCount +
        " 条，判定为新会话",
    };
  }
  return {
    isNew: false,
    reason:
      "Pi 历史从 " + prev.lastPiMessageCount + " 条增长到 " + piMessageCount + " 条，续聊",
  };
}
/** 记录本次 Pi 侧的会话状态 */
export function recordPiTurn(piMessageCount: number, userText: string, qwenSessionId?: string): void {
  saveSessionMap({
    lastPiMessageCount: piMessageCount,
    lastUserText: userText,
    qwenSessionId: qwenSessionId || loadSessionMap().qwenSessionId,
    updatedAt: new Date().toISOString(),
  });
}

/** 清空映射（强制下次新建） */
export function resetSessionMap(): void {
  try {
    fs.unlinkSync(sessionMapPath());
  } catch {
    /* ignore */
  }
}
