import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kimiStatusLines } from '../src/status.ts'

test('status lines include throttle config + circuit state', () => {
  const lines = kimiStatusLines()
  const joined = lines.join('\n')
  assert.ok(/节流|throttle|minInterval|最小间隔/i.test(joined), 'expected throttle config in status, got:\n' + joined)
  assert.ok(/熔断|circuit|consecutive|连续失败/i.test(joined), 'expected circuit state in status, got:\n' + joined)
})
