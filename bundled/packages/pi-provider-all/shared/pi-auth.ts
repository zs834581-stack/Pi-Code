/**
 * pi-auth.ts — 与 Pi 的 auth.json 双向同步
 *
 * 背景：Pi 设置面板的「断开连接」只删除 ~/.pi/agent/auth.json 里的条目，
 * 且 Pi 扩展 API 没有 auth 变更事件，插件收不到通知。
 *
 * 解决：
 *   1) isLinkedInPi()  —— 每次请求前检查 auth.json 里是否还有本 provider 条目
 *                          （按钮断开后返回 false → 插件立即报未登录）
 *   2) unlinkFromPi()  —— 插件 reset 时同步删除 auth.json 条目
 *                          （保证 /xxx.reset 也能彻底断开）
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

/** Pi 的 agent 目录：~/.pi/agent（可用 PI_AGENT_DIR 覆盖，便于测试） */
export function piAgentDir(): string {
  const env = (process.env["PI_AGENT_DIR"] ?? "").trim();
  if (env) return env;
  return path.join(homedir(), ".pi", "agent");
}

export function authJsonPath(): string {
  return path.join(piAgentDir(), "auth.json");
}

function readAuthFile(): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(authJsonPath(), "utf8");
    const j = JSON.parse(raw);
    return j && typeof j === "object" ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Pi 侧是否已为该 provider 建立凭据（即 UI 里显示"已配置"）。
 * 按钮断开后 auth.json 里条目消失 → 返回 false。
 */
export function isLinkedInPi(providerId: string): boolean {
  const a = readAuthFile();
  return Object.prototype.hasOwnProperty.call(a, providerId);
}

/**
 * 从 Pi 的 auth.json 中移除本 provider 条目。
 * 用于 /xxx.reset 时同步断开，保证与按钮断开效果一致。
 * @returns 是否真的删除了条目
 */
export function unlinkFromPi(providerId: string): boolean {
  const a = readAuthFile();
  if (!Object.prototype.hasOwnProperty.call(a, providerId)) return false;
  delete a[providerId];
  const p = authJsonPath();
  const tmp = p + ".tmp." + process.pid;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(a, null, 2), "utf8");
    fs.renameSync(tmp, p);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

/**
 * 记录"曾经在 Pi 里关联过"。用于区分两种情况：
 *   - 从未通过 Pi 登录（只用命令行登录）→ 不应拦截
 *   - 通过 Pi 登录后被按钮断开 → 应拦截
 */
export function linkMarkerPath(providerId: string, stateDir: string): string {
  return path.join(stateDir, "pi-linked-" + providerId + ".flag");
}

export function markLinked(providerId: string, stateDir: string): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(linkMarkerPath(providerId, stateDir), new Date().toISOString(), "utf8");
  } catch {
    /* ignore */
  }
}

export function wasLinked(providerId: string, stateDir: string): boolean {
  try {
    return fs.existsSync(linkMarkerPath(providerId, stateDir));
  } catch {
    return false;
  }
}

export function clearLinkMarker(providerId: string, stateDir: string): void {
  try {
    fs.unlinkSync(linkMarkerPath(providerId, stateDir));
  } catch {
    /* ignore */
  }
}

/**
 * 判断"Pi 面板断开了连接"：
 *   曾经在 Pi 关联过（有 marker），但现在 auth.json 里已无该 provider。
 */
export function isDisconnectedByPi(providerId: string, stateDir: string): boolean {
  return wasLinked(providerId, stateDir) && !isLinkedInPi(providerId);
}
