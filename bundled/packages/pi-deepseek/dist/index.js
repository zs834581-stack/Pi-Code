/**
 * index.ts — pi-provider-deepseek 主入口
 *
 * 纯 HTTP + PoW（不需要浏览器）。登录态从 Chrome profile 提取一次即可。
 */
import { createDeepSeekStream } from "./stream.js";
import { loadCredential, credUsable, credentialPath, profileDir } from "./credential.js";
import { cooldownRemainingMs, riskStatePath, quotaStatus, needsManualVerify, isBusy } from "./risk.js";
const PROVIDER_ID = "deepseek";
const PROVIDER_NAME = "DeepSeek";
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
        apiKey: "deepseek-extension-managed",
        oauth: {
            name: PROVIDER_NAME,
            async login(callbacks) {
                callbacks.onProgress?.(`检查 Chrome profile：${profileDir()}`);
                const c = loadCredential();
                if (!credUsable(c)) {
                    throw new Error(`DeepSeek 凭据不可用。请在本插件目录执行：\n` +
                        `  1) node setup-profile.mjs   （复制 Chrome profile）\n` +
                        `  2) node login.mjs            （浏览器登录 DeepSeek）\n` +
                        `  3) node extract.mjs          （提取 token 到 credential.json）`);
                }
                callbacks.onProgress?.("DeepSeek 凭据有效");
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
                    return { ...credentials, access: c.token, refresh: c.token, expires: Date.now() + 30 * 24 * 3600 * 1000 };
                }
                return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1000 };
            },
            getApiKey: (credentials) => credentials.access,
        },
        streamSimple: createDeepSeekStream(),
    };
    pi.registerProvider(PROVIDER_ID, config);
    pi.registerCommand("deepseek.status", {
        description: "DeepSeek 状态：凭据 / 冷却 / 模型",
        handler: async (_args, ctx) => {
            const c = loadCredential();
            const lines = [];
            lines.push(`凭据: ${credUsable(c) ? "✓ 可用" : "✗ 不可用"}`);
            if (c) {
                lines.push(`  token: ${c.token.slice(0, 12)}… (${c.token.length} 字符)`);
                lines.push(`  deviceId: ${c.deviceId || "(无)"}`);
                lines.push(`  来源: ${c.source} / ${c.savedAt}`);
            }
            lines.push(`  credential.json: ${credentialPath()}`);
            lines.push("");
            const cool = cooldownRemainingMs();
            const q = quotaStatus();
            lines.push(`配额: 小时 ${q.used}/${q.max} · 5分钟 ${q.shortUsed}/${q.shortMax}`);
            lines.push(`      小时窗口约 ${Math.ceil(q.resetInMs / 60000)} 分钟后重置`);
            lines.push(`冷却: ${cool > 0 ? Math.ceil(cool / 60000) + " 分钟" : "无"}`);
            lines.push(`验证态: ${needsManualVerify() ? "✗ 需手动过验证（node login.mjs）" : "✓ 正常"}`);
            lines.push(`并发: ${isBusy() ? "处理中" : "空闲"}`);
            lines.push(`  risk-state: ${riskStatePath()}`);
            lines.push("");
            lines.push(`模型: ${models().map((m) => m.id).join(", ")}`);
            ctx.ui.notify(lines.join("\n"), "info");
        },
    });
    pi.registerCommand("deepseek.chat", {
        description: "独立验证：直接问 DeepSeek 一句",
        handler: async (args, ctx) => {
            const q = (args ?? "").trim() || "用一句话介绍你自己";
            try {
                // 与 Pi 主路径共用同一套防护（验证态/冷却/配额/并发/节流）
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
                    ctx.ui.notify(`提问：${q}\n等待回复…`, "info");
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
                ctx.ui.notify(`失败：${verdict.advice}\n${e.message.slice(0, 200)}`, "error");
            }
        },
    });
}
