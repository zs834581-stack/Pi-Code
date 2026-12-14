/**
 * qrLogin.ts — 豆包网页版 QR 扫码登录（纯 HTTP，无需浏览器）
 * 复刻 doubao2api/doubao2api/qr_login.py：
 *   1. GET / 拿 passport_csrf_token cookie
 *   2. GET /passport/web/get_qrcode/?next=<doubao>&aid=497858 → token + QR PNG
 *   3. 轮询 /passport/web/check_qrconnect/?token=... → new/scanned/confirmed
 *   4. confirmed 后跟随 redirect_url → 提取 sessionid + 全量 cookie
 *
 * 登录态是字节 passport cookie（sessionid 等），后续由 Playwright 浏览器
 * 维持登录并算 a_bogus 签名（见 browser.ts）。
 */

import https from "node:https";
import type { Cookies } from "./cookie.js";

export const AID = "497858";
const BASE = "https://www.doubao.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const BASE_HEADERS: Record<string, string> = {
  "user-agent": UA,
  accept: "application/json, text/plain, */*",
  referer: "https://www.doubao.com/chat/login",
  origin: "https://www.doubao.com",
};

export interface QrResult {
  cookies: Cookies;
  sessionid: string;
  deviceParams: { fp: string; device_id: string; web_id: string };
  error?: string;
}

export type QrStatusCb = (status: string, msg: string) => void;

function randStr(n: number, chars: string): string {
  let s = "";
  for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
const ALPHA = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** 每次登录生成新设备指纹，避免继承旧会话风控分 */
export function generateDeviceParams() {
  const fp =
    "verify_" +
    [8, 4, 4, 4, 12].map((n) => randStr(n, ALPHA)).join("_");
  const device_id = String(Math.floor(7000000000000000 + Math.random() * 1000000000000000));
  const web_id = String(Math.floor(7600000000000000000 + Math.random() * 1000000000000000));
  return { fp, device_id, web_id };
}

/** HTTP GET（不自动跟重定向，手动收集 Set-Cookie） */
function httpGet(
  url: string,
  headers: Record<string, string>,
  cookies: Cookies,
  followRedirects = false,
  timeoutMs = 15000
): Promise<{ status: number; body: string; cookies: Cookies }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const cookieHeader = Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    const reqHeaders: Record<string, string> = { ...headers };
    if (cookieHeader) reqHeaders["cookie"] = cookieHeader;

    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method: "GET",
        headers: reqHeaders,
        rejectUnauthorized: false,
      },
      (res) => {
        const setCookies = (res.headers["set-cookie"] as string[] | undefined) ?? [];
        const merged = { ...cookies };
        for (const raw of setCookies) {
          const part = raw.split(";", 1)[0].trim();
          const idx = part.indexOf("=");
          if (idx > 0) merged[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
        }
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && followRedirects) {
            const loc = res.headers.location;
            if (loc) {
              const next = new URL(loc, url).toString();
              void httpGet(next, headers, merged, true, timeoutMs).then(resolve, reject);
              return;
            }
          }
          resolve({ status, body, cookies: merged });
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error("request timeout"));
    });
    req.end();
  });
}

async function getCsrfToken(cookies: Cookies): Promise<string> {
  await httpGet(BASE + "/", BASE_HEADERS, cookies).then((r) => Object.assign(cookies, r.cookies));
  if (cookies["passport_csrf_token"]) return cookies["passport_csrf_token"];
  if (cookies["passport_csrf_token_default"]) return cookies["passport_csrf_token_default"];
  const r = await httpGet(`${BASE}/passport/safe/csrf_token/?aid=${AID}`, BASE_HEADERS, cookies);
  Object.assign(cookies, r.cookies);
  try {
    const data = JSON.parse(r.body);
    if (data.error_code === 0) {
      const t = data.data?.passport_csrf_token;
      if (t) return t;
    }
  } catch {}
  return cookies["passport_csrf_token"] ?? "";
}

