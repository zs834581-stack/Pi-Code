/**
 * browser.ts — Playwright 驱动真实 Chrome profile，通过 UI 发送并从 DOM 读取回复
 *
 * 为什么必须走 UI 而非直接 POST：
 *   千问聊天端点 chat2.qianwen.com/api/v2/chat 需要 bx-ua 签名，由阿里 baxia SDK
 *   在页面内部生成（含 DOM 指纹 + 行为数据）。实测手动调用 baxiaCommon.getUA()
 *   后仍返回 403 EX015 签名错误。
 *   ⇒ 只能让页面自己发请求，我们从 DOM 读取渲染后的回复文本。
 *
 * 风控防护（见 risk.ts）：
 *   - 请求间隔节流（含抖动 + 冷却后渐进恢复）
 *   - 拟人化输入：随机打字速度 + 随机停顿 + 鼠标移动
 *   - 错误分诊：EX015/额度/验证/网络 分别处置
 *   - 并发锁：同一时刻只允许一个 ask
 */
export interface QwenReply {
    text: string;
    sessionId?: string;
    conversationUrl?: string;
}
export interface QwenBrowser {
    ready: () => Promise<void>;
    /** 在页面上开启一个新对话（回到新建会话态） */
    newSession: () => Promise<void>;
    ask: (text: string, opts?: {
        timeoutMs?: number;
        onDelta?: (d: string) => void;
        newSession?: boolean;
    }) => Promise<QwenReply>;
    url: () => string;
    close: () => Promise<void>;
}
export declare function launchQwenBrowser(): Promise<QwenBrowser>;
export declare function ensureQwenBrowser(): Promise<QwenBrowser>;
export declare function closeQwenBrowser(): Promise<void>;
