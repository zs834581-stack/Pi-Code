import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKimiStream } from '../src/stream.ts'

const BAD_BASE = (() => {
  try {
    const fs = require('node:fs')
    const sd = JSON.parse(fs.readFileSync(process.env['APPDATA'] + '/../Roaming/kimi-desktop/daimon-storage.json', 'utf8')).shareDir
    return JSON.parse(fs.readFileSync(sd + '/daimon/config.json', 'utf8')).credentials.kimiCode.baseUrl
  } catch {
    return 'https://agent-gw.kimi.com/coding/v1'
  }
})()

const model = {
  id: 'kimi-code', provider: 'kimi', api: 'openai-completions',
  reasoning: true, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000, maxTokens: 32_768, baseUrl: BAD_BASE,
}

const BAD_HEADERS = {
  Authorization: 'Bearer sk-kimi-DEADBEEF_invalid',
  'Content-Type': 'application/json',
  Accept: 'text/event-stream, application/json',
}

async function collectError(resolver: () => Promise<any>): Promise<string> {
  const streamFor = createKimiStream(resolver)
  const s = streamFor(model as any, { messages: [{ role: 'user', content: 'hi' }] } as any, {} as any)
  let msg = ''
  for await (const ev of s) {
    if ((ev as any).type === 'error') msg = (ev as any).error?.errorMessage ?? ''
  }
  return msg
}

test('401 maps to precise key-rotated message', async () => {
  const msg = await collectError(async () => ({
    baseUrl: BAD_BASE, chatHeaders: BAD_HEADERS, sourcePath: '(test)',
  }))
  assert.ok(/重新打开 Kimi 桌面端|kimiCode.apiKey|已失效|轮换|provision/i.test(msg), 'expected precise key-rotated hint, got: ' + msg)
})
