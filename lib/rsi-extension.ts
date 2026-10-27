import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import rsiExtension, { type RsiOptions } from "./pi-rsi/extension.ts";
import { createReplayRunner } from "./pi-rsi/improve/replay.ts";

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

export function resolvePiRsiReplayCommand(
  options: PiRsiResolverOptions = {},
): { piBin: string; argsPrefix: string[] } | undefined {
  const env = options.env ?? process.env;
  if (env.PI_RSI_PI_BIN?.trim()) return undefined;
  const exists = options.fileExists ?? existsSync;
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
  return undefined;
}

export interface PiWebRsiExtensionOptions extends PiRsiResolverOptions {
  rsiFactory?: (pi: ExtensionAPI, options?: RsiOptions) => void;
}

export function createPiWebRsiExtension(
  options: PiWebRsiExtensionOptions = {},
): InlineExtension {
  const dataDir = resolvePiRsiDataDir(options);
  const replay = resolvePiRsiReplayCommand(options);
  const rsiFactory = options.rsiFactory ?? rsiExtension;
  const factory: ExtensionFactory = (pi) => {
    try {
      const rsiOptions: RsiOptions = { dir: dataDir };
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
  };
  return { name: "rsi", factory, replaceable: true, builtin: true };
}
