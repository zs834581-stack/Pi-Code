/**
 * browser.ts — Playwright 驱动：维持已登录豆包页面 + 浏览器内签名 + fetch + SSE 回传
 *
 * 原理（复刻 doubao2api/browser_client.py）：
 *  - 豆包反爬要求每个 LLM 请求带 a_bogus 签名，只能由真实浏览器 JS 算：
 *      window.bdms.frontierSign(queryString) → { a_bogus } 或 "X-Bogus..." 字符串
 *  - 维持一个已登录的 doubao.com 页面，在 page 内 fetch('/chat/completion?...&a_bogus=')
 *    （credentials:'include' 带 cookie + 指纹），SSE 流逐块通过 expose_function 回传
 */
import type { DoubaoCredential } from "./cookie.js";
/**
 * 默认的真实 Chrome profile 目录（复制版，避开默认目录的调试限制）。
 * 优先级：DOUBAO_CHROME_PROFILE 环境变量 > %LOCALAPPDATA%\pi-provider-doubao\chrome-profile
 */
export declare function defaultProfileDir(): string;
export declare function buildQueryParams(cred: DoubaoCredential, msToken: string, webTabId: string, live?: Record<string, string>): Record<string, string>;
export declare function buildChatPayload(opts: {
    text: string;
    conversationId: string;
    botId: string;
    needCreate: boolean;
    useDeepThink?: boolean;
    msgUuid: string;
    localConvId?: string;
}): string;
export declare function randomUuid(): string;
/** 提取 SSE data 块里的助手增量文本 */
export declare function extractDelta(json: any, event: string): string;
export interface DoubaoBrowser {
    ensureReady: () => Promise<void>;
    signUrl: (path: string, query: Record<string, string>) => Promise<string>;
    streamChat: (url: string, bodyJson: string, conversationId: string, needCreate: boolean) => Promise<AsyncGenerator<string>>;
    getMsToken: () => string;
    setMsToken: (v: string) => void;
    getLiveQueryParams: () => Promise<Record<string, string>>;
    /** 预热：让页面 UI 真实发一条，建立会话信任（风控规避关键） */
    warmUp: (text?: string) => Promise<boolean>;
    /** 是否已预热（单例复用，避免每次重做） */
    isWarmedUp: () => boolean;
    /** 重置预热状态（风控后调用） */
    resetWarmUp: () => void;
    close: () => Promise<void>;
}
export declare function launchDoubaoBrowser(cred: DoubaoCredential): Promise<DoubaoBrowser>;
/** 便捷：构造 LLM URL（签名后） */
export declare function signForCompletion(cred: DoubaoCredential, signUrl: (path: string, q: Record<string, string>) => Promise<string>, msToken: string): Promise<string>;
export declare function ensureBrowser(cred: DoubaoCredential): Promise<DoubaoBrowser>;
export declare function closeBrowser(): Promise<void>;
/** 便捷：独立对话（不依赖 Pi），打印增量 */
export declare function streamDoubao(text: string, onDelta: (delta: string, done: boolean) => void, opts?: {
    conversationId?: string;
    needCreate?: boolean;
    warmUp?: boolean;
}): Promise<string | null>;
