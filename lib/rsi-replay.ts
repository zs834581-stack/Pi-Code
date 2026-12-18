import { isAbsolute, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  SessionManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { createAppModelRuntime } from "./app-model-runtime.ts";
import { resolveModelSpec } from "./rsi-completion.ts";
import type { ReplayOutcome, ReplayRequest, ReplayRunner } from "./pi-rsi/improve/types.ts";
import { summarizeTrajectory, type Trajectory } from "./rsi-trace.ts";
import { createReplayRunner } from "./pi-rsi/improve/replay.ts";
import { resolvePiRsiReplayCommand, type PiRsiResolverOptions } from "./rsi-pi-bin.ts";

/**
 * M2: replay an eval task in this process instead of spawning `pi --print`.
 *
 * A packaged desktop app does not ship the CLI bundle, so the shell runner in
 * `lib/pi-rsi/improve/replay.ts` cannot find it. This runner builds the same
 * single-shot session the CLI would (one explicit skill, no project
 * extensions/context, in-memory session file) and reports the assistant text
 * the CLI prints. Keep the output contract of print mode: every text block of
 * the last assistant message plus a newline, `stopReason: "error" | "aborted"`
 * as exit code 1, and a timeout as a killed child (`exitCode: null`).
 */

const MAX_OUTPUT = 100_000;
const ABORT_GRACE_MS = 1_000;

/** The slice of `ModelRuntime` the runner needs; tests provide a list. */
export interface ReplayRuntime {
  getAvailable(): Promise<ReadonlyArray<{ provider: string; id: string }>>;
}

export interface ReplaySession {
  readonly messages: readonly unknown[];
  prompt(text: string, options?: { expandPromptTemplates?: boolean }): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
}

export interface ReplaySessionOptions {
  cwd: string;
  agentDir: string;
  skillPath: string;
  model: { provider: string; id: string };
  runtime: ReplayRuntime;
}

/** Everything that touches the SDK, so tests can replace it. */
export interface InProcessReplayDeps {
  runtime: ReplayRuntime;
  createSession(options: ReplaySessionOptions): Promise<ReplaySession>;
}

export interface InProcessReplayOptions {
  /** Global pi config directory; defaults to `getAgentDir()` (`~/.pi/agent`). */
  agentDir?: string;
  /** Reuse an existing runtime/session factory instead of building one. */
  deps?: InProcessReplayDeps;
  /** Create the runtime/session factory once per runner. Default: the pi SDK. */
  createDeps?: () => Promise<InProcessReplayDeps>;
  now?: () => number;
  abortGraceMs?: number;
  maxOutputChars?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * Resolve `provider/model`, a bare model id, or the first available model,
 * matching `--model` and `pickRsiModel`. Unlike the proposer, replay never
 * falls back to another model when the configured spec does not resolve: a
 * score measured on a different brain is worse than a spawn error.
 */
export async function pickReplayModel(
  runtime: ReplayRuntime,
  spec: string | undefined,
): Promise<{ provider: string; id: string } | undefined> {
  const available = await runtime.getAvailable();
  const resolved = resolveModelSpec(available, spec);
  if (resolved.warning !== undefined) console.warn(resolved.warning);
  return resolved.model;
}

/**
 * A run plus the tool history behind it.
 *
 * `ReplayOutcome` is the vendored print-mode contract and stays untouched; the
 * trajectory rides alongside it for the fork's behavioural checks. The CLI
 * runner cannot capture one, so a consumer must treat absence as "not measured"
 * rather than "passed".
 */
export type TracedOutcome = ReplayOutcome & { trace?: Trajectory };

export interface PrintOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** The text print mode would write for these session messages. */
export function renderPrintOutput(messages: readonly unknown[]): PrintOutput {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "assistant") continue;
    const stopReason = typeof message.stopReason === "string" ? message.stopReason : "stop";
    if (stopReason === "error" || stopReason === "aborted") {
      const detail = typeof message.errorMessage === "string" ? message.errorMessage : `Request ${stopReason}`;
      return { stdout: "", stderr: detail, exitCode: 1 };
    }
    let stdout = "";
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") stdout += `${block.text}\n`;
    }
    if (stopReason === "length") {
      return {
        stdout,
        stderr: "Response was truncated: the model reached its output token limit.",
        exitCode: 1,
      };
    }
    return { stdout, stderr: "", exitCode: 0 };
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

function defaultAgentDir(): string {
  try {
    return getAgentDir();
  } catch {
    return join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".pi", "agent");
  }
}

