/**
 * pow.ts — DeepSeek PoW（工作量证明）求解
 *
 * 算法来源：DeepSeek 网页版 Worker（sha3_wasm_bg.7b9ca65ddd.wasm）
 * 调用约定复刻自 https://fe-static.deepseek.com/chat/static/37627.ebf6d8f55d.js
 *
 *   prefix = salt + "_" + expireAt + "_"
 *   answer = wasm_solve(challenge, prefix, difficulty)
 *
 * 已用两组真实抓包数据验证完全匹配（见 docs/recon.md）。
 */
export interface PowChallenge {
    algorithm: string;
    challenge: string;
    salt: string;
    signature: string;
    difficulty: number;
    expire_at: number;
    target_path: string;
}
export interface PowAnswer {
    algorithm: string;
    challenge: string;
    salt: string;
    answer: number;
    signature: string;
    target_path: string;
}
/** 默认 wasm 路径（随插件分发） */
export declare function defaultWasmPath(): string;
/**
 * 求解 PoW。
 * @returns answer 数值；无解时抛错
 */
export declare function solvePow(challenge: PowChallenge, checkExpiry?: boolean): Promise<number>;
/** 构造 x-ds-pow-response header 值（base64 JSON） */
export declare function buildPowHeader(challenge: PowChallenge, answer: number): string;
/** 一步到位：求解并返回 header 值 */
export declare function createPowHeader(challenge: PowChallenge): Promise<string>;
/** 计算稳定的 sha256（用于设备指纹/调试，不用于 PoW） */
export declare function sha256Hex(s: string): string;
