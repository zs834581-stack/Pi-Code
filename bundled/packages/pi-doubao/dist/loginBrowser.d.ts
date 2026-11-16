/**
 * loginBrowser.ts — 用真实 Chrome profile 打开豆包完成登录
 *
 * 为什么不用纯 HTTP 扫码（qrLogin.ts）：
 *   纯 HTTP 拿到的 cookie 没有真实设备指纹（s_v_web_id/ttwid），
 *   后续 LLM 请求会被 shark_admin 判为异常（710022004）。
 *   用 chromium.launchPersistentContext 加载真实 profile 登录，
 *   cookie + 指纹一起落盘，才能稳定通过。
 */
import type { Cookies } from "./cookie.js";
import { credPath } from "./cookie.js";
/** 真实 Chrome profile 目录（复制版，避开默认目录的调试限制） */
export declare function profileDir(): string;
export interface BrowserLoginResult {
    ok: boolean;
    reason?: string;
    cookies?: Cookies;
    sessionid?: string;
    webId?: string;
    accountLabel?: string;
}
/**
 * 打开有头浏览器，等用户扫码登录，登录成功后把 cookie 存进 credential.json。
 * onProgress 用于向 Pi 的登录卡片推送进度。
 */
export declare function loginWithBrowser(onProgress?: (msg: string) => void, timeoutMs?: number): Promise<BrowserLoginResult>;
export { credPath };
