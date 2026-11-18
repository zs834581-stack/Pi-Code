/**
 * stream.ts — Pi 的 streamSimple 实现（纯 HTTP + PoW）
 */
import { createAssistantMessageEventStream, } from "@earendil-works/pi-ai/compat";
import { createClient } from "./client.js";
import { loadCredential, credUsable } from "./credential.js";
import { markSuccess, recordFailure } from "./risk.js";
import { guardRequest } from "./guard.js";
import { isDisconnectedByPi } from "./pi-auth.js";
import { stateDir } from "./paths.js";
import { loadSessionMap, recordTurn, shouldStartNewSession } from "./session.js";
const TOKEN_HINT = "DeepSeek 登录凭据不可用。请运行：\n" +
    "  1) node login.mjs     （浏览器登录）\n" +
    "  2) node extract.mjs   （从 Chrome profile 提取 token）";
function placeholder(model, msg, aborted) {
    return {
        role: "assistant",
        content: [{ type: "text", text: aborted ? "[aborted]" : msg }],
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
        ...(msg ? { errorMessage: msg } : {}),
    };
}
/** Bug2：done 事件必须携带完整文本，否则 Pi 会话历史里 assistant 消息为空 */
export function finalMessage(model, text, stopReason = "stop") {
    return {
        role: "assistant",
        content: [{ type: "text", text }],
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
        stopReason,
    };
}
/**
 * Bug4：从 Pi context 构造 prompt。
 * 网页版无法真正支持工具调用（toolResult 无法回传给网页），
 * 但至少保留 system prompt，不让系统指令静默丢失。
 */
export function buildPromptFromContext(context, includeSystem = true) {
    const msgs = context?.messages ?? [];
    const textOf = (m) => m.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("");
    const lastUserMsg = [...msgs].reverse().find((m) => m.role === "user");
    const user = (lastUserMsg ? textOf(lastUserMsg) : "") || "你好";
    if (!includeSystem)
        return user;
    const system = msgs.filter((m) => m.role === "system").map(textOf).filter(Boolean).join("\n");
    return system ? system + "\n\n" + user : user;
}
export function createDeepSeekStream() {
    return (model, context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
            let release = null;
            let started = false;
            let textSoFar = "";
            try {
                const cred = loadCredential();
                if (!credUsable(cred)) {
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholder(model, TOKEN_HINT, false),
                    });
                    stream.end();
                    return;
                }
                // Pi 设置面板「断开连接」会删除 auth.json 条目；此处同步失效，
                // 让按钮与 /deepseek.reset 效果一致（两种方式都能真正断开）。
                if (isDisconnectedByPi("deepseek", stateDir())) {
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholder(model, "DeepSeek 已在 Pi 设置面板断开连接。\n" +
                            "如需恢复：运行 /deepseek.login 重新登录；\n" +
                            "或执行 /deepseek.reset 清理残留凭据文件。", false),
                    });
                    stream.end();
                    return;
                }
                // 统一防护（验证态 / 冷却 / 配额 / 并发 / 节流）
                const guard = await guardRequest(options?.signal);
                if (!guard.ok) {
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholder(model, guard.message ?? "请求被防护拦截", false),
                    });
                    stream.end();
                    return;
                }
                release = guard.release ?? null;
                const msgs = context?.messages ?? [];
                // 先判定会话（只看消息条数与模型），再按是否新会话决定是否携带 system
                const decision = shouldStartNewSession(msgs.length, "", model.id);
                const prompt = buildPromptFromContext(context, decision.isNew);
                // 会话同步（全部落盘，Pi 重启仍延续）
                // 模型的 reasoning 字段决定走 V3 还是 R1（实测 model_type 需对应）
                const isReasoner = /reasoner|r1/i.test(model.id) || model.reasoning === true;
                const modelType = isReasoner ? "reasoner" : "default";
                const sm = loadSessionMap();
                const useSessionId = decision.isNew ? undefined : sm.dsSessionId;
                const useParentId = decision.isNew ? null : (sm.lastAssistantMessageId ?? null);
                const client = createClient(cred);
                stream.push({ type: "start" });
                const reply = await client.ask(prompt, {
                    sessionId: useSessionId,
                    parentMessageId: useParentId,
                    modelType,
                    thinking: isReasoner,
                    timeoutMs: 120_000,
                    signal: options?.signal,
                    onDelta: (delta) => {
                        if (options?.signal?.aborted)
                            return;
                        if (!started) {
                            started = true;
                            stream.push({ type: "text_start", text: "" });
                        }
                        textSoFar += delta;
                        stream.push({ type: "text_delta", delta });
                    },
                });
                if (options?.signal?.aborted) {
                    stream.push({
                        type: "error",
                        reason: "aborted",
                        error: finalMessage(model, textSoFar || "[aborted]", "aborted"),
                    });
                    stream.end();
                    return;
                }
                if (!reply.text)
                    throw new Error("空回复：服务端未返回文本");
                // 记录本轮（落盘）
                recordTurn({
                    piMessageCount: msgs.length,
                    userText: prompt,
                    dsSessionId: reply.sessionId,
                    assistantMessageId: reply.messageId ?? null,
                    isNewSession: decision.isNew,
                    modelId: model.id,
                });
                markSuccess();
                if (started)
                    stream.push({ type: "text_end", text: textSoFar });
                stream.push({ type: "done", message: finalMessage(model, textSoFar, "stop") });
                stream.end();
            }
            catch (err) {
                const aborted = options?.signal?.aborted === true;
                const raw = err instanceof Error ? err.message : String(err);
                if (!aborted) {
                    const code = err?.code;
                    const { verdict } = recordFailure(raw, typeof code === "number" ? code : undefined);
                    const cool = verdict.cooldownMinutes > 0 ? `\n（已自动冷却 ${verdict.cooldownMinutes} 分钟）` : "";
                    const msg = verdict.advice + cool + `\n原始错误：${raw.slice(0, 200)}`;
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: placeholder(model, msg, false),
                    });
                }
                else {
                    stream.push({
                        type: "error",
                        reason: "aborted",
                        error: finalMessage(model, textSoFar || "[aborted]", "aborted"),
                    });
                }
                stream.end();
            }
            finally {
                if (release)
                    release();
            }
        })();
        return stream;
    };
}
