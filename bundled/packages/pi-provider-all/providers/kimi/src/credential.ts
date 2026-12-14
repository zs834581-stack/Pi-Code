/**
 * Kimi desktop credential extraction.
 *
 * Unlike WorkBuddy (single JSON file + AES-GCM envelope + at-rest key via
 * Electron IPC), Kimi stores its tokens in PLAINTEXT in the Chromium-style
 * Local Storage leveldb:
 *
 *   <Roaming>/kimi-desktop/Local Storage/leveldb/*.log
 *
 *   keys:  _https://www.kimi.com\x01access_token
 *          _https://www.kimi.com\x01refresh_token
 *
 * No DPAPI / safeStorage / linked-binding is needed to read them — the
 * leveldb log is plain bytes. `safeStorage.v1` (bridge-store/token-store.json)
 * is a SEPARATE encrypted store; we deliberately do NOT depend on it.
 *
 * The access_token is a short-lived JWT (HS512, ~15 min). The refresh_token
 * is a longer-lived JWT. We expose both so the gateway layer can refresh.
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** Kimi desktop app data dir (honours an override for tests/relocation). */
export const KIMI_DESKTOP_DATA_ENV = 'KIMI_DESKTOP_DATA_DIR'

export function kimiDataDir(): string {
  const override = (process.env[KIMI_DESKTOP_DATA_ENV] ?? '').trim()
  if (override !== '') return override
  const home = homedir()
  switch (process.platform) {
    case 'win32': {
      // Roaming lives at <profile>/AppData/Roaming (profile root), NOT under
      // Local — LOCALAPPDATA is AppData/Local, a sibling. Kimi's Chromium
      // data (Local Storage leveldb, kimi-agent cache) is in Roaming.
      const appData = process.env['APPDATA']
      const roaming =
        appData !== undefined && appData.trim() !== ''
          ? appData.trim()
          : join(home, 'AppData', 'Roaming')
      return join(roaming, 'kimi-desktop')
    }
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'kimi-desktop')
    default:
      // Linux: Kimi desktop is Windows/macOS-first; fall back to XDG.
      const xdg = process.env['XDG_CONFIG_HOME']
      return join(
        xdg !== undefined && xdg.trim() !== ''
          ? xdg.trim()
          : join(home, '.config'),
        'kimi-desktop',
      )
  }
}

/** Candidate Local Storage leveldb directories, in probe order. */
export function kimiLocalStorageCandidates(): string[] {
  const base = join(kimiDataDir(), 'Local Storage', 'leveldb')
  return [base]
}

export interface KimiToken {
  value: string
  header: Record<string, unknown>
  payload: Record<string, unknown>
}

export interface KimiCredential {
  accessToken: KimiToken
  refreshToken: KimiToken | undefined
  /** Account-level metadata pulled from the access_token payload. */
  userId: string
  deviceId: string
  region: string
  membershipLevel: number | undefined
  /** Epoch ms; 0 when absent. */
  accessExpiresAtMs: number
  /** The source file the tokens were read from. */
  sourcePath: string
  /** When the source was last modified, ms. */
  sourceMtimeMs: number
}

function decodeJwsSegment(segment: string): Record<string, unknown> {
  const json = Buffer.from(segment, 'base64url').toString('utf8')
  const parsed: unknown = JSON.parse(json)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('kimi: JWT segment is not a JSON object')
  }
  return parsed as Record<string, unknown>
}

export function parseKimiJwt(token: string, label: string): KimiToken {
  const parts = token.split('.')
  if (parts.length < 2) throw new Error(`kimi: ${label} is not a JWT`)
  const header = decodeJwsSegment(parts[0])
  const payload = decodeJwsSegment(parts[1])
  return { value: token, header, payload }
}

/** The newest leveldb log/ldb file in a directory, or undefined. */
function newestLeveldbFile(dir: string): string | undefined {
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return undefined
  }
  const candidates = files.filter(f => f.endsWith('.log') || f.endsWith('.ldb'))
  if (candidates.length === 0) return undefined
  let best: string | undefined
  let bestMtime = -1
  for (const name of candidates) {
    const full = join(dir, name)
    let mtime: number
    try {
      mtime = statSync(full).mtimeMs
    } catch {
      continue
    }
    if (mtime > bestMtime) {
      bestMtime = mtime
      best = full
    }
  }
  return best
}

