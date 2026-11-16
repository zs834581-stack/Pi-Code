/**
 * session.ts — Pi 会话 ↔ DeepSeek 网页会话 的同步策略
 *
 * 背景：Pi 的 TranscriptContext 不提供会话 ID，无法直接感知"新建会话"。
 * 用可靠代理信号：
 *   Pi 新建会话时，消息历史从 0/很短开始；续聊时历史单调增长。
 *
 * 状态全部落盘（%LOCALAPPDATA%\pi-provider-deepseek\session-map.json），
 * 使 Pi 重启后仍能延续判断与会话 id。
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

export interface SessionMap {
  /** Pi 上次的消息条数 */
  lastPiMessageCount: number;
  /** Pi 上次最后一条 user 文本（二次确认） */
  lastUserText?: string;
  /** DeepSeek 侧 chat_session_id */
  dsSessionId?: string;
  /** 上一轮 AI 回复的 message_id（用作下一轮的 parent_message_id） */
  lastAssistantMessageId?: number | null;
  /** 当前 DS 会话已进行轮数 */
  turns: number;
  /** 该会话对应的模型 id（切换模型时强制新会话） */
  modelId?: string;
  updatedAt: string;
}

function stateDir(): string {
  const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-deepseek");
}

export function sessionMapPath(): string {
  return path.join(stateDir(), "session-map.json");
}

const EMPTY: SessionMap = { lastPiMessageCount: -1, turns: 0, updatedAt: "" };

export function loadSessionMap(): SessionMap {
  try {
    const p = JSON.parse(fs.readFileSync(sessionMapPath(), "utf8")) as Partial<SessionMap>;
    return {
      lastPiMessageCount:
        typeof p.lastPiMessageCount === "number" ? p.lastPiMessageCount : -1,
      lastUserText: typeof p.lastUserText === "string" ? p.lastUserText : undefined,
      dsSessionId: typeof p.dsSessionId === "string" ? p.dsSessionId : undefined,
      lastAssistantMessageId:
        typeof p.lastAssistantMessageId === "number" ? p.lastAssistantMessageId : null,
      turns: typeof p.turns === "number" ? p.turns : 0,
      modelId: typeof p.modelId === "string" ? p.modelId : undefined,
      updatedAt: p.updatedAt ?? "",
    };
  } catch {
    return { ...EMPTY };
  }
}

export function saveSessionMap(m: SessionMap): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(sessionMapPath(), JSON.stringify(m, null, 2), "utf8");
  } catch {
    /* ignore */
  }
}

/** 单会话最大轮数（超过则新建，避免异常检测/上下文过长） */
export const SESSION_TURN_LIMIT = 20;

/**
 * 判断本次调用是否应开启 DeepSeek 新会话。
 *
 * 规则：
 *   1. 无落盘会话 → 新建
 *   2. 本次 Pi 消息数 <= 上次 → Pi 重置/新建了会话 → 新建
 *   3. 会话轮数达到上限 → 新建
 *   4. 其余 → 续聊
 */
export function shouldStartNewSession(
  piMessageCount: number,
  userText: string,
  modelId?: string
): { isNew: boolean; reason: string } {
  const prev = loadSessionMap();

  if (modelId && prev.modelId && modelId !== prev.modelId) {
    return { isNew: true, reason: "模型已切换（" + prev.modelId + "→" + modelId + "），新建会话" };
  }
  if (!prev.dsSessionId) {
    return { isNew: true, reason: "无落盘会话，新建" };
  }
  if (piMessageCount <= prev.lastPiMessageCount) {
    return {
      isNew: true,
      reason: `Pi 历史从 ${prev.lastPiMessageCount} 条变为 ${piMessageCount} 条，判定为新会话`,
    };
  }
  if (prev.turns >= SESSION_TURN_LIMIT) {
    return { isNew: true, reason: `会话已达 ${prev.turns} 轮上限，新建` };
  }
  return {
    isNew: false,
    reason: `Pi 历史从 ${prev.lastPiMessageCount} 增长到 ${piMessageCount}，续聊同一 DeepSeek 会话`,
  };
}

/** 记录一轮成功对话 */
export function recordTurn(params: {
  piMessageCount: number;
  userText: string;
  dsSessionId: string;
  assistantMessageId?: number | null;
  isNewSession: boolean;
  modelId?: string;
}): void {
  const prev = loadSessionMap();
  saveSessionMap({
    lastPiMessageCount: params.piMessageCount,
    lastUserText: params.userText,
    dsSessionId: params.dsSessionId,
    lastAssistantMessageId: params.assistantMessageId ?? null,
    turns: params.isNewSession ? 1 : prev.turns + 1,
    modelId: params.modelId ?? prev.modelId,
    updatedAt: new Date().toISOString(),
  });
}

/** 清空（强制下次新建） */
export function resetSessionMap(): void {
  try {
    fs.unlinkSync(sessionMapPath());
  } catch {
    /* ignore */
  }
}
