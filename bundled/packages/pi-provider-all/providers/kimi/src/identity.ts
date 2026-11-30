/**
 * Kimi 恒定身份头派生（封控规避 — 路线 A）。
 *
 * 所有 chat 请求复用**固定**的 kimi 桌面端 msh 头，从本机 web JWT 的
 * `device_id` / `ssid` / `sub` 派生。这些值随桌面端账号长期稳定，进程内不变化
 * —— 目的是避免反欺诈最敏感的信号之一：**请求间身份跳变**。
 *
 * 不伪造 `x-msh-shield-data`（动态反篡改签名，算错反而更可疑）。
 * 凭据缺失（用户未登录桌面端）时返回空对象，chat 仍走最小头 `Bearer sk-kimi`。
 */

import { readKimiDesktopCredential } from './credential.ts'

/** 客户端版本号：取抓包实测值，恒定。 */
export const KIMI_CLIENT_VERSION = '3.2.27'

export interface KimiDeviceIdentity {
  deviceId?: string
  sessionId?: string
  userId?: string
  region?: string
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | undefined {
  const parts = jwt.split('.')
  if (parts.length < 2) return undefined
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * 解析本机 web JWT 里的恒定身份字段。任何一步失败都返回空对象——缺口头
 * 比抛错更安全（chat 仍能靠 Bearer sk-kimi 最小头通信）。
 */
export function kimiDeviceIdentity(): KimiDeviceIdentity {
  try {
    const cred = readKimiDesktopCredential()
    const payload = decodeJwtPayload(cred.accessToken.value)
    if (payload === undefined) return {}
    return {
      deviceId: typeof payload['device_id'] === 'string' ? (payload['device_id'] as string) : undefined,
      sessionId: typeof payload['ssid'] === 'string' ? (payload['ssid'] as string) : undefined,
      userId: typeof payload['sub'] === 'string' ? (payload['sub'] as string) : undefined,
      region: typeof payload['region'] === 'string' ? (payload['region'] as string) : undefined,
    }
  } catch {
    return {}
  }
}

/**
 * 恒定 msh 身份头。凭据缺失时返回 `{}`（调用方必须仍带上 Bearer sk-kimi）。
 * `r-timezone` 固定为 Asia/Shanghai，避免外泄精确时区偏移。
 */
export function kimiStaticHeaders(): Record<string, string> {
  const id = kimiDeviceIdentity()
  if (id.deviceId === undefined || id.sessionId === undefined || id.userId === undefined) {
    return {}
  }
  return {
    'x-msh-version': KIMI_CLIENT_VERSION,
    'x-msh-device-id': id.deviceId,
    'x-msh-session-id': id.sessionId,
    'x-msh-platform': 'windows',
    'x-traffic-id': id.userId,
    'x-language': 'zh-CN',
    'r-timezone': 'Asia/Shanghai',
  }
}
