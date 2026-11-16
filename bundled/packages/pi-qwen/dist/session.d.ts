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
export interface QwenSessionMap {
    /** Pi 上次的消息条数 */
    lastPiMessageCount: number;
    /** Pi 上次最后一条 user 文本（用于二次确认是否同一会话） */
    lastUserText?: string;
    /** 千问侧的会话 id（URL 里的 /chat/<id>） */
    qwenSessionId?: string;
    updatedAt: string;
}
export declare function sessionMapPath(): string;
export declare function loadSessionMap(): QwenSessionMap;
export declare function saveSessionMap(m: QwenSessionMap): void;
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
export declare function shouldStartNewSession(piMessageCount: number, userText: string): {
    isNew: boolean;
    reason: string;
};
/** 记录本次 Pi 侧的会话状态 */
export declare function recordPiTurn(piMessageCount: number, userText: string, qwenSessionId?: string): void;
/** 清空映射（强制下次新建） */
export declare function resetSessionMap(): void;
