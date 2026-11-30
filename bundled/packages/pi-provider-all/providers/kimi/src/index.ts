/**
 * pi-provider-kimi — connect Kimi's built-in kimi-code (daimon) agent to Pi.
 *
 * Kimi's chat gateway (`agent-gw.kimi.com/coding/v1`) authenticates with a
 * server-issued `kimiCode.apiKey` (`sk-kimi-...`) that the desktop app
 * provisions and persists. This extension READS that key (and its base URL)
 * straight from the desktop app's daimon config, then exposes Kimi's models to
 * Pi through a `kimi` provider driven by the standard OpenAI-completions wire.
 *
 * No third party is contacted; the key stays in the user's own install. If the
 * daimon config is unreadable the gateway still works when the user sets a
 * manual key via `KIMI_CODE_API_KEY`.
 */

import type { ExtensionAPI, ExtensionContext, ProviderConfig } from '@earendil-works/pi-coding-agent'

import { KIMI_PROVIDER_ID, buildKimiModels, readKimiModelCache } from './catalog.ts'
import { kimiStatus, isExpiryFresh, readKimiDesktopCredential } from './credential.ts'
import { kimiCodeStatus, readKimiCodeCredential } from './daimon.ts'
import { resolveKimiUpstream, KIMI_CHAT_BASE_DEFAULT } from './upstream.ts'
import { createKimiStream } from './stream.ts'
import { markLinked, unlinkFromPi, clearLinkMarker } from '../../../shared/pi-auth.ts'
import { stateDirOf } from './status.ts'
import { kimiStatusLines } from './status.ts'

const PROVIDER_ID = KIMI_PROVIDER_ID
const PROVIDER_NAME = 'Kimi (Kimi-Code / Daimon)'

export default async function (pi: ExtensionAPI, _context?: ExtensionContext) {
  /**
   * Resolve the live upstream on every request so a rotated daimon key is
   * picked up without a provider reload. pi-ai's openai-completions layer
   * does the wire work; we only overlay headers + base.
   */
  const streamFor = createKimiStream(async () => resolveKimiUpstream())

  const registerKimi = () => {
    const upstream = safeUpstream()
    const base = upstream.baseUrl
    const models = buildKimiModels(base)
    const config: ProviderConfig = {
      name: PROVIDER_NAME,
      baseUrl: base,
      api: 'openai-completions',
      models,
      // ALWAYS publish the placeholder so pi's /model selector lists every
      // kimi model unconditionally. pi gates a provider's models on
      // `hasAuth(provider) OR apiKey !== undefined`; if we only set apiKey
      // when a daimon key is present, a transiently-missing key would make the
      // models vanish from the selector ("Model not found" on switch). The
      // real `sk-kimi` key never comes from this placeholder — the stream
      // overlays the live daimon key + headers per request.
      // OAuth login entry — makes the kimi provider render a login card in
      // the model panel (like workbuddy) and supports /login kimi.
      oauth: {
        name: PROVIDER_NAME,
        async login(callbacks) {
          const acct = kimiStatus()
          if (!acct.signedIn) {
            callbacks.onAuth?.({
              url: 'kimi://login',
              instructions: `Kimi 桌面端未登录：请先在 Kimi 桌面端登录一次（生成 kimiCode.apiKey），再点“重试”。（${acct.reason ?? ''}）`,
            })
            throw new Error(acct.reason ?? 'Kimi 桌面端未登录，无法提取凭据')
          }
          callbacks.onProgress?.('读取本机 Kimi 桌面端凭据…')
          const cred = readKimiDesktopCredential()
          // The real per-request key is the daimon `kimiCode.apiKey` (set on the
          // wire by the stream), so this stored credential is only the login-card
          // marker. Give it a long horizon so pi's selector never hides the kimi
          // models on an expired desktop JWT — the wire key stays live regardless.
          // 记录“通过 Pi 登录过”，用于后续检测面板断开
          markLinked('kimi', stateDirOf())
          return {
            access: cred.accessToken.value,
            refresh: cred.refreshToken?.value ?? cred.accessToken.value,
            expires: Date.now() + 30 * 24 * 3600 * 1000, // 30 days
            domain: cred.region || 'cn',
            uid: cred.userId || '',
          }
        },
        async refreshToken(credentials) {
          // Kimi's desktop app rotates the key; re-read it on demand. The real
          // wire key is the daimon key (stream overlays it), so a read failure
          // must not break pi's refresh loop — fall back to the stored token.
          try {
            const cred = readKimiDesktopCredential()
            return {
              access: cred.accessToken.value,
              refresh: cred.refreshToken?.value ?? cred.accessToken.value,
              expires: Date.now() + 30 * 24 * 3600 * 1000, // 30 days
              domain: cred.region || 'cn',
              uid: cred.userId || '',
            }
          } catch {
            return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1000 }
          }
        },
        getApiKey: credentials => {
          // 插件自己的凭据才是真凭据；缺失时抛错，让 Pi 感知未登录
          if (!kimiCodeStatus().available) throw new Error("Kimi 未登录（kimi-code key 缺失，请先在 Kimi 桌面端登录或运行 /kimi.login）");
          return credentials.access;
        },
      },
      streamSimple: streamFor,
    }
    pi.registerProvider(PROVIDER_ID, config)
  }

  registerKimi()

  // ------------------------------------------------------------------
  // Command surface
  // ------------------------------------------------------------------
  pi.registerCommand('kimi', {
    description: 'Kimi 状态（/kimi.status 的别名）',
    handler: async (_args, ctx) => {
      ctx.ui.notify(await describeKimi(), 'info')
    },
  })

  pi.registerCommand('kimi.status', {
    description: 'Kimi 状态：登录态 / kimi-code key / 可用模型',
    handler: async (_args, ctx) => {
      ctx.ui.notify(await describeKimi(), 'info')
    },
  })

  pi.registerCommand('kimi.catalog', {
    description: 'List the Kimi models this extension can run',
    handler: async (_args, ctx) => {
      ctx.ui.notify(await describeCatalog(), 'info')
    },
  })

  pi.registerCommand('kimi.login', {
    description: 'Re-read the desktop Kimi credential & refresh the provider (login entry)',
    handler: async (_args, ctx) => {
      const acct = kimiStatus()
      if (!acct.signedIn) {
        ctx.ui.notify(`Kimi 桌面端未登录（${acct.reason ?? '无法读取凭据'}）。请先在 Kimi 桌面端登录一次（生成 kimiCode.apiKey），再运行 /kimi.login`, 'error')
        return
      }
      registerKimi()
      ctx.ui.notify(`已重新读取 Kimi 凭据：${acct.label ?? 'Kimi'}（${acct.userId}），模型 ${buildKimiModels(safeUpstream().baseUrl).length} 个已发布`, 'info')
    },
  })

  pi.registerCommand('kimi.refresh', {
    description: 'Re-read the desktop daimon config (apiKey/base URL) and model cache',
    handler: async (_args, ctx) => {
      // Re-registering republishes the provider with a fresh key/models.
      registerKimi()
      ctx.ui.notify(
        `已刷新 Kimi 凭据：apiKey ${safeCodeStatus().available ? '可用' : '缺失'}，模型 ${buildKimiModels(safeUpstream().baseUrl).length} 个`,
        'info',
      )
    },
  })

  pi.registerCommand('kimi.reset', {
    description: '断开连接：清除本地凭据与状态（等同 Pi 设置面板的断开）',
    handler: async (_args, ctx) => {
      try {
        const fs = await import('node:fs')
        const path = await import('node:path')
        const dir = stateDirOf()
        // 同步断开 Pi 的 auth.json（与面板按钮效果一致）
        unlinkFromPi('kimi')
        clearLinkMarker('kimi', dir)
        const files = ['credential.json', 'risk-state.json']
        const removed: string[] = []
        for (const f of files) {
          try { fs.unlinkSync(path.join(dir, f)); removed.push(f) } catch {}
        }
        ctx.ui.notify(
          removed.length
            ? `已清除 ${removed.length} 个文件：${removed.join(', ')}\n请运行 /kimi.login 重新登录。`
            : '本地状态本就干净。',
          'info',
        )
      } catch (e) {
        ctx.ui.notify(`清除失败：${(e as Error).message.slice(0, 200)}`, 'error')
      }
    },
  })
}

