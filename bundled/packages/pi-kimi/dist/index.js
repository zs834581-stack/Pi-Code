// src/catalog.ts
import { readFileSync as readFileSync2, existsSync as existsSync2 } from "node:fs";
import { join as join2 } from "node:path";

// src/credential.ts
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
var KIMI_DESKTOP_DATA_ENV = "KIMI_DESKTOP_DATA_DIR";
function kimiDataDir() {
  const override = (process.env[KIMI_DESKTOP_DATA_ENV] ?? "").trim();
  if (override !== "") return override;
  const home = homedir();
  switch (process.platform) {
    case "win32": {
      const appData = process.env["APPDATA"];
      const roaming = appData !== void 0 && appData.trim() !== "" ? appData.trim() : join(home, "AppData", "Roaming");
      return join(roaming, "kimi-desktop");
    }
    case "darwin":
      return join(home, "Library", "Application Support", "kimi-desktop");
    default:
      const xdg = process.env["XDG_CONFIG_HOME"];
      return join(
        xdg !== void 0 && xdg.trim() !== "" ? xdg.trim() : join(home, ".config"),
        "kimi-desktop"
      );
  }
}
function kimiLocalStorageCandidates() {
  const base = join(kimiDataDir(), "Local Storage", "leveldb");
  return [base];
}
function decodeJwsSegment(segment) {
  const json = Buffer.from(segment, "base64url").toString("utf8");
  const parsed = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("kimi: JWT segment is not a JSON object");
  }
  return parsed;
}
function parseKimiJwt(token, label) {
  const parts = token.split(".");
  if (parts.length < 2) throw new Error(`kimi: ${label} is not a JWT`);
  const header = decodeJwsSegment(parts[0]);
  const payload = decodeJwsSegment(parts[1]);
  return { value: token, header, payload };
}
function newestLeveldbFile(dir) {
  let files;
  try {
    files = readdirSync(dir);
  } catch {
    return void 0;
  }
  const candidates = files.filter((f) => f.endsWith(".log") || f.endsWith(".ldb"));
  if (candidates.length === 0) return void 0;
  let best;
  let bestMtime = -1;
  for (const name of candidates) {
    const full = join(dir, name);
    let mtime;
    try {
      mtime = statSync(full).mtimeMs;
    } catch {
      continue;
    }
    if (mtime > bestMtime) {
      bestMtime = mtime;
      best = full;
    }
  }
  return best;
}
function extractPlainTokens(raw) {
  const out = /* @__PURE__ */ new Map();
  const text = raw.toString("latin1");
  const fields = ["access_token", "refresh_token"];
  for (const name of fields) {
    const re = new RegExp("\\x01" + name + "(?:\\xBC|\\xBD)\\x04\\x01([A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,})", "gs");
    let last;
    let m;
    while ((m = re.exec(text)) !== null) {
      last = m[1];
    }
    if (last !== void 0) out.set(name, last);
  }
  return out;
}
function readKimiDesktopCredential() {
  let sourcePath;
  let tokens;
  for (const dir of kimiLocalStorageCandidates()) {
    if (!existsSync(dir)) continue;
    const file = newestLeveldbFile(dir);
    if (file === void 0) continue;
    const raw = readFileSync(file);
    const found = extractPlainTokens(raw);
    if (found.has("access_token")) {
      sourcePath = file;
      tokens = found;
      break;
    }
  }
  if (sourcePath === void 0 || tokens === void 0 || tokens.get("access_token") === void 0) {
    throw new Error(
      "kimi: no plaintext access_token found in Local Storage \u2014 is Kimi desktop installed & signed in?"
    );
  }
  const access = parseKimiJwt(tokens.get("access_token"), "access_token");
  const refreshRaw = tokens.get("refresh_token");
  const refresh = refreshRaw !== void 0 ? parseKimiJwt(refreshRaw, "refresh_token") : void 0;
  const payload = access.payload;
  const expSec = typeof payload["exp"] === "number" ? payload["exp"] : 0;
  return {
    accessToken: access,
    refreshToken: refresh,
    userId: typeof payload["sub"] === "string" ? payload["sub"] : "",
    deviceId: typeof payload["device_id"] === "string" ? payload["device_id"] : "",
    region: typeof payload["region"] === "string" ? payload["region"] : "cn",
    membershipLevel: typeof payload["membership"] === "object" && payload["membership"] !== null ? payload["membership"]["level"] : void 0,
    accessExpiresAtMs: expSec > 0 ? expSec * 1e3 : 0,
    sourcePath,
    sourceMtimeMs: 0
    // filled below
  };
}
function kimiStatus() {
  try {
    const cred = readKimiDesktopCredential();
    const level = cred.membershipLevel;
    return {
      signedIn: true,
      label: `Kimi (${cred.userId || "unknown"})`,
      userId: cred.userId,
      region: cred.region,
      membershipLevel: level,
      accessExpiresAtMs: cred.accessExpiresAtMs,
      hasRefreshToken: cred.refreshToken !== void 0,
      sourcePath: cred.sourcePath
    };
  } catch (error) {
    return { signedIn: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
function isExpiryFresh(accessExpiresAtMs, marginMs = 6e4) {
  if (accessExpiresAtMs === 0) return true;
  return accessExpiresAtMs - Date.now() > marginMs;
}

// src/catalog.ts
var KIMI_PROVIDER_ID = "kimi";
var CACHE_REL_PATH = join2("kimi-agent", "kimi-work-models-cache.json");
function toEffort(raw) {
  switch (raw?.toUpperCase()) {
    case "LOW":
    case "REASONING_EFFORT_LOW":
      return "low";
    case "MEDIUM":
      return "high";
    case "HIGH":
    case "REASONING_EFFORT_HIGH":
      return "high";
    case "MAX":
    case "REASONING_EFFORT_MAX":
      return "max";
    default:
      return void 0;
  }
}
function readKimiModelCache() {
  const path3 = join2(kimiDataDir(), CACHE_REL_PATH);
  if (!existsSync2(path3)) return [];
  let text;
  try {
    text = readFileSync2(path3, "utf8");
  } catch {
    return [];
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof root !== "object" || root === null) return [];
  const entries = Object.values(root);
  let best = [];
  for (const entry of entries) {
    if (entry && Array.isArray(entry.models) && entry.models.length > best.length) {
      best = entry.models;
    }
  }
  return best.filter((m) => m && (m.modelId || m.key));
}
function toKimiModelSpec(raw) {
  const modelId = raw.modelId || raw.key || raw.modelAlias || "kimi";
  const caps = raw.daimonModelConfig?.capabilities ?? [];
  return {
    modelId,
    displayName: raw.displayName || modelId,
    maxContextSize: raw.daimonModelConfig?.maxContextSize ?? 1e6,
    supportsThinking: caps.includes("thinking"),
    supportsImage: caps.includes("image_in") || caps.includes("video_in"),
    defaultEffort: toEffort(raw.daimonModelConfig?.defaultEffort)
  };
}
var KIMI_FALLBACK_MODELS = [
  { modelId: "k2p6", displayName: "Kimi K2.6", maxContextSize: 262144, supportsThinking: true, supportsImage: true, defaultEffort: "high" },
  { modelId: "kimi-code", displayName: "Kimi For Coding", maxContextSize: 1e6, supportsThinking: true, supportsImage: true, defaultEffort: "high" },
  { modelId: "k3d1-agent", displayName: "K3.1 Agent", maxContextSize: 1e6, supportsThinking: true, supportsImage: true, defaultEffort: "high" },
  { modelId: "k2d8-preview", displayName: "K2.8 Preview", maxContextSize: 1e6, supportsThinking: true, supportsImage: true, defaultEffort: "high" }
];
var KIMI_CODE_MODELS = ["kimi-code", "k2p6"];
function buildKimiModels(endpoint, opts) {
  const specs = (() => {
    const cached = readKimiModelCache().map(toKimiModelSpec);
    const have = new Set(cached.map((s) => s.modelId));
    for (const id of KIMI_CODE_MODELS) {
      if (!have.has(id)) {
        cached.push({
          modelId: id,
          displayName: id === "kimi-code" ? "Kimi For Coding" : "Kimi K2.6",
          maxContextSize: id === "k2p6" ? 262144 : 1e6,
          supportsThinking: true,
          supportsImage: true,
          defaultEffort: "high"
        });
      }
    }
    return cached.length > 0 ? cached : KIMI_FALLBACK_MODELS;
  })();
  const apiBase = opts?.apiBase ?? endpoint;
  return specs.map((spec) => ({
    id: spec.modelId,
    name: spec.displayName,
    api: "openai-completions",
    baseUrl: apiBase,
    input: spec.supportsImage ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: spec.supportsThinking,
    contextWindow: spec.maxContextSize,
    maxTokens: 32768
  }));
}

// src/daimon.ts
import { readFileSync as readFileSync3, existsSync as existsSync3 } from "node:fs";
import { join as join3 } from "node:path";
var KIMI_SHARE_DIR_ENV = "KIMI_SHARE_DIR";
var KIMI_CODE_FALLBACK_BASE = "https://agent-gw.kimi.com/coding/v1";
function resolveKimiShareDir() {
  const override = (process.env[KIMI_SHARE_DIR_ENV] ?? "").trim();
  if (override !== "") return override;
  const storage = join3(kimiDataDir(), "daimon-storage.json");
  if (!existsSync3(storage)) return void 0;
  try {
    const parsed = JSON.parse(readFileSync3(storage, "utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const dir = parsed["shareDir"];
      if (typeof dir === "string" && dir.trim() !== "") return dir.trim();
    }
  } catch {
    return void 0;
  }
  return void 0;
}
function readKimiCodeCredential() {
  const shareDir = resolveKimiShareDir();
  if (shareDir === void 0) {
    throw new Error(
      "kimi: cannot locate the daimon share dir \u2014 set KIMI_SHARE_DIR or sign into Kimi desktop so it creates daimon-storage.json"
    );
  }
  const configPath = join3(shareDir, "daimon", "config.json");
  if (existsSync3(configPath)) {
    try {
      const cfg = JSON.parse(readFileSync3(configPath, "utf8"));
      const kc = cfg.credentials?.kimiCode;
      if (kc && typeof kc.apiKey === "string" && kc.apiKey.trim() !== "") {
        return {
          apiKey: kc.apiKey.trim(),
          baseUrl: typeof kc.baseUrl === "string" && kc.baseUrl.trim() !== "" ? kc.baseUrl.trim() : KIMI_CODE_FALLBACK_BASE,
          sourcePath: configPath,
          source: "config"
        };
      }
    } catch {
    }
  }
  const keyPath = join3(shareDir, "daimon", "kimi-code-key.json");
  if (existsSync3(keyPath)) {
    try {
      const kf = JSON.parse(readFileSync3(keyPath, "utf8"));
      const first = kf.keys?.find((k) => typeof k?.apiKey === "string" && k.apiKey.trim() !== "");
      if (first?.apiKey !== void 0) {
        return {
          apiKey: first.apiKey.trim(),
          baseUrl: KIMI_CODE_FALLBACK_BASE,
          sourcePath: keyPath,
          source: "key-file"
        };
      }
    } catch {
    }
  }
  throw new Error(
    `kimi: no kimiCode.apiKey found under ${shareDir} (looked at config.json and kimi-code-key.json) \u2014 start Kimi desktop once so DaimonProvision provisions the key`
  );
}
function kimiCodeStatus() {
  try {
    const cred = readKimiCodeCredential();
    const shareDir = resolveKimiShareDir();
    let userId;
    if (shareDir !== void 0) {
      const keyPath = join3(shareDir, "daimon", "kimi-code-key.json");
      if (existsSync3(keyPath)) {
        try {
          const kf = JSON.parse(readFileSync3(keyPath, "utf8"));
          const first = kf.keys?.find((k) => typeof k?.apiKey === "string" && k.apiKey.trim() !== "");
          if (first?.userId !== void 0) userId = first.userId;
        } catch {
        }
      }
    }
    return {
      available: true,
      sourcePath: cred.sourcePath,
      source: cred.source,
      baseUrl: cred.baseUrl,
      apiKeyPrefix: cred.apiKey.slice(0, 10) + "\u2026",
      userId
    };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

// src/identity.ts
var KIMI_CLIENT_VERSION = "3.2.27";
function decodeJwtPayload(jwt) {
  const parts = jwt.split(".");
  if (parts.length < 2) return void 0;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return void 0;
  }
}
function kimiDeviceIdentity() {
  try {
    const cred = readKimiDesktopCredential();
    const payload = decodeJwtPayload(cred.accessToken.value);
    if (payload === void 0) return {};
    return {
      deviceId: typeof payload["device_id"] === "string" ? payload["device_id"] : void 0,
      sessionId: typeof payload["ssid"] === "string" ? payload["ssid"] : void 0,
      userId: typeof payload["sub"] === "string" ? payload["sub"] : void 0,
      region: typeof payload["region"] === "string" ? payload["region"] : void 0
    };
  } catch {
    return {};
  }
}
function kimiStaticHeaders() {
  const id = kimiDeviceIdentity();
  if (id.deviceId === void 0 || id.sessionId === void 0 || id.userId === void 0) {
    return {};
  }
  return {
    "x-msh-version": KIMI_CLIENT_VERSION,
    "x-msh-device-id": id.deviceId,
    "x-msh-session-id": id.sessionId,
    "x-msh-platform": "windows",
    "x-traffic-id": id.userId,
    "x-language": "zh-CN",
    "r-timezone": "Asia/Shanghai"
  };
}

// src/upstream.ts
var KIMI_CHAT_BASE_DEFAULT = "https://agent-gw.kimi.com/coding/v1";
function resolveKimiUpstream() {
  let cred;
  try {
    cred = readKimiCodeCredential();
  } catch {
    cred = {
      apiKey: (process.env["KIMI_CODE_API_KEY"] ?? "").trim(),
      baseUrl: KIMI_CHAT_BASE_DEFAULT,
      sourcePath: "(env KIMI_CODE_API_KEY)",
      source: "config"
    };
  }
  const baseUrl = cred.baseUrl.replace(/\/+$/, "");
  const apiKey = cred.apiKey;
  const identity = kimiStaticHeaders();
  return {
    baseUrl,
    chatHeaders: apiKey !== "" ? {
      ...identity,
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json"
    } : {
      ...identity,
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json"
    },
    sourcePath: cred.sourcePath
  };
}

// src/stream.ts
import {
  createAssistantMessageEventStream
} from "@earendil-works/pi-ai/compat";

// src/throttle.ts
var DEFAULTS = {
  minIntervalMs: 2e3,
  backoffBaseMs: 500,
  backoffMaxMs: 8e3,
  circuitTripFailures: 5,
  maxConcurrency: 1
};
function envInt(key, fallback) {
  const raw = process.env[key];
  if (raw === void 0) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
function throttleConfigFromEnv() {
  return {
    minIntervalMs: envInt("KIMI_MIN_INTERVAL_MS", DEFAULTS.minIntervalMs),
    backoffBaseMs: envInt("KIMI_BACKOFF_BASE_MS", DEFAULTS.backoffBaseMs),
    backoffMaxMs: envInt("KIMI_BACKOFF_MAX_MS", DEFAULTS.backoffMaxMs),
    circuitTripFailures: envInt("KIMI_CIRCUIT_TRIP_FAILURES", DEFAULTS.circuitTripFailures),
    maxConcurrency: envInt("KIMI_MAX_CONCURRENCY", DEFAULTS.maxConcurrency)
  };
}
var KimiCircuitOpenError = class extends Error {
  constructor(message = "kimi circuit open: too many consecutive failures") {
    super(message);
    this.name = "KimiCircuitOpenError";
  }
};
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
var KimiThrottle = class {
  cfg;
  tail = Promise.resolve();
  lastDoneAt = 0;
  consecutiveFailures = 0;
  jitter = 0.15;
  // ±15%
  constructor(cfg) {
    this.cfg = cfg ?? throttleConfigFromEnv();
  }
  /**
   * 串行执行 fn，保证两次完成之间至少间隔 minIntervalMs（含抖动）。
   * 熔断打开时直接抛 KimiCircuitOpenError，不再执行 fn。
   */
  async run(fn) {
    if (this.consecutiveFailures >= this.cfg.circuitTripFailures) {
      throw new KimiCircuitOpenError();
    }
    const exec = this.tail.then(async () => {
      const now = Date.now();
      const elapsed = now - this.lastDoneAt;
      const gap = this.cfg.minIntervalMs;
      if (elapsed < gap) {
        const jitterMs = gap * this.jitter * (Math.random() * 2 - 1);
        await sleep(Math.max(0, gap - elapsed + jitterMs));
      }
      try {
        const result = await fn();
        this.consecutiveFailures = 0;
        this.lastDoneAt = Date.now();
        return result;
      } catch (e) {
        this.consecutiveFailures += 1;
        this.lastDoneAt = Date.now();
        throw e;
      }
    });
    this.tail = exec.catch(() => void 0);
    return await exec;
  }
  /** 记录一次失败（供调用方在 run 之外判定 key 失效时调用）。 */
  noteFailure() {
    this.consecutiveFailures += 1;
  }
  /** 记录一次成功（重置连续失败计数）。 */
  noteSuccess() {
    this.consecutiveFailures = 0;
  }
  /** 重置熔断与计时状态（例如用户执行 /kimi.refresh 后）。 */
  reset() {
    this.consecutiveFailures = 0;
    this.lastDoneAt = 0;
    this.tail = Promise.resolve();
  }
  /** 当前配置快照（供 /kimi.status 展示）。 */
  configView() {
    return { ...this.cfg };
  }
  /** 只读电路状态（供 /kimi.status 展示，不泄露内部实现）。 */
  circuitState() {
    return {
      consecutiveFailures: this.consecutiveFailures,
      tripped: this.consecutiveFailures >= this.cfg.circuitTripFailures
    };
  }
};

// src/pi-auth.ts
import fs from "node:fs";
import path from "node:path";
import { homedir as homedir2 } from "node:os";
function piAgentDir() {
  const env = (process.env["PI_AGENT_DIR"] ?? "").trim();
  if (env) return env;
  return path.join(homedir2(), ".pi", "agent");
}
function authJsonPath() {
  return path.join(piAgentDir(), "auth.json");
}
function readAuthFile() {
  try {
    const raw = fs.readFileSync(authJsonPath(), "utf8");
    const j = JSON.parse(raw);
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}
function isLinkedInPi(providerId) {
  const a = readAuthFile();
  return Object.prototype.hasOwnProperty.call(a, providerId);
}
function unlinkFromPi(providerId) {
  const a = readAuthFile();
  if (!Object.prototype.hasOwnProperty.call(a, providerId)) return false;
  delete a[providerId];
  const p = authJsonPath();
  const tmp = p + ".tmp." + process.pid;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(a, null, 2), "utf8");
    fs.renameSync(tmp, p);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
    }
    return false;
  }
}
function linkMarkerPath(providerId, stateDir) {
  return path.join(stateDir, "pi-linked-" + providerId + ".flag");
}
function markLinked(providerId, stateDir) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(linkMarkerPath(providerId, stateDir), (/* @__PURE__ */ new Date()).toISOString(), "utf8");
  } catch {
  }
}
function wasLinked(providerId, stateDir) {
  try {
    return fs.existsSync(linkMarkerPath(providerId, stateDir));
  } catch {
    return false;
  }
}
function clearLinkMarker(providerId, stateDir) {
  try {
    fs.unlinkSync(linkMarkerPath(providerId, stateDir));
  } catch {
  }
}
function isDisconnectedByPi(providerId, stateDir) {
  return wasLinked(providerId, stateDir) && !isLinkedInPi(providerId);
}

// src/status.ts
import os from "node:os";
import path2 from "node:path";
function kimiThrottleStatusLines() {
  const { config, circuit } = kimiThrottleView();
  const trippedNote = circuit.tripped ? "\uFF08\u7194\u65AD\u5DF2\u89E6\u53D1\uFF0C\u505C\u6B62\u91CD\u8BD5\uFF09" : "";
  return [
    `\u8282\u6D41  \u6700\u5C0F\u95F4\u9694 ${config.minIntervalMs}ms \xB7 \u6700\u5927\u5E76\u53D1 ${config.maxConcurrency} \xB7 \u9000\u907F ${config.backoffBaseMs}\u2192${config.backoffMaxMs}ms`,
    `\u7194\u65AD  \u8FDE\u7EED\u5931\u8D25 ${circuit.consecutiveFailures}/${config.circuitTripFailures}${trippedNote}`
  ];
}
function kimiStatusLines() {
  return kimiThrottleStatusLines();
}
function stateDirOf() {
  const base = process.env["LOCALAPPDATA"] ?? path2.join(os.homedir(), "AppData", "Local");
  return path2.join(base, "pi-provider-kimi");
}

// src/stream.ts
function isAuthError(message) {
  const m = message.toLowerCase();
  return m.includes("401") || m.includes("invalid authentication") || m.includes("api key") || m.includes("api_key") || m.includes("unauthorized") || m.includes("invalid or may have expired") || m.includes("authentication") || m.includes("unauthenticated");
}
var KEY_ROTATED_HINT = "Kimi chat \u7F51\u5173\u9274\u6743\u5931\u8D25\uFF1AkimiCode.apiKey \u53EF\u80FD\u5DF2\u5931\u6548\u6216\u8F6E\u6362\u3002\u8BF7\u91CD\u65B0\u6253\u5F00 Kimi \u684C\u9762\u7AEF\u8BA9\u5176\u91CD\u65B0 provision\uFF08DaimonProvision\uFF09\uFF0C\u518D\u8BD5\u4E00\u6B21 /kimi.refresh\u3002";
function placeholderMessage(model, errorMessage, aborted) {
  return {
    role: "assistant",
    content: [{ type: "text", text: aborted ? "[aborted]" : errorMessage }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now()
  };
}
var THROTTLE = new KimiThrottle(throttleConfigFromEnv());
function kimiThrottleView() {
  return { config: THROTTLE_CONFIG_VIEW, circuit: THROTTLE.circuitState() };
}
var THROTTLE_CONFIG_VIEW = THROTTLE.configView();
function createKimiStream(resolve) {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        if (isDisconnectedByPi("kimi", stateDirOf())) {
          stream.push({
            type: "error",
            reason: "error",
            error: placeholderMessage(
              model,
              "Kimi \u5DF2\u5728 Pi \u8BBE\u7F6E\u9762\u677F\u65AD\u5F00\u8FDE\u63A5\u3002\n\u5982\u9700\u6062\u590D\uFF1A\u8FD0\u884C /kimi.login\uFF1B\u6216 /kimi.reset \u6E05\u7406\u6B8B\u7559\u3002",
              false
            )
          });
          stream.end();
          return;
        }
        const upstream = await resolve();
        const innerOptions = {
          ...options,
          // The SDK requires an apiKey string; the real key rides in headers.
          apiKey: "kimi-extension-managed",
          headers: upstream.chatHeaders,
          onPayload: (payload) => {
            const params = payload;
            params["stream"] = true;
            return params;
          }
        };
        const { openAICompletionsApi } = await import("@earendil-works/pi-ai/compat");
        const api = openAICompletionsApi();
        const kimiModel = { ...model, baseUrl: upstream.baseUrl, compat: { supportsDeveloperRole: false } };
        await THROTTLE.run(async () => {
          const inner = api.streamSimple(kimiModel, context, innerOptions);
          for await (const event of inner) {
            if (event.type === "error" && event.reason !== "aborted") {
              const raw = event.error?.errorMessage ?? "";
              if (isAuthError(raw)) {
                THROTTLE.reset();
                stream.push({
                  type: "error",
                  reason: "error",
                  error: placeholderMessage(model, KEY_ROTATED_HINT, false)
                });
                return;
              }
            }
            stream.push(event);
          }
        });
        stream.end();
        return;
      } catch (error) {
        const aborted = options?.signal?.aborted === true;
        const raw = error instanceof Error ? error.message : String(error);
        const message = aborted ? raw : isAuthError(raw) ? KEY_ROTATED_HINT : raw;
        stream.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: placeholderMessage(model, message, aborted)
        });
        stream.end();
      }
    })();
    return stream;
  };
}

