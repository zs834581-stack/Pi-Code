/**
 * index.ts — pi-provider-doubao 主入口（Pi 扩展）
 *
 * 豆包网页版 LLM 调用必须带 a_bogus 签名（字节反爬），只能由真实浏览器 JS
 * （window.bdms.frontierSign）计算。本扩展：
 *   1. registerProvider("doubao")，streamSimple 走浏览器签名通道（stream.ts）
 *   2. /doubao.login  → 纯 HTTP 扫码登录（qrLogin）拿 passport cookie → credential.json
 *   3. /doubao.status → 登录态 + 浏览器签名就绪
 *   4. /doubao.chat   → 起 Playwright，浏览器内签名 + fetch + SSE 回传（独立验证）
 *   5. /doubao.reload → 重置浏览器实例
 *
 * 与 Kimi 区别：Kimi 明文 key 纯 HTTP；豆包必须常驻真实浏览器算签名。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadCredential, saveCredential, credUsable } from "./cookie.js";
declare function doubaoModel(): {
    id: string;
    name: string;
    api: "openai-completions";
    provider: string;
    baseUrl: string;
    reasoning: boolean;
    input: ("text" | "image")[];
    cost: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
    };
    contextWindow: number;
    maxTokens: number;
    compat: {
        supportsDeveloperRole: boolean;
    };
};
export default function doubaoExtension(pi: ExtensionAPI, _context?: ExtensionContext): Promise<void>;
export { doubaoModel, loadCredential, saveCredential, credUsable };
