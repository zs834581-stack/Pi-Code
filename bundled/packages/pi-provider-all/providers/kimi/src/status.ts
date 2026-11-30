/**
 * Kimi 状态文本组装（/kimi.status 用）。
 *
 * 拆成独立模块是为了可单测：status 行包含「节流配置 + 电路状态」，
 * 这是封控规避层（路线 A）对用户的可见回执——用户能确认当前生效的
 * 最小间隔 / 并发 / 熔断阈值，以及当前是否处于熔断态。
 */

import os from 'node:os'
import path from 'node:path'
import { kimiThrottleView } from './stream.ts'

/** 生成 /kimi.status 的节流 + 电路行。 */
export function kimiThrottleStatusLines(): string[] {
  const { config, circuit } = kimiThrottleView()
  const trippedNote = circuit.tripped ? '（熔断已触发，停止重试）' : ''
  return [
    `节流  最小间隔 ${config.minIntervalMs}ms · 最大并发 ${config.maxConcurrency} · 退避 ${config.backoffBaseMs}→${config.backoffMaxMs}ms`,
    `熔断  连续失败 ${circuit.consecutiveFailures}/${config.circuitTripFailures}${trippedNote}`,
  ]
}

/** 测试与 index.ts 统一入口：返回节流 + 电路状态行。 */
export function kimiStatusLines(): string[] {
  return kimiThrottleStatusLines()
}

/** 插件状态目录（marker / 凭据） */
export function stateDirOf(): string {
  const base = process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'pi-provider-kimi')
}
