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

import {
  acquireLock,
  cooldownRemainingMs,
  consumeQuota,
  needsManualVerify,
  nextIntervalMs,
  refundQuota,
  releaseLock,
  sinceLastRequestMs,
  type QuotaResult,
} from "./risk.js";

export interface GuardResult {
  ok: boolean;
  message?: string;
  release?: () => void;
}

/** 请求前统一检查。调用方**必须**在 finally 里调用 release()。 */
export async function guardRequest(): Promise<GuardResult> {
  // 1. 验证态（最高优先，持续拦截直到人工处理）
  if (needsManualVerify()) {
    return {
      ok: false,
      message:
        "DeepSeek 要求人机验证（40303 CHALLENGE_REQUIRED）。\n" +
        "请运行 node login.mjs 打开浏览器，手动完成空间验证（点图）。\n" +
        "完成后依次运行 node extract.mjs 和 node verify-done.mjs 即可恢复（不是封号）。",
    };
  }

  // 2. 冷却
  const cool = cooldownRemainingMs();
  if (cool > 0) {
    return {
      ok: false,
      message: `DeepSeek 冷却中，还需约 ${Math.ceil(cool / 60000)} 分钟（主动限流，避免封控）。`,
    };
  }

  // 3. 并发锁（提前：避免并发请求白耗配额）
  if (!acquireLock()) {
    return { ok: false, message: "DeepSeek 正在处理上一个请求（并发会加速触发风控）" };
  }

  // 4. 节流等待（提前：等待期间取消不消耗配额）
  try {
    const wait = Math.max(0, nextIntervalMs() - sinceLastRequestMs());
    if (Number.isFinite(wait) && wait > 0) {
      await new Promise((r) => setTimeout(r, wait));
    }

    // 5. 配额（最后扣：真正要发请求时）
    const quota: QuotaResult = consumeQuota();
    if (!quota.ok) {
      const msg =
        quota.reason === "short-window"
          ? `DeepSeek 短窗口限流：5 分钟内已发 ${quota.shortUsed}/${quota.shortMax} 次。\n` +
            `约 ${Math.ceil(quota.resetInMs / 1000)} 秒后可再发。\n` +
            `（实测间隔 6-10s 时累计 6-8 次即触发数美人机验证，故设此窗口上限）`
          : `DeepSeek 本小时请求额度已用完（${quota.used}/${quota.max}）。\n` +
            `约 ${Math.ceil(quota.resetInMs / 60000)} 分钟后重置。`;
      return { ok: false, message: msg };
    }

    return { ok: true, release: releaseLock };
  } catch (e) {
    // 等待期间异常：释放锁
    releaseLock();
    throw e;
  }
}
