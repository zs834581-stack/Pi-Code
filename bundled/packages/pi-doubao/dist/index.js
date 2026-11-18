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
import { loadCredential, saveCredential, credUsable, } from "./cookie.js";
import { loginWithBrowser } from "./loginBrowser.js";
import { closeBrowser, } from "./browser.js";
import { createDoubaoStream } from "./stream.js";
import { markLinked, unlinkFromPi, clearLinkMarker } from "./pi-auth.js";
import { credDir } from "./cookie.js";
const PROVIDER_ID = "doubao";
const PROVIDER_NAME = "豆包";
function doubaoModel() {
    return {
        id: "doubao-web",
        name: "豆包（网页版）",
        api: "openai-completions",
        provider: PROVIDER_ID,
        baseUrl: "https://www.doubao.com",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 8192,
        compat: { supportsDeveloperRole: false },
    };
}
function doLogin() {
    // 预留同步入口（实际登录走 /doubao.login 的 async handler）
    void doLogin;
}
export default async function doubaoExtension(pi, _context) {
    // 无条件发布模型（同 Kimi/WorkBuddy 策略）：
    // pi 会因 `hasAuth(provider) || apiKey !== undefined` 才在选择器里列出该 provider 的模型。
    // 若只在已登录时才给 models，未登录用户就看不到豆包、也没地方点“登录绑定”。
    // 这里恒发布模型 + 占位 apiKey + oauth 登录入口，真实鉴权由 streamSimple 每次请求注入。
    const models = [doubaoModel()];
    const config = {
        name: PROVIDER_NAME,
        baseUrl: "https://www.doubao.com",
        api: "openai-completions",
        models,
        // 占位 key 恒定发布，让 /model 选择器无条件列出豆包模型（同 Kimi 策略）。
        // 真实鉴权（cookie + a_bogus）由 streamSimple 每次请求时从浏览器注入。
        oauth: {
            name: PROVIDER_NAME,
            async login(callbacks) {
                callbacks.onProgress?.("准备打开豆包登录窗口…");
                // 用真实 Chrome profile 登录（纯 HTTP 扫码无设备指纹，会被风控拦）
                const result = await loginWithBrowser((msg) => callbacks.onProgress?.(msg));
                if (!result.ok || !result.sessionid) {
                    throw new Error(result.reason ?? "豆包登录失败");
                }
                // 记录“通过 Pi 登录过”，用于后续检测面板断开
                markLinked("doubao", credDir());
                return {
                    access: result.sessionid,
                    refresh: result.sessionid,
                    expires: Date.now() + 30 * 24 * 3600 * 1000, // 30 天，避免选择器隐藏模型
                    domain: "cn",
                    uid: result.webId || result.sessionid.slice(0, 16),
                };
            },
            async refreshToken(credentials) {
                const c = loadCredential();
                if (c && credUsable(c)) {
                    return {
                        access: c.sessionid,
                        refresh: c.sessionid,
                        expires: Date.now() + 30 * 24 * 3600 * 1000,
                        domain: "cn",
                        uid: c.sessionid.slice(0, 16),
                    };
                }
                return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1000 };
            },
            getApiKey: (credentials) => {
                // 插件自己的凭据才是真凭据；缺失时抛错，让 Pi 感知未登录
                const live = loadCredential();
                if (!credUsable(live))
                    throw new Error("豆包未登录（凭据缺失或失效）");
                return credentials.access;
            },
        },
        streamSimple: createDoubaoStream(),
    };
    pi.registerProvider(PROVIDER_ID, config);
    // ------------------------------------------------------------------
    // 命令面
    // ------------------------------------------------------------------
    pi.registerCommand("doubao.login", {
        description: "豆包登录（打开真实 Chrome 窗口扫码，含设备指纹）",
        handler: async (_args, ctx) => {
            try {
                ctx.ui.notify?.("正在打开豆包登录窗口，请扫码…", "info");
                const result = await loginWithBrowser((msg) => console.log(`[doubao.login] ${msg}`));
                if (!result.ok || !result.sessionid) {
                    ctx.ui.notify?.(`豆包登录失败: ${result.reason ?? "未知原因"}`, "error");
                    return;
                }
                ctx.ui.notify?.(`豆包登录成功${result.accountLabel ? `（${result.accountLabel}）` : ""}：` +
                    `${Object.keys(result.cookies ?? {}).length} 个 cookie。` +
                    `已重新注册模型，可直接在 /model 里选“豆包（网页版）”。`, "info");
            }
            catch (e) {
                ctx.ui.notify?.(`豆包登录异常: ${e.message}`, "error");
            }
        },
    });
    pi.registerCommand("doubao.status", {
        description: "豆包登录态 + 浏览器签名状态",
        handler: async (_args, ctx) => {
            const c = loadCredential();
            if (!c) {
                ctx.ui.notify?.("豆包未登录。运行 /doubao.login", "info");
                return;
            }
            const ok = credUsable(c);
            ctx.ui.notify?.(`豆包 sessionid=${c.sessionid.slice(0, 12)}... cookie=${Object.keys(c.cookies).length}项 · 登录态${ok ? "可用" : "已过期，需 /doubao.login"}`, ok ? "info" : "warning");
        },
    });
    pi.registerCommand("doubao.chat", {
        description: "豆包网页版对话（起 Playwright 浏览器签名 + SSE）",
        handler: async (_args, ctx) => {
            const c = loadCredential();
            if (!c || !credUsable(c)) {
                ctx.ui.notify?.("无有效登录态，请先 /doubao.login", "error");
                return;
            }
            const text = (process.argv[3] || "").trim() || "你好";
            try {
                const { streamDoubao } = await import("./browser.js");
                await streamDoubao(text, (delta, done) => {
                    if (!done)
                        process.stdout.write(delta);
                    else
                        process.stdout.write("\n");
                });
            }
            catch (e) {
                ctx.ui.notify?.(`豆包对话失败: ${e.message}`, "error");
            }
        },
    });
    pi.registerCommand("doubao.reload", {
        description: "刷新豆包浏览器登录态（cookie 变更后）",
        handler: async () => {
            await closeBrowser();
            console.log("[doubao.reload] 浏览器实例已重置，下次对话重新登录浏览器");
        },
    });
    pi.registerCommand("doubao.verify-done", {
        description: "解除风控冷却（人工处理后运行）",
        handler: async (_args, ctx) => {
            try {
                const { clearRiskState, loadRiskState, cooldownRemainingMs } = await import("./cookie.js");
                const before = loadRiskState();
                const beforeCool = cooldownRemainingMs();
                clearRiskState();
                ctx.ui.notify?.(`已清除风控冷却。\n清除前：冷却 ${Math.ceil(beforeCool / 60000)} 分钟 · 累计 ${before.hits} 次\n清除后：正常\n建议：/doubao.chat 验证一下`, "info");
            }
            catch (e) {
                ctx.ui.notify?.(`清除失败：${e.message.slice(0, 200)}`, "error");
            }
        },
    });
    pi.registerCommand("doubao.reset", {
        description: "断开连接：清除全部本地凭据与状态（等同 Pi 设置面板的断开）",
        handler: async (_args, ctx) => {
            try {
                const fs = await import("node:fs");
                const path = await import("node:path");
                const dir = credDir();
                // 同步断开 Pi 的 auth.json（与面板按钮效果一致）
                unlinkFromPi("doubao");
                clearLinkMarker("doubao", dir);
                const files = ["credential.json", "risk-state.json"];
                const removed = [];
                for (const f of files) {
                    try {
                        fs.unlinkSync(path.join(dir, f));
                        removed.push(f);
                    }
                    catch { }
                }
                await closeBrowser();
                ctx.ui.notify?.(removed.length
                    ? `已清除 ${removed.length} 个文件：${removed.join(", ")}\n浏览器实例已关闭。\n请运行 /doubao.login 重新登录。`
                    : "本地状态本就干净。浏览器实例已关闭。", "info");
            }
            catch (e) {
                ctx.ui.notify?.(`清除失败：${e.message.slice(0, 200)}`, "error");
            }
        },
    });
}
export { doubaoModel, loadCredential, saveCredential, credUsable };