// ----------------------------------------------------------------------
// helpers
// ----------------------------------------------------------------------

/** Never-throw upstream view (env fallback keeps a manual key usable). */
function safeUpstream(): ReturnType<typeof resolveKimiUpstream> {
  try {
    return resolveKimiUpstream()
  } catch {
    return {
      baseUrl: KIMI_CHAT_BASE_DEFAULT,
      chatHeaders: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
      sourcePath: '(unavailable)',
    }
  }
}

/** Never-throw daimon code-key view. */
function safeCodeStatus(): ReturnType<typeof kimiCodeStatus> {
  return kimiCodeStatus()
}

async function describeKimi(): Promise<string> {
  const lines: string[] = []

  // 1) Account-level token (from Local Storage)
  const acct = kimiStatus()
  if (acct.signedIn) {
    const fresh = acct.accessExpiresAtMs !== undefined && isExpiryFresh(acct.accessExpiresAtMs, 60_000)
    const expiry =
      acct.accessExpiresAtMs && acct.accessExpiresAtMs > Date.now()
        ? `（access token 至 ${new Date(acct.accessExpiresAtMs).toLocaleString()}，${fresh ? '有效' : '将过期'}）`
        : ''
    lines.push(
      `账号  ${acct.label ?? 'Kimi'}${acct.region ? ` · 区域 ${acct.region}` : ''}${
        acct.membershipLevel !== undefined ? ` · 会员 ${acct.membershipLevel}` : ''
      }${expiry}`,
    )
  } else {
    lines.push(`账号  未登录（${acct.reason ?? '无法读取'}）`)
  }

  // 2) kimi-code gateway key
  const code = safeCodeStatus()
  if (code.available) {
    lines.push(
      `网关  kimi-code key ${code.apiKeyPrefix}（来源 ${code.source}）· ${code.baseUrl}`,
    )
  } else if ((process.env['KIMI_CODE_API_KEY'] ?? '').trim() !== '') {
    lines.push(`网关  使用 KIMI_CODE_API_KEY 环境变量（${process.env['KIMI_CODE_API_KEY']!.slice(0, 10)}…）`)
  } else {
    lines.push(`网关  无 kimi-code key（${code.reason}）— 请先在 Kimi 桌面端登录一次`)
  }

  // 3) models
  lines.push(`模型  ${buildKimiModels(safeUpstream().baseUrl).length} 个可用（详见 /kimi.catalog）`)
  // 4) 封控规避层：节流配置 + 电路状态（路线 A 对用户可见的回执）
  lines.push(...kimiStatusLines())
  return lines.join('\n')
}

async function describeCatalog(): Promise<string> {
  const base = safeUpstream().baseUrl
  const models = buildKimiModels(base)
  const cached = readKimiModelCache()
  const source =
    cached.length > 0
      ? `桌面缓存 ${cached.length} 条`
      : '静态回退列表'
  const lines = [
    `Kimi 模型（${source}，网关 ${base}）：`,
    ...models.map(m => `  · ${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ''}`),
  ]
  return lines.join('\n')
}
