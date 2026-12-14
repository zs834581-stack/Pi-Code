/**
 * risk.ts — 请求节流 + 错误分诊 + 冷却（避免触发封控）
 *
 * 依据：DeepSeek 网页版有请求频率风控（实测高频会触发限制）。
 * 本模块只做本地防护，不涉及服务端规则猜测。
 */

import fs from "node:fs";
import path from "node:path";
import { stateDir, writeJsonAtomic } from "./paths.js";

export function riskStatePath(): string {
  return path.join(stateDir(), "risk-state.json");
}

export interface RiskState {
  cooldownUntil: number;
  hits: number;
  lastKind?: string;
  lastDetail?: string;
  lastReqAt?: number;
  recoveryUsed?: number;
  updatedAt: string;
}

export function loadRiskState(): RiskState {
  try {
    const p = JSON.parse(fs.readFileSync(riskStatePath(), "utf8")) as Partial<RiskState>;
    return {
      cooldownUntil: typeof p.cooldownUntil === "number" ? p.cooldownUntil : 0,
      hits: typeof p.hits === "number" ? p.hits : 0,
      lastKind: p.lastKind,
      lastDetail: p.lastDetail,
      lastReqAt: typeof p.lastReqAt === "number" ? p.lastReqAt : undefined,
      recoveryUsed: typeof p.recoveryUsed === "number" ? p.recoveryUsed : 0,
      updatedAt: p.updatedAt ?? "",
    };
  } catch {
    return { cooldownUntil: 0, hits: 0, updatedAt: "" };
  }
}

export function saveRiskState(s: RiskState): void {
  try {
    writeJsonAtomic(riskStatePath(), s);
  } catch {
    /* ignore */
  }
}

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
export function classifyError(raw: string, code?: number): Verdict {
  // Bug6：优先按结构化 code 分类，避开正文里 "401"/"challenge" 字样误判
  if (typeof code === "number") {
    if (code === 40303) {
      return {
        kind: "rate",
        cooldownMinutes: 30,
        advice:
          "触发数美人机验证（40303 CHALLENGE_REQUIRED）。\n" +
          "请运行 /deepseek.login 打开浏览器手动完成验证，然后 /deepseek.verify-done 解除拦截。",
      };
    }
    if (code === 5) {
      return {
        kind: "rate",
        cooldownMinutes: 120,
        advice:
          "DeepSeek 账号被禁言（user is muted, biz_code=5）。\n" +
          "请等待禁言到期（错误信息含 mute_until 时间戳），或换账号登录。",
      };
    }
    if (code === 40002 || code === 40003) {
      return {
        kind: "token",
        cooldownMinutes: 0,
        advice: "DeepSeek 登录凭据失效。请运行 /deepseek.login 重新登录。",
      };
    }
  }

  const s = (raw || "").toLowerCase();
  // 账号级禁言（biz_code=5）：长冷却，提示换账号
  if (/user is muted|biz_code\s*[:=]?\s*5|禁言/.test(s)) {
    return {
      kind: "rate",
      cooldownMinutes: 120,
      advice:
        "DeepSeek 账号被禁言（user is muted）。这是账号级状态，\n" +
        "请等待禁言到期（错误信息里有 mute_until 时间戳），或换账号登录。",
    };
  }
  // 优先匹配明确的 PoW 上下文——避免正文里出现的 "401" 等数字误伤为鉴权错误
  if (/pow|difficulty|无解|challenge.*过期/.test(s) && !/40002|40003|invalid_token|missing token/.test(s)) {
    return {
      kind: "pow",
      cooldownMinutes: 0,
      advice: "PoW 求解失败。通常是挑战已过期，重试即可（本插件会自动重取挑战）。",
    };
  }
  if (/40002|40003|invalid_token|missing token|unauthorized|\b401\b/.test(s)) {
    return {
      kind: "token",
      cooldownMinutes: 0,
      advice: "DeepSeek 登录凭据失效。请运行 node login.mjs 重新登录，再 node extract.mjs 提取 token。",
    };
  }
  if (/40303|challenge_required|shumei|spatial_select/.test(s)) {
    return {
      kind: "rate",
      cooldownMinutes: 30,
      advice:
        "触发数美人机验证（40303 CHALLENGE_REQUIRED / spatial_select）。" +
        "需运行 node login.mjs 打开浏览器手动完成一次验证，之后可恢复。" +
        "这不是封号，完成验证即可。",
    };
  }
  if (/频率|too many|rate limit|\b429\b|稍后|频繁/.test(s)) {
    return {
      kind: "rate",
      cooldownMinutes: 10,
      advice: "请求过于频繁（频率风控）。已自动冷却 10 分钟。",
    };
  }
  if (/timeout|超时|econnreset|network|etimedout|net::|fetch failed/.test(s)) {
    return {
      kind: "network",
      cooldownMinutes: 1,
      advice: "网络异常或超时，稍后重试即可。",
    };
  }
  if (/空回复|empty|无内容/.test(s)) {
    return {
      kind: "empty",
      cooldownMinutes: 2,
      advice: "服务端未返回文本，可能是内容审核或临时异常。",
    };
  }
  return { kind: "unknown", cooldownMinutes: 5, advice: "未知错误，保守冷却 5 分钟。" };
}

