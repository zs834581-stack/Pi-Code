/**
 * cookie.ts — 豆包登录态（passport cookie）持久化
 * 存于 %LOCALAPPDATA%/pi-provider-doubao/credential.json（不进 git）
 * 结构：{ cookies, sessionid, deviceParams, savedAt, note }
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { homedir, platform } from "node:os";

export type Cookies = Record<string, string>;

export interface DoubaoCredential {
  cookies: Cookies;
  sessionid: string;
  deviceParams: { fp: string; device_id: string; web_id: string; region?: string; pc_version?: string };
  botId?: string;
  pcVersion?: string;
  savedAt: string;
  note?: string;
}

export function credDir(): string {
  if (platform() === "win32")
    return path.join(
      process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local"),
      "pi-provider-doubao"
    );
  return path.join(process.env["XDG_CONFIG_HOME"] ?? path.join(homedir(), ".config"), "pi-provider-doubao");
}

export function credPath(): string {
  return path.join(credDir(), "credential.json");
}

export function saveCredential(cred: DoubaoCredential): void {
  fs.mkdirSync(credDir(), { recursive: true });
  fs.writeFileSync(credPath(), JSON.stringify(cred, null, 2), "utf8");
}

export function loadCredential(): DoubaoCredential | null {
  try {
    const raw = fs.readFileSync(credPath(), "utf8");
    return JSON.parse(raw) as DoubaoCredential;
  } catch {
    return null;
  }
}

export function cookieHeader(cred: DoubaoCredential): string {
  return Object.entries(cred.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/** cookie 是否看起来有效（有 sessionid 且未超期 30 天） */
export function credUsable(cred: DoubaoCredential | null): boolean {
  if (!cred || !cred.sessionid) return false;
  const saved = Date.parse(cred.savedAt || "");
  if (Number.isNaN(saved)) return false;
  return Date.now() - saved < 30 * 24 * 3600 * 1000;
}

// ===== 风控冷却状态（策略 A）=====
// 撞到 shark_admin 风控后落盘一个冷却截止时间；冷却期内直接快速失败，
// 不再发请求（反复硬撞会自我强化账号级标记）。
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

export function riskPath(): string {
  return path.join(credDir(), "risk-state.json");
}

export function loadRiskState(): RiskState {
  try {
    const raw = fs.readFileSync(riskPath(), "utf8");
    const p = JSON.parse(raw) as Partial<RiskState>;
    return {
      cooldownUntil: typeof p.cooldownUntil === "number" ? p.cooldownUntil : 0,
      hits: typeof p.hits === "number" ? p.hits : 0,
      lastDetail: typeof p.lastDetail === "string" ? p.lastDetail : undefined,
      lastReqAt: typeof p.lastReqAt === "number" ? p.lastReqAt : undefined,
      conversationId: typeof p.conversationId === "string" ? p.conversationId : undefined,
      recoveryUsed: typeof p.recoveryUsed === "number" ? p.recoveryUsed : 0,
      accountBlocked: p.accountBlocked === true ? true : undefined,
      updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : "",
    };
  } catch {
    return { cooldownUntil: 0, hits: 0, updatedAt: "" };
  }
}

export function saveRiskState(state: RiskState): void {
  try {
    fs.mkdirSync(credDir(), { recursive: true });
    fs.writeFileSync(riskPath(), JSON.stringify(state, null, 2), "utf8");
  } catch {
    /* 冷却状态写不进去不应影响主流程 */
  }
}

/** 剩余冷却毫秒（<=0 表示不在冷却期） */
export function cooldownRemainingMs(now = Date.now()): number {
  return Math.max(0, loadRiskState().cooldownUntil - now);
}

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
export function classifyRiskCode(raw: string): RiskVerdict {
  const code = (raw.match(/(7100\d{5}|\b\d{8}\b)/) ?? [])[1] ?? "";
  if (code === "710022004") {
    return {
      code,
      kind: "account-blocked",
      cooldownMinutes: 120,
      advice:
        "该账号已被行为风控封控（账号级，设备指纹隔离对照证明无法绕过）。\n" +
        "建议运行 /doubao.login 换一个账号；或删掉 risk-state.json 强制重试（不推荐）。",
    };
  }
  if (code === "710022002") {
    return {
      code,
      kind: "rate-limited",
      cooldownMinutes: 5,
      advice: "频率限流（可恢复）。等 5 分钟左右即可，期间不要连发。",
    };
  }
  if (code === "710020202") {
    return {
      code,
      kind: "bad-param",
      cooldownMinutes: 0,
      advice: "参数错误（代码问题，非风控）。不进入冷却，请报告该错误以便修复。",
    };
  }
  return {
    code: code || "unknown",
    kind: "unknown",
    cooldownMinutes: 10,
    advice: "未知错误码，保守冷却 10 分钟。",
  };
}