async function getQrCode(
  csrf: string,
  cookies: Cookies
): Promise<{ token: string; pngB64: string }> {
  const next = encodeURIComponent(BASE);
  const url = `${BASE}/passport/web/get_qrcode/?next=${next}&aid=${AID}`;
  const headers = { ...BASE_HEADERS, "x-tt-passport-csrf-token": csrf };
  const r = await httpGet(url, headers, cookies);
  Object.assign(cookies, r.cookies);
  const data = JSON.parse(r.body);
  const qr = data.data ?? {};
  const err = qr.error_code ?? data.error_code ?? -1;
  if (err !== 0 || data.message !== "success")
    throw new Error(`获取二维码失败: error_code=${err}`);
  const token = qr.token;
  if (!token) throw new Error("二维码响应中无 token");
  let raw = qr.qrcode ?? qr.qrcode_url ?? "";
  if (raw.startsWith("data:")) raw = raw.partition(",")[2];
  else if (raw.startsWith("http")) {
    const rr = await httpGet(raw, BASE_HEADERS, cookies);
    raw = "";
    // PNG 无法直接 base64（httpGet 返回 utf8 body），改为单独下二进制
    throw new Error("二维码为外链 PNG，需浏览器渲染（用 data 字段优先）");
  }
  return { token, pngB64: raw };
}

/** 轮询 check_qrconnect 直到 confirmed/expired/timeout */
async function pollQrConnect(
  token: string,
  csrf: string,
  cookies: Cookies,
  onStatus: QrStatusCb,
  timeoutMs = 120000
): Promise<Cookies> {
  const next = encodeURIComponent(BASE);
  const url = `${BASE}/passport/web/check_qrconnect/?next=${next}&token=${encodeURIComponent(
    token
  )}&aid=${AID}`;
  const headers = { ...BASE_HEADERS, "x-tt-passport-csrf-token": csrf };
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    let r;
    try {
      r = await httpGet(url, headers, cookies);
      Object.assign(cookies, r.cookies);
    } catch {
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    let data: any;
    try {
      data = JSON.parse(r.body);
    } catch {
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    const qr = data.data ?? {};
    const err = qr.error_code ?? data.error_code ?? -1;
    if (err !== 0 || data.message !== "success") {
      const desc = (qr.description ?? "").toLowerCase();
      if (desc.includes("expired") || desc.includes("过期")) {
        onStatus("expired", "二维码已过期");
        return cookies;
      }
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    const status = qr.status ?? "";
    const redirect = qr.redirect_url ?? "";
    if (status !== last) {
      last = status;
      if (status === "new") onStatus("waiting_scan", "等待扫码");
      else if (status === "scanned") onStatus("scanned", "已扫码，请在手机上确认");
      else if (status === "confirmed") {
        onStatus("confirmed", "登录成功");
        if (redirect) {
          const fr = await httpGet(redirect, BASE_HEADERS, cookies, true, 15000);
          Object.assign(cookies, fr.cookies);
        }
        return cookies;
      } else if (status === "expired") {
        onStatus("expired", "二维码已过期");
        return cookies;
      }
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  onStatus("timeout", "登录超时");
  return cookies;
}

/** 完整 QR 登录流程 */
export async function qrLogin(
  onStatus: QrStatusCb
): Promise<QrResult> {
  const cookies: Cookies = {};
  onStatus("fetching_qr", "正在获取二维码...");
  const csrf = await getCsrfToken(cookies);
  const { token } = await getQrCode(csrf, cookies);
  onStatus("qr_ready", "二维码就绪，请扫码");
  const finalCookies = await pollQrConnect(token, csrf, cookies, onStatus);
  const sessionid = finalCookies["sessionid"] ?? "";
  return {
    cookies: finalCookies,
    sessionid,
    deviceParams: generateDeviceParams(),
    error: sessionid ? undefined : "未提取到 sessionid",
  };
}
