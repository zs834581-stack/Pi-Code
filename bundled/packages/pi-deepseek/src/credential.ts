/**
 * credential.ts — 从 Chrome profile 提取 DeepSeek 登录凭据
 *
 * 实测位置（%LOCALAPPDATA%\pi-provider-deepseek\chrome-profile\Default\Local Storage\leveldb）：
 *   userToken              → {"value":"<64字符>","__version":...}   ← Bearer token
 *   deepseek-device-id:chat → <uuid>                                ← x-device-id
 *   settingsJwt            → JWT（settings 接口用，可选）
 *
 * 提取方式：关闭浏览器后直接读 leveldb 文件（strings 提取 JSON）。
 * 若失败，回退到用 Playwright 打开页面读 localStorage。
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

export interface DeepSeekCredential {
  /** Bearer token（userToken.value，64 字符） */
  token: string;
  /** 设备 id（x-device-id） */
  deviceId: string;
  /** settings JWT（可选） */
  settingsJwt?: string;
  /** 提取时间 */
  savedAt: string;
  /** 来源 */
  source: string;
}

export function profileDir(): string {
  const env = (process.env["DEEPSEEK_CHROME_PROFILE"] ?? "").trim();
  if (env) return env;
  const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-deepseek", "chrome-profile");
}

export function credentialPath(): string {
  const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-deepseek", "credential.json");
}

export function loadCredential(): DeepSeekCredential | null {
  try {
    const raw = fs.readFileSync(credentialPath(), "utf8");
    const c = JSON.parse(raw) as Partial<DeepSeekCredential>;
    if (!c.token) return null;
    return {
      token: c.token,
      deviceId: c.deviceId ?? "",
      settingsJwt: c.settingsJwt,
      savedAt: c.savedAt ?? "",
      source: c.source ?? "file",
    };
  } catch {
    return null;
  }
}

export function saveCredential(c: DeepSeekCredential): void {
  const p = credentialPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(c, null, 2), "utf8");
}

export function credUsable(c: DeepSeekCredential | null): boolean {
  return !!c && c.token.length >= 20;
}

// ==================== 从 leveldb 提取 ====================

/** 找到所有 profile 的 Local Storage/leveldb 目录（Default / Profile N） */
function findLeveldbDirs(): string[] {
  const root = profileDir();
  const out: string[] = [];
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name !== "Default" && !e.name.startsWith("Profile ")) continue;
    const d = path.join(root, e.name, "Local Storage", "leveldb");
    if (fs.existsSync(d)) out.push(d);
  }
  return out;
}

/**
 * 从 profile 的 leveldb 中提取 userToken 与 device-id。
 * 不需要解密（这些是 localStorage 明文，非 cookie 的 DPAPI 加密）。
 */
export function extractFromProfile(): DeepSeekCredential | null {
  const dirs = findLeveldbDirs();
  if (!dirs.length) return null;

  const files: string[] = [];
  for (const d of dirs) {
    for (const f of fs.readdirSync(d)) {
      if (f.endsWith(".ldb") || f.endsWith(".log")) files.push(path.join(d, f));
    }
  }

  let token = "";
  let deviceId = "";
  let settingsJwt = "";

  for (const f of files) {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(f);
    } catch {
      continue;
    }
    const s = buf.toString("latin1");

    // userToken 的 value 是 64 字符 base64 风格（含 / + =）
    // 在 leveldb 里形如:  ...userToken...{"value":"ucP9...","__version":...
    if (!token) {
      const m = s.match(/"value"\s*:\s*"([A-Za-z0-9+/=]{40,120})"/g);
      if (m) {
        // 取最后一个（最新的）
        const last = m[m.length - 1];
        const v = last.match(/"value"\s*:\s*"([A-Za-z0-9+/=]{40,120})"/);
        if (v) token = v[1];
      }
    }

    // device id：形如 deepseek-device-id:chat 后面跟 uuid
    if (!deviceId) {
      const m = s.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi);
      if (m) {
        // 优先取靠近 device-id 字样的；否则取第一个
        deviceId = m[0];
      }
    }

    // settingsJwt（JWT 三段式）
    if (!settingsJwt) {
      const m = s.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
      if (m) settingsJwt = m[0];
    }
  }

  if (!token) return null;
  return {
    token,
    deviceId,
    settingsJwt: settingsJwt || undefined,
    savedAt: new Date().toISOString(),
    source: "leveldb",
  };
}

/** 提取并落盘 */
export function extractAndSave(): DeepSeekCredential | null {
  const c = extractFromProfile();
  if (c) saveCredential(c);
  return c;
}
