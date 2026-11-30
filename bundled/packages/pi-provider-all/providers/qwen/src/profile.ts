/**
 * profile.ts — 千问专用 Chrome profile 路径管理
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

/** 默认 profile 目录：%LOCALAPPDATA%\pi-provider-qwen\chrome-profile */
export function profileDir(): string {
  const env = (process.env["QWEN_CHROME_PROFILE"] ?? "").trim();
  if (env) return env;
  const base =
    process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
  return path.join(base, "pi-provider-qwen", "chrome-profile");
}

export function profileExists(): boolean {
  const d = profileDir();
  return fs.existsSync(path.join(d, "Default", "Network", "Cookies")) || fs.existsSync(d);
}

/** 状态目录（auth marker / 凭据文件等） */
export function stateDir(): string {
  return path.dirname(profileDir());
}
