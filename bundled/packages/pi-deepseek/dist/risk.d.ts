/**
 * risk.ts — 请求节流 + 错误分诊 + 冷却（避免触发封控）
 *
 * 依据：DeepSeek 网页版有请求频率风控（实测高频会触发限制）。
 * 本模块只做本地防护，不涉及服务端规则猜测。
 */
export declare function riskStatePath(): string;
export interface RiskState {
    cooldownUntil: number;
    hits: number;
    lastKind?: string;
    lastDetail?: string;
    lastReqAt?: number;
    recoveryUsed?: number;
    updatedAt: string;
}
export declare function loadRiskState(): RiskState;
export declare function saveRiskState(s: RiskState): void;
export type ErrorKind = "token" | "pow" | "rate" | "network" | "empty" | "unknown";
export interface Verdict {
    kind: ErrorKind;
    cooldownMinutes: number;
    advice: string;
}
/** 错误分诊（依据实测错误码）
 * @param raw 错误文本（兼底）
 * @param code 结构化错误码（优先，来自 DeepSeekApiError.code）
 */
export declare function classifyError(raw: string, code?: number): Verdict;
export declare function cooldownRemainingMs(now?: number): number;
export declare function recordFailure(detail: string, code?: number): {
    state: RiskState;
    verdict: Verdict;
};
export declare function markSuccess(): void;
export declare function recoveryMultiplier(): number;
export declare function sinceLastRequestMs(now?: number): number;
export declare function nextIntervalMs(): number;
export declare function markRequest(): void;
/** 是否处于"需要手动过人机验证"状态 */
export declare function needsManualVerify(): boolean;
/**
 * 双层配额（方案 A）：
 *   1) 每小时 60 次 —— 对应日常使用量
 *   2) 每 5 分钟 5 次 —— 直接对齐实测阈值（实测 6-8 次/几十秒即触发 40303），留余量
 *
 * 只看小时配额不够：DeepSeek 风控更像短窗口计数，
 * 快速连问会在 1-2 分钟内撞阈值，与小时总量无关。
 */
export declare const MAX_REQUESTS_PER_HOUR = 60;
export declare const MAX_REQUESTS_PER_5MIN = 5;
export interface QuotaResult {
    ok: boolean;
    /** 拒绝原因 */
    reason?: "hour" | "short-window";
    used: number;
    max: number;
    /** 短窗口用量 */
    shortUsed: number;
    shortMax: number;
    /** 距离可再次请求的毫秒数 */
    resetInMs: number;
}
/** 检查并消耗一次配额 */
export declare function consumeQuota(): QuotaResult;
export declare function quotaStatus(): {
    used: number;
    max: number;
    shortUsed: number;
    shortMax: number;
    resetInMs: number;
};
export declare function isBusy(): boolean;
export declare function acquireLock(): boolean;
export declare function releaseLock(): void;
/** 退还一次配额（用于请求在真正发出前就失败的情况） */
export declare function refundQuota(): void;
/** 人工完成验证后调用：清除验证态与冷却，让请求恢复正常 */
export declare function clearVerification(): void;
