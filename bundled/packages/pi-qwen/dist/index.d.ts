/**
 * index.ts — pi-provider-qwen 主入口
 *
 * 通过真实 Chrome profile 驱动千问网页版（UI 驱动 + SSE 读取）。
 * 模型无条件发布，模型选择器里点选即出现登录入口（对齐 Kimi/WorkBuddy/豆包做法）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
export default function qwenExtension(pi: ExtensionAPI, _context?: ExtensionContext): Promise<void>;
