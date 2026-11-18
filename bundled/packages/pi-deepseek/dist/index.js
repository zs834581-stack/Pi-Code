/**
 * index.ts — pi-provider-deepseek 主入口
 *
 * 纯 HTTP + PoW（不需要浏览器）。登录态从 Chrome profile 提取一次即可。
 */
import { createDeepSeekStream } from "./stream.js";
import { markLinked, unlinkFromPi, clearLinkMarker } from "./pi-auth.js";
import { stateDir } from "./paths.js";
import { loadCredential, credUsable, credentialPath, profileDir } from "./credential.js";
import { cooldownRemainingMs, riskStatePath, quotaStatus, needsManualVerify, isBusy, } from "./risk.js";
const PROVIDER_ID = "deepseek";
const PROVIDER_NAME = "DeepSeek";
/**
 * 模型声明说明：
 * - api 字段填 "openai-completions" 是 Pi provider 的注册约定——Pi 一旦发现
 *   config.streamSimple 存在，就必定走我们的自定义流，不会拿 baseUrl/apiKey
 *   去直接请求网页域名。api/baseUrl/apiKey 仅用于模型能力声明与登录卡片。
 * - 这是 Kimi/豆包/Qwen/DeepSeek 四个插件统一的模式。
 */
function models() {
    return [
        {
            id: "deepseek-chat",
            name: "DeepSeek Chat (V3)",
            api: "openai-completions",
            provider: PROVIDER_ID,
            baseUrl: "https://chat.deepseek.com",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 8192,
            compat: { supportsDeveloperRole: false },
        },
        {
            id: "deepseek-reasoner",
            name: "DeepSeek Reasoner (R1)",
            api: "openai-completions",
            provider: PROVIDER_ID,
            baseUrl: "https://chat.deepseek.com",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 8192,
            compat: { supportsDeveloperRole: false },
        },
    ];
}
export default async function deepseekExtension(pi, _context) {
    const config = {
        name: PROVIDER_NAME,
        baseUrl: "https://chat.deepseek.com",
        api: "openai-completions",
        models: models(),
        oauth: {
            name: PROVIDER_NAME,
            async login(callbacks) {
                callbacks.onProgress?.("检查 Chrome profile：" + profileDir());
                const c = loadCredential();
                if (!credUsable(c)) {
                    throw new Error("DeepSeek 凭据不可用。请在本插件目录执行：\n" +
                        "  1) node setup-profile.mjs   （复制 Chrome profile）\n" +
                        "  2) node login.mjs            （浏览器登录 DeepSeek）\n" +
                        "  3) node extract.mjs          （提取 token 到 credential.json）");
                }
                callbacks.onProgress?.("DeepSeek 凭据有效");
                markLinked("deepseek", stateDir());
                return {
                    access: c.token,
                    refresh: c.token,
                    expires: Date.now() + 30 * 24 * 3600 * 1000,
                    domain: "cn",
                    uid: c.deviceId || "deepseek",
                };
            },
            async refreshToken(credentials) {
                const c = loadCredential();
                if (credUsable(c)) {
                    return {
                        ...credentials,
                        access: c.token,
                        refresh: c.token,
                        expires: Date.now() + 30 * 24 * 3600 * 1000,
                    };
                }
                return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1000 };
            },
            getApiKey: (credentials) => {
                // 插件自己的凭据才是真凭据；缺失时抛错，让 Pi 感知未登录
                const live = loadCredential();
                if (!credUsable(live))
                    throw new Error("DeepSeek 未登录（凭据缺失或失效）");
                return credentials.access;
            },
        },
        streamSimple: createDeepSeekStream(),
    };
    pi.registerProvider(PROVIDER_ID, config);
    // ======== 命令面 ========
    pi.registerCommand("deepseek.status", {
        description: "DeepSeek 状态：凭据 / 配额 / 冷却 / 会话 / 模型",
        handler: async (_args, ctx) => {
            const c = loadCredential();
            const q = quotaStatus();
            const cool = cooldownRemainingMs();
            const lines = [];
            lines.push("凭据: " + (credUsable(c) ? "✓ 可用" : "✗ 不可用"));
            if (c) {
                lines.push("  token: " + c.token.slice(0, 4) + "… (" + c.token.length + " 字符)");
                lines.push("  deviceId: " + (c.deviceId || "(无)"));
                lines.push("  来源: " + c.source + " / " + c.savedAt);
            }
            lines.push("  credential.json: " + credentialPath());
            lines.push("");
            lines.push("配额: 小时 " + q.used + "/" + q.max + " · 5分钟 " + q.shortUsed + "/" + q.shortMax);
            lines.push("  小时窗口约 " + Math.ceil(q.resetInMs / 60000) + " 分钟后重置");
            lines.push("冷却: " + (cool > 0 ? Math.ceil(cool / 60000) + " 分钟" : "无"));
            lines.push("验证态: " + (needsManualVerify() ? "✗ 需手动过验证" : "✓ 正常"));
            lines.push("并发: " + (isBusy() ? "处理中" : "空闲"));
            lines.push("");
            lines.push("模型: " + models().map((m) => m.id).join(", "));
            lines.push("  risk-state: " + riskStatePath());
            ctx.ui.notify(lines.join("\n"), "info");
        },
    });
    pi.registerCommand("deepseek.chat", {
        description: "独立验证：直接问 DeepSeek 一句",
        handler: async (args, ctx) => {
            const q = (args ?? "").trim() || "用一句话介绍你自己";
            try {
                const { guardRequest } = await import("./guard.js");
                const guard = await guardRequest();
                if (!guard.ok) {
                    ctx.ui.notify(guard.message ?? "请求被防护拦截", "error");
                    return;
                }
                const release = guard.release;
                try {
                    const { createClient } = await import("./client.js");
                    const client = createClient();
                    ctx.ui.notify("提问：" + q + "\n等待回复…", "info");
                    const r = await client.ask(q);
                    ctx.ui.notify(r.text || "(无回复)", "info");
                }
                finally {
                    release?.();
                }
            }
            catch (e) {
                const { recordFailure } = await import("./risk.js");
                const { verdict } = recordFailure(e.message);
                ctx.ui.notify("失败：" + verdict.advice + "\n" + e.message.slice(0, 200), "error");
            }
        },
    });
    pi.registerCommand("deepseek.login", {
        description: "重新登录 DeepSeek（打开浏览器登录并自动提取 token）",
        handler: async (_args, ctx) => {
            try {
                ctx.ui.notify("正在打开浏览器，请登录 DeepSeek…", "info");
                const { execFile } = await import("node:child_process");
                const { promisify } = await import("node:util");
                const { fileURLToPath } = await import("node:url");
                const path = await import("node:path");
                const exec = promisify(execFile);
                const dir = path.dirname(fileURLToPath(import.meta.url));
                const root = path.resolve(dir, "..");
                ctx.ui.notify("浏览器已打开，请登录后等待自动检测…", "info");
                await exec(process.execPath, [path.join(root, "login.mjs")], {
                    cwd: root,
                    timeout: 300000,
                    maxBuffer: 10 * 1024 * 1024,
                });
                const r = await exec(process.execPath, [path.join(root, "extract.mjs")], {
                    cwd: root,
                    timeout: 30000,
                });
                ctx.ui.notify(r.stdout + "\n登录完成。建议单次验证：/deepseek.chat 你好", "info");
            }
            catch (e) {
                ctx.ui.notify("登录失败：" + e.message.slice(0, 300), "error");
            }
        },
    });
    pi.registerCommand("deepseek.verify-done", {
        description: "解除验证态拦截（人工完成数美验证后运行）",
        handler: async (_args, ctx) => {
            try {
                const { clearVerification, needsManualVerify: checkVerify, cooldownRemainingMs: checkCool } = await import("./risk.js");
                const before = checkVerify();
                clearVerification();
                const coolAfter = checkCool();
                ctx.ui.notify("已清除验证态。\n清除前拦截：" +
                    (before ? "是" : "否") +
                    "\n清除后冷却：" +
                    Math.ceil(coolAfter / 60000) +
                    " 分钟\n建议：/deepseek.chat 你好", "info");
            }
            catch (e) {
                ctx.ui.notify("解除失败：" + e.message.slice(0, 200), "error");
            }
        },
    });
    pi.registerCommand("deepseek.reset", {
        description: "清除所有本地状态（token/冷却/配额/会话），干净重来",
        handler: async (_args, ctx) => {
            try {
                const fs = await import("node:fs");
                const path = await import("node:path");
                const { stateDir: sd } = await import("./paths.js");
                const dir = sd();
                // 同步断开 Pi 的 auth.json（与面板按钮效果一致）
                unlinkFromPi("deepseek");
                clearLinkMarker("deepseek", dir);
                const files = [
                    "credential.json",
                    "risk-state.json",
                    "quota.json",
                    "session-map.json",
                ];
                const removed = [];
                for (const f of files) {
                    try {
                        fs.unlinkSync(path.join(dir, f));
                        removed.push(f);
                    }
                    catch {
                        // 不存在则跳过
                    }
                }
                ctx.ui.notify(removed.length
                    ? "已清除 " + removed.length + " 个文件：" + removed.join(", ") + "\n请运行 /deepseek.login 重新登录。"
                    : "本地状态本就干净，无需清除。", "info");
            }
            catch (e) {
                ctx.ui.notify("清除失败：" + e.message.slice(0, 200), "error");
            }
        },
    });
}
