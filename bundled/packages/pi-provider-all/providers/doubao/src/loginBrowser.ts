/**
 * loginBrowser.ts — 用真实 Chrome profile 打开豆包完成登录
 *
 * 为什么不用纯 HTTP 扫码（qrLogin.ts）：
 *   纯 HTTP 拿到的 cookie 没有真实设备指纹（s_v_web_id/ttwid），
 *   后续 LLM 请求会被 shark_admin 判为异常（710022004）。
 *   用 chromium.launchPersistentContext 加载真实 profile 登录，
 *   cookie + 指纹一起落盘，才能稳定通过。
 */

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import type { DoubaoCredential, Cookies } from "./cookie.js";
import { credDir, credPath, saveCredential, loadCredential } from "./cookie.js";

/** 真实 Chrome profile 目录（复制版，避开默认目录的调试限制） */
export function profileDir(): string {
  const env = (process.env["DOUBAO_CHROME_PROFILE"] ?? "").trim();
  if (env) return env;
  const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-doubao", "chrome-profile");
}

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
export async function loginWithBrowser(
  onProgress?: (msg: string) => void,
  timeoutMs = 5 * 60 * 1000
): Promise<BrowserLoginResult> {
  const dir = profileDir();
  if (!fs.existsSync(dir)) {
    return {
      ok: false,
      reason:
        `未找到真实 Chrome profile：${dir}\n` +
        `请先运行一次：node login-save.mjs（它会从你的 Chrome 复制 profile 并打开登录窗口）`,
    };
  }

  onProgress?.("打开豆包登录窗口…");
  const ctx = await chromium.launchPersistentContext(dir, {
    headless: false,
    channel: "chrome",
    args: ["--disable-blink-features=AutomationControlled"],
    viewport: { width: 1280, height: 860 },
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page
    .goto("https://www.doubao.com/chat/", { waitUntil: "domcontentloaded", timeout: 90000 })
    .catch(() => {});

  onProgress?.("请在弹出的窗口里扫码登录豆包");

  const t0 = Date.now();
  let webId = "";
  let accountLabel = "";
  while (Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(2500);
    const st = await page
      .evaluate(() => {
        const cl = (window as any)._CHAT_APP_?.PREFETCHED_DATA?.chat_layout || {};
        const acct = cl.accountInfo;
        return {
          uid: acct?.data?.user_id || 0,
          webId: cl.launchCore?.web_id ? String(cl.launchCore.web_id) : "",
          name: acct?.data?.name || acct?.data?.user_name || "",
        };
      })
      .catch(() => ({ uid: 0, webId: "", name: "" }));
    if (st.webId) webId = st.webId;
    if (st.name) accountLabel = String(st.name);
    if (st.uid && st.uid !== 0) break;
  }

  const cks = await ctx.cookies("https://www.doubao.com");
  const map: Cookies = Object.fromEntries(cks.map((c) => [c.name, c.value]));

  // 关闭 context 让 profile 落盘
  await ctx.close().catch(() => {});

  if (!map.sessionid) {
    return { ok: false, reason: "未检测到登录（超时或未完成扫码），cookie 里没有 sessionid" };
  }

  // 保存 credential
  const prev = loadCredential();
  const cred: DoubaoCredential = {
    cookies: map,
    sessionid: map.sessionid,
    deviceParams: {
      fp: prev?.deviceParams?.fp ?? "",
      device_id: prev?.deviceParams?.device_id ?? webId,
      web_id: webId || prev?.deviceParams?.web_id || "",
      region: prev?.deviceParams?.region ?? "CN",
      pc_version: prev?.deviceParams?.pc_version ?? "3.45.7",
    },
    botId: prev?.botId,
    pcVersion: prev?.pcVersion ?? "3.45.7",
    savedAt: new Date().toISOString(),
    note: "浏览器登录（真实 Chrome profile）",
  };
  fs.mkdirSync(credDir(), { recursive: true });
  saveCredential(cred);

  onProgress?.(`登录成功${accountLabel ? `：${accountLabel}` : ""}（${Object.keys(map).length} 个 cookie）`);

  return {
    ok: true,
    cookies: map,
    sessionid: map.sessionid,
    webId,
    accountLabel,
  };
}

export { credPath };