export function recordRiskHit(detail?: string): RiskState & { verdict: RiskVerdict } {
  const prev = loadRiskState();
  const hits = prev.hits + 1;
  const verdict = classifyRiskCode(detail ?? "");

  // 分诊：账号封控固定 2 小时；频率限流固定 5 分钟；参数错误不冷却
  let minutes = verdict.cooldownMinutes;
  if (verdict.kind === "unknown") {
    // 未知错误才用自适应 10/30/60/120
    const steps = [10, 30, 60, 120];
    minutes = steps[Math.min(hits - 1, steps.length - 1)];
  }

  const state: RiskState = {
    ...prev,
    cooldownUntil: minutes > 0 ? Date.now() + minutes * 60 * 1000 : prev.cooldownUntil,
    hits,
    lastDetail: detail ? detail.slice(0, 200) : prev.lastDetail,
    recoveryUsed: 0,
    accountBlocked: verdict.kind === "account-blocked" ? true : prev.accountBlocked,
    updatedAt: new Date().toISOString(),
  };
  saveRiskState(state);
  return { ...state, verdict };
}

/** 风控解除（成功拿到回复后清零，让下次命中从最短冷却重新计） */
export function clearRiskState(): void {
  const prev = loadRiskState();
  if (prev.cooldownUntil === 0 && prev.hits === 0) return;
  saveRiskState({ cooldownUntil: 0, hits: 0, updatedAt: new Date().toISOString() });
}

// ===== 节流与恢复（缺口 3 / 5 / 6）=====

/** 记录本进程最近一次请求时间（落盘，跨进程生效） */
export function markRequest(detail?: { conversationId?: string }): void {
  const prev = loadRiskState();
  saveRiskState({
    ...prev,
    lastReqAt: Date.now(),
    ...(detail?.conversationId ? { conversationId: detail.conversationId } : {}),
    updatedAt: new Date().toISOString(),
  });
}

/** 上次请求距今的毫秒数（未记录过则返回 Infinity） */
export function sinceLastRequestMs(now = Date.now()): number {
  const at = loadRiskState().lastReqAt;
  return typeof at === "number" ? Math.max(0, now - at) : Number.POSITIVE_INFINITY;
}

/** 落盘的会话 id（跨进程复用，避免重启后反复 need_create —— 缺口 5） */
export function cachedConversationId(): string {
  return loadRiskState().conversationId ?? "";
}

/** 成功拿到回复：清冷却计数 + 记会话 id + 计入恢复期用量 */
export function markSuccess(conversationId?: string): void {
  const prev = loadRiskState();
  // 缺口 6：只要还处于恢复期（recoveryUsed > 0）就继续递增，直到回落。
  // 刚从冷却恢复（hits > 0）时把恢复期置为 1 开始计数。
  const inRecovery = (prev.recoveryUsed ?? 0) > 0;
  const justRecovered = prev.hits > 0 && !inRecovery;
  const nextRecovery = justRecovered || inRecovery ? (prev.recoveryUsed ?? 0) + 1 : 0;
  saveRiskState({
    cooldownUntil: 0,
    hits: 0,
    lastReqAt: prev.lastReqAt,
    conversationId: conversationId || prev.conversationId,
    recoveryUsed: nextRecovery,
    accountBlocked: undefined,
    lastDetail: prev.lastDetail,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * 渐进恢复倍数（缺口 6）：冷却刚结束后，前几次请求间隔翻倍，逐步回落。
 * 恢复期用量 recoveryUsed：0-2 次 → 2.0x，3-5 次 → 1.5x，之后 1.0x。
 */
export function recoveryMultiplier(): number {
  const st = loadRiskState();
  if (st.cooldownUntil > 0) return 1; // 冷却中不会走到这里
  const used = st.recoveryUsed ?? 0;
  if (used <= 0) return 1;
  if (used <= 2) return 2;
  if (used <= 5) return 1.5;
  return 1;
}

/** 账号是否已被判定封控（710022004） */
export function isAccountBlocked(): boolean {
  return loadRiskState().accountBlocked === true;
}

// ===== 总量配额（对齐 DeepSeek：豆包只有最小间隔，缺总量上限）=====
// 豆包风控比 DeepSeek 更严（账号级 710022004），取更保守的值。

/** 每小时最多 40 次 */
export const MAX_REQUESTS_PER_HOUR = 40;
/** 任意 5 分钟内最多 4 次 */
export const MAX_REQUESTS_PER_5MIN = 4;
const SHORT_WINDOW_MS = 5 * 60 * 1000;

interface QuotaState {
  hourStart: number;
  count: number;
  /** 最近 5 分钟内的请求时间戳（滑动窗口） */
  recent: number[];
}

export function quotaPath(): string {
  return path.join(credDir(), "quota.json");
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
    fs.mkdirSync(credDir(), { recursive: true });
    fs.writeFileSync(quotaPath(), JSON.stringify(q, null, 2), "utf8");
  } catch {
    /* ignore */
  }
}

export interface DoubaoQuotaResult {
  ok: boolean;
  reason?: "hour" | "short-window";
  used: number;
  max: number;
  shortUsed: number;
  shortMax: number;
  /** 距离可再次请求的毫秒数 */
  resetInMs: number;
}

/** 检查并消耗一次配额 */
export function consumeQuota(): DoubaoQuotaResult {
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

/** 退还一次配额（请求在真正发出前失败时） */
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