// src/index.ts
var PROVIDER_ID = KIMI_PROVIDER_ID;
var PROVIDER_NAME = "Kimi (Kimi-Code / Daimon)";
async function index_default(pi, _context) {
  const streamFor = createKimiStream(async () => resolveKimiUpstream());
  const registerKimi = () => {
    const upstream = safeUpstream();
    const base = upstream.baseUrl;
    const models = buildKimiModels(base);
    const config = {
      name: PROVIDER_NAME,
      baseUrl: base,
      api: "openai-completions",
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
          const acct = kimiStatus();
          if (!acct.signedIn) {
            callbacks.onAuth?.({
              url: "kimi://login",
              instructions: `Kimi \u684C\u9762\u7AEF\u672A\u767B\u5F55\uFF1A\u8BF7\u5148\u5728 Kimi \u684C\u9762\u7AEF\u767B\u5F55\u4E00\u6B21\uFF08\u751F\u6210 kimiCode.apiKey\uFF09\uFF0C\u518D\u70B9\u201C\u91CD\u8BD5\u201D\u3002\uFF08${acct.reason ?? ""}\uFF09`
            });
            throw new Error(acct.reason ?? "Kimi \u684C\u9762\u7AEF\u672A\u767B\u5F55\uFF0C\u65E0\u6CD5\u63D0\u53D6\u51ED\u636E");
          }
          callbacks.onProgress?.("\u8BFB\u53D6\u672C\u673A Kimi \u684C\u9762\u7AEF\u51ED\u636E\u2026");
          const cred = readKimiDesktopCredential();
          markLinked("kimi", stateDirOf());
          return {
            access: cred.accessToken.value,
            refresh: cred.refreshToken?.value ?? cred.accessToken.value,
            expires: Date.now() + 30 * 24 * 3600 * 1e3,
            // 30 days
            domain: cred.region || "cn",
            uid: cred.userId || ""
          };
        },
        async refreshToken(credentials) {
          try {
            const cred = readKimiDesktopCredential();
            return {
              access: cred.accessToken.value,
              refresh: cred.refreshToken?.value ?? cred.accessToken.value,
              expires: Date.now() + 30 * 24 * 3600 * 1e3,
              // 30 days
              domain: cred.region || "cn",
              uid: cred.userId || ""
            };
          } catch {
            return { ...credentials, expires: Date.now() + 30 * 24 * 3600 * 1e3 };
          }
        },
        getApiKey: (credentials) => {
          if (!kimiCodeStatus().available) throw new Error("Kimi \u672A\u767B\u5F55\uFF08kimi-code key \u7F3A\u5931\uFF0C\u8BF7\u5148\u5728 Kimi \u684C\u9762\u7AEF\u767B\u5F55\u6216\u8FD0\u884C /kimi.login\uFF09");
          return credentials.access;
        }
      },
      streamSimple: streamFor
    };
    pi.registerProvider(PROVIDER_ID, config);
  };
  registerKimi();
  pi.registerCommand("kimi", {
    description: "Kimi \u72B6\u6001\uFF08/kimi.status \u7684\u522B\u540D\uFF09",
    handler: async (_args, ctx) => {
      ctx.ui.notify(await describeKimi(), "info");
    }
  });
  pi.registerCommand("kimi.status", {
    description: "Kimi \u72B6\u6001\uFF1A\u767B\u5F55\u6001 / kimi-code key / \u53EF\u7528\u6A21\u578B",
    handler: async (_args, ctx) => {
      ctx.ui.notify(await describeKimi(), "info");
    }
  });
  pi.registerCommand("kimi.catalog", {
    description: "List the Kimi models this extension can run",
    handler: async (_args, ctx) => {
      ctx.ui.notify(await describeCatalog(), "info");
    }
  });
  pi.registerCommand("kimi.login", {
    description: "Re-read the desktop Kimi credential & refresh the provider (login entry)",
    handler: async (_args, ctx) => {
      const acct = kimiStatus();
      if (!acct.signedIn) {
        ctx.ui.notify(`Kimi \u684C\u9762\u7AEF\u672A\u767B\u5F55\uFF08${acct.reason ?? "\u65E0\u6CD5\u8BFB\u53D6\u51ED\u636E"}\uFF09\u3002\u8BF7\u5148\u5728 Kimi \u684C\u9762\u7AEF\u767B\u5F55\u4E00\u6B21\uFF08\u751F\u6210 kimiCode.apiKey\uFF09\uFF0C\u518D\u8FD0\u884C /kimi.login`, "error");
        return;
      }
      registerKimi();
      ctx.ui.notify(`\u5DF2\u91CD\u65B0\u8BFB\u53D6 Kimi \u51ED\u636E\uFF1A${acct.label ?? "Kimi"}\uFF08${acct.userId}\uFF09\uFF0C\u6A21\u578B ${buildKimiModels(safeUpstream().baseUrl).length} \u4E2A\u5DF2\u53D1\u5E03`, "info");
    }
  });
  pi.registerCommand("kimi.refresh", {
    description: "Re-read the desktop daimon config (apiKey/base URL) and model cache",
    handler: async (_args, ctx) => {
      registerKimi();
      ctx.ui.notify(
        `\u5DF2\u5237\u65B0 Kimi \u51ED\u636E\uFF1AapiKey ${safeCodeStatus().available ? "\u53EF\u7528" : "\u7F3A\u5931"}\uFF0C\u6A21\u578B ${buildKimiModels(safeUpstream().baseUrl).length} \u4E2A`,
        "info"
      );
    }
  });
  pi.registerCommand("kimi.reset", {
    description: "\u65AD\u5F00\u8FDE\u63A5\uFF1A\u6E05\u9664\u672C\u5730\u51ED\u636E\u4E0E\u72B6\u6001\uFF08\u7B49\u540C Pi \u8BBE\u7F6E\u9762\u677F\u7684\u65AD\u5F00\uFF09",
    handler: async (_args, ctx) => {
      try {
        const fs2 = await import("node:fs");
        const path3 = await import("node:path");
        const dir = stateDirOf();
        unlinkFromPi("kimi");
        clearLinkMarker("kimi", dir);
        const files = ["credential.json", "risk-state.json"];
        const removed = [];
        for (const f of files) {
          try {
            fs2.unlinkSync(path3.join(dir, f));
            removed.push(f);
          } catch {
          }
        }
        ctx.ui.notify(
          removed.length ? `\u5DF2\u6E05\u9664 ${removed.length} \u4E2A\u6587\u4EF6\uFF1A${removed.join(", ")}
\u8BF7\u8FD0\u884C /kimi.login \u91CD\u65B0\u767B\u5F55\u3002` : "\u672C\u5730\u72B6\u6001\u672C\u5C31\u5E72\u51C0\u3002",
          "info"
        );
      } catch (e) {
        ctx.ui.notify(`\u6E05\u9664\u5931\u8D25\uFF1A${e.message.slice(0, 200)}`, "error");
      }
    }
  });
}
function safeUpstream() {
  try {
    return resolveKimiUpstream();
  } catch {
    return {
      baseUrl: KIMI_CHAT_BASE_DEFAULT,
      chatHeaders: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
      sourcePath: "(unavailable)"
    };
  }
}
function safeCodeStatus() {
  return kimiCodeStatus();
}
async function describeKimi() {
  const lines = [];
  const acct = kimiStatus();
  if (acct.signedIn) {
    const fresh = acct.accessExpiresAtMs !== void 0 && isExpiryFresh(acct.accessExpiresAtMs, 6e4);
    const expiry = acct.accessExpiresAtMs && acct.accessExpiresAtMs > Date.now() ? `\uFF08access token \u81F3 ${new Date(acct.accessExpiresAtMs).toLocaleString()}\uFF0C${fresh ? "\u6709\u6548" : "\u5C06\u8FC7\u671F"}\uFF09` : "";
    lines.push(
      `\u8D26\u53F7  ${acct.label ?? "Kimi"}${acct.region ? ` \xB7 \u533A\u57DF ${acct.region}` : ""}${acct.membershipLevel !== void 0 ? ` \xB7 \u4F1A\u5458 ${acct.membershipLevel}` : ""}${expiry}`
    );
  } else {
    lines.push(`\u8D26\u53F7  \u672A\u767B\u5F55\uFF08${acct.reason ?? "\u65E0\u6CD5\u8BFB\u53D6"}\uFF09`);
  }
  const code = safeCodeStatus();
  if (code.available) {
    lines.push(
      `\u7F51\u5173  kimi-code key ${code.apiKeyPrefix}\uFF08\u6765\u6E90 ${code.source}\uFF09\xB7 ${code.baseUrl}`
    );
  } else if ((process.env["KIMI_CODE_API_KEY"] ?? "").trim() !== "") {
    lines.push(`\u7F51\u5173  \u4F7F\u7528 KIMI_CODE_API_KEY \u73AF\u5883\u53D8\u91CF\uFF08${process.env["KIMI_CODE_API_KEY"].slice(0, 10)}\u2026\uFF09`);
  } else {
    lines.push(`\u7F51\u5173  \u65E0 kimi-code key\uFF08${code.reason}\uFF09\u2014 \u8BF7\u5148\u5728 Kimi \u684C\u9762\u7AEF\u767B\u5F55\u4E00\u6B21`);
  }
  lines.push(`\u6A21\u578B  ${buildKimiModels(safeUpstream().baseUrl).length} \u4E2A\u53EF\u7528\uFF08\u8BE6\u89C1 /kimi.catalog\uFF09`);
  lines.push(...kimiStatusLines());
  return lines.join("\n");
}
async function describeCatalog() {
  const base = safeUpstream().baseUrl;
  const models = buildKimiModels(base);
  const cached = readKimiModelCache();
  const source = cached.length > 0 ? `\u684C\u9762\u7F13\u5B58 ${cached.length} \u6761` : "\u9759\u6001\u56DE\u9000\u5217\u8868";
  const lines = [
    `Kimi \u6A21\u578B\uFF08${source}\uFF0C\u7F51\u5173 ${base}\uFF09\uFF1A`,
    ...models.map((m) => `  \xB7 ${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}`)
  ];
  return lines.join("\n");
}
export {
  index_default as default
};
