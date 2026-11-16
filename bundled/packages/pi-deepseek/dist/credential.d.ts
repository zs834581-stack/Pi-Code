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
export declare function profileDir(): string;
export declare function credentialPath(): string;
export declare function loadCredential(): DeepSeekCredential | null;
export declare function saveCredential(c: DeepSeekCredential): void;
export declare function credUsable(c: DeepSeekCredential | null): boolean;
/**
 * 从 profile 的 leveldb 中提取 userToken 与 device-id。
 * 不需要解密（这些是 localStorage 明文，非 cookie 的 DPAPI 加密）。
 */
export declare function extractFromProfile(): DeepSeekCredential | null;
/** 提取并落盘 */
export declare function extractAndSave(): DeepSeekCredential | null;
