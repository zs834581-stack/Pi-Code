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

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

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

interface WasmExports {
  memory: WebAssembly.Memory;
  wasm_solve: (
    stack: number,
    a: number,
    b: number,
    c: number,
    d: number,
    difficulty: number
  ) => void;
  wasm_deepseek_hash_v1: (...args: number[]) => unknown;
  __wbindgen_add_to_stack_pointer: (delta: number) => number;
  __wbindgen_export_0: (len: number, flag: number) => number;
  __wbindgen_export_1: unknown;
  __wbindgen_export_2: unknown;
}

let cached: WasmExports | null = null;

/** 默认 wasm 路径（随插件分发） */
export function defaultWasmPath(): string {
  // dist/pow.js → ../assets/pow.wasm；src/pow.ts → ../assets/pow.wasm
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "..", "assets", "pow.wasm");
}

async function loadWasm(wasmPath?: string): Promise<WasmExports> {
  if (cached) return cached;
  const p = wasmPath || defaultWasmPath();
  const buf = fs.readFileSync(p);
  const { instance } = await WebAssembly.instantiate(buf, {});
  cached = instance.exports as unknown as WasmExports;
  return cached;
}

/**
 * 求解 PoW。
 * @returns answer 数值；无解时抛错
 */
export async function solvePow(challenge: PowChallenge, checkExpiry = true): Promise<number> {
  // 过期检查：服务端下发的挑战有效期 5 分钟，过期后算力白费。
  // checkExpiry=false 供算法回归测试使用（历史 fixture 的 expire_at 必然已过去）。
  if (checkExpiry && typeof challenge.expire_at === "number" && challenge.expire_at <= Date.now()) {
    throw new Error(`PoW 挑战已过期（expire_at=${challenge.expire_at}）`);
  }
  const wasm = await loadWasm();
  const enc = new TextEncoder();

  // prefix = salt + "_" + expireAt + "_"
  const prefix = `${challenge.salt}_${challenge.expire_at}_`;

  const chBytes = enc.encode(challenge.challenge);
  const pfBytes = enc.encode(prefix);

  const stack = wasm.__wbindgen_add_to_stack_pointer(-16);
  try {
    const chPtr = wasm.__wbindgen_export_0(chBytes.length, 1) >>> 0;
    new Uint8Array(wasm.memory.buffer, chPtr, chBytes.length).set(chBytes);

    const pfPtr = wasm.__wbindgen_export_0(pfBytes.length, 1) >>> 0;
    new Uint8Array(wasm.memory.buffer, pfPtr, pfBytes.length).set(pfBytes);

    wasm.wasm_solve(stack, chPtr, chBytes.length, pfPtr, pfBytes.length, challenge.difficulty);

    const dv = new DataView(wasm.memory.buffer);
    const status = dv.getInt32(stack, true);
    const value = dv.getFloat64(stack + 8, true);
    if (status === 0) {
      throw new Error(
        `PoW 无解（challenge=${challenge.challenge.slice(0, 16)}… difficulty=${challenge.difficulty}）`
      );
    }
    return value;
  } finally {
    wasm.__wbindgen_add_to_stack_pointer(16);
  }
}

/** 构造 x-ds-pow-response header 值（base64 JSON） */
export function buildPowHeader(challenge: PowChallenge, answer: number): string {
  const payload: PowAnswer = {
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer,
    signature: challenge.signature,
    target_path: challenge.target_path,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

/** 一步到位：求解并返回 header 值 */
export async function createPowHeader(challenge: PowChallenge): Promise<string> {
  const answer = await solvePow(challenge);
  return buildPowHeader(challenge, answer);
}

/** 计算稳定的 sha256（用于设备指纹/调试，不用于 PoW） */
export function sha256Hex(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}
