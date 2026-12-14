/**
 * Minimal endpoint prober for the Kimi coding gateway.
 *
 * Uses the plaintext access_token extracted from Kimi's Local Storage and
 * probes candidate endpoints, classifying each by HTTP status:
 *
 *   200 / 2xx  -> endpoint + auth both valid (rare on a raw probe)
 *   400        -> path valid, bad request shape (GOOD — we found the path)
 *   401 / 403  -> path valid, auth rejected (GOOD — path exists, token/UA off)
 *   404        -> path does not exist (BAD — try another)
 *   415 / 418  -> path valid, needs specific content-type / blocked
 *
 * Run:  node probe-kimi-endpoints.mjs
 *
 * It writes nothing. Pure GET/POST probes with the desktop UA. No refresh
 * flow, no shield-data — those are confirmed separately.
 */

import { readKimiDesktopCredential } from './src/credential.ts'

const token = () => {
  const c = readKimiDesktopCredential()
  if (!c.accessToken) throw new Error('no access token extracted')
  return c.accessToken.value
}

// Candidate endpoints, derived from the asar static analysis. The coding
// gateway base is `https://agent-gw.kimi.com/coding/v1`; the general API
// gateway is `https://www.kimi.com/apiv2`. Sub-paths are guessed — the
// probe exists to find which ones are real (401/400 vs 404).
const CANDIDATES: Array<{ url: string; note: string; method?: 'GET' | 'POST'; body?: unknown }> = [
  { url: 'https://agent-gw.kimi.com/coding/v1', note: 'coding base (GET should 405 if real)' },
  { url: 'https://agent-gw.kimi.com/coding/v1/models', note: 'model list' },
  { url: 'https://agent-gw.kimi.com/coding/v1/chat', note: 'chat' },
  { url: 'https://agent-gw.kimi.com/coding/v1/chat/completions', note: 'openai-compat chat' },
  { url: 'https://agent-gw.kimi.com/coding/v1/completions', note: 'completions' },
  { url: 'https://agent-gw.kimi.com/coding/v1/completion', note: 'completion' },
  { url: 'https://agent-gw.kimi.com/coding/v1/infer', note: 'infer' },
  { url: 'https://agent-gw.kimi.com/coding/v1/messages', note: 'messages' },
  { url: 'https://agent-gw.kimi.com/coding/v1/runs', note: 'runs' },
  { url: 'https://agent-gw.kimi.com/coding/v1/stream', note: 'stream' },
  { url: 'https://agent-gw.kimi.com/coding/v1/agent', note: 'agent' },
  { url: 'https://agent-gw.kimi.com/coding/v1/kimi', note: 'kimi' },
  { url: 'https://agent-gw.kimi.com/coding/v1/health', note: 'health' },
  { url: 'https://agent-gw.kimi.com/coding/v1/ping', note: 'ping' },
  { url: 'https://agent-gw.kimi.com/coding', note: 'coding base v0' },
  { url: 'https://www.kimi.com/apiv2', note: 'apiv2 base' },
  { url: 'https://www.kimi.com/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscription', note: 'known-good apiv2 service (control)' },
]

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) kimi/3.2.27 chrome/130.0.0.0 Daimon/3.2.27 Desktop'

async function probe(
  target: { url: string; note: string; method?: string; body?: unknown },
  methodOverride?: 'GET' | 'POST',
): Promise<string> {
  const tok = token()
  const method = methodOverride ?? target.method ?? 'GET'
  const init: RequestInit = { method, redirect: 'manual', signal: AbortSignal.timeout(15000) }
  init.headers = {
    'User-Agent': DESKTOP_UA,
    'Accept': 'text/event-stream, application/json',
    'Authorization': `Bearer ${tok}`,
    'X-Msh-Agent-Type': 'desktop',
    'X-Msh-Version': '3.2.27',
  }
  if (method === 'POST') {
    init.body = JSON.stringify(target.body ?? { model: 'k3d1-agent', messages: [{ role: 'user', content: 'ping' }], stream: false })
    init.headers['Content-Type'] = 'application/json'
  }
  try {
    const res = await fetch(target.url, init)
    const text = await res.text()
    const preview = text.slice(0, 160).replace(/\s+/g, ' ')
    return `${res.status} ${method} ${new URL(target.url).pathname}  ${target.note}  | ${preview}`
  } catch (e) {
    return `ERR ${method} ${new URL(target.url).pathname}  ${target.note}  | ${String((e as Error).message).slice(0, 120)}`
  }
}

async function main() {
  const c = readKimiDesktopCredential()
  console.log(`[probe] token: ${c.accessToken.value.slice(0, 20)}…  exp: ${new Date(c.accessExpiresAtMs).toISOString()}`)
  console.log(`[probe] ${CANDIDATES.length} candidates, desktop UA, Msh headers\n`)
  const results: string[] = []
  for (const target of CANDIDATES) {
    const line = await probe(target)
    results.push(line)
    console.log(line)
  }

  // Round 2: POST the paths that returned 405 on GET (they need POST).
  const needPost = results
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => /^405/.test(r.split(' ')[0]))
    .map(({ i }) => CANDIDATES[i])
  if (needPost.length > 0) {
    console.log('\n=== round 2: POST the 405 paths ===')
    for (const target of needPost) {
      const line = await probe(target, 'POST')
      results.push(line)
      console.log(line)
    }
  }

  console.log('\n=== summary: real-looking (non-404, non-ERR) ===')
  for (const r of results) {
    const code = r.split(' ')[0]
    if (code !== '404' && !code.startsWith('ERR')) console.log('  ' + r)
  }
}

main().catch(e => {
  console.error('probe failed:', e)
  process.exit(1)
})