/**
 * Scan a leveldb log's raw bytes for `key\x01<field>`. Kimi's Local Storage
 * encodes each entry as `<url>\x01<name>` followed by the value; tokens are
 * bare JWTs. We take the LAST (newest) occurrence of each field.
 */
function extractPlainTokens(raw: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  const text = raw.toString('latin1')
  // Kimi keys are `_https://www.kimi.com\x00\x01<name>` + value frame
  // `<len>\x04\x01<jwt>`. Anchor on `\x01<name>` so access/refresh tokens
  // stay strictly scoped and never cross-match.
  const fields: string[] = ['access_token', 'refresh_token']
  for (const name of fields) {
    const re = new RegExp('\\x01' + name + '(?:\\xBC|\\xBD)\\x04\\x01([A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,})', 'gs')
    let last: string | undefined
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      last = m[1]
    }
    if (last !== undefined) out.set(name, last)
  }
  return out
}


/** Read Kimi's plaintext tokens from Local Storage. Throws if absent. */
export function readKimiDesktopCredential(): KimiCredential {
  let sourcePath: string | undefined
  let tokens: Map<string, string> | undefined
  for (const dir of kimiLocalStorageCandidates()) {
    if (!existsSync(dir)) continue
    const file = newestLeveldbFile(dir)
    if (file === undefined) continue
    const raw = readFileSync(file)
    const found = extractPlainTokens(raw)
    if (found.has('access_token')) {
      sourcePath = file
      tokens = found
      break
    }
  }
  if (sourcePath === undefined || tokens === undefined || tokens.get('access_token') === undefined) {
    throw new Error(
      'kimi: no plaintext access_token found in Local Storage — is Kimi desktop installed & signed in?',
    )
  }
  const access = parseKimiJwt(tokens.get('access_token')!, 'access_token')
  const refreshRaw = tokens.get('refresh_token')
  const refresh = refreshRaw !== undefined ? parseKimiJwt(refreshRaw, 'refresh_token') : undefined
  const payload = access.payload
  const expSec = typeof payload['exp'] === 'number' ? payload['exp'] : 0
  return {
    accessToken: access,
    refreshToken: refresh,
    userId: typeof payload['sub'] === 'string' ? payload['sub'] : '',
    deviceId: typeof payload['device_id'] === 'string' ? payload['device_id'] : '',
    region: typeof payload['region'] === 'string' ? payload['region'] : 'cn',
    membershipLevel:
      typeof payload['membership'] === 'object' && payload['membership'] !== null
        ? (payload['membership'] as Record<string, unknown>)['level'] as number | undefined
        : undefined,
    accessExpiresAtMs: expSec > 0 ? expSec * 1000 : 0,
    sourcePath,
    sourceMtimeMs: 0, // filled below
  }
}

/** Status view for `/kimi.status` — never throws. */
export interface KimiStatus {
  signedIn: boolean
  reason?: string
  label?: string
  userId?: string
  region?: string
  membershipLevel?: number
  accessExpiresAtMs?: number
  hasRefreshToken?: boolean
  sourcePath?: string
}

export function kimiStatus(): KimiStatus {
  try {
    const cred = readKimiDesktopCredential()
    const level = cred.membershipLevel
    return {
      signedIn: true,
      label: `Kimi (${cred.userId || 'unknown'})`,
      userId: cred.userId,
      region: cred.region,
      membershipLevel: level,
      accessExpiresAtMs: cred.accessExpiresAtMs,
      hasRefreshToken: cred.refreshToken !== undefined,
      sourcePath: cred.sourcePath,
    }
  } catch (error) {
    return { signedIn: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Is the cached access token still usable? (margin so we refresh early.) */
export function isAccessTokenFresh(cred: KimiCredential, marginMs = 60_000): boolean {
  if (cred.accessExpiresAtMs === 0) return true // unknown expiry; let the server decide
  return cred.accessExpiresAtMs - Date.now() > marginMs
}

/** Cheap expiry check on a bare timestamp (no full credential needed). */
export function isExpiryFresh(accessExpiresAtMs: number, marginMs = 60_000): boolean {
  if (accessExpiresAtMs === 0) return true
  return accessExpiresAtMs - Date.now() > marginMs
}
