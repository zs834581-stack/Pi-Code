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
export interface DeepSeekReply {
    text: string;
    sessionId: string;
    messageId?: number;
}
export interface DeepSeekClient {
    /** 新建会话 */
    createSession: () => Promise<string>;
    /** 发送并流式读取 */
    ask: (prompt: string, opts?: {
        sessionId?: string;
        parentMessageId?: number | null;
        thinking?: boolean;
        search?: boolean;
        onDelta?: (d: string) => void;
        signal?: AbortSignal;
        timeoutMs?: number;
        modelType?: string;
    }) => Promise<DeepSeekReply>;
}
/**
 * DeepSeek 的业务错误会以 HTTP 200 + {code,msg} 形式返回，
 * 必须显式检查，否则会被当成成功/空回复。
 */
export declare class DeepSeekApiError extends Error {
    code: number;
    detail: any;
    constructor(code: number, msg: string, detail?: any);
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
export declare function parseSseChunk(payload: string): {
    text: string;
    messageId?: number;
    done?: boolean;
};
export declare function createClient(credOverride?: DeepSeekCredential): DeepSeekClient;
