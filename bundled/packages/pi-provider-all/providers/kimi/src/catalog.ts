/**
 * Kimi model catalog.
 *
 * Primary source: the desktop app's own model cache at
 *   <kimi-data>/kimi-agent/kimi-work-models-cache.json
 *
 * Shape (observed): { "<latest:<uid>": { models: [ { key, modelId,
 * displayName, daimonModelConfig: { maxContextSize, capabilities },
 * reasoningEffortOptions, contextLengthOptions } ] } }
 *
 * We map that onto pi's Model record. The catalog is refreshed by
 * `/kimi.refresh`; a static fallback keeps the provider usable if the cache
 * is missing or empty.
 */

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'
import { kimiDataDir } from './credential.ts'

/** Provider id + model id namespace used by pi. */
export const KIMI_PROVIDER_ID = 'kimi'

const CACHE_REL_PATH = join('kimi-agent', 'kimi-work-models-cache.json')

/** Reasoning effort levels Kimi exposes for its daimon models. */
export type KimiReasoningEffort = 'low' | 'high' | 'max'

export interface KimiModelSpec {
  modelId: string
  displayName: string
  maxContextSize: number
  supportsThinking: boolean
  supportsImage: boolean
  defaultEffort: KimiReasoningEffort | undefined
}

interface RawCacheModel {
  key?: string
  modelId?: string
  modelAlias?: string
  displayName?: string
  description?: string
  daimonModelConfig?: {
    maxContextSize?: number
    capabilities?: string[]
    supportEfforts?: string[]
    defaultEffort?: string
  }
}

function toEffort(raw: string | undefined): KimiReasoningEffort | undefined {
  switch (raw?.toUpperCase()) {
    case 'LOW':
    case 'REASONING_EFFORT_LOW':
      return 'low'
    case 'MEDIUM':
      return 'high'
    case 'HIGH':
    case 'REASONING_EFFORT_HIGH':
      return 'high'
    case 'MAX':
    case 'REASONING_EFFORT_MAX':
      return 'max'
    default:
      return undefined
  }
}

/** Read the on-disk model cache; returns [] when absent/unreadable. */
export function readKimiModelCache(): RawCacheModel[] {
  const path = join(kimiDataDir(), CACHE_REL_PATH)
  if (!existsSync(path)) return []
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return []
  }
  if (typeof root !== 'object' || root === null) return []
  // Take the most-recent keyed entry (the app writes `latest:<uid>`).
  const entries = Object.values(root as Record<string, { models?: RawCacheModel[] }>)
  let best: RawCacheModel[] = []
  for (const entry of entries) {
    if (entry && Array.isArray(entry.models) && entry.models.length > best.length) {
      best = entry.models
    }
  }
  return best.filter(m => m && (m.modelId || m.key))
}

/** Map a cached Kimi model onto a pi Model (no provider/endpoint yet). */
export function toKimiModelSpec(raw: RawCacheModel): KimiModelSpec {
  const modelId = raw.modelId || raw.key || raw.modelAlias || 'kimi'
  const caps = raw.daimonModelConfig?.capabilities ?? []
  return {
    modelId,
    displayName: raw.displayName || modelId,
    maxContextSize: raw.daimonModelConfig?.maxContextSize ?? 1_000_000,
    supportsThinking: caps.includes('thinking'),
    supportsImage: caps.includes('image_in') || caps.includes('video_in'),
    defaultEffort: toEffort(raw.daimonModelConfig?.defaultEffort),
  }
}

/**
 * Static fallback used when the cache is empty. `k2p6` is the model the
 * desktop daimon config actually runs (verified against the live gateway);
 * the agent/preview ids are the desktop cache's known entries.
 */
export const KIMI_FALLBACK_MODELS: KimiModelSpec[] = [
  { modelId: 'k2p6', displayName: 'Kimi K2.6', maxContextSize: 262_144, supportsThinking: true, supportsImage: true, defaultEffort: 'high' },
  { modelId: 'kimi-code', displayName: 'Kimi For Coding', maxContextSize: 1_000_000, supportsThinking: true, supportsImage: true, defaultEffort: 'high' },
  { modelId: 'k3d1-agent', displayName: 'K3.1 Agent', maxContextSize: 1_000_000, supportsThinking: true, supportsImage: true, defaultEffort: 'high' },
  { modelId: 'k2d8-preview', displayName: 'K2.8 Preview', maxContextSize: 1_000_000, supportsThinking: true, supportsImage: true, defaultEffort: 'high' },
]

/**
 * The models the desktop daimon actually runs against `kimiCode.apiKey`
 * (verified live against the gateway). These are always offered, merged with
 * whatever the desktop cache advertises, so the user can pick between them.
 */
export const KIMI_CODE_MODELS: readonly string[] = ['kimi-code', 'k2p6']

/**
 * Build pi provider model configs. `endpoint` is the chat base URL (filled by
 * the gateway layer). The daimon-known ids (`kimi-code`, `k2p6`) are merged in
 * so the provisioned key always has a runnable model, even if the desktop cache
 * only lists agent ids. The plain object shape satisfies `ProviderModelConfig`.
 */
export function buildKimiModels(
  endpoint: string,
  opts?: { apiBase?: string },
): ProviderModelConfig[] {
  const specs = (() => {
    const cached = readKimiModelCache().map(toKimiModelSpec)
    // Ensure the verified runnable ids are present.
    const have = new Set(cached.map(s => s.modelId))
    for (const id of KIMI_CODE_MODELS) {
      if (!have.has(id)) {
        cached.push({
          modelId: id,
          displayName: id === 'kimi-code' ? 'Kimi For Coding' : 'Kimi K2.6',
          maxContextSize: id === 'k2p6' ? 262_144 : 1_000_000,
          supportsThinking: true,
          supportsImage: true,
          defaultEffort: 'high',
        })
      }
    }
    return cached.length > 0 ? cached : KIMI_FALLBACK_MODELS
  })()
  const apiBase = opts?.apiBase ?? endpoint
  return specs.map(spec => ({
    id: spec.modelId,
    name: spec.displayName,
    api: 'openai-completions',
    baseUrl: apiBase,
    input: spec.supportsImage ? (['text', 'image'] as ('text' | 'image')[]) : (['text'] as ('text' | 'image')[]),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: spec.supportsThinking,
    contextWindow: spec.maxContextSize,
    maxTokens: 32_768,
  }))
}
