import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kimiStaticHeaders, kimiDeviceIdentity, KIMI_CLIENT_VERSION } from '../src/identity.ts'

function setEnv(key: string, val: string | undefined): () => void {
  const prev = process.env[key]
  if (val === undefined) delete process.env[key]
  else process.env[key] = val
  return () => {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
}

test('headers carry stable msh identity from local JWT', () => {
  const h = kimiStaticHeaders()
  // 凭据存在时（本机已登录 Kimi 桌面端）应带恒定身份头
  if (Object.keys(h).length === 0) return
  assert.equal(h['x-msh-version'], KIMI_CLIENT_VERSION)
  assert.equal(h['x-msh-device-id'], '7707485268424585989')
  assert.equal(h['x-msh-session-id'], '1730534545097952576')
  assert.equal(h['x-traffic-id'], 'crer4s33vddk9qt2961g')
  assert.equal(h['x-msh-platform'], 'windows')
})

test('missing credential yields empty headers, no throw', () => {
  const restore = setEnv('KIMI_DESKTOP_DATA_DIR', '/nonexistent/kimi-empty-' + Date.now())
  try {
    const h = kimiStaticHeaders()
    assert.equal(JSON.stringify(h), '{}')
    const id = kimiDeviceIdentity()
    assert.equal(id.deviceId, undefined)
    assert.equal(id.sessionId, undefined)
    assert.equal(id.userId, undefined)
  } finally {
    restore()
  }
})

test('identity parses correct fields from JWT', () => {
  const id = kimiDeviceIdentity()
  if (Object.keys(id).length === 0) return // 凭据缺失则跳过值断言
  assert.equal(id.deviceId, '7707485268424585989')
  assert.equal(id.sessionId, '1730534545097952576')
  assert.equal(id.userId, 'crer4s33vddk9qt2961g')
})
