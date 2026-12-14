// index.ts: registerProvider is called with an oauth block (login card).
import test from 'node:test'
import assert from 'node:assert/strict'

const PROVIDER_ID = 'kimi'

function fakeApi() {
  const registrations: Array<{ id: string; config: any }> = []
  const commands: string[] = []
  const api = {
    registerProvider(id: string, config: any) {
      registrations.push({ id, config })
    },
    registerCommand(name: string) {
      commands.push(name)
    },
    registerShortcut() {},
  }
  return { api, registrations, commands }
}

test('extension registers the kimi provider with an oauth login entry', async () => {
  const mod = await import('../src/index.ts')
  const { api, registrations, commands } = fakeApi()
  await mod.default(api as any)
  const kimi = registrations.find(r => r.id === PROVIDER_ID)
  assert.ok(kimi, 'kimi provider registered')
  assert.equal(kimi.id, PROVIDER_ID)
  // the login card requires an oauth block with login + getApiKey
  assert.ok(kimi.config.oauth, 'provider exposes an oauth block (login entry)')
  assert.equal(typeof kimi.config.oauth.login, 'function')
  assert.equal(typeof kimi.config.oauth.getApiKey, 'function')
  assert.equal(typeof kimi.config.oauth.refreshToken, 'function')
  // login entry command available
  assert.ok(commands.includes('kimi.login'), '/kimi.login command registered')
})

test('oauth login returns a pi-persisted credential shape when signed in', async () => {
  const { kimiStatus } = await import('../src/credential.ts')
  const mod = await import('../src/index.ts')
  const { api, registrations } = fakeApi()
  await mod.default(api as any)
  const kimi = registrations.find(r => r.id === PROVIDER_ID)!
  // When the desktop IS signed in, login resolves to a credential pi can persist.
  // (This machine has a live Kimi desktop session; guard on kimiStatus.)
  if (!kimiStatus().signedIn) {
    // Not signed in here: login must surface the reason via onAuth then throw.
    let sawAuth = false
    try { await kimi.config.oauth.login({ onAuth: () => { sawAuth = true }, onProgress: () => {} }) }
    catch { /* expected */ }
    assert.ok(sawAuth, 'onAuth reported before login failed when not signed in')
    return
  }
  const cred = await kimi.config.oauth.login({ onAuth: () => {}, onProgress: () => {} })
  assert.equal(typeof cred.access, 'string')
  assert.equal(typeof cred.refresh, 'string')
  assert.equal(typeof cred.expires, 'number')
  // getApiKey pulls the access token (what pi puts on the wire as Bearer).
  assert.equal(kimi.config.oauth.getApiKey(cred), cred.access)
})
