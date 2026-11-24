/**
 * Kimi stream implementation.
 *
 * Delegates the heavy lifting (request conversion, tool calls, usage, abort)
 * to pi-ai's `openai-completions` and overlays the Kimi gateway specifics:
 *   - the real `kimiCode.apiKey` goes in the request headers (the SDK keeps
 *     using its own `apiKey` field, so a placeholder is passed and the header
 *     wins on the wire);
 *   - the base URL is the daimon-provisioned `kimiCode.baseUrl`;
 *   - the body is forced to `stream: true`.
 *
 * `agent-gw.kimi.com/coding/v1/chat/completions` speaks plain OpenAI
 * completions, so the inner openai-completions parser handles SSE, tool
 * frames and cancellation without any Kimi-specific rewiring.
 */

import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai/compat'

import { resolveKimiUpstream } from './upstream.ts'
import { KimiThrottle, throttleConfigFromEnv, type ThrottleConfig } from './throttle.ts'
import { KIMI_PROVIDER_ID } from './catalog.ts'
import { isDisconnectedByPi } from '../../../shared/pi-auth.ts'
import { stateDirOf } from './status.ts'

export type KimiCredentialResolver = () => Promise<ReturnType<typeof resolveKimiUpstream>>

function isAuthError(message: string): boolean {
  const m = message.toLowerCase()
  return (
    m.includes('401') ||
    m.includes('invalid authentication') ||
    m.includes('api key') ||
    m.includes('api_key') ||
    m.includes('unauthorized') ||
    m.includes('invalid or may have expired') ||
    m.includes('authentication') ||
    m.includes('unauthenticated')
  )
}

const KEY_ROTATED_HINT =
  'Kimi chat 网关鉴权失败：kimiCode.apiKey 可能已失效或轮换。' +
  '请重新打开 Kimi 桌面端让其重新 provision（DaimonProvision），再试一次 /kimi.refresh。'

function placeholderMessage(model: Model<Api>, errorMessage: string, aborted: boolean): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: aborted ? '[aborted]' : errorMessage }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage,
    timestamp: Date.now(),
  }
}

/**
 * Build the per-request stream factory. The resolver is asked again on every
 * call so a rotated daimon key is picked up without a provider reload.
 *
 * All requests pass through the client throttle (single concurrency + min
 * interval + circuit breaker) so the gateway sees human-paced traffic. A 401
 * is treated as key rotation: we surface a precise hint and reset the throttle
 * rather than blindly retrying and hammering the (now dead) key.
 */
const THROTTLE = new KimiThrottle(throttleConfigFromEnv())

/** 供 /kimi.status 读取节流配置与电路状态（只读）。 */
export function kimiThrottleView(): { config: ThrottleConfig; circuit: { consecutiveFailures: number; tripped: boolean } } {
  return { config: THROTTLE_CONFIG_VIEW, circuit: THROTTLE.circuitState() }
}

/** 当前生效的节流配置快照（与 THROTTLE 实例一致）。 */
const THROTTLE_CONFIG_VIEW = THROTTLE.configView()

export function createKimiStream(
  resolve: KimiCredentialResolver,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream()
    void (async () => {
      try {
        // Pi 设置面板「断开连接」会删除 auth.json 条目；此处同步失效
        if (isDisconnectedByPi("kimi", stateDirOf())) {
          stream.push({
            type: "error",
            reason: "error",
            error: placeholderMessage(
              model,
              "Kimi 已在 Pi 设置面板断开连接。\n如需恢复：运行 /kimi.login；或 /kimi.reset 清理残留。",
              false,
            ),
          })
          stream.end()
          return
        }
        const upstream = await resolve()

        const innerOptions: SimpleStreamOptions = {
          ...options,
          // The SDK requires an apiKey string; the real key rides in headers.
          apiKey: 'kimi-extension-managed',
          headers: upstream.chatHeaders,
          onPayload: (payload: unknown) => {
            const params = payload as Record<string, unknown>
            params['stream'] = true
            return params
          },
        }

        const { openAICompletionsApi } = await import('@earendil-works/pi-ai/compat')
        const api = openAICompletionsApi()
        // Kimi's gateway only accepts system/user/assistant/tool roles. With
        // `reasoning: true`, pi-ai's openai-completions would serialize the
        // system prompt as role "developer" (model.reasoning &&
        // compat.supportsDeveloperRole), which the gateway rejects with
        // 400 "role 'developer' is not allowed". Force supportsDeveloperRole
        // off so it falls back to "system".
        const kimiModel = { ...model, baseUrl: upstream.baseUrl, compat: { supportsDeveloperRole: false } }
        // 经客户端节流串行执行请求：单并发 + 最小间隔 + 熔断。
        // 401/鉴权失败不靠 try/catch 捕获（pi-ai 会把错误事件塞进流里而不抛出），
        // 而是在 for-await 里拦截 error 事件，映射为精准提示并重置节流。
        await THROTTLE.run(async () => {
          const inner = api.streamSimple(kimiModel, context, innerOptions)
          for await (const event of inner) {
            if (event.type === 'error' && event.reason !== 'aborted') {
              const raw = event.error?.errorMessage ?? ''
              if (isAuthError(raw)) {
                // key 失效/轮换：给精准提示，重置节流避免狂刷已死的 key。
                THROTTLE.reset()
                stream.push({
                  type: 'error',
                  reason: 'error',
                  error: placeholderMessage(model, KEY_ROTATED_HINT, false),
                })
                return
              }
            }
            stream.push(event)
          }
        })
        stream.end()
        return
      } catch (error) {
        const aborted = options?.signal?.aborted === true
        // 仅处理 resolve/节流/非流式异常；流内 401 由 for-await 拦截处理。
        const raw = error instanceof Error ? error.message : String(error)
        const message = aborted ? raw : isAuthError(raw) ? KEY_ROTATED_HINT : raw
        stream.push({
          type: 'error',
          reason: aborted ? 'aborted' : 'error',
          error: placeholderMessage(model, message, aborted),
        })
        stream.end()
      }
    })()
    return stream
  }
}

export const KIMI_PROVIDER = KIMI_PROVIDER_ID
