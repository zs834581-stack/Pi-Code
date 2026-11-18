/**
 * paths.ts — 统一的状态目录解析（跨平台）
 *
 * 之前 LOCALAPPDATA 硬编码在 credential/risk/session/index 四处，
 * macOS/Linux 会生成 ~/AppData/Local 这种怪路径。这里统一处理：
 *   Windows: %LOCALAPPDATA%\pi-provider-deepseek
 *   macOS:   ~/Library/Application Support/pi-provider-deepseek
 *   Linux:   $XDG_STATE_HOME/pi-provider-deepseek 或 ~/.local/state/pi-provider-deepseek
 */
import path from "node:path";
import fs from "node:fs";
import { homedir, platform } from "node:os";
export const APP_DIR_NAME = "pi-provider-deepseek";
export function stateDir() {
    const p = platform();
    if (p === "win32") {
        const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
        return path.join(base, APP_DIR_NAME);
    }
    if (p === "darwin") {
        return path.join(homedir(), "Library", "Application Support", APP_DIR_NAME);
    }
    // Linux / 其它 Unix
    const base = process.env["XDG_STATE_HOME"] ?? path.join(homedir(), ".local", "state");
    return path.join(base, APP_DIR_NAME);
}
/** Chromium profile 专用目录（保留 env 覆盖能力） */
export function chromeProfileDir() {
    const env = (process.env["DEEPSEEK_CHROME_PROFILE"] ?? "").trim();
    if (env)
        return env;
    return path.join(stateDir(), "chrome-profile");
}
/**
 * 原子写 JSON 状态文件：先写临时文件再 rename，
 * 避免两个进程/中途崩溃时留下半个 JSON。
 */
export function writeJsonAtomic(file, data, mode) {
    const tmp = file + ".tmp." + process.pid;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const opts = { encoding: "utf8" };
        if (mode !== undefined)
            opts.mode = mode;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), opts);
        if (mode !== undefined) {
            try {
                fs.chmodSync(tmp, mode);
            }
            catch { }
        }
        fs.renameSync(tmp, file);
    }
    catch {
        try {
            fs.unlinkSync(tmp);
        }
        catch { }
        throw new Error("写入状态文件失败: " + file);
    }
}
