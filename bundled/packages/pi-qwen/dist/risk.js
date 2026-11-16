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
function stateDir() {
    const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
    return path.join(base, "pi-provider-qwen");
}
export function riskStatePath() {
    return path.join(stateDir(), "risk-state.json");
}
export function loadRiskState() {
    try {
        const raw = fs.readFileSync(riskStatePath(), "utf8");
        const p = JSON.parse(raw);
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
    }
    catch {
        return { cooldownUntil: 0, hits: 0, updatedAt: "" };
    }
}
export function saveRiskState(s) {
    try {
        fs.mkdirSync(stateDir(), { recursive: true });
        fs.writeFileSync(riskStatePath(), JSON.stringify(s, null, 2), "utf8");
    }
    catch {
        /* 写不进不影响主流程 */
    }
}
/**
 * 根据错误文本/页面状态给出处置方案。
 * 判断依据全部来自实测信号，不含臆测的"官方规则"。
 */
export function classifyQwenError(raw) {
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
export function cooldownRemainingMs(now = Date.now()) {
    return Math.max(0, loadRiskState().cooldownUntil - now);
}
export function recordFailure(detail) {
    const prev = loadRiskState();
    const verdict = classifyQwenError(detail);
    const hits = prev.hits + 1;
    const state = {
        ...prev,
        cooldownUntil: verdict.cooldownMinutes > 0 ? Date.now() + verdict.cooldownMinutes * 60_000 : prev.cooldownUntil,
        hits,
        lastKind: verdict.kind,
        lastDetail: detail.slice(0, 200),
        recoveryUsed: 0,
        updatedAt: new Date().toISOString(),
    };
    saveRiskState(state);
    return { state, verdict };
}
export function markSuccess(sessionId) {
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
export function recoveryMultiplier() {
    const st = loadRiskState();
    if (st.cooldownUntil > 0)
        return 1;
    const used = st.recoveryUsed ?? 0;
    if (used <= 0)
        return 1;
    if (used <= 2)
        return 2;
    if (used <= 5)
        return 1.5;
    return 1;
}
// ==================== 缺口 1：请求节流 ====================
/** 基础最小间隔（毫秒）——真人连续提问通常不会快于 15 秒 */
const MIN_INTERVAL_MS = 15_000;
/** 抖动范围：避免固定节奏 */
const JITTER_MS = 15_000;
export function sinceLastRequestMs(now = Date.now()) {
    const at = loadRiskState().lastReqAt;
    return typeof at === "number" ? Math.max(0, now - at) : Number.POSITIVE_INFINITY;
}
/** 本次应等待的毫秒数（含抖动 + 渐进恢复） */
export function nextIntervalMs() {
    const base = MIN_INTERVAL_MS + Math.floor(Math.random() * JITTER_MS);
    return Math.round(base * recoveryMultiplier());
}
export function markRequest(sessionId) {
    const prev = loadRiskState();
    saveRiskState({
        ...prev,
        lastReqAt: Date.now(),
        ...(sessionId ? { sessionId } : {}),
        updatedAt: new Date().toISOString(),
    });
}
// ==================== 会话复用 ====================
export function cachedSessionId() {
    return loadRiskState().sessionId ?? "";
}
// ==================== 缺口 7：并发保护 ====================
let busy = false;
export function isBusy() {
    return busy;
}
export function acquireLock() {
    if (busy)
        return false;
    busy = true;
    return true;
}
export function releaseLock() {
    busy = false;
}
/** 清除风控冷却与验证态（人工处理后运行） */
export function clearRiskState() {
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