export function cooldownRemainingMs(now = Date.now()): number {
  return Math.max(0, loadRiskState().cooldownUntil - now);
}

export function recordFailure(detail: string, code?: number): { state: RiskState; verdict: Verdict } {
  const prev = loadRiskState();
  const verdict = classifyError(detail, code);
  const state: RiskState = {
    ...prev,
    cooldownUntil:
      verdict.cooldownMinutes > 0 ? Date.now() + verdict.cooldownMinutes * 60_000 : prev.cooldownUntil,
    hits: prev.hits + 1,
    lastKind: verdict.kind,
    lastDetail: detail.slice(0, 200),
    recoveryUsed: 0,
    updatedAt: new Date().toISOString(),
  };
  saveRiskState(state);
  return { state, verdict };
}

export function markSuccess(): void {
  const prev = loadRiskState();
  const inRecovery = (prev.recoveryUsed ?? 0) > 0;
  const justRecovered = prev.hits > 0 && !inRecovery;
  const next = justRecovered || inRecovery ? (prev.recoveryUsed ?? 0) + 1 : 0;
  saveRiskState({
    cooldownUntil: 0,
    hits: 0,
    lastReqAt: prev.lastReqAt,
    recoveryUsed: next,
    lastKind: undefined,
    lastDetail: prev.lastDetail,
    updatedAt: new Date().toISOString(),
  });
}

/** 节流：基础 3s + 抖动 0-3s（HTTP 比 UI 快，间隔可小一些但保留抖动） */
const MIN_INTERVAL_MS = 10000;
const JITTER_MS = 5000;

export function recoveryMultiplier(): number {
  const st = loadRiskState();
  if (st.cooldownUntil > 0) return 1;
  const used = st.recoveryUsed ?? 0;
  if (used <= 0) return 1;
  if (used <= 2) return 2;
  if (used <= 5) return 1.5;
  return 1;
}

export function sinceLastRequestMs(now = Date.now()): number {
  const at = loadRiskState().lastReqAt;
  return typeof at === "number" ? Math.max(0, now - at) : Number.POSITIVE_INFINITY;
}

export function nextIntervalMs(): number {
  const base = MIN_INTERVAL_MS + Math.floor(Math.random() * JITTER_MS);
  return Math.round(base * recoveryMultiplier());
}

export function markRequest(): void {
  const prev = loadRiskState();
  saveRiskState({ ...prev, lastReqAt: Date.now(), updatedAt: new Date().toISOString() });
}

// ==================== 缺口 4：验证态记忆 ====================

/** 是否处于"需要手动过人机验证"状态 */
export function needsManualVerify(): boolean {
  const st = loadRiskState();
  return st.lastKind === "rate" && /40303|challenge_required|shumei/.test(st.lastDetail ?? "");
}

// ==================== 缺口 3：请求配额（小时 + 5 分钟短窗口）====================

/**
 * 双层配额（方案 A）：
 *   1) 每小时 60 次 —— 对应日常使用量
 *   2) 每 5 分钟 5 次 —— 直接对齐实测阈值（实测 6-8 次/几十秒即触发 40303），留余量
 *
 * 只看小时配额不够：DeepSeek 风控更像短窗口计数，
 * 快速连问会在 1-2 分钟内撞阈值，与小时总量无关。
 */
export const MAX_REQUESTS_PER_HOUR = 60;
export const MAX_REQUESTS_PER_5MIN = 5;
const SHORT_WINDOW_MS = 5 * 60 * 1000;

interface QuotaState {
  hourStart: number;
  count: number;
  /** 最近 5 分钟内的请求时间戳（滑动窗口） */
  recent: number[];
}

