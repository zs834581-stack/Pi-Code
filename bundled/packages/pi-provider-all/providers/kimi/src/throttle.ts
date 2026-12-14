/**
 * Kimi 客户端节流（封控规避 — 路线 A）。
 *
 * 目标：把 chat 流量塑形成「像人、不像刷」：
 *   · 单并发（默认 maxConcurrency=1）—— 杜绝多工具调用并发穿过网关造成突发；
 *   · 请求间最小间隔（默认 2000ms ± 抖动）—— 杜绝零间隔猛打；
 *   · 连续失败熔断（默认 circuitTripFailures=5）—— key 失效时停止重试，
 *     不再把 key 顶死（401 由调用方判定为 key 失效，配合 reset() 自愈）。
 *
 * 所有参数经环境变量可配；非法值（非数字 / 0 / 负）一律回退保守默认值。
 */

export interface ThrottleConfig {
  /** 两次请求之间的最小间隔（毫秒）。 */
  minIntervalMs: number
  /** 指数退避基准（毫秒），由 stream 层在 401/429 后使用。 */
  backoffBaseMs: number
  /** 退避上限（毫秒）。 */
  backoffMaxMs: number
  /** 连续失败达到此数后熔断，不再执行 fn。 */
  circuitTripFailures: number
  /** 最大并发请求数（默认 1）。 */
  maxConcurrency: number
}

const DEFAULTS: ThrottleConfig = {
  minIntervalMs: 2000,
  backoffBaseMs: 500,
  backoffMaxMs: 8000,
  circuitTripFailures: 5,
  maxConcurrency: 1,
}

function envInt(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw === undefined) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** 从环境变量读取节流配置；任何非法值回退到 DEFAULTS 对应项。 */
export function throttleConfigFromEnv(): ThrottleConfig {
  return {
    minIntervalMs: envInt('KIMI_MIN_INTERVAL_MS', DEFAULTS.minIntervalMs),
    backoffBaseMs: envInt('KIMI_BACKOFF_BASE_MS', DEFAULTS.backoffBaseMs),
    backoffMaxMs: envInt('KIMI_BACKOFF_MAX_MS', DEFAULTS.backoffMaxMs),
    circuitTripFailures: envInt('KIMI_CIRCUIT_TRIP_FAILURES', DEFAULTS.circuitTripFailures),
    maxConcurrency: envInt('KIMI_MAX_CONCURRENCY', DEFAULTS.maxConcurrency),
  }
}

/** 熔断后的错误：调用方应停止重试（通常改为提示用户刷新凭据）。 */
export class KimiCircuitOpenError extends Error {
  constructor(message = 'kimi circuit open: too many consecutive failures') {
    super(message)
    this.name = 'KimiCircuitOpenError'
  }
}

/** 指数退避建议（供调用方在失败后用 await sleep 实现），受 backoffMaxMs 约束。 */
export function backoffDelay(cfg: ThrottleConfig, consecutiveFailures: number): number {
  const raw = cfg.backoffBaseMs * Math.pow(2, Math.max(0, consecutiveFailures - 1))
  return Math.min(raw, cfg.backoffMaxMs)
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class KimiThrottle {
  private readonly cfg: ThrottleConfig
  private tail: Promise<unknown> = Promise.resolve()
  private lastDoneAt = 0
  private consecutiveFailures = 0
  private readonly jitter = 0.15 // ±15%

  constructor(cfg?: ThrottleConfig) {
    this.cfg = cfg ?? throttleConfigFromEnv()
  }

  /**
   * 串行执行 fn，保证两次完成之间至少间隔 minIntervalMs（含抖动）。
   * 熔断打开时直接抛 KimiCircuitOpenError，不再执行 fn。
   */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.consecutiveFailures >= this.cfg.circuitTripFailures) {
      throw new KimiCircuitOpenError()
    }
    const exec = this.tail.then(async () => {
      const now = Date.now()
      const elapsed = now - this.lastDoneAt
      const gap = this.cfg.minIntervalMs
      if (elapsed < gap) {
        const jitterMs = gap * this.jitter * (Math.random() * 2 - 1)
        await sleep(Math.max(0, gap - elapsed + jitterMs))
      }
      try {
        const result = await fn()
        this.consecutiveFailures = 0
        this.lastDoneAt = Date.now()
        return result
      } catch (e) {
        this.consecutiveFailures += 1
        this.lastDoneAt = Date.now()
        throw e
      }
    })
    this.tail = exec.catch(() => undefined)
    return (await exec) as T
  }

  /** 记录一次失败（供调用方在 run 之外判定 key 失效时调用）。 */
  noteFailure(): void {
    this.consecutiveFailures += 1
  }

  /** 记录一次成功（重置连续失败计数）。 */
  noteSuccess(): void {
    this.consecutiveFailures = 0
  }

  /** 重置熔断与计时状态（例如用户执行 /kimi.refresh 后）。 */
  reset(): void {
    this.consecutiveFailures = 0
    this.lastDoneAt = 0
    this.tail = Promise.resolve()
  }

  /** 当前配置快照（供 /kimi.status 展示）。 */
  configView(): ThrottleConfig {
    return { ...this.cfg }
  }

  /** 只读电路状态（供 /kimi.status 展示，不泄露内部实现）。 */
  circuitState(): { consecutiveFailures: number; tripped: boolean } {
    return {
      consecutiveFailures: this.consecutiveFailures,
      tripped: this.consecutiveFailures >= this.cfg.circuitTripFailures,
    }
  }
}
