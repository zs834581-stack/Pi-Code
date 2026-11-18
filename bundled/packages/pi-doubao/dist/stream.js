/**
 * stream.ts — 豆包 LLM 流式（Pi 的 streamSimple）
 *
 * 与 Kimi 不同：豆包不能用 openai-completions 直接打上游（要 a_bogus 签名）。
 * 这里用 createAssistantMessageEventStream 手动构造事件流：
 *   - 起 Playwright 浏览器（已登录）
 *   - 浏览器内 bdms.frontierSign 算签名 + fetch /chat/completion
 *   - SSE 块经 expose_function 回传 → 转成 OpenAI 增量事件
 *   - 401/错误 → 映射为精准提示
 */
import { createAssistantMessageEventStream, } from "@earendil-works/pi-ai/compat";
import { loadCredential, credUsable, cooldownRemainingMs, recordRiskHit, markSuccess, markRequest, sinceLastRequestMs, recoveryMultiplier, cachedConversationId, riskPath, credDir, } from "./cookie.js";
import { isDisconnectedByPi } from "./pi-auth.js";
import { ensureBrowser, buildChatPayload, buildQueryParams, randomUuid, extractDelta, } from "./browser.js";
function isAuthError(message) {
    const m = message.toLowerCase();
    return (m.includes("401") ||
        m.includes("invalid authentication") ||
        m.includes("unauthorized") ||
        m.includes("not signed in") ||
        m.includes("login") ||
        m.includes("cookie"));
}
const AUTH_HINT = "豆包网页版登录态失效或需重新登录。请运行 /doubao.login 重新扫码，" +
    "并确认 Playwright 浏览器能正常加载 doubao.com。";
