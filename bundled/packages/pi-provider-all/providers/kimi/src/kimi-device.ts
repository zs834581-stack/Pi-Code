/**
 * Kimi device-identity derivation (standalone — does NOT share WorkBuddy's
 * data dir, so a relocated Kimi install cannot drift from its own identity).
 *
 * Layout:
 *   <kimiDataDir>/.kimi-device.json  { "version": 1, "salt": "<64 hex>" }
 *
 * Device id shape: sha256('pi-provider-kimi/device/v1' \0 salt \0 purpose
 * \0 uid)[:36] lowercase hex — 36 chars, matching the gateway's expected
 * shape so length/charset checks pass without flagging.
 *
 * Same lifecycle rules as WorkBuddy: generate once, never regenerate on
 * read failure (a mid-use hop is exactly the signal anti-fraud looks for).
 */

import { randomBytes, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { kimiDataDir } from './credential.ts'

interface DeviceSaltFile {
  version: number
  salt: string
}

const DEVICE_SALT_VERSION = 1
export const KIMI_DEVICE_SALT_FILENAME = '.kimi-device.json'

function deviceSaltPath(): string {
  return join(kimiDataDir(), KIMI_DEVICE_SALT_FILENAME)
}

function isValidHex64(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value)
}

export function readKimiDeviceSalt(): string {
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

export function ensureKimiDeviceSalt(): string {
  const existing = readKimiDeviceSalt()
  if (existing !== '') return existing
  const salt = randomBytes(32).toString('hex')
  const payload: DeviceSaltFile = { version: DEVICE_SALT_VERSION, salt }
  const path = deviceSaltPath()
  try {
    mkdirSync(kimiDataDir(), { recursive: true })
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

export type KimiDevicePurpose = 'machine' | 'session'

export function deriveKimiDeviceId(
  uid: string,
  purpose: KimiDevicePurpose,
  salt: string,
): string {
  if (uid === '' || salt === '') return ''
  const bare = 'pi-provider-kimi/device/v1'
  const input = `${bare}\0${salt}\0${purpose}\0${uid}`
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 36)
}

export { existsSync }
