/**
 * index.ts — pi-provider-deepseek 主入口
 *
 * 纯 HTTP + PoW（不需要浏览器）。登录态从 Chrome profile 提取一次即可。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
export default function deepseekExtension(pi: ExtensionAPI, _context?: ExtensionContext): Promise<void>;
