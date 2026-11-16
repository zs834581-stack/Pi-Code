/**
 * client.ts — DeepSeek 网页版纯 HTTP 客户端
 *
 * 流程（全部实测确认，见 docs/recon.md）：
 *   1. POST /api/v0/chat_session/create           → 会话 id
 *   2. POST /api/v0/chat/create_pow_challenge     → PoW 挑战
 *   3. 本地 wasm 求解 PoW（毫秒级）
 *   4. POST /api/v0/chat/completion（Bearer + x-ds-pow-response）
 *      → SSE：event: ready / data: {v:{response:{fragments:[{content}]}}}
 *
 * 注意：请求节奏风控（避免高频触发封控）见 risk.ts。
 */
import { loadCredential, credUsable } from "./credential.js";
import { solvePow, buildPowHeader } from "./pow.js";
const BASE = "https://chat.deepseek.com";
/**
 * DeepSeek 的业务错误会以 HTTP 200 + {code,msg} 形式返回，
 * 必须显式检查，否则会被当成成功/空回复。
 */
export class DeepSeekApiError extends Error {
    code;
    detail;
    constructor(code, msg, detail) {
        super(msg);
        this.name = "DeepSeekApiError";
        this.code = code;
        this.detail = detail;
    }
}
function assertNoApiError(j, where) {
    if (j && typeof j === "object" && typeof j.code === "number" && j.code !== 0) {
        const msg = where + ": " + j.code + " " + (j.msg ?? "");
        throw new DeepSeekApiError(j.code, msg.trim(), j.data);
    }
}
function baseHeaders(cred) {
    const h = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cred.token}`,
        "x-device-id": cred.deviceId || "",
        "x-client-platform": "web",
        "x-client-version": "2.8.0",
        "x-client-bundle-id": "com.deepseek.chat",
        "x-client-locale": "zh_CN",
        "x-client-timezone-offset": String(-new Date().getTimezoneOffset() * 60),
    };
    if (cred.settingsJwt)
        h["x-settings-jwt"] = cred.settingsJwt;
    return h;
}
/**
 * 解析 SSE 增量。
 *
 * DeepSeek 的 SSE 有三种 data 格式（实测）：
 *   1. 首块完整结构：
 *      {"v":{"response":{"fragments":[{"content":"TCP"}],"status":"WIP"}}}
 *   2. APPEND 增量（大部分内容走这种）：
 *      {"p":"response/fragments/-1/content","o":"APPEND","v":"协议"}
 *   3. 纯增量：
 *      {"v":"是一种"}
 */
export function parseSseChunk(payload) {
    let text = "";
    let messageId;
    let done = false;
    for (const line of payload.split("\n")) {
        const l = line.trim();
        if (!l.startsWith("data:"))
            continue;
        const raw = l.slice(5).trim();
        if (!raw || raw === "[DONE]")
            continue;
        let j;
        try {
            j = JSON.parse(raw);
        }
        catch {
            continue;
        }
        if (!j || typeof j !== "object")
            continue;
        // 形式 1：完整 response 结构
        const resp = j.v?.response;
        if (resp) {
            if (typeof resp.message_id === "number")
                messageId = resp.message_id;
            for (const f of resp.fragments ?? []) {
                if (typeof f?.content === "string" && f.content)
                    text += f.content;
            }
            if (resp.status === "FINISHED")
                done = true;
            continue;
        }
        // 形式 2：APPEND / SET / BATCH 等增量操作
        // 只有 p 指向 content 才当作正文（如 "response/fragments/-1/content"）；
        // p 为 "response/status"、"quasi_status" 等元数据时跳过。
        if (typeof j.v === "string" && typeof j.p === "string") {
            if (j.p.indexOf("/content") >= 0) {
                text += j.v;
            }
            if (j.p === "response/status" && j.v === "FINISHED")
                done = true;
            continue;
        }
        // BATCH：v 是数组，元素各自带 p/v
        if (Array.isArray(j.v) && j.p === "response") {
            for (const item of j.v) {
                if (typeof item?.p === "string" && typeof item?.v === "string") {
                    if (item.p.indexOf("/content") >= 0)
                        text += item.v;
                    if (item.p === "status" && item.v === "FINISHED")
                        done = true;
                    if (item.p === "quasi_status" && item.v === "FINISHED")
                        done = true;
                }
            }
            continue;
        }
        // 形式 3：纯增量 {v:"..."}
        if (typeof j.v === "string") {
            text += j.v;
            continue;
        }
        // 其他：直接 fragments
        for (const f of j.fragments ?? []) {
            if (typeof f?.content === "string" && f.content)
                text += f.content;
        }
    }
    return { text, messageId, done };
}
export function createClient(credOverride) {
    const getCred = () => {
        const c = credOverride ?? loadCredential();
        if (!credUsable(c)) {
            throw new Error(`DeepSeek 凭据不可用。请运行 node login.mjs 登录，或 node extract.mjs 从 profile 提取 token。`);
        }
        return c;
    };
    async function postJson(path, body) {
        const cred = getCred();
        const res = await fetch(BASE + path, {
            method: "POST",
            headers: baseHeaders(cred),
            body: JSON.stringify(body),
        });
        const txt = await res.text();
        let json = null;
        try {
            json = JSON.parse(txt);
        }
        catch { }
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}: ${txt.slice(0, 200)}`);
        }
        // DeepSeek 业务错误是 HTTP 200 + {code:非0}，必须显式检查
        assertNoApiError(json, path);
        return json;
    }
    async function createSession() {
        const j = await postJson("/api/v0/chat_session/create", { character_id: null });
        const id = j?.data?.biz_data?.chat_session?.id ?? j?.data?.biz_data?.id;
        if (!id)
            throw new Error(`创建会话失败: ${JSON.stringify(j).slice(0, 200)}`);
        return String(id);
    }
    async function getPowChallenge(targetPath) {
        const j = await postJson("/api/v0/chat/create_pow_challenge", { target_path: targetPath });
        const c = j?.data?.biz_data?.challenge;
        if (!c)
            throw new Error(`获取 PoW 挑战失败: ${JSON.stringify(j).slice(0, 200)}`);
        return {
            algorithm: c.algorithm,
            challenge: c.challenge,
            salt: c.salt,
            signature: c.signature,
            difficulty: c.difficulty,
            expire_at: c.expire_at,
            target_path: c.target_path,
        };
    }
    async function ask(prompt, opts) {
        const cred = getCred();
        const sessionId = opts?.sessionId || (await createSession());
        const targetPath = "/api/v0/chat/completion";
        // PoW
        const challenge = await getPowChallenge(targetPath);
        const answer = await solvePow(challenge);
        const powHeader = buildPowHeader(challenge, answer);
        const body = {
            chat_session_id: sessionId,
            parent_message_id: opts?.parentMessageId ?? null,
            model_type: opts?.modelType ?? "default",
            prompt,
            ref_file_ids: [],
            thinking_enabled: opts?.thinking ?? false,
            search_enabled: opts?.search ?? false,
            action: null,
            preempt: false,
        };
        // 超时保护：避免网络挂起长期占用并发锁与配额
        const timeoutMs = opts?.timeoutMs ?? 120_000;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const combined = opts?.signal
            ? AbortSignal.any([opts.signal, timeoutSignal])
            : timeoutSignal;
        const res = await fetch(BASE + targetPath, {
            method: "POST",
            headers: {
                ...baseHeaders(cred),
                "x-ds-pow-response": powHeader,
                Accept: "text/event-stream",
            },
            body: JSON.stringify(body),
            signal: combined,
        });
        if (!res.ok) {
            const t = await res.text().catch(() => "");
            throw new Error(`completion HTTP ${res.status}: ${t.slice(0, 300)}`);
        }
        // 流式读取 SSE
        const reader = res.body?.getReader();
        if (!reader)
            throw new Error("响应无 body（无法流式读取）");
        const dec = new TextDecoder();
        let buf = "";
        let text = "";
        let messageId;
        let emitted = "";
        let rawAll = "";
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            const chunk = lines.join("\n");
            if (!chunk)
                continue;
            rawAll += chunk + "\n";
            // 缺口 1：流里可能直接返回业务错误（如 40303 CHALLENGE_REQUIRED）
            // 形如 data: {"code":40303,"msg":"CHALLENGE_REQUIRED",...}
            for (const l of chunk.split("\n")) {
                const t = l.trim();
                if (!t.startsWith("data:"))
                    continue;
                const payload = t.slice(5).trim();
                if (!payload.startsWith("{"))
                    continue;
                try {
                    const obj = JSON.parse(payload);
                    if (typeof obj.code === "number" && obj.code !== 0) {
                        const msg = obj.msg ?? "";
                        const extra = obj.data ? JSON.stringify(obj.data).slice(0, 160) : "";
                        throw new DeepSeekApiError(obj.code, `${msg} ${extra}`.trim(), obj.data);
                    }
                }
                catch (e) {
                    if (e instanceof DeepSeekApiError)
                        throw e;
                }
            }
            const r = parseSseChunk(chunk);
            if (typeof r.messageId === "number")
                messageId = r.messageId;
            if (r.text) {
                text += r.text;
                if (text.length > emitted.length) {
                    const delta = text.slice(emitted.length);
                    emitted = text;
                    opts?.onDelta?.(delta);
                }
            }
            if (r.done)
                break;
        }
        // 兜底：若整段响应只有一个错误对象（非 SSE），这里补检
        if (!text && rawAll.trim()) {
            try {
                const obj = JSON.parse(rawAll.trim());
                if (typeof obj.code === "number" && obj.code !== 0) {
                    throw new DeepSeekApiError(obj.code, String(obj.msg ?? ""), obj.data);
                }
            }
            catch (e) {
                if (e instanceof DeepSeekApiError)
                    throw e;
            }
        }
        return { text, sessionId, messageId };
    }
    return { createSession, ask };
}
