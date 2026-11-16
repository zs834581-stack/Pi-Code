/**
 * index.ts — pi-provider-qwen 主入口
 *
 * 通过真实 Chrome profile 驱动千问网页版（UI 驱动 + SSE 读取）。
 * 模型无条件发布，模型选择器里点选即出现登录入口（对齐 Kimi/WorkBuddy/豆包做法）。
 */
import { createQwenStream } from "./stream.js";
import { closeQwenBrowser, ensureQwenBrowser } from "./browser.js";
import { profileDir, profileExists } from "./profile.js";
const PROVIDER_ID = "qwen";
const PROVIDER_NAME = "千问";
function qwenModel() {
    return {
        id: "qwen-web",
        name: "千问（网页版）",
        api: "openai-completions",
        provider: PROVIDER_ID,
        baseUrl: "https://www.qianwen.com",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 8192,
        compat: { supportsDeveloperRole: false },
    };
}
export default async function qwenExtension(pi, _context) {
    const config = {
        name: PROVIDER_NAME,
        baseUrl: "https://www.qianwen.com",
        api: "openai-completions",
        // 无条件发布（未登录也显示，否则用户没地方点登录）
        models: [qwenModel()],
        apiKey: "qwen-extension-managed",
        oauth: {
            name: PROVIDER_NAME,
            async login(callbacks) {
                callbacks.onProgress?.(`检查 Chrome profile：${profileDir()}`);
                if (!profileExists()) {
                    throw new Error(`千问 Chrome profile 不存在：${profileDir()}\n` +
                        `请在本插件目录运行：\n` +
                        `  1) node setup-profile.mjs   （从 Chrome 复制 profile）\n` +
                        `  2) node login.mjs           （浏览器扫码登录千问）`);
                }
                callbacks.onProgress?.("启动浏览器验证登录态…");
                const b = await ensureQwenBrowser();
                await b.ready();
                callbacks.onProgress?.("千问登录态有效");
                return {
                    access: "qwen-profile-session",
                    refresh: "qwen-profile-session",
                    expires: Date.now() + 30 * 24 * 3600 * 1000,
                    domain: "cn",
                    uid: "qwen-web",
                };
            },
            async refreshToken(credentials) {
                try {
                    const b = await ensureQwenBrowser();
                    await b.ready();
                    return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1000 };
                }
                catch {
                    return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1000 };
                }
            },
            getApiKey: (credentials) => credentials.access,
        },
        streamSimple: createQwenStream(),
    };
    pi.registerProvider(PROVIDER_ID, config);
    // ---------- 命令面 ----------
    pi.registerCommand("qwen.status", {
        description: "千问状态：profile / 登录态 / 浏览器就绪情况",
        handler: async (_args, ctx) => {
            const lines = [];
            lines.push(`profile: ${profileDir()}`);
            lines.push(`profile 存在: ${profileExists() ? "是" : "否"}`);
            try {
                const b = await ensureQwenBrowser();
                await b.ready();
                lines.push("浏览器: 就绪 ✓");
                lines.push(`当前页面: ${b.url()}`);
            }
            catch (e) {
                lines.push(`浏览器: 未就绪（${e.message.slice(0, 120)}）`);
            }
            ctx.ui.notify(lines.join("\n"), "info");
        },
    });
    pi.registerCommand("qwen.reload", {
        description: "重置千问浏览器实例（profile 变更后使用）",
        handler: async (_args, ctx) => {
            await closeQwenBrowser();
            ctx.ui.notify("已关闭千问浏览器实例，下次调用会重新启动", "info");
        },
    });
    pi.registerCommand("qwen.chat", {
        description: "独立验证：直接用浏览器问千问一句",
        handler: async (args, ctx) => {
            const q = (args ?? "").trim() || "你好，请用一句话介绍你自己";
            try {
                const b = await ensureQwenBrowser();
                await b.ready();
                ctx.ui.notify(`提问：${q}\n等待回复…`, "info");
                const r = await b.ask(q);
                ctx.ui.notify(r.text || "(无回复)", "info");
            }
            catch (e) {
                ctx.ui.notify(`失败：${e.message}`, "error");
            }
        },
    });
}
