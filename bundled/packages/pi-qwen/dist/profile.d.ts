/**
 * profile.ts — 千问专用 Chrome profile 路径管理
 */
/** 默认 profile 目录：%LOCALAPPDATA%\pi-provider-qwen\chrome-profile */
export declare function profileDir(): string;
export declare function profileExists(): boolean;
/** 状态目录（auth marker / 凭据文件等） */
export declare function stateDir(): string;
