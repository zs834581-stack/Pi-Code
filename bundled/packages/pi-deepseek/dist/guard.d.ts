/**
 * guard.ts — 统一的请求前防护（所有入口共用）
 *
 * 避免 /deepseek.chat 命令绕过 stream.ts 里的防护。
 * 任何调用 DeepSeek API 的路径都必须先过 guard。
 *
 * 顺序很关键（第三轮审计修正）：
 *   验证态 → 冷却 → **并发锁** → **节流等待** → **配额**
 *
 *   - 并发锁提前：避免第二个并发请求白耗配额（缺口 13）
 *   - 节流等待提前：避免等待期间取消/超时白耗配额（缺口 14）
 *   - 配额最后扣：真正要发请求时才消耗
 */
export interface GuardResult {
    ok: boolean;
    message?: string;
    release?: () => void;
}
/** 请求前统一检查。调用方**必须**在 finally 里调用 release()。 */
export declare function guardRequest(signal?: AbortSignal): Promise<GuardResult>;
