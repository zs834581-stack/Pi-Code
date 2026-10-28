import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, delimiter, isAbsolute, join, resolve } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import rsiExtension, { type RsiOptions } from "./pi-rsi/extension.ts";
import { consolidateStore } from "./pi-rsi/consolidate.ts";
import { EXTRACTION_SYSTEM_PROMPT } from "./pi-rsi/extract.ts";
import { createReplayRunner } from "./pi-rsi/improve/replay.ts";
import { effectiveRsiSettings, readRsiFileConfig, rsiConfigPath } from "./rsi-config.ts";
import { retryPendingExperiences, writePendingReport } from "./rsi-maintenance.ts";

const PI_CLI_RELATIVE_PATH = join(
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);

export interface PiRsiResolverOptions {
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  cwd?: string;
  execPath?: string;
  fileExists?: (path: string) => boolean;
  /** RSI data directory holding rsi-config.json. */
  dataDir?: string;
  warn?: (message: string) => void;
}

export function resolvePiRsiDataDir(
  options: PiRsiResolverOptions = {},
): string {
  const env = options.env ?? process.env;
  const configured = env.PI_RSI_DIR?.trim();
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  let agentDir = options.agentDir;
  if (agentDir === undefined) {
    try {
      agentDir = getAgentDir();
    } catch {
      agentDir = join(homedir(), ".pi", "agent");
    }
  }
  return join(agentDir, "rsi");
}

let warnedMissingCli = false;

export function resolvePiRsiReplayCommand(
  options: PiRsiResolverOptions = {},
): { piBin: string; argsPrefix: string[] } | undefined {
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? existsSync;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const file = options.dataDir === undefined ? {} : readRsiFileConfig(options.dataDir);
  const configured = file.improve?.piBin?.trim();
  if (configured !== undefined && configured.length > 0) {
    // A bare command name is resolved through PATH by the replay runner; an
    // absolute path must exist, otherwise a stale setting would silently fall
    // back to a different pi and make improve results unreproducible.
    if (!isAbsolute(configured) || exists(configured)) return { piBin: configured, argsPrefix: [] };
    warn(
      `[pi-web] RSI improve.piBin is set but not found: ${configured} (${rsiConfigPath(options.dataDir ?? "<rsi dir>")})`,
    );
    return undefined;
  }
  // pi-rsi reads PI_RSI_PI_BIN itself through loadImproveConfig(); returning
  // undefined here keeps that override authoritative instead of shadowing it.
  if (env.PI_RSI_PI_BIN?.trim()) return undefined;
  const cwd = options.cwd ?? process.cwd();
  const execPath = options.execPath ?? process.execPath;
  const candidates = [
    join(cwd, "node_modules", PI_CLI_RELATIVE_PATH),
    join(dirname(execPath), "..", "server", "node_modules", PI_CLI_RELATIVE_PATH),
  ];
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return { piBin: execPath, argsPrefix: [candidate] };
    }
  }
  if (!warnedMissingCli) {
    warnedMissingCli = true;
    warn(
      "[pi-web] RSI improve cannot find a pi CLI. Set improve.piBin in rsi-config.json or PI_RSI_PI_BIN.",
    );
  }
  return undefined;
}

/**
 * `improve.piBin` values the settings panel offers as suggestions: the value
 * already in rsi-config.json, `PI_RSI_PI_BIN`, and every `pi` executable on
 * PATH. Free text stays valid, so an executable outside these still works.
 */
export function resolvePiBinCandidates(options: PiRsiResolverOptions = {}): string[] {
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? existsSync;
  const candidates: string[] = [];
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed !== undefined && trimmed.length > 0 && !candidates.includes(trimmed)) candidates.push(trimmed);
  };
  if (options.dataDir !== undefined) add(readRsiFileConfig(options.dataDir).improve?.piBin);
  add(env.PI_RSI_PI_BIN);
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi.bat", "pi"] : ["pi"];
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (directory.trim().length === 0) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      if (exists(candidate)) add(candidate);
    }
  }
  return candidates;
}

