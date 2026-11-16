/**
 * stream.ts — Pi 的 streamSimple 实现（纯 HTTP + PoW）
 */
import { createAssistantMessageEventStream, } from "@earendil-works/pi-ai/compat";
import { createClient } from "./client.js";
import { loadCredential, credUsable } from "./credential.js";
import { markSuccess, recordFailure } from "./risk.js";
import { guardRequest } from "./guard.js";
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
export function createDeepSeekStream() {
    return (model, context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
            let release = null;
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
                // 统一防护（验证态 / 冷却 / 配额 / 并发 / 节流）
                const guard = await guardRequest();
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
                const lastUser = [...msgs]
                    .reverse()
                    .find((m) => m.role === "user")
                    ?.content.filter((c) => c.type === "text")
                    .map((c) => c.text)
                    .join("") || "";
                const prompt = lastUser || "你好";
                // 会话同步（全部落盘，Pi 重启仍延续）
                // 模型的 reasoning 字段决定走 V3 还是 R1（实测 model_type 需对应）
                const isReasoner = /reasoner|r1/i.test(model.id) || model.reasoning === true;
                const modelType = isReasoner ? "reasoner" : "default";
                const decision = shouldStartNewSession(msgs.length, prompt, model.id);
                const sm = loadSessionMap();
                const useSessionId = decision.isNew ? undefined : sm.dsSessionId;
                const useParentId = decision.isNew ? null : (sm.lastAssistantMessageId ?? null);
                const client = createClient(cred);
                stream.push({ type: "start" });
                let started = false;
                let textSoFar = "";
                const reply = await client.ask(prompt, {
                    sessionId: useSessionId,
                    parentMessageId: useParentId,
                    modelType,
                    thinking: isReasoner,
                    timeoutMs: 120_000,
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
                        error: placeholder(model, "[aborted]", true),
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
                stream.push({ type: "done", message: placeholder(model, "", false) });
                stream.end();
            }
            catch (err) {
                const aborted = options?.signal?.aborted === true;
                const raw = err instanceof Error ? err.message : String(err);
                if (!aborted) {
                    const { verdict } = recordFailure(raw);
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
                        error: placeholder(model, raw, true),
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
