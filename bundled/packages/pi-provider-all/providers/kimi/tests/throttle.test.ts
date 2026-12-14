import { test } from 'node:test'
import assert from 'node:assert/strict'
import { throttleConfigFromEnv, KimiThrottle, KimiCircuitOpenError } from '../src/throttle.ts'

function setEnv(key: string, val: string | undefined): () => void {
  const prev = process.env[key]
  if (val === undefined) delete process.env[key]
  else process.env[key] = val
  return () => {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
}

test('env override is ignored when non-numeric, falls back to default', () => {
  const restore = setEnv('KIMI_MIN_INTERVAL_MS', 'not-a-number')
  try {
    const c = throttleConfigFromEnv()
    assert.equal(c.minIntervalMs, 2000)
  } finally {
    restore()
  }
})

test('env override applies when valid', () => {
  const restore = setEnv('KIMI_MIN_INTERVAL_MS', '1500')
  try {
    const c = throttleConfigFromEnv()
    assert.equal(c.minIntervalMs, 1500)
  } finally {
    restore()
  }
})

test('serializes calls with >= minInterval gap', async () => {
  const t = new KimiThrottle({ minIntervalMs: 200, backoffBaseMs: 10, backoffMaxMs: 50, circuitTripFailures: 5, maxConcurrency: 1 })
  const starts: number[] = []
  await Promise.all([1, 2, 3].map(() => t.run(async () => { starts.push(Date.now()); return true })))
  const gaps = starts.slice(1).map((s, i) => s - starts[i])
  // 允许轻微抖动（节流里加了 ±15% jitter，且 Date.now 有系统开销），
  // 但必须明显 > 0 证明没有零间隔连发。
  assert.ok(gaps.every(g => g >= 120), 'expected >= ~minInterval*0.6 gaps, got ' + JSON.stringify(gaps))
})

test('circuit trips after N failures then stops executing fn', async () => {
  const t = new KimiThrottle({ minIntervalMs: 1, backoffBaseMs: 1, backoffMaxMs: 2, circuitTripFailures: 2, maxConcurrency: 1 })
  let attempts = 0
  const fail = async () => { attempts++; throw new Error('boom') }
  for (let i = 0; i < 2; i++) {
    try { await t.run(fail) } catch { /* expected */ }
  }
  assert.equal(attempts, 2, 'expected exactly 2 attempts before trip, got ' + attempts)
  // third call must not execute fn (circuit open)
  let ranThird = false
  try { await t.run(async () => { ranThird = true }) } catch (e) {
    assert.ok(e instanceof KimiCircuitOpenError, 'expected circuit-open error, got ' + (e as Error).message)
  }
  assert.equal(ranThird, false, 'fn must not run after circuit tripped')
})
