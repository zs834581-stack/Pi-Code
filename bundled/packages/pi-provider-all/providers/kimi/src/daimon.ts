/**
 * Daimon (Kimi's built-in kimi-code agent) credential reader.
 *
 * The chat gateway `agent-gw.kimi.com/coding/v1` does NOT accept the user's
 * web access_token — it needs a server-issued `kimiCode.apiKey` (`sk-kimi-...`).
 * That key is provisioned by the desktop app's DaimonProvision flow and
 * persisted, in plaintext, at:
 *
 *   <shareDir>/daimon/config.json  → credentials.kimiCode.{apiKey, baseUrl}
 *   <shareDir>/daimon/kimi-code-key.json → keys[0].apiKey  (fallback)
 *
 * The shareDir itself is declared by the desktop app at
 *   <kimiDataDir>/daimon-storage.json  →  "shareDir"
 * (observed: D:\KimiData\daimon-share). We only READ these files; the desktop
 * app owns the key and rotates it. No third party is ever contacted.
 */

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { kimiDataDir } from './credential.ts'

/** Environment override so a relocated install / test can point elsewhere. */
export const KIMI_SHARE_DIR_ENV = 'KIMI_SHARE_DIR'

export interface KimiCodeCredential {
  apiKey: string
  baseUrl: string
  sourcePath: string
  /** Whether the key came from config.json (primary) or the key file (fallback). */
  source: 'config' | 'key-file'
}

interface DaimonConfig {
  credentials?: {
    kimiCode?: {
      apiKey?: string
      baseUrl?: string
    }
  }
}

interface KimiCodeKeyFile {
  version?: number
  keys?: { userId?: string; apiKey?: string; keyId?: string }[]
}

const KIMI_CODE_FALLBACK_BASE = 'https://agent-gw.kimi.com/coding/v1'

/** Resolve the daimon shareDir. Honours the env override; else reads the desktop
 *  app's daimon-storage.json. Returns undefined when not discoverable. */
export function resolveKimiShareDir(): string | undefined {
  const override = (process.env[KIMI_SHARE_DIR_ENV] ?? '').trim()
  if (override !== '') return override
  const storage = join(kimiDataDir(), 'daimon-storage.json')
  if (!existsSync(storage)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(storage, 'utf8'))
    if (typeof parsed === 'object' && parsed !== null) {
      const dir = (parsed as Record<string, unknown>)['shareDir']
      if (typeof dir === 'string' && dir.trim() !== '') return dir.trim()
    }
  } catch {
    return undefined
  }
  return undefined
}

/** Read the `kimiCode` credential. Throws a descriptive error when absent. */
export function readKimiCodeCredential(): KimiCodeCredential {
  const shareDir = resolveKimiShareDir()
  if (shareDir === undefined) {
    throw new Error(
      'kimi: cannot locate the daimon share dir — set KIMI_SHARE_DIR or sign into Kimi desktop so it creates daimon-storage.json',
    )
  }

  // Primary: config.json → credentials.kimiCode
  const configPath = join(shareDir, 'daimon', 'config.json')
  if (existsSync(configPath)) {
    try {
      const cfg: DaimonConfig = JSON.parse(readFileSync(configPath, 'utf8'))
      const kc = cfg.credentials?.kimiCode
      if (kc && typeof kc.apiKey === 'string' && kc.apiKey.trim() !== '') {
        return {
          apiKey: kc.apiKey.trim(),
          baseUrl:
            typeof kc.baseUrl === 'string' && kc.baseUrl.trim() !== ''
              ? kc.baseUrl.trim()
              : KIMI_CODE_FALLBACK_BASE,
          sourcePath: configPath,
          source: 'config',
        }
      }
    } catch {
      /* fall through to the key file */
    }
  }

  // Fallback: kimi-code-key.json → keys[0].apiKey
  const keyPath = join(shareDir, 'daimon', 'kimi-code-key.json')
  if (existsSync(keyPath)) {
    try {
      const kf: KimiCodeKeyFile = JSON.parse(readFileSync(keyPath, 'utf8'))
      const first = kf.keys?.find(k => typeof k?.apiKey === 'string' && k.apiKey.trim() !== '')
      if (first?.apiKey !== undefined) {
        return {
          apiKey: first.apiKey.trim(),
          baseUrl: KIMI_CODE_FALLBACK_BASE,
          sourcePath: keyPath,
          source: 'key-file',
        }
      }
    } catch {
      /* ignore */
    }
  }

  throw new Error(
    `kimi: no kimiCode.apiKey found under ${shareDir} (looked at config.json and kimi-code-key.json) — start Kimi desktop once so DaimonProvision provisions the key`,
  )
}

/** Non-throwing status view for `/kimi.status`. */
export function kimiCodeStatus():
  | { available: true; sourcePath: string; source: 'config' | 'key-file'; baseUrl: string; apiKeyPrefix: string; userId?: string }
  | { available: false; reason: string } {
  try {
    const cred = readKimiCodeCredential()
    const shareDir = resolveKimiShareDir()
    let userId: string | undefined
    if (shareDir !== undefined) {
      const keyPath = join(shareDir, 'daimon', 'kimi-code-key.json')
      if (existsSync(keyPath)) {
        try {
          const kf: KimiCodeKeyFile = JSON.parse(readFileSync(keyPath, 'utf8'))
          const first = kf.keys?.find(k => typeof k?.apiKey === 'string' && k.apiKey.trim() !== '')
          if (first?.userId !== undefined) userId = first.userId
        } catch {
          /* ignore */
        }
      }
    }
    return {
      available: true,
      sourcePath: cred.sourcePath,
      source: cred.source,
      baseUrl: cred.baseUrl,
      apiKeyPrefix: cred.apiKey.slice(0, 10) + '…',
      userId,
    }
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
