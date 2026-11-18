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
    /** 思考链内容（reasoner 模式，与正文分离） */
    thinking?: string;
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
 * PoW 求解到提交之间的“人类化”抖动（100-500ms）。
 * 实测本地求解仅 45ms，求解完立即提交对长期使用是个行为特征。
 * 账号禁言状态下无效，但解禁后的正常使用阶段有意义。
 */
export declare function powJitterMs(): number;
/** 检查嵌套业务错误码（如 HTTP 200 + code0 + biz_code5=user is muted） */
export declare function checkBizError(j: any): DeepSeekApiError | null;
/**
 * Bug3：对一段 SSE 文本里的每个 data: 行做业务错误检查。
 * 主循环和“流结束后的尾行”都必须调用它，否则错误对象会被当成空回复。
 * 同时兼容“裸 JSON”（尾行可能没有 data: 前缀）。
 */
export declare function throwIfBizErrorLines(chunk: string): void;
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
export declare function parseSseChunk(payload: string, state?: SseParseState): {
    text: string;
    thinking: string;
    messageId?: number;
    done?: boolean;
};
export declare function createClient(credOverride?: DeepSeekCredential): DeepSeekClient;
