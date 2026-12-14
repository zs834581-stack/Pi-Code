import { existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { readRsiFileConfig, rsiConfigPath } from "./rsi-config.ts";
import { configuredReplayBin } from "./rsi-replay-bin.ts";

const PI_CLI_RELATIVE_PATH = join(
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);

/**
 * Options for locating a `pi` executable. Kept in this module rather than
 * `rsi-extension.ts` so the replay strategy can resolve a CLI without importing
 * the extension (which itself imports the replay strategy).
 */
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
    // A bare command name must actually be resolvable on PATH. The vendored
    // default improve config ships `piBin: "pi"`, which a packaged desktop
    // install does not have: returning it makes every replay spawn-fail in
    // ~0ms, all checks score 0, and the RRSI gate sees 0 vs 0 forever.
    // Explicit paths keep the old behaviour — a stale one must fail loudly
    // instead of silently switching runtimes.
    if (isAbsolute(configured) && !exists(configured)) {
      warn(
        `[pi-web] RSI improve.piBin is set but not found: ${configured} (${rsiConfigPath(options.dataDir ?? "<rsi dir>")})`,
      );
      return undefined;
    }
    const resolved = configuredReplayBin(configured, env, exists);
    if (resolved !== undefined) return { piBin: resolved, argsPrefix: [] };
    warn(
      `[pi-web] RSI improve.piBin '${configured}' is not on PATH; falling back to in-process replay (${rsiConfigPath(options.dataDir ?? "<rsi dir>")})`,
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
