import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveKimiUpstream } from '../src/upstream.ts'

test('chatHeaders include stable msh identity + bearer', () => {
  const u = resolveKimiUpstream()
  const h = u.chatHeaders
  assert.ok(typeof h['Authorization'] === 'string' && h['Authorization'].startsWith('Bearer '), 'need bearer')
  // 有本机 key 时身份头应存在（无 key 走 env 兜底时也可能空，故仅在存在时校验）
  if (h['Authorization'] !== 'Bearer ') {
    assert.ok(h['x-msh-device-id'] !== undefined, 'identity header expected when key present')
    assert.equal(h['x-msh-version'], '3.2.27')
    assert.ok(h['Accept']?.includes('event-stream'))
  }
})
