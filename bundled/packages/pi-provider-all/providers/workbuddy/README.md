# pi-provider-workbuddy

Pi extension that bridges locally signed‑in WorkBuddy (CodeBuddy) accounts into **pi** as fully functional model providers.

**Dual‑region, OAuth‑based, zero manual API key.** Both the domestic (`copilot.tencent.com`) and global (`workbuddy.ai`) gateways register simultaneously; whichever region holds an active account surfaces its models in pi's selector.

---

## Features

- **Dual‑region parallel providers** — `workbuddy` (CN) and `workbuddy-global` (Global) coexist independently. Credentials, catalogues, and credits are isolated per region.
- **OAuth sign‑in, no API keys** — `/login workbuddy` (QR code) or `/login workbuddy-global` (browser flow). No hardcoded keys, no manual token paste.
- **One panel for everything** — `/workbuddy` (or `Alt+W`) opens a keyboard‑driven screen: region status, model switching, sign‑in/out, catalogue refresh and the daily check‑in, all on pi's own selector component. Model switching there is the same `pi.setModel()` call the native `/model` makes.
- **Auto‑discover desktop sessions** — on machines with the WorkBuddy desktop app installed the plugin reads its live auth state (**read‑only**; it never writes to the desktop's credential store). Missing or unreadable credentials surface honestly instead of lying about success.
- **Model names carry real credit multipliers** — displayed as `GLM‑5.3 · x0.79`. The multiplier comes from the upstream catalogue verbatim; the plugin never hard‑codes or guesses values.
- **Read‑only balance & status** — `/workbuddy.status` shows both regions' login state, token expiry, credit balance, and today's check‑in status without spending any credits.
- **Daily check‑in (CN only)** — `/workbuddy.sign` claims today's reward after checking activity eligibility. Idempotent: running it twice in the same day never double‑claims, and already‑signed‑in days report cleanly rather than falsely reporting failure.
- **DSML tool‑call recovery** — when the upstream occasionally leaks structured tool calls into raw text instead of the typed field, the plugin restores them through a strict four‑gate discipline (closed tag → declared name → request declares tools → no missing required params). Unmatched cases pass through untouched.
- **Clear, specific errors** — queue position is reported instead of silently retrying; `hard_credit` / `soft_rate` / `model_busy` / `session_dead` / `account_restricted` / `channel_reject` each get their own message so you know exactly what changed.

> **⚠️ Risk notice** — WorkBuddy actively restricts non‑official clients. If the upstream tightens further this plugin may break at any time. Every call consumes **your own** account credits at the rate published by upstream — this plugin provides no accounts, shares no credentials, and does not bypass billing. Use the official client whenever possible and accept your own risk.

---

## Installation

**Via npm (recommended)**

```bash
pi install npm:pi-provider-workbuddy
```

**From source**

```bash
pi install git:github.com/zs834581-stack/pi-WorkBuddy
```

After installing, restart pi (or run `/reload`) and verify with `pi list` that `pi-provider-workbuddy` appears.

---

## Quick Start

### 1. Sign in

The fastest route is the panel — one keyboard-driven screen for both regions:

```text
/workbuddy            # or press Alt+W
```

It shows each region's state, and from there you can switch models, sign in, sign out, refresh the catalogue or claim the daily check-in. Every screen is pi's own selector, so ↑↓ / `j` `k` / Enter / Esc behave exactly like `/model` and `/login`.

Sign-in is also reachable from pi's native login list, if you prefer it:

```text
/login workbuddy          # CN — QR code opens in browser
/login workbuddy-global   # Global — web login page
```

If pi blocks the redirect, copy the URL and open it manually. After authorisation the plugin picks up the credential and refreshes the model catalogue automatically.

> If the WorkBuddy desktop app is already logged in, no manual sign-in is needed — the plugin detects it on startup.

### 2. Pick a model

Under `/model`, find `WorkBuddy (CN)` or `WorkBuddy AI (Global)`. The trailing `· x0.79` is the live credit multiplier from upstream. Regions without an active account simply don't list requestable models — logging in makes them appear.

The panel's "switch model" row lands on the same choice and calls the same `pi.setModel()`, so either route leaves the session in an identical state.

### 3. Common commands

| Command | Description |
| --- | --- |
| `/workbuddy` (or `Alt+W`) | Interactive panel: region status, model switching, sign-in/out, check-in |
| `/workbuddy.sign` | Claim today's CN daily check-in reward; reports idiomatically when already claimed or when the campaign isn't active |
| `/workbuddy.status` | Login state, credential source, token TTL, credit balance, today's check-in result (read-only) |
| `/workbuddy.refresh` | Force a fresh pull of the upstream model catalogue |
| `/workbuddy.logout [cn|global]` | Remove the plugin's stored credential for the given region (does **not** affect the desktop app); defaults to clearing both |

#### Check‑in behaviour notes

- **State‑before‑claim**: `/workbuddy.sign` first queries the activity endpoint (`checkin‑activity‑status`, falling back to the legacy `checkin‑status`). It only calls `daily-checkin` when the activity is live and today hasn't been claimed yet — making the command truly idempotent.
- **Beijing time bucket**: the daily window is UTC+8 fixed offset (system timezone doesn't matter).
- **Honest refusal**: upstream codes `1001` (already claimed), `1002` (account ineligible), and `1003` (campaign ended) are relayed verbatim; network failures are never mis‑reported as rejections and vice versa.
- **Local record only**: results persist in `~/.pi/agent/workbuddy/workbuddy-checkin.json` containing date, outcome, awarded credits, and streak count — **no nickname, no token**. If upstream is unreachable `/workbuddy.status` shows the last local record explicitly labelled as such; unrecorded days are never implied to be signed.
- **Global has no campaign**: upstream globally ships check‑in disabled; `/workbuddy.sign global` explains immediately without firing a request.

---

## Anti-detection strategy (v0.3+)

The upstream gateway performs channel-level fingerprinting across three layers. This plugin counters each:

### Content fingerprint (code 11128)

System prompts whose opening line matches known third-party agent signatures (`deepseek harness`, `claude code`, `codex`, `cursor`, `windsurf`, `pi`, etc.) trigger an immediate reject. The plugin detects these at the first character and prepends a neutral head so the gateway sees an approved origin on the very first byte.

### Device identity layer

Every chat request now carries two stable, account-scoped identifiers derived from a per-machine salt persisted to disk:

| Header | Shape | Source |
| --- | --- | --- |
| `X-Machine-ID` | 36-char lowercase hex | `sha256(namespace ∥ salt ∥ 'machine' ∥ uid)[:36]` |
| `X-Session-ID` | 36-char lowercase hex | `sha256(namespace ∥ salt ∥ 'session' ∥ uid)[:36]` |
| `X-IDE-Version` | e.g. `WorkBuddy/5.8.3` | Parsed from `PRODUCT_UA` |

The salt file (`.workbuddy-device.json` under `~/.pi/agent/workbuddy/`) is written once and never regenerated — regenerating mid-use would constitute a detectable device hop. A corrupt or absent salt silently omits the headers rather than sending malformed values.

### UA parity

User-Agent strings are pinned to match the current desktop build exactly (`CLI/2.63.2 CodeBuddy/2.63.2` / `WorkBuddy/5.8.3 CLI/2.161.0`). Leading the upstream release is intentionally avoided — a version that doesn't exist on any official device is itself a flag.

---

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `WORKBUDDY_CN_BASE` | `https://copilot.tencent.com` | CN gateway host override. Use when your corporate network blocks `copilot.tencent.com` via TLS SNI inspection (common on enterprise Wi-Fi / VPN). Set to a host from the allowlist below; all chat/catalogue/check-in/balance requests route there. |
| `WORKBUDDY_REQUEST_JITTER_MS` | `0` (off) | Adds a random delay of 0–N ms before every chat request to flatten periodicity fingerprints. Set to `10` for mild jitter. |

### `WORKBUDDY_CN_BASE` allowlist

To prevent accidental credential exfiltration the override accepts only registrable domains owned by the product:

```
copilot.tencent.com      shipping default
wb.tencentbuddy.com     desktop app failover target (measured 2026-11-06)
www.workbuddy.cn        brand front-door
www.codebuddy.cn        sibling brand; also handles chat + billing
```

Any subdomain of those four hosts is accepted; lookalikes such as `wb.tencentbuddy.com.evil.example` are rejected. Invalid input rules:

- Non-`https://` or unparsable → **warn and fall back to default** (silent recovery).
- Unknown registered host → **throw at plugin load** with the allowed list printed so you can pick a valid value immediately.

> `Origin` / `Referer` headers continue to point at the billing base regardless of the chat host override — they describe which web app initiated the request, not which socket received it. Rewriting them would create an internal inconsistency with no benefit.

---

## How it works internally

```
pi  (openai-completions built-in implementation)
  ↳ custom fetch overlay:
      · prepareChatBody: force stream:true, flatten tool_choice to string,
        developer→system, prepend neutral head on known fingerprint triggers
      · WorkBuddy wire headers: Bearer token, conversation-identity triple
        (conversation id bound to pi's session id; request/message ids fresh
        per request), UA, X-Machine-ID, X-Session-ID, X-IDE-Version,
        X-User-Id / X-Enterprise-Id / X-Domain
  ↳ https://copilot.tencent.com/v2/chat/completions   (CN)
  ↳ https://www.workbuddy.ai/v2/chat/completions      (Global)
  ↳ SSE stream → DSML recovery buffer
  ↳ Error classification: queue (6020–6022, reports position, bans blind retry),
    hard_credit (14018), soft_rate (account reset, hours away), model_busy
    (14003, retryable), session_dead (12153), account_restricted (11140+wording),
    channel_reject (11128), prompt too long (11115 → prefixed to English so
    pi's compressor自救 kicks in)
```

Model catalogue: `/v3/config` (App-channel UA; CN falls back to `/v2` on failure).  
Credit query: `/v2/billing/meter/get-user-resource` (enterprise seats use the enterprise table).  
Check‑in: `/v2/billing/meter/checkin-activity-status` → `/v2/billing/meter/daily-checkin` (CN only).

### Design notes worth knowing

- **Reasoning effort档位** — only exposed for models upstream explicitly declared. The `off`档位 is gated behind both a positive declaration *and* a measured-rejection list (9 models return HTTP 400 for `"off"`; enabling it breaks summary compression every time).
- **Image input capability** — determined from vendor docs cross-reference, **not** from upstream's `supportsImages` flag (that flag is `true` even for pure-text models in practice). Undocumented models omit the image capability rather than guess.
- **Prompt-too-long class** — the upstream 11115 message is Chinese; pi's overflow detector reads English. The plugin prefixes `prompt is too long (upstream code 11115)` so pi's own compression自救 path triggers correctly.
- **Why `/model` lists WorkBuddy at all** — pi only publishes a provider's models to the selector once it believes that provider has credentials (`ModelRuntime.markProvisionallyConfigured`). This plugin keeps credentials in its own store, so pi's stays empty and a signed-in region would register yet appear nowhere. A signed-in region therefore registers a placeholder `apiKey` (`workbuddy-extension-managed`) purely to satisfy that check. It never reaches the wire: the stream sets the real `Bearer` header and the upstream client rebuilds every request header itself.
- **One pi conversation, one upstream conversation** — the chat endpoint is stateless (a fresh completion id per request, no conversation handle in the response), so continuity lives entirely in pi: every turn resends the full transcript. The `X-Conversation-ID` / `X-Session-ID` pair is derived from pi's `options.sessionId`, which makes that mapping explicit and keeps a resumed pi session on the same upstream identity. With no session id available the headers fall back to fresh UUIDs (the pre-existing behaviour), and `X-Conversation-Request-ID` / `X-Conversation-Message-ID` stay per-request by definition. Deriving the values changes the shape not at all — they remain RFC-4122-v4-shaped UUIDs and 36-char hex ids.

---

## Building from source

```bash
git clone https://github.com/zs834581-stack/pi-WorkBuddy.git
cd pi-WorkBuddy
npm install
npm run typecheck   # TypeScript check
npm run build       # produces dist/index.js
```

Prerequisites: Node ≥ 20. The build emits a single ESM bundle with external references to `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` preserved (they resolve at runtime through pi's module loader).

---

## Credits

Protocol details (endpoints, wire format, error codes, the channel-reject gate, the four-gate DSML recovery discipline) and most empirical findings come from **[dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)** (MIT), which itself credits corrinehu/dsh-workbuddy-connect, Sliverkiss/workbuddy2api, and hawklithm/workbuddy2api (all MIT). Thanks to those authors for keeping measurement records this thorough — every header shape and rejection code here traces back to their packets.

---

## Disclaimer

This project is not affiliated with, endorsed by, or connected to Tencent, WorkBuddy, or CodeBuddy in any way. It is a third-party integration tool. You bear full responsibility for any account consequences (rate limits, restrictions, suspensions, etc.) arising from its use.

---

## License

[MIT](LICENSE)