async function defaultDeps(agentDir: string): Promise<InProcessReplayDeps> {
  const runtime = await createAppModelRuntime({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  return {
    runtime,
    async createSession(options) {
      const services = await createAgentSessionServices({
        cwd: options.cwd,
        agentDir: options.agentDir,
        modelRuntime: runtime,
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          // Context files stay on, unlike project skills. A skill body is only
          // read when the agent decides to open it, so a measured object that
          // lives only there never reaches the model: both arms scored the same
          // and 49 rounds reported "no measurable gain". `AGENTS.md` is loaded
          // automatically, which is where the harness now writes each arm.
          noContextFiles: false,
          noThemes: true,
          noPromptTemplates: true,
          additionalSkillPaths: [options.skillPath],
        },
      });
      const { session } = await createAgentSessionFromServices({
        services,
        model: options.model as Model<Api>,
        sessionManager: SessionManager.inMemory(options.cwd),
      });
      return session;
    },
  };
}

export function createInProcessReplayRunner(options: InProcessReplayOptions = {}): { run(request: ReplayRequest): Promise<TracedOutcome> } {
  const maxOutput = Math.max(1_000, options.maxOutputChars ?? MAX_OUTPUT);
  const abortGraceMs = Math.max(1, options.abortGraceMs ?? ABORT_GRACE_MS);
  const now = options.now ?? Date.now;
  const agentDir = options.agentDir ?? defaultAgentDir();
  let deps: Promise<InProcessReplayDeps> | undefined;
  const getDeps = (): Promise<InProcessReplayDeps> => {
    if (options.deps !== undefined) return Promise.resolve(options.deps);
    deps ??= (options.createDeps ?? (() => defaultDeps(agentDir)))();
    return deps;
  };

  return {
    async run(request: ReplayRequest): Promise<TracedOutcome> {
      const started = now();
      const outcome = (fields: Partial<TracedOutcome> & { exitCode: number | null }): TracedOutcome => ({
        timedOut: false,
        ...fields,
        stdout: truncate(fields.stdout ?? "", maxOutput),
        stderr: truncate(fields.stderr ?? "", maxOutput),
        durationMs: now() - started,
      });

      let session: ReplaySession | undefined;
      let timer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;
      try {
        let resolved: InProcessReplayDeps;
        try {
          resolved = await getDeps();
        } catch (error) {
          return outcome({ exitCode: null, spawnError: messageOf(error) });
        }

        let model: { provider: string; id: string } | undefined;
        try {
          model = await pickReplayModel(resolved.runtime, request.model);
        } catch (error) {
          return outcome({ exitCode: null, spawnError: messageOf(error) });
        }
        if (model === undefined) {
          const message = `model not available: ${request.model ?? "(none)"}`;
          return outcome({ exitCode: null, spawnError: message, stderr: message });
        }

        let active: ReplaySession;
        try {
          active = await resolved.createSession({
            cwd: request.cwd,
            agentDir,
            skillPath: request.skillPath,
            model,
            runtime: resolved.runtime,
          });
          session = active;
        } catch (error) {
          return outcome({ exitCode: null, spawnError: messageOf(error) });
        }

        let timedOut = false;
        let failure: string | undefined;
        const settled = new Promise<void>((resolve) => {
          // Keep both timers referenced: an in-process run whose prompt never
          // settles must still reach the timeout branch. Unref'd timers let the
          // event loop drain first, so the run was cancelled by the parent
          // ("Promise resolution is still pending") instead of reporting a
          // killed child. Both timers are cleared in `finally`.
          timer = setTimeout(() => {
            timedOut = true;
            void Promise.resolve(active.abort()).catch(() => {});
            graceTimer = setTimeout(resolve, abortGraceMs);
          }, Math.max(1, request.timeoutMs));
          active.prompt(request.prompt, { expandPromptTemplates: false }).then(
            () => resolve(),
            (error: unknown) => {
              failure = messageOf(error);
              resolve();
            },
          );
        });
        await settled;

        if (timedOut) {
          return outcome({
            exitCode: null,
            stdout: renderPrintOutput(active.messages).stdout,
            stderr: `replay timed out after ${request.timeoutMs}ms`,
            timedOut: true,
          });
        }
        if (failure !== undefined) return outcome({ exitCode: 1, stderr: failure });
        const printed = renderPrintOutput(active.messages);
        return outcome({
          exitCode: printed.exitCode,
          stdout: printed.stdout,
          stderr: printed.stderr,
          trace: summarizeTrajectory(active.messages, now() - started),
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        try {
          session?.dispose();
        } catch {
          // A session that fails to dispose must not hide the replay result.
        }
      }
    },
  };
}

export type ReplayStrategy =
  | { kind: "cli"; piBin: string; argsPrefix: string[] }
  | { kind: "in-process" };

export interface ReplayStrategyOptions {
  env?: NodeJS.ProcessEnv;
  dataDir: string;
  /** `improve.piBin` as written in rsi-config.json, without env/defaults. */
  filePiBin?: string;
  /** Passed through to CLI discovery so a caller's project/executable wins. */
  cwd?: string;
  execPath?: string;
  fileExists?: (path: string) => boolean;
  warn?: (message: string) => void;
  /** Test seam for CLI discovery. */
  resolveCli?: (options: PiRsiResolverOptions & { dataDir: string }) => ReturnType<typeof resolvePiRsiReplayCommand>;
}

/**
 * Prefer the CLI when the user (or the bundled layout) provides one, because it
 * has the exact `pi --print` semantics. Otherwise replay in this process, the
 * fallback for dev checkouts and packaged layouts without a discoverable CLI.
 */
export function chooseReplayStrategy(options: ReplayStrategyOptions): ReplayStrategy {
  const env = options.env ?? process.env;
  const resolveCli = options.resolveCli ?? resolvePiRsiReplayCommand;
  const cli = resolveCli({
    env,
    dataDir: options.dataDir,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.execPath === undefined ? {} : { execPath: options.execPath }),
    ...(options.fileExists === undefined ? {} : { fileExists: options.fileExists }),
    ...(options.warn === undefined ? {} : { warn: options.warn }),
  });
  if (cli !== undefined) return { kind: "cli", piBin: cli.piBin, argsPrefix: cli.argsPrefix };
  // An explicit PI_RSI_PI_BIN is the user's choice: honour it even when bare.
  const envBin = env.PI_RSI_PI_BIN?.trim();
  if (envBin !== undefined && envBin.length > 0) {
    return { kind: "cli", piBin: envBin, argsPrefix: [] };
  }
  // A stale absolute path must fail loudly instead of silently replaying through
  // another runtime. A bare command name is different: the resolver just said it
  // is not on PATH, and trusting it again made every replay spawn-fail with
  // ENOENT while the status line claimed the in-process fallback was active.
  const fileBin = options.filePiBin?.trim();
  if (fileBin !== undefined && fileBin.length > 0 && (isAbsolute(fileBin) || /[\\/]/.test(fileBin))) {
    return { kind: "cli", piBin: fileBin, argsPrefix: [] };
  }
  return { kind: "in-process" };
}

export function createReplayRunnerFor(
  strategy: ReplayStrategy,
  options: { agentDir?: string } = {},
): ReplayRunner {
  return strategy.kind === "cli"
    ? createReplayRunner({
        piBin: strategy.piBin,
        ...(strategy.argsPrefix.length === 0 ? {} : { argsPrefix: strategy.argsPrefix }),
      })
    : createInProcessReplayRunner(options.agentDir === undefined ? {} : { agentDir: options.agentDir });
}
