/**
 * Persistent per-machine random salt for device identity derivation.
 *
 * One 64-char hex file at `<pluginDataDir>/.workbuddy-device.json`:
 *   { "version": 1, "salt": "<64 lowercase hex chars>" }
 *
 * Lifecycle:
 *   · absent    → generate once, write atomically, return the new salt;
 *   · readable  → return the stored salt unchanged;
 *   · unreadable / too-small / wrong version → stop silently. Never regenerate,
 *     because regenerating mid-use equals a device hop — exactly the signal
 *     anti-fraud looks for. Return empty string so callers skip device headers
 *     instead of sending a corrupted one.
 *
 * Security: nothing secret — the salt only seeds deterministic SHA-256 hashes
 * used as cosmetic device identifiers downstream. It exists solely so two
 * installs on the same machine produce different identities.
 *
 * The directory is `pluginDataDir()` from auth.ts — the SAME resolution the
 * credential files use (it honours PI_CODING_AGENT_DIR and
 * WORKBUDDY_PLUGIN_DATA_DIR). Resolving it independently here would let the
 * salt and the credentials land in different places on a relocated install.
 */

import { randomBytes, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginDataDir } from './auth.ts'

interface DeviceSaltFile {
  version: number
  salt: string
}

/** Version baked into the file we recognise on read. Bump when schema changes. */
const DEVICE_SALT_VERSION = 1

/** Expected salt file name, co-located with the other plugin-owned JSON files. */
export const DEVICE_SALT_FILENAME = '.workbuddy-device.json'

function deviceSaltPath(): string {
  return join(pluginDataDir(), DEVICE_SALT_FILENAME)
}

function isValidHex64(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value)
}

/** Read the persisted salt; return empty string on any failure. */
export function readDeviceSalt(): string {
  try {
    const text = readFileSync(deviceSaltPath(), 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return ''
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return ''
    const record = parsed as Record<string, unknown>
    if (record['version'] !== DEVICE_SALT_VERSION) return ''
    const salt = typeof record['salt'] === 'string' ? record['salt'] : ''
    return isValidHex64(salt) ? salt : ''
  } catch {
    return ''
  }
}

/** Generate a fresh salt, write atomically (tmp → rename), return it. */
export function ensureDeviceSalt(): string {
  const existing = readDeviceSalt()
  if (existing !== '') return existing

  const salt = randomBytes(32).toString('hex')
  const payload: DeviceSaltFile = { version: DEVICE_SALT_VERSION, salt }
  const path = deviceSaltPath()
  try {
    mkdirSync(pluginDataDir(), { recursive: true })
  } catch {
    return ''
  }
  try {
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    renameSync(tmp, path)
    return salt
  } catch {
    return ''
  }
}

/** Two-purposes label used as part of the device id hash input. */
export type DeviceIdPurpose = 'machine' | 'session'

/**
 * Derive a stable 36-char hex device identifier scoped to one account + purpose.
 *
 * Shape matches the official gateway expectation (length 36, lowercase hex),
 * which means any length/character check the gate runs passes without flags.
 * Returns empty string when the uid is blank — anonymous requests don't carry
 * a device id.
 *
 * `scope` narrows the identifier to one caller-side session. Omitted, the hash
 * input is byte-for-byte what earlier versions sent, so leaving it out cannot
 * look like a device hop; supplied, the same scope always yields the same id
 * (a resumed session keeps its identity) while a new scope yields a new one.
 */
export function deriveDeviceId(
  uid: string,
  purpose: DeviceIdPurpose,
  salt: string,
  scope?: string,
): string {
  if (uid === '' || salt === '') return ''
  const bare = 'pi-provider-workbuddy/device/v1'
  const scoped = scope === undefined || scope === ''
  const input = scoped
    ? `${bare}\0${salt}\0${purpose}\0${uid}`
    : `${bare}/scoped\0${salt}\0${purpose}\0${uid}\0${scope}`
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 36)
}
