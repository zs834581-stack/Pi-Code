import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
import { effectiveRsiSettings } from "./rsi-config.ts";
import type { PiRsiResolverOptions } from "./rsi-pi-bin.ts";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay.ts";
import { retryPendingExperiences, writePendingReport } from "./rsi-maintenance.ts";
import { hasEvalTasks } from "./rsi-eval-ingest.ts";
import { runAutoLearnRule, type RsiAutoLearnConfig, type RsiAutoLearnTrigger } from "./rsi-autolearn.ts";

export { resolvePiBinCandidates, resolvePiRsiReplayCommand } from "./rsi-pi-bin.ts";
export type { PiRsiResolverOptions } from "./rsi-pi-bin.ts";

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
  const strategy = chooseReplayStrategy({
    env: options.env ?? process.env,
    dataDir,
    ...(file.improve?.piBin === undefined ? {} : { filePiBin: file.improve.piBin }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.execPath === undefined ? {} : { execPath: options.execPath }),
    ...(options.fileExists === undefined ? {} : { fileExists: options.fileExists }),
    ...(options.warn === undefined ? {} : { warn: options.warn }),
  });
  // Always hand pi-rsi a runner: with a CLI this is `pi --print`, without one
  // it is the in-process session. Leaving it undefined would make `/rsi-improve`
  // spawn a bare `pi` that a packaged or dev build may not have.
  const runner = createReplayRunnerFor(strategy, options.agentDir === undefined ? {} : { agentDir: options.agentDir });
  const rsiFactory = options.rsiFactory ?? rsiExtension;
  const factory: ExtensionFactory = (pi) => {
    try {
      const rsiOptions: RsiOptions = { dir: dataDir };
      if (file.config !== undefined) rsiOptions.config = file.config;
      if (file.improve !== undefined) rsiOptions.improve = file.improve;
      rsiOptions.improveDeps = { runner };
      rsiFactory(pi, rsiOptions);
    } catch (error) {
      console.error("[pi-web] RSI extension failed to load:", error);
    }
    try {
      registerPendingReplay(pi, dataDir, settings);
    } catch (error) {
      console.error("[pi-web] RSI pending replay failed to register:", error);
    }
    try {
      registerAutoLearn(pi, dataDir, settings.autoLearn);
    } catch (error) {
      console.error("[pi-web] RSI auto-learn failed to register:", error);
    }
  };
  return { name: "rsi", factory, replaceable: true, builtin: true };
}

/**
 * R7: fire self-learning rules from lifecycle hooks.
 *
 * - "task_complete"  → agent_settled (every settled round)
 * - "session_end"    → session_shutdown
 *
 * Heavy actions (consolidate/improve/eval-solidify) run fire-and-forget and must
 * never break the session; guardrails in runAutoLearnRule (cooldown, max-per-day,
 * require-evals) keep unattended runs bounded. The eval set is read once per event.
 */
function registerAutoLearn(
  pi: ExtensionAPI,
  dataDir: string,
  autoLearn: RsiAutoLearnConfig,
): void {
  if (autoLearn.rules.length === 0) return;
  const fire = (trigger: RsiAutoLearnTrigger) => (_event: unknown, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? "";
    const sessionId = ctx.sessionManager?.getSessionId() ?? "";
    void (async () => {
      let hasEvals = false;
      try {
        hasEvals = await hasEvalTasks(dataDir);
      } catch {
        // Default false: an improve rule with requireEvals then no-ops this round.
      }
      const now = new Date();
      for (const rule of autoLearn.rules) {
        if (rule.on !== trigger) continue;
        void runAutoLearnRule(rule, autoLearn, { dir: dataDir, cwd, sessionId, hasEvals, now }).catch(
          () => {
            // Auto-learn must never surface as a session error.
          },
        );
      }
    })();
  };
  pi.on("agent_settled", fire("task_complete"));
  pi.on("session_shutdown", fire("session_end"));
}
