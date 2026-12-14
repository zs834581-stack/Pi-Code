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

import type { DeepSeekCredential } from "./credential.js";
import { loadCredential, credUsable } from "./credential.js";
import { solvePow, buildPowHeader, type PowChallenge } from "./pow.js";

const BASE = "https://chat.deepseek.com";

export interface DeepSeekReply {
  text: string;
  /** 思考链内容（reasoner 模式，与正文分离） */
  thinking?: string;
  sessionId: string;
  messageId?: number;
}

export interface DeepSeekClient {
  /** 新建会话 */
  createSession: () => Promise<string>;
  /** 发送并流式读取 */
  ask: (
    prompt: string,
    opts?: {
      sessionId?: string;
      parentMessageId?: number | null;
      thinking?: boolean;
      search?: boolean;
      onDelta?: (d: string) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
      modelType?: string;
    }
  ) => Promise<DeepSeekReply>;
}

/**
 * DeepSeek 的业务错误会以 HTTP 200 + {code,msg} 形式返回，
 * 必须显式检查，否则会被当成成功/空回复。
 */
export class DeepSeekApiError extends Error {
  code: number;
  detail: any;
  constructor(code: number, msg: string, detail?: any) {
    super(msg);
    this.name = "DeepSeekApiError";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * PoW 求解到提交之间的“人类化”抖动（100-500ms）。
 * 实测本地求解仅 45ms，求解完立即提交对长期使用是个行为特征。
 * 账号禁言状态下无效，但解禁后的正常使用阶段有意义。
 */
export function powJitterMs(): number {
  return 100 + Math.floor(Math.random() * 401);
}

/** 检查嵌套业务错误码（如 HTTP 200 + code0 + biz_code5=user is muted） */
export function checkBizError(j: any): DeepSeekApiError | null {
  if (!j || typeof j !== "object") return null;
  const bz = j.data?.biz_code;
  if (typeof bz === "number" && bz !== 0) {
    return new DeepSeekApiError(
      bz,
      `${j.data.biz_msg || "业务错误"}`.trim(),
      j.data
    );
  }
  return null;
}

/**
 * Bug3：对一段 SSE 文本里的每个 data: 行做业务错误检查。
 * 主循环和“流结束后的尾行”都必须调用它，否则错误对象会被当成空回复。
 * 同时兼容“裸 JSON”（尾行可能没有 data: 前缀）。
 */
export function throwIfBizErrorLines(chunk: string): void {
  const candidates: string[] = [];
  for (const l of chunk.split("\n")) {
    const t = l.trim();
    if (!t) continue;
    if (t.startsWith("data:")) {
      const p = t.slice(5).trim();
      if (p.startsWith("{")) candidates.push(p);
    } else if (t.startsWith("{")) {
      candidates.push(t); // 裸 JSON（尾行常见）
    }
  }
  for (const payload of candidates) {
    let obj: any;
    try {
      obj = JSON.parse(payload);
    } catch {
      continue;
    }
    if (typeof obj?.code === "number" && obj.code !== 0) {
      const extra = obj.data ? JSON.stringify(obj.data).slice(0, 160) : "";
      throw new DeepSeekApiError(obj.code, `${obj.msg ?? ""} ${extra}`.trim(), obj.data);
    }
    const biz = checkBizError(obj);
    if (biz) throw biz;
  }
}

function assertNoApiError(j: any, where: string) {
  if (j && typeof j === "object" && typeof j.code === "number" && j.code !== 0) {
    const msg = where + ": " + j.code + " " + (j.msg ?? "");
    throw new DeepSeekApiError(j.code, msg.trim(), j.data);
  }
  const bizErr = checkBizError(j);
  if (bizErr) throw bizErr;
}

function baseHeaders(cred: DeepSeekCredential): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${cred.token}`,
    "x-device-id": cred.deviceId || "",
    "x-client-platform": "web",
    "x-client-version": "2.8.0",
    "x-client-bundle-id": "com.deepseek.chat",
    "x-client-locale": "zh_CN",
    "x-client-timezone-offset": String(-new Date().getTimezoneOffset() * 60),
  };
  if (cred.settingsJwt) h["x-settings-jwt"] = cred.settingsJwt;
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
/** 跨 chunk 的解析状态：记录最近一个 fragment 的类型（path → type） */
export interface SseParseState {
  /** 最近一个片段的类型（RESPONSE / THINK / ...）；undefined 视为正文（兼容 V3） */
  currentFragmentType?: string;
}

export function parseSseChunk(
  payload: string,
  state: SseParseState = {}
): {
  text: string;
  thinking: string;
  messageId?: number;
  done?: boolean;
} {
  let text = "";
  let thinking = "";
  let messageId: number | undefined;
  let done = false;
  const isResponseType = () =>
    state.currentFragmentType === undefined || state.currentFragmentType === "RESPONSE";
  for (const line of payload.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("data:")) continue;
    const raw = l.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    let j: any;
    try {
      j = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!j || typeof j !== "object") continue;

    // 形式 1：完整 response 结构
    const resp = j.v?.response;
    if (resp) {
      if (typeof resp.message_id === "number") messageId = resp.message_id;
      // Bug6 + Bug1：THINK（思考链）不能混进正文；只接受 RESPONSE 或无 type 的旧格式
      const frags = resp.fragments ?? [];
      for (const f of frags) {
        const isThink = f?.type === "THINK";
        const c = f?.content;
        if (typeof c === "string" && c) {
          if (isThink) thinking += c;
          else text += c;
        }
      }
      // 记录最新一个片段的类型，供后续无 type 的增量路径沿用
      const lastFrag = frags[frags.length - 1];
      if (lastFrag?.type) state.currentFragmentType = lastFrag.type;
      if (resp.status === "FINISHED") done = true;
      continue;
    }

    // 形式 2：APPEND / SET / BATCH 等增量操作
    // 只有 p 指向 content 才当作正文（如 "response/fragments/-1/content"）；
    // p 为 "response/status"、"quasi_status" 等元数据时跳过。
    if (typeof j.v === "string" && typeof j.p === "string") {
      if (j.p.indexOf("/content") >= 0) {
        if (isResponseType()) text += j.v;
        else thinking += j.v;
      }
      if (j.p === "response/status" && j.v === "FINISHED") done = true;
      continue;
    }
    // BATCH：v 是数组，元素各自带 p/v
    if (Array.isArray(j.v) && j.p === "response") {
      for (const item of j.v) {
        if (typeof item?.p === "string" && typeof item?.v === "string") {
          if (item.p.indexOf("/content") >= 0) {
            if (isResponseType()) text += item.v;
            else thinking += item.v;
          }
          if (item.p === "status" && item.v === "FINISHED") done = true;
          if (item.p === "quasi_status" && item.v === "FINISHED") done = true;
        }
      }
      continue;
    }

    // 形式 3：纯增量 {v:"..."} — 沿用最近一次片段类型（Bug1）
    if (typeof j.v === "string") {
      if (isResponseType()) text += j.v;
      else thinking += j.v;
      continue;
    }

    // 其他：直接 fragments
    for (const f of j.fragments ?? []) {
      if (typeof f?.content === "string" && f.content) text += f.content;
    }
  }
  return { text, thinking, messageId, done };
}

export function createClient(credOverride?: DeepSeekCredential): DeepSeekClient {
  const getCred = (): DeepSeekCredential => {
    const c = credOverride ?? loadCredential();
    if (!credUsable(c)) {
      throw new Error(
        `DeepSeek 凭据不可用。请运行 node login.mjs 登录，或 node extract.mjs 从 profile 提取 token。`
      );
    }
    return c!;
  };

  async function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    const cred = getCred();
    const timeout = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(BASE + path, {
      method: "POST",
      headers: baseHeaders(cred),
      body: JSON.stringify(body),
      signal: combined,
    });
    const txt = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(txt);
    } catch {}
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    // DeepSeek 业务错误是 HTTP 200 + {code:非0}，必须显式检查
    assertNoApiError(json, path);
    return json;
  }

  async function createSession(signal?: AbortSignal): Promise<string> {
    const j = await postJson("/api/v0/chat_session/create", { character_id: null }, signal);
    const id = j?.data?.biz_data?.chat_session?.id ?? j?.data?.biz_data?.id;
    if (!id) throw new Error(`创建会话失败: ${JSON.stringify(j).slice(0, 200)}`);
    return String(id);
  }

  async function getPowChallenge(targetPath: string, signal?: AbortSignal): Promise<PowChallenge> {
    const j = await postJson("/api/v0/chat/create_pow_challenge", { target_path: targetPath }, signal);
    const c = j?.data?.biz_data?.challenge;
    if (!c) throw new Error(`获取 PoW 挑战失败: ${JSON.stringify(j).slice(0, 200)}`);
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

  async function ask(
    prompt: string,
    opts?: {
      sessionId?: string;
      parentMessageId?: number | null;
      thinking?: boolean;
      search?: boolean;
      onDelta?: (d: string) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
      modelType?: string;
    }
  ): Promise<DeepSeekReply> {
    const cred = getCred();
    const sessionId = opts?.sessionId || (await createSession(opts?.signal));
    const targetPath = "/api/v0/chat/completion";

    // PoW
    const challenge = await getPowChallenge(targetPath, opts?.signal);
    const answer = await solvePow(challenge);
    const powHeader = buildPowHeader(challenge, answer);
    await new Promise((r) => setTimeout(r, powJitterMs()));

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
    if (!reader) throw new Error("响应无 body（无法流式读取）");

    const dec = new TextDecoder();
    let buf = "";
    let text = "";
    let messageId: number | undefined;
    let emitted = "";
    let rawAll = "";
    const parseState: SseParseState = {};
    let thinking = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      const chunk = lines.join("\n");
      if (!chunk) continue;
      rawAll += chunk + "\n";

      // 流里可能直接返回业务错误（如 40303）
      throwIfBizErrorLines(chunk);

      const r = parseSseChunk(chunk, parseState);
      if (r.thinking) thinking += r.thinking;
      if (typeof r.messageId === "number") messageId = r.messageId;
      if (r.text) {
        text += r.text;
        if (text.length > emitted.length) {
          const delta = text.slice(emitted.length);
          emitted = text;
          opts?.onDelta?.(delta);
        }
      }
      if (r.done) {
        try { reader.cancel().catch(() => {}); } catch {}
        break;
      }
    }
    // Bug5：循环结束后处理 buf 里没有换行结尾的最后一段
    if (buf.trim()) {
      rawAll += buf + "\n";
      // Bug3：尾行同样要做业务错误检查（错误对象可能恰好最后一行且无换行）
      throwIfBizErrorLines(buf);
      const r = parseSseChunk(buf, parseState);
      if (r.thinking) thinking += r.thinking;
      if (typeof r.messageId === "number") messageId = r.messageId;
      if (r.text) {
        text += r.text;
        if (text.length > emitted.length) {
          const delta = text.slice(emitted.length);
          emitted = text;
          opts?.onDelta?.(delta);
        }
      }
      if (r.done) {
        try { reader.cancel().catch(() => {}); } catch {}
      }
    }

    // 兜底：若整段响应只有一个错误对象（非 SSE），这里补检
    if (!text && rawAll.trim()) {
      try {
        const obj = JSON.parse(rawAll.trim());
        if (typeof obj.code === "number" && obj.code !== 0) {
          throw new DeepSeekApiError(obj.code, String(obj.msg ?? ""), obj.data);
        }
        // Bug：code0 但嵌套 biz_code=5（user is muted）等非 SSE 错误
        const bizErr = checkBizError(obj);
        if (bizErr) throw bizErr;
      } catch (e) {
        if (e instanceof DeepSeekApiError) throw e;
      }
    }

    return { text, thinking, sessionId, messageId };
  }

  return { createSession, ask };
}
