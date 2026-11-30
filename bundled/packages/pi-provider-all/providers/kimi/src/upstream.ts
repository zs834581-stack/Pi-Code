/**
 * Kimi chat gateway (OpenAI-compatible) — `agent-gw.kimi.com/coding/v1`.
 *
 * The gateway authenticates with the desktop-app-provisioned `kimiCode.apiKey`
 * (`sk-kimi-...`), NOT the user's web token. Verified live:
 *   POST {base}/chat/completions
 *   Authorization: Bearer sk-kimi-...
 *   body: OpenAI chat-completions JSON   →   200 + streamed/plain reply
 *
 * `base` is read from the daimon config (`credentials.kimiCode.baseUrl`); the
 * default is the observed `https://agent-gw.kimi.com/coding/v1`.
 */

import { readKimiCodeCredential } from './daimon.ts'
import type { KimiCodeCredential } from './daimon.ts'
import { kimiStaticHeaders } from './identity.ts'

/** Default base when the daimon config omits one. */
export const KIMI_CHAT_BASE_DEFAULT = 'https://agent-gw.kimi.com/coding/v1'

export interface KimiUpstream {
  baseUrl: string
  /**
   * Headers for a chat request. The real `sk-kimi` key goes in `Authorization`;
   * pi-ai's openai-completions layer still requires *some* `apiKey`, so callers
   * pass a placeholder and these headers override it on the wire.
   */
  chatHeaders: Record<string, string>
  sourcePath: string
}

export function resolveKimiUpstream(): KimiUpstream {
  let cred: KimiCodeCredential
  try {
    cred = readKimiCodeCredential()
  } catch {
    // No readable credential: expose the default base so a manual
    // KIMI_CODE_API_KEY env (see index.ts) can still drive the gateway.
    cred = {
      apiKey: (process.env['KIMI_CODE_API_KEY'] ?? '').trim(),
      baseUrl: KIMI_CHAT_BASE_DEFAULT,
      sourcePath: '(env KIMI_CODE_API_KEY)',
      source: 'config',
    }
  }
  const baseUrl = cred.baseUrl.replace(/\/+$/, '')
  const apiKey = cred.apiKey
  // 恒定身份头（device-id/session-id 等，从本机凭据派生），所有请求复用同一组，
  // 避免请求间身份跳变触发反欺诈。不含动态 shield-data。
  const identity = kimiStaticHeaders()
  return {
    baseUrl,
    chatHeaders:
      apiKey !== ''
        ? {
            ...identity,
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
          }
        : {
            ...identity,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
          },
    sourcePath: cred.sourcePath,
  }
}
