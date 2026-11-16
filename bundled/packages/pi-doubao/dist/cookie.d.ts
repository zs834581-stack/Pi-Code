/**
 * cookie.ts — 豆包登录态（passport cookie）持久化
 * 存于 %LOCALAPPDATA%/pi-provider-doubao/credential.json（不进 git）
 * 结构：{ cookies, sessionid, deviceParams, savedAt, note }
 */
export type Cookies = Record<string, string>;
export interface DoubaoCredential {
    cookies: Cookies;
    sessionid: string;
    deviceParams: {
        fp: string;
        device_id: string;
        web_id: string;
        region?: string;
        pc_version?: string;
    };
    botId?: string;
    pcVersion?: string;
    savedAt: string;
    note?: string;
}
export declare function credDir(): string;
export declare function credPath(): string;
export declare function saveCredential(cred: DoubaoCredential): void;
export declare function loadCredential(): DoubaoCredential | null;
export declare function cookieHeader(cred: DoubaoCredential): string;
/** cookie 是否看起来有效（有 sessionid 且未超期 30 天） */
export declare function credUsable(cred: DoubaoCredential | null): boolean;
export interface RiskState {
    /** 冷却截止时间（epoch ms）；在此期间不再发 LLM 请求 */
    cooldownUntil: number;
    /** 累计撞风控次数（用于自适应延长冷却） */
    hits: number;
    /** 最近一次风控详情（诊断用，不含敏感信息） */
    lastDetail?: string;
    /** 最近一次请求时间（epoch ms）—— 落盘以跨进程生效 */
    lastReqAt?: number;
    /** 会话 id（落盘复用，避免重启后反复 need_create） */
    conversationId?: string;
    /** 冷却结束后的恢复期已用次数（用于渐进拉长间隔） */
    recoveryUsed?: number;
    /** 账号级封控标记（710022004），提示用户换账号 */
    accountBlocked?: boolean;
    updatedAt: string;
}
export declare function riskPath(): string;
export declare function loadRiskState(): RiskState;
export declare function saveRiskState(state: RiskState): void;
/** 剩余冷却毫秒（<=0 表示不在冷却期） */
export declare function cooldownRemainingMs(now?: number): number;
/**
 * 记录一次风控命中，并按命中次数自适应延长冷却：
 * 10min → 30min → 60min（上限 2h）。
 */
/** 错误码分诊结果 */
export interface RiskVerdict {
    /** 错误码 */
    code: string;
    /** 分类 */
    kind: "account-blocked" | "rate-limited" | "bad-param" | "unknown";
    /** 冷却时长（分钟），0 = 不冷却 */
    cooldownMinutes: number;
    /** 给用户的建议 */
    advice: string;
}
/**
 * 根据错误码给出处置方案。
 * 实测依据（见 docs/conclusion.md）：
 *   710022004 = shark_admin/semantic_reasoning 行为风控，**账号级不可恢复**
 *   710022002 = 当前服务访问频繁，频率限流，**可恢复**
 *   710020202 = common invalid param，参数错误（代码问题）
 */
export declare function classifyRiskCode(raw: string): RiskVerdict;
export declare function recordRiskHit(detail?: string): RiskState & {
    verdict: RiskVerdict;
};
/** 风控解除（成功拿到回复后清零，让下次命中从最短冷却重新计） */
export declare function clearRiskState(): void;
/** 记录本进程最近一次请求时间（落盘，跨进程生效） */
export declare function markRequest(detail?: {
    conversationId?: string;
}): void;
/** 上次请求距今的毫秒数（未记录过则返回 Infinity） */
export declare function sinceLastRequestMs(now?: number): number;
/** 落盘的会话 id（跨进程复用，避免重启后反复 need_create —— 缺口 5） */
export declare function cachedConversationId(): string;
/** 成功拿到回复：清冷却计数 + 记会话 id + 计入恢复期用量 */
export declare function markSuccess(conversationId?: string): void;
/**
 * 渐进恢复倍数（缺口 6）：冷却刚结束后，前几次请求间隔翻倍，逐步回落。
 * 恢复期用量 recoveryUsed：0-2 次 → 2.0x，3-5 次 → 1.5x，之后 1.0x。
 */
export declare function recoveryMultiplier(): number;
/** 账号是否已被判定封控（710022004） */
export declare function isAccountBlocked(): boolean;