function placeholderMessage(model, errorMessage, aborted) {
    return {
        role: "assistant",
        content: [{ type: "text", text: aborted ? "[aborted]" : errorMessage }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: aborted ? "aborted" : "error",
        ...(errorMessage ? { errorMessage } : {}),
    };
}
/** 构造 LLM query 参数 — 直接复用 browser.buildQueryParams（避免两套逻辑不一致） */
function queryFor(cred, msToken, live) {
    return buildQueryParams(cred, msToken, randomUuid(), live);
}
/**
 * createDoubaoStream：返回 streamSimple 实现
 * (model, context, options) => AssistantMessageEventStream
 */
// ===== 风控规避（对齐 doubao2api 最严格策略）=====
// 会话级 conversation_id 缓存：首次建会话、之后复用（避免反复 need_create 触发 semantic_reasoning）
const convCache = new Map();
// 串行节流锁：单并发，豆包 LLM 请求排队（防高频触发 shark_admin）
let throttleChain = Promise.resolve();
const MIN_INTERVAL_MS = 12000; // 请求基础间隔（doubao2api 风格，保守）
// 策略 A：加随机抖动，避免机械节奏（固定 12s 本身就是机器人特征）
const JITTER_MS = 6000; // 实际间隔 = 12s + [0, 6s)
let lastReqAt = 0;
/** 本次应等待的间隔（含抖动 + 渐进恢复倍数） */
function nextIntervalMs() {
    const base = MIN_INTERVAL_MS + Math.floor(Math.random() * JITTER_MS);
    // 缺口 6：冷却刚结束后前几次请求间隔翻倍，逐步回落到正常
    return Math.round(base * recoveryMultiplier());
}
function sessionKey(model) {
    // 以模型 + 账号为粒度缓存会话
    return "doubao";
}
function throttle(fn) {
    const next = throttleChain.then(async () => {
        // 缺口 3：用**落盘**的上次请求时间，跨进程有效（Pi 重启不会绕过节流）
        const since = sinceLastRequestMs();
        const wait = Math.max(0, nextIntervalMs() - since);
        if (wait > 0)
            await new Promise((r) => setTimeout(r, wait));
        markRequest();
        lastReqAt = Date.now();
        await fn();
    });
    throttleChain = next.catch(() => { });
    return next;
}
export function createDoubaoStream() {
    return (model, context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
            try {
                const cred = loadCredential();
                if (!cred || !credUsable(cred)) {
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholderMessage(model, AUTH_HINT, false),
                    });
                    stream.end();
                    return;
                }
                // Pi 设置面板「断开连接」会删除 auth.json 条目；此处同步失效
                if (isDisconnectedByPi("doubao", credDir())) {
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholderMessage(model, "豆包已在 Pi 设置面板断开连接。\n如需恢复：运行 /doubao.login；或 /doubao.reset 清理残留凭据。", false),
                    });
                    stream.end();
                    return;
                }
                // ── 策略 A 第 1 步：冷却检查 ──
                // 撞过风控后落盘冷却；冷却期内直接快速失败，不发请求（硬撞会自我强化账号级标记）。
                const remaining = cooldownRemainingMs();
                if (remaining > 0) {
                    const mins = Math.ceil(remaining / 60000);
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholderMessage(model, `豆包风控冷却中，还需约 ${mins} 分钟。\n` +
                            `这是策略 A 的主动限流：连续硬撞 shark_admin 会加深账号标记。\n` +
                            `可删掉 ${riskPath()} 强制重置，或改用火山方舟官方 API。`, false),
                    });
                    stream.end();
                    return;
                }
                // 取最后一条 user 文本作为对话输入（豆包网页版按单条消息流）
                const msgs = context?.messages ?? [];
                const lastUser = [...msgs]
                    .reverse()
                    .find((m) => m.role === "user")
                    ?.content
                    .filter((c) => c.type === "text")
                    .map((c) => c.text)
                    .join("") || "";
                const text = lastUser || "你好";
                const browser = await ensureBrowser(cred);
                await browser.ensureReady();
                // ── 策略 A 第 2 步：预热（决定性）──
                // 实测：未预热直接代码 fetch → 稳定 710022004；先用 UI 真实发一条建立会话信任后，
                // 代码直连可通过。ensureBrowser 是单例，warmedUp 状态留在实例上，不会每次重做。
                if (!browser.isWarmedUp()) {
                    await browser.warmUp();
                }
                // 实时读动态 device 参数（_CHAT_APP_.PREFETCHED_DATA.chat_layout），不能存静态
                const live = await browser.getLiveQueryParams();
                const msgUuid = randomUuid();
                // 缺口 5：会话 id 优先用**落盘**值（跨进程复用），避免重启后反复 need_create
                const cachedConv = convCache.get(sessionKey(model)) || cachedConversationId() || "";
                if (cachedConv)
                    convCache.set(sessionKey(model), cachedConv);
                const needCreate = !cachedConv;
                const body = buildChatPayload({
                    text,
                    conversationId: cachedConv,
                    botId: cred.botId ?? "0",
                    needCreate,
                    msgUuid,
                });
                const url = await browser.signUrl("/chat/completion", queryFor(cred, browser.getMsToken(), live));
                stream.push({ type: "start" });
                let started = false;
                let textSoFar = "";
                // 会话复用：completion SSE 回传 __CID__ 后存缓存
                const cacheConv = (cid) => { if (cid && cid !== "0")
                    convCache.set(sessionKey(model), cid); };
                // msToken 轮换：从响应头 x-ms-token 更新（浏览器内 fetch 时同步取）
                await throttle(async () => {
                    for await (const raw of await browser.streamChat(url, body, cachedConv, needCreate)) {
                        if (options?.signal?.aborted) {
                            stream.push({ type: "error", reason: "aborted", error: placeholderMessage(model, "[aborted]", true) });
                            stream.end();
                            return;
                        }
                        if (raw.startsWith("__HTTP_ERROR__:")) {
                            const detail = raw.slice("__HTTP_ERROR__:".length, 120);
                            const hint = isAuthError(detail) ? AUTH_HINT : `豆包上游错误: ${detail}`;
                            stream.push({ type: "error", reason: "error", error: placeholderMessage(model, hint, false) });
                            stream.end();
                            return;
                        }
                        if (raw.startsWith("__RISK__:")) {
                            const detail = raw.slice("__RISK__:".length);
                            // 缺口 1：错误码分诊
                            //   710022004 → 账号级封控（2h 冷却 + 提示换账号）
                            //   710022002 → 频率限流（5min）
                            //   710020202 → 参数错误（不冷却，代码问题）
                            const st = recordRiskHit(detail);
                            const v = st.verdict;
                            if (v.cooldownMinutes > 0) {
                                // 风控后会话/预热状态已不可信，下次重建
                                convCache.clear();
                                browser.resetWarmUp();
                            }
                            const head = v.kind === "account-blocked"
                                ? `豆包账号已被行为风控封控（第 ${st.hits} 次）`
                                : v.kind === "rate-limited"
                                    ? `豆包频率限流（第 ${st.hits} 次）`
                                    : v.kind === "bad-param"
                                        ? "豆包参数错误（代码问题，非风控）"
                                        : `豆包风控拦截（第 ${st.hits} 次）`;
                            const cool = v.cooldownMinutes > 0 ? `\n已冷却 ${v.cooldownMinutes} 分钟。` : "\n未进入冷却。";
                            stream.push({
                                type: "error",
                                reason: "error",
                                error: placeholderMessage(model, `${head}\n错误码 ${v.code}：${detail.slice(0, 200)}${cool}\n${v.advice}`, false),
                            });
                            stream.end();
                            return;
                        }
                        if (raw.startsWith("__ERROR__:")) {
                            const detail = raw.slice("__ERROR__:".length);
                            stream.push({ type: "error", reason: "error", error: placeholderMessage(model, `豆包浏览器异常: ${detail}`, false) });
                            stream.end();
                            return;
                        }
                        // 会话 id（completion SSE 的 DOWNLINK_CMD 回传）→ 缓存复用
                        if (raw.startsWith("__CID__:")) {
                            cacheConv(raw.slice("__CID__:".length));
                            continue;
                        }
                        // msToken 轮换
                        if (raw.startsWith("__MSTOKEN__:")) {
                            browser.setMsToken(raw.slice("__MSTOKEN__:".length));
                            continue;
                        }
                        // batch_get 拉取到的 AI 文本（text_block.text）
                        if (raw.startsWith("__TEXT__:")) {
                            const delta = raw.slice("__TEXT__:".length);
                            textSoFar += delta;
                            if (!started) {
                                started = true;
                                stream.push({ type: "text_start", text: "" });
                            }
                            stream.push({ type: "text_delta", delta });
                            continue;
                        }
                        try {
                            const obj = JSON.parse(raw);
                            const delta = extractDelta(obj, obj._event);
                            if (delta) {
                                textSoFar += delta;
                                if (!started) {
                                    started = true;
                                    stream.push({
                                        type: "text_start",
                                        text: "",
                                    });
                                }
                                stream.push({ type: "text_delta", delta });
                            }
                            const cid = obj.conversation_id || obj.conversation?.id || obj.data?.conversation_id
                                || obj.downlink_body?.pull_msg_notify?.conversation_id;
                            if (cid && cid !== "0")
                                cacheConv(String(cid));
                        }
                        catch { }
                    }
                });
                if (started) {
                    stream.push({ type: "text_end", text: textSoFar });
                }
                // 策略 A：成功拿到文本 → 清除风控冷却计数（下次命中从最短冷却重算）
                if (textSoFar.length > 0)
                    markSuccess(convCache.get(sessionKey(model)));
                stream.push({
                    type: "done",
                    message: placeholderMessage(model, "", false),
                });
                stream.end();
                return;
            }
            catch (error) {
                const aborted = options?.signal?.aborted === true;
                const raw = error instanceof Error ? error.message : String(error);
                const message = aborted ? raw : isAuthError(raw) ? AUTH_HINT : raw;
                stream.push({
                    type: "error",
                    reason: aborted ? "aborted" : "error",
                    error: placeholderMessage(model, message, aborted),
                });
                stream.end();
            }
        })();
        return stream;
    };
}
