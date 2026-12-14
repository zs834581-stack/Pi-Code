/**
 * risk.ts — 千问风控防护：错误分诊 + 落盘冷却 + 请求节流
 *
 * 依据（全部来自实测，见 docs/probe-report.md）：
 *   - EX015 签名错误：bx-ua 与请求上下文不匹配 → 需刷新页面重新初始化
 *   - 游客限额 qianwen_guest_chat_limit_v1：服务端按 req_id 计数
 *   - bx-ua 含时间序列与行为数据 → 机械节奏（固定间隔/恒速打字）易被识别
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

// ==================== 路径 ====================

function stateDir(): string {
  const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-qwen");
}

export function riskStatePath(): string {
  return path.join(stateDir(), "risk-state.json");
}

// ==================== 状态结构 ====================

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

export function loadRiskState(): QwenRiskState {
  try {
    const raw = fs.readFileSync(riskStatePath(), "utf8");
    const p = JSON.parse(raw) as Partial<QwenRiskState>;
    return {
      cooldownUntil: typeof p.cooldownUntil === "number" ? p.cooldownUntil : 0,
      hits: typeof p.hits === "number" ? p.hits : 0,
      lastKind: p.lastKind,
      lastDetail: typeof p.lastDetail === "string" ? p.lastDetail : undefined,
      lastReqAt: typeof p.lastReqAt === "number" ? p.lastReqAt : undefined,
      sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
      recoveryUsed: typeof p.recoveryUsed === "number" ? p.recoveryUsed : 0,
      updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : "",
    };
  } catch {
    return { cooldownUntil: 0, hits: 0, updatedAt: "" };
  }
}

export function saveRiskState(s: QwenRiskState): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(riskStatePath(), JSON.stringify(s, null, 2), "utf8");
  } catch {
    /* 写不进不影响主流程 */
  }
}

// ==================== 缺口 4：错误分诊 ====================

export type QwenErrorKind =
  | "signature" // EX015：bx-ua 失效，需刷新页面
  | "quota" // 额度/限额
  | "verify" // 要求人机验证
  | "network" // 网络/超时，可重试
  | "empty" // 拿到响应但无文本
  | "unknown";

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
export function classifyQwenError(raw: string): QwenVerdict {
  const s = (raw || "").toLowerCase();

  if (/ex015|签名错误|signature/.test(s)) {
    return {
      kind: "signature",
      cooldownMinutes: 0,
      retryAfterReload: true,
      advice: "bx-ua 签名失效（EX015）。通常刷新页面重新初始化 baxia 即可恢复。",
    };
  }
  if (/额度|限额|上限|limit|quota|次数已用完|超额|用尽/.test(s)) {
    return {
      kind: "quota",
      cooldownMinutes: 30,
      retryAfterReload: false,
      advice: "千问额度/次数已用尽。请稍后再试，或换用其他模型。",
    };
  }
  if (/验证|captcha|滑动|拖动|人机|verify/.test(s)) {
    return {
      kind: "verify",
      cooldownMinutes: 60,
      retryAfterReload: false,
      advice: "千问要求人机验证。请在浏览器窗口里手动完成验证，再重试。",
    };
  }
  if (/timeout|超时|econnreset|network|etimedout|net::/.test(s)) {
    return {
      kind: "network",
      cooldownMinutes: 1,
      retryAfterReload: true,
      advice: "网络异常或超时，稍后重试即可。",
    };
  }
  if (/未返回文本|empty|无回复/.test(s)) {
    return {
      kind: "empty",
      cooldownMinutes: 2,
      retryAfterReload: true,
      advice: "页面未渲染出回复。可能是前端异常，刷新页面后重试。",
    };
  }
  return {
    kind: "unknown",
    cooldownMinutes: 5,
    retryAfterReload: false,
    advice: "未知错误，保守冷却 5 分钟。",
  };
}

// ==================== 缺口 5：冷却 ====================

export function cooldownRemainingMs(now = Date.now()): number {
  return Math.max(0, loadRiskState().cooldownUntil - now);
}

export function recordFailure(detail: string): { state: QwenRiskState; verdict: QwenVerdict } {
  const prev = loadRiskState();
  const verdict = classifyQwenError(detail);
  const hits = prev.hits + 1;
  const state: QwenRiskState = {
    ...prev,
    cooldownUntil:
      verdict.cooldownMinutes > 0 ? Date.now() + verdict.cooldownMinutes * 60_000 : prev.cooldownUntil,
    hits,
    lastKind: verdict.kind,
    lastDetail: detail.slice(0, 200),
    recoveryUsed: 0,
    updatedAt: new Date().toISOString(),
  };
  saveRiskState(state);
  return { state, verdict };
}

