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
export declare function sessionMapPath(): string;
export declare function loadSessionMap(): SessionMap;
export declare function saveSessionMap(m: SessionMap): void;
/** 单会话最大轮数（超过则新建，避免异常检测/上下文过长） */
export declare const SESSION_TURN_LIMIT = 20;
/**
 * 判断本次调用是否应开启 DeepSeek 新会话。
 *
 * 规则：
 *   1. 无落盘会话 → 新建
 *   2. 本次 Pi 消息数 <= 上次 → Pi 重置/新建了会话 → 新建
 *   3. 会话轮数达到上限 → 新建
 *   4. 其余 → 续聊
 */
export declare function shouldStartNewSession(piMessageCount: number, userText: string, modelId?: string): {
    isNew: boolean;
    reason: string;
};
/** 记录一轮成功对话 */
export declare function recordTurn(params: {
    piMessageCount: number;
    userText: string;
    dsSessionId: string;
    assistantMessageId?: number | null;
    isNewSession: boolean;
    modelId?: string;
}): void;
/** 清空（强制下次新建） */
export declare function resetSessionMap(): void;