function quotaPath(): string {
  return path.join(stateDir(), "quota.json");
}

function loadQuota(): QuotaState {
  try {
    const q = JSON.parse(fs.readFileSync(quotaPath(), "utf8")) as Partial<QuotaState>;
    const hourStart = typeof q.hourStart === "number" ? q.hourStart : 0;
    const count = typeof q.count === "number" ? q.count : 0;
    const recent = Array.isArray(q.recent) ? q.recent.filter((x): x is number => typeof x === "number") : [];
    const now = Date.now();
    // 小时窗口重置
    if (!hourStart || now - hourStart >= 60 * 60 * 1000) {
      return { hourStart: now, count: 0, recent: recent.filter((t) => now - t < SHORT_WINDOW_MS) };
    }
    // 清理超出短窗口的时间戳
    return { hourStart, count, recent: recent.filter((t) => now - t < SHORT_WINDOW_MS) };
  } catch {
    return { hourStart: Date.now(), count: 0, recent: [] };
  }
}

function saveQuota(q: QuotaState): void {
  try {
    writeJsonAtomic(quotaPath(), q);
  } catch {
    /* ignore */
  }
}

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
export function consumeQuota(): QuotaResult {
  const q = loadQuota();
  const now = Date.now();

  // 小时上限
  if (q.count >= MAX_REQUESTS_PER_HOUR) {
    return {
      ok: false,
      reason: "hour",
      used: q.count,
      max: MAX_REQUESTS_PER_HOUR,
      shortUsed: q.recent.length,
      shortMax: MAX_REQUESTS_PER_5MIN,
      resetInMs: Math.max(0, q.hourStart + 60 * 60 * 1000 - now),
    };
  }

  // 短窗口上限（对齐实测触发阈值）
  if (q.recent.length >= MAX_REQUESTS_PER_5MIN) {
    const oldest = Math.min(...q.recent);
    return {
      ok: false,
      reason: "short-window",
      used: q.count,
      max: MAX_REQUESTS_PER_HOUR,
      shortUsed: q.recent.length,
      shortMax: MAX_REQUESTS_PER_5MIN,
      resetInMs: Math.max(0, oldest + SHORT_WINDOW_MS - now),
    };
  }

  const next: QuotaState = {
    hourStart: q.hourStart,
    count: q.count + 1,
    recent: [...q.recent, now],
  };
  saveQuota(next);
  return {
    ok: true,
    used: next.count,
    max: MAX_REQUESTS_PER_HOUR,
    shortUsed: next.recent.length,
    shortMax: MAX_REQUESTS_PER_5MIN,
    resetInMs: Math.max(0, next.hourStart + 60 * 60 * 1000 - now),
  };
}

export function quotaStatus(): {
  used: number;
  max: number;
  shortUsed: number;
  shortMax: number;
  resetInMs: number;
} {
  const q = loadQuota();
  return {
    used: q.count,
    max: MAX_REQUESTS_PER_HOUR,
    shortUsed: q.recent.length,
    shortMax: MAX_REQUESTS_PER_5MIN,
    resetInMs: Math.max(0, q.hourStart + 60 * 60 * 1000 - Date.now()),
  };
}

// ==================== 缺口 6：并发锁 ====================

let busy = false;

export function isBusy(): boolean {
  return busy;
}

export function acquireLock(): boolean {
  if (busy) return false;
  busy = true;
  return true;
}

export function releaseLock(): void {
  busy = false;
}

// ==================== 缺口 8：失败退还配额 ====================

/** 退还一次配额（用于请求在真正发出前就失败的情况） */
export function refundQuota(): void {
  try {
    const q = loadQuota();
    const recent = [...q.recent];
    if (recent.length > 0) recent.pop();
    saveQuota({
      hourStart: q.hourStart,
      count: Math.max(0, q.count - 1),
      recent,
    });
  } catch {
    /* ignore */
  }
}

// ==================== 缺口 18：验证态解除（人工过验证后）====================

/** 人工完成验证后调用：清除验证态与冷却，让请求恢复正常 */
export function clearVerification(): void {
  try {
    const prev = loadRiskState();
    saveRiskState({
      cooldownUntil: 0,
      hits: 0,
      lastReqAt: prev.lastReqAt,
      lastKind: undefined,
      lastDetail: undefined,
      recoveryUsed: 3, // 从 1.5x 恢复倍数起步（比全速保守）
      updatedAt: new Date().toISOString(),
    });
  } catch {
    /* ignore */
  }
}