export function markSuccess(sessionId?: string): void {
  const prev = loadRiskState();
  const inRecovery = (prev.recoveryUsed ?? 0) > 0;
  const justRecovered = prev.hits > 0 && !inRecovery;
  const nextRecovery = justRecovered || inRecovery ? (prev.recoveryUsed ?? 0) + 1 : 0;
  saveRiskState({
    cooldownUntil: 0,
    hits: 0,
    lastReqAt: prev.lastReqAt,
    sessionId: sessionId || prev.sessionId,
    recoveryUsed: nextRecovery,
    lastKind: undefined,
    lastDetail: prev.lastDetail,
    updatedAt: new Date().toISOString(),
  });
}

/** 缺口 5 补充：冷却结束后的渐进恢复倍数（2x → 1.5x → 1x） */
export function recoveryMultiplier(): number {
  const st = loadRiskState();
  if (st.cooldownUntil > 0) return 1;
  const used = st.recoveryUsed ?? 0;
  if (used <= 0) return 1;
  if (used <= 2) return 2;
  if (used <= 5) return 1.5;
  return 1;
}

// ==================== 缺口 1：请求节流 ====================

/** 基础最小间隔（毫秒）——真人连续提问通常不会快于 15 秒 */
const MIN_INTERVAL_MS = 15_000;
/** 抖动范围：避免固定节奏 */
const JITTER_MS = 15_000;

export function sinceLastRequestMs(now = Date.now()): number {
  const at = loadRiskState().lastReqAt;
  return typeof at === "number" ? Math.max(0, now - at) : Number.POSITIVE_INFINITY;
}

/** 本次应等待的毫秒数（含抖动 + 渐进恢复） */
export function nextIntervalMs(): number {
  const base = MIN_INTERVAL_MS + Math.floor(Math.random() * JITTER_MS);
  return Math.round(base * recoveryMultiplier());
}

export function markRequest(sessionId?: string): void {
  const prev = loadRiskState();
  saveRiskState({
    ...prev,
    lastReqAt: Date.now(),
    ...(sessionId ? { sessionId } : {}),
    updatedAt: new Date().toISOString(),
  });
}

// ==================== 会话复用 ====================

export function cachedSessionId(): string {
  return loadRiskState().sessionId ?? "";
}

// ==================== 缺口 7：并发保护 ====================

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

/** 清除风控冷却与验证态（人工处理后运行） */
export function clearRiskState(): void {
  const prev = loadRiskState();
  saveRiskState({
    cooldownUntil: 0,
    hits: 0,
    lastReqAt: prev.lastReqAt,
    sessionId: prev.sessionId,
    recoveryUsed: 3,
    lastKind: undefined,
    lastDetail: undefined,
    updatedAt: new Date().toISOString(),
  });
}

// ==================== 缺口：总量配额（千问只有冷却分级，缺总量上限）====================
// 千问需开浏览器、频率天然低，取比 DeepSeek 更保守的值。

/** 每小时最多 30 次 */
export const MAX_REQUESTS_PER_HOUR = 30;
/** 任意 5 分钟内最多 3 次 */
export const MAX_REQUESTS_PER_5MIN = 3;
const SHORT_WINDOW_MS = 5 * 60 * 1000;

interface QuotaState {
  hourStart: number;
  count: number;
  recent: number[];
}

export function quotaPath(): string {
  return path.join(stateDir(), "quota.json");
}

function loadQuota(): QuotaState {
  try {
    const q = JSON.parse(fs.readFileSync(quotaPath(), "utf8")) as Partial<QuotaState>;
    const now = Date.now();
    const hourStart = typeof q.hourStart === "number" ? q.hourStart : 0;
    const count = typeof q.count === "number" ? q.count : 0;
    const recent = Array.isArray(q.recent)
      ? q.recent.filter((x): x is number => typeof x === "number" && now - x < SHORT_WINDOW_MS)
      : [];
    if (!hourStart || now - hourStart >= 60 * 60 * 1000) {
      return { hourStart: now, count: 0, recent };
    }
    return { hourStart, count, recent };
  } catch {
    return { hourStart: Date.now(), count: 0, recent: [] };
  }
}

function saveQuota(q: QuotaState): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(quotaPath(), JSON.stringify(q, null, 2), "utf8");
  } catch {
    /* ignore */
  }
}

export interface QwenQuotaResult {
  ok: boolean;
  reason?: "hour" | "short-window";
  used: number;
  max: number;
  shortUsed: number;
  shortMax: number;
  resetInMs: number;
}

export function consumeQuota(): QwenQuotaResult {
  const q = loadQuota();
  const now = Date.now();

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

  const next: QuotaState = { hourStart: q.hourStart, count: q.count + 1, recent: [...q.recent, now] };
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

export function refundQuota(): void {
  try {
    const q = loadQuota();
    const recent = [...q.recent];
    if (recent.length > 0) recent.pop();
    saveQuota({ hourStart: q.hourStart, count: Math.max(0, q.count - 1), recent });
  } catch {
    /* ignore */
  }
}
