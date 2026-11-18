/**
 * paths.ts — 统一的状态目录解析（跨平台）
 *
 * 之前 LOCALAPPDATA 硬编码在 credential/risk/session/index 四处，
 * macOS/Linux 会生成 ~/AppData/Local 这种怪路径。这里统一处理：
 *   Windows: %LOCALAPPDATA%\pi-provider-deepseek
 *   macOS:   ~/Library/Application Support/pi-provider-deepseek
 *   Linux:   $XDG_STATE_HOME/pi-provider-deepseek 或 ~/.local/state/pi-provider-deepseek
 */
export declare const APP_DIR_NAME = "pi-provider-deepseek";
export declare function stateDir(): string;
/** Chromium profile 专用目录（保留 env 覆盖能力） */
export declare function chromeProfileDir(): string;
/**
 * 原子写 JSON 状态文件：先写临时文件再 rename，
 * 避免两个进程/中途崩溃时留下半个 JSON。
 */
export declare function writeJsonAtomic(file: string, data: unknown, mode?: number): void;
