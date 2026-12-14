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
import { stateDir, chromeProfileDir, writeJsonAtomic } from "./paths.js";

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
  return chromeProfileDir();
}

export function credentialPath(): string {
  return path.join(stateDir(), "credential.json");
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
  // Bug4：含 Bearer token，用原子写；Unix 下 0600 仅本人可读
  writeJsonAtomic(credentialPath(), c, 0o600);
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
  // Bug5：按 mtime 倒序，让最新写入的 leveldb 文件优先
  files.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
  });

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
      // Bug7：必须锚定 userToken key + leveldb 分隔符(\x01)，
      // 不能抓任意 "value"（会误取其它 key 的同长度值）
      // leveldb 的 key 前有 1-2 字节长度前缀（如 %），分隔符 \x01 后是 JSON 值
      const sep = String.fromCharCode(1);
      const anchored = new RegExp(
        'userToken[^A-Za-z0-9]{0,6}' + sep + '[^\"]{0,10}\"value\\":\\"([A-Za-z0-9+/=]{40,120})\"'
      );
      const m = s.match(anchored);
      if (m) token = m[1];
    }

    // device id：形如 deepseek-device-id:chat 后面跟 uuid
    if (!deviceId) {
      // Bug7：锚定 key 名，而非取文件里第一个 UUID
      const sep = String.fromCharCode(1);
      // key 前缀有二进制长度字节（可能截断为 "(-device-id:"），
      // 但仍锚定 "device-id" 字样，UUID 出现在其后 0-40 字节内
      const anchored = /device-id[\s\S]{0,40}?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
      const m = s.match(anchored);
      if (m) deviceId = m[1];
    }

    // settingsJwt（JWT 三段式）
    if (!settingsJwt) {
      const m = s.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
      if (m) settingsJwt = m[0];
    }
  }

  if (!token) {
    // Bug5：提取失败时输出诊断（而不是静默返回 null），便于排查 leveldb 编码变化
    try {
      const foundUserTokenWord = files.some((f) => {
        try { return fs.readFileSync(f, "latin1").includes("userToken"); } catch { return false; }
      });
      process.env.DEEPSEEK_EXTRACT_DEBUG &&
        console.error(
          `[deepseek] 凭据提取失败：扫描 ${files.length} 个 leveldb 文件，` +
            `userToken 字样${foundUserTokenWord ? "存在但格式不匹配" : "未找到"}。` +
            `若刚登录过，请确认 profile 路径：${profileDir()}`
        );
    } catch {}
    return null;
  }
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
