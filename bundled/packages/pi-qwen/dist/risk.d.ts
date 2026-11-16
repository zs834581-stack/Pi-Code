/**
 * risk.ts — 千问风控防护：错误分诊 + 落盘冷却 + 请求节流
 *
 * 依据（全部来自实测，见 docs/probe-report.md）：
 *   - EX015 签名错误：bx-ua 与请求上下文不匹配 → 需刷新页面重新初始化
 *   - 游客限额 qianwen_guest_chat_limit_v1：服务端按 req_id 计数
 *   - bx-ua 含时间序列与行为数据 → 机械节奏（固定间隔/恒速打字）易被识别
 */
export declare function riskStatePath(): string;
export interface QwenRiskState {
    /** 冷却截止时间（epoch ms） */
    cooldownUntil: number;
    /** 累计失败次数 */
    hits: number;
    /** 最近一次错误分类 */
    lastKind?: QwenErrorKind;
    /** 最近一次错误详情（已脱敏） */
    lastDetail?: string;
    /** 最近一次请求时间（落盘，跨进程生效） */
    lastReqAt?: number;
    /** 当前会话 id（用于额度/复用管理） */
    sessionId?: string;
    /** 冷却后的渐进恢复已用次数 */
    recoveryUsed?: number;
    updatedAt: string;
}
export declare function loadRiskState(): QwenRiskState;
export declare function saveRiskState(s: QwenRiskState): void;
export type QwenErrorKind = "signature" | "quota" | "verify" | "network" | "empty" | "unknown";
export interface QwenVerdict {
    kind: QwenErrorKind;
    /** 冷却分钟数，0 = 不冷却 */
    cooldownMinutes: number;
    /** 是否建议自动刷新页面后重试一次 */
    retryAfterReload: boolean;
    advice: string;
}
/**
 * 根据错误文本/页面状态给出处置方案。
 * 判断依据全部来自实测信号，不含臆测的"官方规则"。
 */
export declare function classifyQwenError(raw: string): QwenVerdict;
export declare function cooldownRemainingMs(now?: number): number;
export declare function recordFailure(detail: string): {
    state: QwenRiskState;
    verdict: QwenVerdict;
};
export declare function markSuccess(sessionId?: string): void;
/** 缺口 5 补充：冷却结束后的渐进恢复倍数（2x → 1.5x → 1x） */
export declare function recoveryMultiplier(): number;
export declare function sinceLastRequestMs(now?: number): number;
/** 本次应等待的毫秒数（含抖动 + 渐进恢复） */
export declare function nextIntervalMs(): number;
export declare function markRequest(sessionId?: string): void;
export declare function cachedSessionId(): string;
export declare function isBusy(): boolean;
export declare function acquireLock(): boolean;
export declare function releaseLock(): void;
/** 清除风控冷却与验证态（人工处理后运行） */
export declare function clearRiskState(): void;