export interface PiWebRsiExtensionOptions extends PiRsiResolverOptions {
  rsiFactory?: (pi: ExtensionAPI, options?: RsiOptions) => void;
}

function pickContextModel(
  ctx: ExtensionContext,
  spec: string | undefined,
): ExtensionContext["model"] | undefined {
  if (spec !== undefined) {
    const slash = spec.indexOf("/");
    if (slash > 0) {
      const found = ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
      if (found !== undefined) return found;
    }
  }
  return ctx.model ?? ctx.modelRegistry.getAvailable()[0];
}

/**
 * M4: replay queued extractions once per session when the config opts in.
 * Runs before the first prompt so the model sees the recovered experiences in
 * the same turn; the report lets the panel explain what happened.
 */
function registerPendingReplay(
  pi: ExtensionAPI,
  dataDir: string,
  settings: ReturnType<typeof effectiveRsiSettings>,
): void {
  const maintenance = settings.maintenance;
  if (!maintenance.autoRetryPending) return;
  let replayed = false;
  pi.on("before_agent_start", async (_event, ctx) => {
    if (replayed) return;
    replayed = true;
    try {
      const model = pickContextModel(ctx, settings.config.model);
      const usable = model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model);
      const result = await retryPendingExperiences(dataDir, {
        ...(usable
          ? {
              complete: async (request: { systemPrompt: string; prompt: string; signal: AbortSignal }) => {
                const completion = await ctx.modelRegistry.complete(
                  model,
                  {
                    systemPrompt: request.systemPrompt || EXTRACTION_SYSTEM_PROMPT,
                    messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
                  },
                  { maxTokens: 800, signal: request.signal },
                );
                if (completion.stopReason === "error" || completion.stopReason === "aborted") {
                  throw new Error(completion.errorMessage ?? `model stopped with ${completion.stopReason}`);
                }
                return completion.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
              },
            }
          : {}),
        config: settings.config,
        max: maintenance.retryPendingMax,
      });
      await writePendingReport(dataDir, result);
      // M4 closes the loop: once a replay lands new experiences, apply the same
      // merge/revive/archive pass `/rsi-consolidate` runs, without replaying the
      // queue a second time. Nothing replayed means nothing to consolidate.
      if (result.processed > 0) {
        await consolidateStore(dataDir, {
          maxActive: settings.config.maxActive,
          threshold: settings.config.mergeThreshold,
        });
      }
    } catch {
      // Maintenance must never break the session.
    }
  });
}

export function createPiWebRsiExtension(
  options: PiWebRsiExtensionOptions = {},
): InlineExtension {
  const dataDir = resolvePiRsiDataDir(options);
  const settings = effectiveRsiSettings(dataDir, options.env ?? process.env);
  const file = settings.file;
  const replay = resolvePiRsiReplayCommand({ ...options, dataDir });
  const rsiFactory = options.rsiFactory ?? rsiExtension;
  const factory: ExtensionFactory = (pi) => {
    try {
      const rsiOptions: RsiOptions = { dir: dataDir };
      if (file.config !== undefined) rsiOptions.config = file.config;
      if (file.improve !== undefined) rsiOptions.improve = file.improve;
      if (replay !== undefined) {
        rsiOptions.improveDeps = {
          runner: createReplayRunner({
            piBin: replay.piBin,
            argsPrefix: replay.argsPrefix,
          }),
        };
      }
      rsiFactory(pi, rsiOptions);
    } catch (error) {
      console.error("[pi-web] RSI extension failed to load:", error);
    }
    try {
      registerPendingReplay(pi, dataDir, settings);
    } catch (error) {
      console.error("[pi-web] RSI pending replay failed to register:", error);
    }
  };
  return { name: "rsi", factory, replaceable: true, builtin: true };
}
