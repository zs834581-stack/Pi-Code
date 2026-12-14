# Doubao (豆包) Local Proxy Capture + Replay Plugin — Plan

## Goal
Build `pi-provider-doubao` at `D:\AI代理插件\pi-provider-doubao` that intercepts Doubao desktop client traffic via a local HTTP proxy, captures ttnet request patterns (headers, bodies, endpoints), and provides a pi provider extension that replies captured patterns to the Doubao backend.

## Architecture

```
Doubao Desktop Client
    │
    ▼
Local HTTP Proxy (port 18080)
    │  (captures requests, logs to disk)
    ▼
Doubao Backend (api-normal.doubao.com / api5-normal-gl.doubao.com)

pi extension (registerProvider('doubao'))
    │
    ▼
Replay engine: picks up captured request patterns from log,
    injects current user input into the captured body,
    re-signs if needed, sends to Doubao backend.
```

## File Structure

| File | Responsibility |
|------|---------------|
| `src/proxy.ts` | Local HTTP proxy server (port 18080), captures requests, logs to `logs/captures/` |
| `src/capture.ts` | Parse captured request JSON, extract ttnet headers, body, endpoint, model |
| `src/replay.ts` | Rebuild a Doubao request from captured template + new user input |
| `src/stream.ts` | pi `streamSimple` adapter: delegates to replay engine, overlays Doubao headers |
| `src/catalog.ts` | Model catalog (from captured endpoint model names + static fallback) |
| `src/status.ts` | `/doubao.status` view (proxy state, last capture, replay stats) |
| `src/throttle.ts` | Client-side throttle + circuit breaker (reuse Kimi pattern) |
| `src/index.ts` | `registerProvider('doubao')` + command face |
| `tests/proxy.test.ts` | Proxy capture tests |
| `tests/capture.test.ts` | Capture parse tests |
| `tests/replay.test.ts` | Replay engine tests |
| `tests/stream.test.ts` | Stream adapter tests |

## Implementation Tasks

### Task 1: Scaffolding + Project Setup
- `package.json` (name: pi-provider-doubao, version 0.1.0)
- `tsconfig.json`, `.gitignore`, `LICENSE`
- `src/index.ts` (stub provider registration)
- `tests/stub.test.ts` (basic structure test)

### Task 2: Local Proxy Server (`src/proxy.ts`)
- HTTP proxy on configurable port (default 18080)
- Log all requests: method, URL, headers, body, timestamp
- Save captures to `logs/captures/YYYY-MM-DD/HHMMSS.json`
- Pass-through: forward to target, stream response back
- Start/stop API

### Task 3: Capture Parser (`src/capture.ts`)
- Read latest capture file
- Extract: endpoint URL, model name, headers (ttnet auth), body structure
- Validate: is this a Doubao LLM chat request (not health check, not telemetry)
- Output: `CapturedRequest` type

### Task 4: Replay Engine (`src/replay.ts`)
- Take `CapturedRequest` + new user messages
- Rebuild request body: inject messages into captured template
- Preserve ttnet headers verbatim (they are dynamic, must be captured fresh)
- Send to captured endpoint
- Stream response back
- Handle: token expiration (re-capture needed), 403 quota, 400 malformed

### Task 5: pi Stream Adapter (`src/stream.ts`)
- `createDoubaoStream()` wrapping replay engine
- `streamSimple` compatible with pi-ai `AssistantMessageEventStream`
- Throttle (reuse Kimi pattern: 2s interval, single concurrency, circuit breaker)
- 401/403/400 mapping to user-friendly hints

### Task 6: Catalog + Index (`src/catalog.ts`, `src/index.ts`)
- Model IDs from captures + static fallback
- `registerProvider('doubao')` with openai-completions wire
- Commands: `/doubao.status`, `/doubao.proxy start`, `/doubao.proxy stop`, `/doubao.capture`

### Task 7: Integration Tests
- Mock capture files
- End-to-end: capture → replay → stream
- Throttle + circuit breaker

## Tech Stack
- Node.js, TypeScript, tsx
- `node:http` for proxy (no external deps)
- `@mariozechner/pi-ai` (peer, from pi runtime)
- `@mariozechner/pi-coding-agent` (types only, no runtime dep)
- `node:test` for tests

## Key Decisions
- **No ttnet decryption**: proxy captures headers as-is, replay reuses them
- **No signing engine**: ttnet signs are per-request; captured signs are valid for ~minutes. User must keep proxy running to refresh captures
- **Fallback model list**: static model IDs from known Doubao endpoints, merged with captured ones
- **Throttle**: same conservative defaults as Kimi (2s min interval, 1 concurrency)
