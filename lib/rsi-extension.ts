import { homedir } from "node:os";
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import rsiExtension, { type RsiOptions } from "./pi-rsi/extension.ts";
import { consolidateStore } from "./pi-rsi/consolidate.ts";
import { EXTRACTION_SYSTEM_PROMPT } from "./pi-rsi/extract.ts";
import { configuredModelSpec, effectiveRsiSettings, sessionModelSpec, skillsRootFor } from "./rsi-config.ts";
import type { PiRsiResolverOptions } from "./rsi-pi-bin.ts";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay.ts";
import { retryPendingExperiences, writePendingReport } from "./rsi-maintenance.ts";
import { hasEvalTasks, solidifySessionIntoEvalDetailed } from "./rsi-eval-ingest.ts";
import {
  evaluateRule,
  loadAutoLearnState,
  recordAutoLearnOutcome,
  summarizeAutoLearnOutcome,
  type RsiAutoLearnConfig,
  type RsiAutoLearnTrigger,
} from "./rsi-autolearn.ts";
import { recordAutoLearnEvent } from "./rsi-autolearn-events.ts";
import { drainAutoLearnRetries, runAutoLearnRuleWithRetry, type AutoLearnRetryDeps } from "./rsi-autolearn-retry.ts";
import {
  defaultRetryQueueIO,
  mutateRetryQueue,
  rescheduleDeadRetryJobs,
  resetRevivalCountsForRules,
  retryQueueSummary,
} from "./rsi-retry-queue.ts";
import { resolveModelSpec } from "./rsi-completion.ts";
import { rsiRunConsolidate } from "./rsi-api.ts";
import { runRsiVerify, retireStaleExperiences } from "./rsi-verify.ts";
import { runImproveForProject } from "./rsi-improve-service.ts";
import { formatRsiStatus, readRsiStatus } from "./rsi-status.ts";
import { applyCredit } from "./pi-rsi/credit.ts";
import { adoptedIds, appendRecallEvent, applyAdoption, readRecallEvents, type RecallOutcome } from "./rsi-recall-log.ts";
import { appendExperienceReuse, appendReuse, detectSkillUse, readExperienceReuse, readReuse } from "./rsi-reuse.ts";
import { detectExperienceUse } from "./rsi-experience-usage.ts";
import {
  injectedPromptFor,
  noteInjectedPrompt,
  observeSession,
  promptFingerprint,
  summarizeSession,
} from "./rsi-session-watch.ts";
import { maybeSettlePromptRegression } from "./rsi-prompt-regression.ts";
import { maybeSettleSkillRegression } from "./rsi-regression.ts";
import { maybeSettleComponentRegression } from "./rsi-component-regression.ts";
import { detectRememberedIds, readExperienceSources, recordExperienceSources } from "./rsi-experience-source.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import {
  experienceFilePath,
  loadExperiences,
  resolveExperience,
  rewriteExperiences,
} from "./pi-rsi/store.ts";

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
  /**
   * Injection seam for the auto-learn actions. Production leaves it undefined
   * and the real runners are used; tests pass fakes so a lifecycle hook can be
   * exercised end to end without spending a replay round.
   */
  autoLearnDeps?: AutoLearnRetryDeps;
}

function pickContextModel(
  ctx: ExtensionContext,
  spec: string | undefined,
): ExtensionContext["model"] | undefined {
  const wanted = spec?.replace(/\s+/g, " ").trim() ?? "";
  if (wanted.length === 0) return ctx.model ?? ctx.modelRegistry.getAvailable()[0];
  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const exact = ctx.modelRegistry.find(wanted.slice(0, slash).trim(), wanted.slice(slash + 1).trim());
    if (exact !== undefined) return exact;
  }
  const available = ctx.modelRegistry.getAvailable();
  const resolved = resolveModelSpec(available, wanted);
  if (resolved.warning !== undefined) console.warn(resolved.warning);
  if (resolved.model !== undefined) return resolved.model as ExtensionContext["model"];
  // An explicit configured model that matches nothing is refused rather than
  // silently replaced by another model (session or first available): the same
  // rule as `pickRsiModel`.
  const names = available.map((model) => `${model.provider}/${model.id}`);
  const listed = names.length === 0 ? "no models available" : `available: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`;
  console.warn(`[rsi] configured model "${wanted}" is unavailable; refusing to substitute another model (${listed})`);
  return undefined;
}

/**
 * Completion backed by the live session's model registry so `rsi_verify` /
 * `rsi_self_correct` follow the configured model, or the session model when
 * none is configured. Returns undefined when the context has no usable model.
 */
export function contextCompletion(
  ctx: ExtensionContext | undefined,
  settings: ReturnType<typeof effectiveRsiSettings>,
): ((request: { systemPrompt: string; prompt: string; signal: AbortSignal }) => Promise<string>) | undefined {
  const registry = ctx?.modelRegistry;
  if (ctx === undefined || registry === undefined) return undefined;
  const model = pickContextModel(ctx, configuredModelSpec(settings));
  if (model === undefined || !registry.hasConfiguredAuth(model)) return undefined;
  return async (request) => {
    const completion = await registry.complete(
      model,
      {
        systemPrompt: request.systemPrompt,
        messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
      },
      { maxTokens: 800, signal: request.signal },
    );
    if (completion.stopReason === "error" || completion.stopReason === "aborted") {
      throw new Error(completion.errorMessage ?? `model stopped with ${completion.stopReason}`);
    }
    return completion.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  };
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
  let replayed = false;
  pi.on("before_agent_start", async (event, ctx) => {
    // RRSI — keep the capability guidance and the editable `recall-prompt`
    // Harness component in the same hook so the extension registers exactly one
    // before_agent_start handler (callers that index handlers by name rely on it).
    const sections = event?.systemPromptOptions?.sections;
    if (sections !== undefined) {
      sections[RSI_STATUS_PROMPT_SECTION] = RSI_STATUS_GUIDANCE;
      try {
        const text = (await readFile(join(dataDir, "recall-prompt.md"), "utf8")).trim();
        // What the model sees is trimmed and clipped, so the fingerprint is taken
        // over the injected string, not the file: a hash of the raw file would
        // not match what this session actually received.
        const injected = text.slice(0, 4000);
        if (injected.length > 0) {
          sections[HARNESS_PROMPT_SECTION] = injected;
          // Stash it for the settle handler: that is the only place that knows
          // how the session went, and re-reading the file there could attribute
          // the session to bytes a later round already replaced.
          noteInjectedPrompt(ctx.sessionManager.getSessionId?.() ?? "", promptFingerprint(injected));
        } else delete sections[HARNESS_PROMPT_SECTION];
      } catch {
        // No prompt file yet: never break the session.
      }
      // RRSI — `tool-policy` is a declared Harness component. Without a real
      // consumer here its promotion only changed replay input, so a round could
      // spend its budget on a policy no live session ever followed. Render the
      // JSON as a bounded prompt section: the same bytes the model sees next turn.
      try {
        const raw = await readFile(join(dataDir, "tool-policy.json"), "utf8");
        const policy = toolPolicyPrompt(raw);
        if (policy === undefined) delete sections[TOOL_POLICY_PROMPT_SECTION];
        else sections[TOOL_POLICY_PROMPT_SECTION] = policy;
      } catch {
        delete sections[TOOL_POLICY_PROMPT_SECTION];
      }
    }
    // Durable retry queue: recover rounds that failed, or were interrupted by
    // a restart, before the first prompt. Fire-and-forget like the replay above;
    // the queue's lease/backoff bounds do the throttling. This is intentionally
    // independent of `maintenance.autoRetryPending` (that switch only governs
    // the older extraction-pending replay).
    void drainAutoLearnRetries(dataDir, settings.autoLearn, ctx.cwd ?? "").catch(() => {});
    if (replayed || !maintenance.autoRetryPending) return;
    replayed = true;
    try {
      const model = pickContextModel(ctx, configuredModelSpec(settings));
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

/** RRSI — the editable `recall-prompt` component is a separate prompt section. */
const HARNESS_PROMPT_SECTION = "rsi-harness";

/** The `tool-policy` Harness component has to reach a live session to be measurable. */
export const TOOL_POLICY_PROMPT_SECTION = "rsi-tool-policy";

/**
 * Render a promoted tool policy as prompt text. Only object keys are accepted:
 * a stray scalar or array is not a policy and must not inject an empty section.
 */
export function toolPolicyPrompt(raw: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const entries = Object.entries(parsed as Record<string, unknown>)
		.filter(([key]) => /^[a-zA-Z0-9_.-]+$/.test(key))
		.map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`);
	if (entries.length === 0) return undefined;
	const text = entries.join("\n");
	return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
}

/**
 * Always-on capability guidance. The evidence regime lives in the backend, so an
 * agent that judges capabilities from its own tool list wrongly concludes the
 * loop is missing. Deliberately NOT gated on recall-prompt.md, which does not
 * exist until the first improvement round writes it.
 */
const RSI_STATUS_PROMPT_SECTION = "rsi-status-guidance";
const RSI_STATUS_GUIDANCE = [
	"RSI/RRSI capability facts — read before answering ANY question about whether RSI or RRSI is available.",
	"Eight evidence-regime components are implemented in the backend and enabled by default:",
	"1 leakage screening, 2 noise floor, 3 cost-aware acceptance, 4 evidence ledger with negative evidence, 5 annealed edit budget, 6 component pruning, 7 cold-component structured exploration, plus an independent authority gate (audit, continuity and replay protection).",
	"They run inside the improvement pipeline, NOT in your tool list; their absence from the tool list is expected.",
	"NEVER answer 'not implemented', 'capability missing', or 'only a prototype' from the tool list or by repeating an earlier answer in this conversation.",
	"Call rsi_evidence_status FIRST and answer from its report.",
	"'NOT run yet' means no improvement round has executed yet, not that the capability is absent.",
	"Unattended rounds are bounded by cooldowns plus a durable retry queue: a transient failure is persisted to disk, replayed with backoff after a restart, and reported by rsi_evidence_status; an exhausted entry stays visible instead of being silently dropped.",
	"A last=error round that is already queued for retry is a transient fault, not a missing capability: report it as retrying, never as 'the closed loop is broken'.",
	"A dead retry entry means the retry budget was exhausted, NOT that the closed loop is broken. Fault classes fixed in this build (eval set over maxTasks; total timeout from an oversized scoring set, now prevented by fitting the scored set to totalTimeoutMs) are automatically re-queued on the next drain when the eval set is healthy: up to 3 times per entry with a 30min cooldown. An entry that has already used all 3 revivals, or whose eval set is unhealthy, stays dead until rsi_retry_now: never assume a dead entry healed without checking rsi_evidence_status. For any other cause, fix the reported root cause and call rsi_retry_now (or use retry_now in the settings panel); retry_now is NOT a CLI command. Never call a dead entry a transient error, and never call the closed loop broken without calling rsi_evidence_status and checking whether it has already been healed.",
	"The in-process replay runner is the built-in runner; when a configured 'pi' is not on PATH it falls back automatically and stays fully functional. Never report that fallback as a defect.",
	"中文：八项 RRSI 证据制度已在后端默认启用，不属于 agent 工具；回答「RSI/RRSI 是否具备」前必须先调用 rsi_evidence_status，禁止仅凭工具清单或历史答案断言「未具备」。自动学习另有持久化重试队列：瞬时失败落盘、退避重放、重启可恢复，耗尽后仍可见。已入队重试的 last=error 属瞬时故障，应说明「正在重试」，不要判成闭环断裂；dead 只表示重试预算耗尽，不等于闭环断裂：本版已修复的故障类型（eval 超过 maxTasks、评分集过大导致的 total timeout，现已按 totalTimeoutMs 自动裁剪评分集）会在 eval 集健康时于下次 drain 自动重新排队，每个条目最多 3 次、间隔 30 分钟；用满 3 次或 eval 集不健康时不会自动复活，需调用 rsi_retry_now 工具，且不要未确认就断言已自愈；其余需按报告修根因后调用 rsi_retry_now 工具（或设置面板 retry_now 按钮），retry_now 不是 CLI 命令。不要判成瞬时故障，也不要在未调用 rsi_evidence_status 确认是否已自愈前断言闭环断裂。in-process replay runner 是内置回放器，配置的 'pi' 不在 PATH 时自动兜底且功能完整，不要当成缺陷。",
].join(" ");

/** Cursor for the recall log: the last `rsi-usage` entry already recorded. */
const RECALL_STATE_FILE = "recall-state.json";

interface SessionEntryLike {
  id?: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; isError?: boolean; toolName?: string };
}

/**
 * Did this window do anything beyond talk?
 *
 * The automatic path has exactly one positive signal available: a settlement
 * where a tool call succeeded. Without that gate every chat turn would credit
 * whatever lesson the rotation fallback injected, and a store whose weights all
 * sit at the ceiling would drift upward on noise alone.
 */
function didRealWork(window: readonly SessionEntryLike[]): boolean {
  for (const entry of window) {
    if (entry.message?.role === "toolResult" && entry.message.isError !== true) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function readRecallCursor(dir: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, RECALL_STATE_FILE), "utf8")) as unknown;
    return isPlainRecord(parsed) && typeof parsed.lastEntryId === "string" ? parsed.lastEntryId : undefined;
  } catch {
    return undefined;
  }
}

async function writeRecallCursor(dir: string, lastEntryId: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  // Written through a temp file: a settle that is interrupted mid-write used to
  // leave a truncated cursor, and the next settle then replayed the session from
  // the beginning. Entry ids still dedupe, but the replay cost grows with the
  // log.
  const path = join(dir, RECALL_STATE_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ lastEntryId })}\n`, "utf8");
  await rename(tmp, path);
}

/**
 * Copy the vendored `rsi-usage` session entries into `<rsiDir>/recall.jsonl`.
 *
 * The vendored extension already counts injections and penalties but keeps them
 * in the session, where only the chat UI can see them; `stats.adopted` therefore
 * had no writer. This hook reads the same entries one settle later and records
 * them where the rest of the loop can query them, then credits survival to the
 * adoption counter. It never changes weight — see `rsi-recall-log.ts`.
 */
function registerRecallAttribution(pi: ExtensionAPI, dataDir: string): void {
  pi.on("agent_settled", async (_event, ctx) => {
    try {
      const branch = ctx.sessionManager.getBranch() as unknown as SessionEntryLike[];
      const cursor = await readRecallCursor(dataDir);
      const startIndex = cursor === undefined ? 0 : branch.findIndex((entry) => entry.id === cursor) + 1;
      const window = branch.slice(startIndex < 0 ? 0 : startIndex);
      if (window.length === 0) return;
      const fresh = window.filter((entry) => entry.customType === "rsi-usage" && isPlainRecord(entry.data));
      const rawSessionId = ctx.sessionManager.getSessionId?.() ?? "";
      // Most settles carry no new injection. Reading `recall.jsonl` to build a
      // dedupe set for nothing is the quadratic cost that grew with the log, so
      // the attribution block is skipped then and the cursor simply stays put.
      if (fresh.length > 0) {
        // The cursor is the fast path; the entry ids are the guarantee. If a
        // settle arrives without a usable id the cursor cannot advance, and
        // re-reading the same entry would credit adoption twice.
        const logged = new Set(
          (await readRecallEvents(dataDir)).map((event) => event.entryId).filter((id): id is string => id !== undefined),
        );
        // Scoped per turn. A settle can carry several injections at once (the
        // branch is sliced from the cursor), and crediting "some tool call in
        // this window succeeded" to every adopted lesson in it inflated
        // `stats.succeeded` and, through reliability, the weight of lessons no
        // turn actually used. The injection is written when its turn settles, so
        // its work precedes it; some transcripts record the marker first, which
        // is why the entries up to the next injection are the fallback.
        const usageAt = fresh.map((entry) => window.indexOf(entry));
        for (let position = 0; position < fresh.length; position += 1) {
          const entry = fresh[position];
          const index = usageAt[position];
          const previous = position === 0 ? -1 : usageAt[position - 1];
          const next = position + 1 < usageAt.length ? usageAt[position + 1] : window.length;
          const worked = didRealWork(window.slice(previous + 1, index < 0 ? window.length : index))
            || didRealWork(window.slice(index + 1, next));
          if (entry.id !== undefined && logged.has(entry.id)) continue;
          const data = entry.data as Record<string, unknown>;
          const ids = stringList(data.ids);
          if (ids.length === 0) continue;
          const outcome = (
            data.outcome === "completed" || data.outcome === "aborted" || data.outcome === "error"
              ? data.outcome
              : "unknown"
          ) as RecallOutcome;
          const penalized = stringList(data.penalized);
          const adopted = adoptedIds(ids, penalized, outcome);
          await appendRecallEvent(dataDir, {
            at: typeof data.at === "string" ? data.at : new Date().toISOString(),
            ...(rawSessionId.length === 0 ? {} : { sessionId: rawSessionId }),
            ...(entry.id === undefined ? {} : { entryId: entry.id }),
            ids,
            outcome,
            penalized,
            adopted,
          });
          if (adopted.length === 0) continue;
          // `adopted` only means "injected, unpenalised, finished". That is not a
          // success, so it used to bump a counter and stop. Credit the turn's
          // lessons for real only when some tool call actually succeeded; this is
          // what keeps `stats.succeeded` from staying 0 forever and what gives
          // `scoreExperience`'s reliability term something to measure.
          const credited = worked ? adopted : [];
          await withStoreLock(dataDir, async () => {
            const file = experienceFilePath(dataDir);
            const list = await loadExperiences(file);
            const adoptedList = applyAdoption(list, adopted);
            const target = new Set(credited);
            await rewriteExperiences(
              file,
              target.size === 0 ? adoptedList : adoptedList.map((experience) => (target.has(experience.id) ? applyCredit(experience, "good") : experience)),
            );
          });
        }
      }
      // Reuse telemetry: a skill under `.pi/skills` that this session touched is
      // the only observation that a promotion landed in real work. Recorded once
      // per session and skill — repeated reads are one reuse event.
      const used = detectSkillUse(window);
      if (used.length > 0) {
        const existing = await readReuse(dataDir);
        const known = new Set(
          existing
            // A session-less host cannot tell two turns apart across restarts:
            // only entries from a known session can dedupe by session id, and
            // letting an empty id match every row dropped every later use.
            .filter((entry) => rawSessionId.length > 0 && entry.sessionId === rawSessionId)
            .map((entry) => entry.skill),
        );
        const at = new Date().toISOString();
        await appendReuse(
          dataDir,
          used
            .filter((skill) => !known.has(skill))
            .map((skill) => ({
              at,
              ...(rawSessionId.length === 0 ? {} : { sessionId: rawSessionId }),
              skill,
              signal: "read" as const,
            })),
        );
      }
      // Lesson-level reuse signal: a transcript mentioning the lesson's action
      // clause is advisory evidence that the lesson was used, not merely that
      // its skill was read. It never moves weights or gates.
      const experiences = await loadExperiences(experienceFilePath(dataDir)).catch(() => []);
      const usedExperiences = experiences.length === 0 ? [] : detectExperienceUse(window, experiences);
      if (usedExperiences.length > 0) {
        const existing = await readExperienceReuse(dataDir);
        const known = new Set(
          existing
            .filter((entry) => rawSessionId.length > 0 && entry.sessionId === rawSessionId)
            .map((entry) => entry.experienceId),
        );
        const at = new Date().toISOString();
        await appendExperienceReuse(
          dataDir,
          usedExperiences
            .filter((experienceId) => !known.has(experienceId))
            .map((experienceId) => ({
              at,
              ...(rawSessionId.length === 0 ? {} : { sessionId: rawSessionId }),
              experienceId,
              signal: "transcript" as const,
            })),
        );
      }
      // Source binding: a lesson stored in this session gets the session id the
      // producer never wrote. Without it, "which case proves this lesson" can only
      // be guessed from wording.
      const remembered = detectRememberedIds(window);
      if (remembered.length > 0) {
        const known = await readExperienceSources(dataDir);
        const outcome = (() => {
          const latest = fresh.at(-1)?.data;
          const value = isPlainRecord(latest) ? latest.outcome : undefined;
          return value === "completed" || value === "aborted" || value === "error" ? value : "unknown";
        })();
        const at = new Date().toISOString();
        await recordExperienceSources(
          dataDir,
          remembered
            .filter((id) => !known.has(id))
            .map((experienceId) => ({
              at,
              experienceId,
              ...(rawSessionId.length === 0 ? {} : { sessionId: rawSessionId }),
              ...(ctx.cwd === undefined || ctx.cwd.length === 0 ? {} : { cwd: ctx.cwd }),
              outcome,
            })),
        );
      }
      const last = window.at(-1);
      if (last?.id !== undefined) await writeRecallCursor(dataDir, last.id);
    } catch {
      // Attribution is bookkeeping: it must never break a session.
    }
  });
}

/**
 * Record what each real session did with the bytes it was given.
 *
 * This is the row the loop was missing: `recall.jsonl` only exists for turns
 * that injected an experience, so a prompt-only promotion produced no evidence
 * at all, and `rsi-regression` could only act on skill promotions. A row is
 * written on every settle (cheap: counts plus a hash, never text) and readers
 * keep the last one per session, because the row is cumulative within a session.
 */
function registerSessionWatch(pi: ExtensionAPI, dataDir: string): void {
  pi.on("agent_settled", async (_event, ctx) => {
    try {
      const sessionManager = ctx.sessionManager as unknown as {
        getBranch?: () => unknown[];
        getSessionId?: () => string;
      };
      const branch = sessionManager.getBranch?.() ?? [];
      // An empty branch means nothing happened yet; recording it would only add
      // a zero-work row that every cohort statistic then has to filter out.
      if (branch.length === 0) return;
      const sessionId = sessionManager.getSessionId?.() ?? "";
      const signals = summarizeSession(branch);
      // Only the injected hash from `before_agent_start` is authoritative. A
      // session with no hash predates the prompt (or had an empty one), which
      // is exactly the baseline cohort a regression check compares against.
      const fingerprint = sessionId.length === 0 ? undefined : injectedPromptFor(sessionId);
      const model = ctx.model === undefined ? undefined : `${ctx.model.provider}/${ctx.model.id}`;
      await observeSession(dataDir, {
        at: new Date().toISOString(),
        ...(sessionId.length === 0 ? {} : { sessionId }),
        ...(ctx.cwd === undefined || ctx.cwd.length === 0 ? {} : { cwd: ctx.cwd }),
        ...(model === undefined ? {} : { model }),
        ...(fingerprint === undefined ? {} : { promptHash: fingerprint }),
        ...signals,
        source: "live",
      });
      // Real-session verdicts on the live components: judged from work, not
      // replay. Still fire-and-forget from the hook's point of view, but the
      // three detectors run *in sequence*: one applied.json can promote skill +
      // recall-prompt + project-rules together, so all three can select the same
      // live run. Fired in parallel they each read the pre-rollback state and
      // append duplicate revert/ledger entries. In sequence the later detector
      // sees the `rolledBack` marker the first one wrote and skips it; each
      // detector already filters that marker when picking its live run.
      void (async () => {
        await maybeSettlePromptRegression({ dir: dataDir, cwd: ctx.cwd }).catch(() => {});
        await maybeSettleSkillRegression({ dir: dataDir, cwd: ctx.cwd }).catch(() => {});
        await maybeSettleComponentRegression({ dir: dataDir, cwd: ctx.cwd }).catch(() => {});
      })().catch(() => {});
    } catch {
      // Observation is bookkeeping: it must never break a session.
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
      registerAutoLearn(pi, dataDir, settings.autoLearn, options.autoLearnDeps);
    } catch (error) {
      console.error("[pi-web] RSI auto-learn failed to register:", error);
    }
    try {
      registerRsiAgentTools(pi, dataDir, settings);
    } catch (error) {
      console.error("[pi-web] RSI agent tools failed to register:", error);
    }
    try {
      // Registered before recall attribution on purpose: observation is the
      // simpler read of the same branch, and keeping attribution last preserves
      // the hook order other code (and the panel's handler index) relies on.
      registerSessionWatch(pi, dataDir);
    } catch (error) {
      console.error("[pi-web] RSI session observation failed to register:", error);
    }
    try {
      registerRecallAttribution(pi, dataDir);
    } catch (error) {
      console.error("[pi-web] RSI recall attribution failed to register:", error);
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
 * require-evals) keep unattended runs bounded, and runAutoLearnRuleWithRetry
 * persists transient failures to the durable retry queue (drained here and at
 * session start). The eval set is read once per event.
 */
function registerAutoLearn(
  pi: ExtensionAPI,
  dataDir: string,
  autoLearn: RsiAutoLearnConfig,
  deps?: AutoLearnRetryDeps,
): void {
  if (autoLearn.rules.length === 0) return;
  const fire = (trigger: RsiAutoLearnTrigger) => (_event: unknown, ctx: ExtensionContext) => {
    const cwd = ctx.cwd ?? "";
    const sessionId = ctx.sessionManager?.getSessionId() ?? "";
    void (async () => {
      // A long session may fail and recover without ever restarting, so each
      // auto-learn event also nudges the durable queue. Concurrent drains are
      // serialized inside the queue; a due job is claimed under a lease.
      void drainAutoLearnRetries(dataDir, autoLearn, cwd).catch(() => {});
      let hasEvals = false;
      try {
        hasEvals = await hasEvalTasks(dataDir);
      } catch {
        // Default false: an improve rule with requireEvals then no-ops this round.
      }
      const now = new Date();
      // Resolve the skills root once: global scope points at the user skills dir
      // (loaded by every project), project scope at `<skillCwd>/.pi/skills`.
      let skillCwd: string | undefined;
      let skillsRoot: string | undefined;
      try {
        const file = effectiveRsiSettings(dataDir).file;
        skillCwd = file.skillCwd?.trim() || undefined;
        skillsRoot = skillsRootFor(cwd, file);
      } catch {
        // Unreadable config just falls back to the session cwd defaults.
      }
      const sessionModel = sessionModelSpec(ctx.model);
      const ruleCtx = {
        dir: dataDir,
        cwd,
        sessionId,
        hasEvals,
        now,
        ...(sessionModel === undefined ? {} : { model: sessionModel }),
        ...(skillCwd === undefined ? {} : { skillCwd }),
        ...(skillsRoot === undefined ? {} : { skillsRoot }),
      };
      for (const rule of autoLearn.rules) {
        // A disabled rule is a configuration fact, not a trigger that failed:
        // recording one row per disabled rule per session would drown the log
        // that exists to explain missing rounds.
        if (rule.on !== trigger || !rule.enabled) continue;
        void (async () => {
          try {
            const result = await runAutoLearnRuleWithRetry(rule, autoLearn, ruleCtx, deps);
            if (!result.ran) {
              // The guardrail said no. Record *which* guardrail: "skipped" with
              // no reason is the state that made a live rule look broken.
              const decision = evaluateRule(rule, autoLearn, loadAutoLearnState(dataDir), ruleCtx);
              await recordAutoLearnEvent(dataDir, {
                at: new Date().toISOString(),
                ruleId: rule.id,
                action: rule.action,
                trigger,
                ...(cwd.length === 0 ? {} : { cwd }),
                decision: decision.reason === "disabled" ? "disabled" : "guardrail",
                ...(decision.reason === undefined ? {} : { reason: decision.reason }),
                ...(decision.elapsedMin === undefined ? {} : { elapsedMin: decision.elapsedMin }),
                ...(decision.waitMin === undefined ? {} : { waitMin: decision.waitMin }),
              });
              return;
            }
            const outcome = summarizeAutoLearnOutcome(result.detail);
            const detail = result.detail as { improvementId?: unknown } | null;
            await recordAutoLearnEvent(dataDir, {
              at: new Date().toISOString(),
              ruleId: rule.id,
              action: rule.action,
              trigger,
              ...(cwd.length === 0 ? {} : { cwd }),
              decision: "ran",
              status: outcome.status,
              summary: outcome.summary,
              ...(typeof detail?.improvementId === "string" ? { roundId: detail.improvementId } : {}),
            });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            // A failure outside the action (state I/O, guardrail) is still a
            // failed unattended round. Persist it instead of silently dropping
            // it, so the status report can explain a missing ledger entry.
            try {
              // Same guardrail scope the rule itself is keyed by: `skillCwd`
              // redirects the work of every session into one project folder.
              recordAutoLearnOutcome(dataDir, rule.id, { status: "error", summary: message }, new Date(), undefined, skillCwd ?? cwd);
            } catch {
              // Auto-learn must never surface as a session error.
            }
            try {
              await recordAutoLearnEvent(dataDir, {
                at: new Date().toISOString(),
                ruleId: rule.id,
                action: rule.action,
                trigger,
                ...(cwd.length === 0 ? {} : { cwd }),
                decision: "error",
                reason: message.slice(0, 300),
              });
            } catch {
              // The trigger log is best effort, like the outcome above.
            }
          }
        })();
      }
    })();
  };
  pi.on("agent_settled", fire("task_complete"));
  pi.on("session_shutdown", fire("session_end"));
}

/**
 * R8: expose the closed-loop steps as agent-callable tools so the agent can drive
 * the full RSI cycle itself — 存(rsi_remember) → 取(rsi_recall) → 用(automatic
 * recall injection) → 验证/淘汰(rsi_verify) → 反馈(rsi_feedback) → 自修正
 * (rsi_self_correct) — instead of only relying on the background auto-learn daemon.
 *
 * These are fork glue: they register on the same `pi` the vendored extension uses
 * and delegate to the existing runRsiVerify / rsiRunConsolidate / runImproveForProject
 * / solidifySessionIntoEval / applyCredit paths, so the loop has one implementation.
 * No vendored file is touched, so `sync:check` stays green.
 */
function registerRsiAgentTools(
  pi: ExtensionAPI,
  dataDir: string,
  settings: ReturnType<typeof effectiveRsiSettings>,
): void {
  pi.registerTool({
    name: "rsi_verify",
    label: "Verify & retire experiences",
    description:
      "Re-judge stored experiences with the model and retire stale or invalid ones. Closes the 'verification' half of the RSI loop. Use when a recalled lesson might be outdated, or as the first step of a self-correction pass.",
    parameters: Type.Object({
      max: Type.Optional(Type.Number({ description: "Upper bound on experiences re-judged this run." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const complete = contextCompletion(ctx, settings);
        const result = await rsiRunConsolidate(dataDir, {
          config: settings.config,
          ...(complete === undefined ? {} : { complete }),
          runRetire: true,
          runVerify: true,
          ...(params.max === undefined ? {} : { maxPending: params.max }),
        });
        const lines = [
          `consolidated: ${result.plan.merges} merged, ${result.plan.archivedIds.length} archived, ${result.plan.active} active`,
        ];
        if (result.verified) {
          lines.push(
            `verified ${result.verified.checked} (${result.verified.verified.length} valid, ${result.verified.retired.length} invalid, ${result.verified.inconclusive} inconclusive)`,
          );
          for (const failure of result.verified.failures?.slice(0, 5) ?? []) {
            lines.push(`  inconclusive ${failure.id}: ${failure.error}`);
          }
          if ((result.verified.failures?.length ?? 0) > 5) {
            lines.push(`  … ${(result.verified.failures?.length ?? 0) - 5} more inconclusive`);
          }
        } else {
          lines.push("verification skipped (no model configured)");
        }
        if (result.retired) lines.push(`retired ${result.retired.count} stale: ${result.retired.ids.join(", ") || "none"}`);
        return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
      } catch (error) {
        return { content: [{ type: "text", text: `rsi_verify failed: ${error instanceof Error ? error.message : String(error)}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "rsi_feedback",
    label: "Give feedback on an experience",
    description:
      "Record that a recalled experience worked (good) or failed (bad) in a real task. Updates its credit/weight so the RSI loop can self-correct. Use right after applying a lesson and observing the outcome.",
    parameters: Type.Object({
      id: Type.String({ description: "Experience id or alias returned by rsi_recall." }),
      outcome: Type.Union([Type.Literal("good"), Type.Literal("bad")], {
        description: "Whether the experience proved correct or wrong this time.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        const file = experienceFilePath(dataDir);
        const updated = await withStoreLock(dataDir, async () => {
          const list = await loadExperiences(file);
          const found = resolveExperience(list, params.id);
          if (found === undefined) return undefined;
          const next = applyCredit(found, params.outcome);
          await rewriteExperiences(
            file,
            list.map((experience) => (experience.id === found.id ? next : experience)),
          );
          return next;
        });
        if (updated === undefined) {
          return { content: [{ type: "text", text: `No experience ${params.id}` }], details: {} };
        }
        return {
          content: [
            {
              type: "text",
              text: `Recorded ${params.outcome} for ${updated.id}; weight now ${updated.weight.toFixed(2)} (succeeded=${updated.stats.succeeded}, failed=${updated.stats.failed}).`,
            },
          ],
          details: { id: updated.id, weight: updated.weight },
        };
      } catch (error) {
        return { content: [{ type: "text", text: `rsi_feedback failed: ${error instanceof Error ? error.message : String(error)}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "rsi_self_correct",
    label: "Run a self-correction pass",
    description:
      "Drive the full RSI closed loop right now, inside this session: consolidate & retire stale experiences, re-verify validity with the model, improve the skill from eval cases (writing to the configured skills root, global or project), and solidify the current session into a new eval case. The automatic improve/solidify rules are bound to session_end, so in a long-lived conversation this tool is the way to actually produce landed/graduated/cased evidence before the session closes. Use after meaningful work or when rsi_evidence_status shows the second half of the loop at zero.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const lines: string[] = [];
      try {
        const complete = contextCompletion(ctx, settings);
        const consolidated = await rsiRunConsolidate(dataDir, {
          config: settings.config,
          ...(complete === undefined ? {} : { complete }),
          runRetire: true,
          runVerify: true,
        });
        lines.push(
          `consolidate: ${consolidated.plan.merges} merged, ${consolidated.plan.archivedIds.length} archived, ${consolidated.plan.active} active` +
            (consolidated.verified
              ? `; verify ${consolidated.verified.checked} (${consolidated.verified.retired.length} invalid` +
                (consolidated.verified.inconclusive > 0
                  ? `, ${consolidated.verified.inconclusive} inconclusive${consolidated.verified.failures?.[0] ? `: ${consolidated.verified.failures[0].error}` : ""}`
                  : "") +
                ")"
              : "; verify skipped (no model)") +
            (consolidated.retired ? `; retire ${consolidated.retired.count} stale` : ""),
        );
      } catch (error) {
        lines.push(`consolidate failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const sessionModel = sessionModelSpec(ctx?.model);
        const improved = await runImproveForProject({
          dir: dataDir,
          cwd: ctx.cwd ?? "",
          ...(sessionModel === undefined ? {} : { model: sessionModel }),
        });
        lines.push(`improve: ${improved.status} — ${improved.message}`);
      } catch (error) {
        lines.push(`improve skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
        if (sessionId.length > 0) {
          const { task, created, skipped } = await solidifySessionIntoEvalDetailed(dataDir, { sessionId, autoRubric: true, cwd: ctx.cwd });
          lines.push(skipped === "capacity"
            ? `solidify: eval store at capacity, no new case (${task.id})`
            : created ? `solidify: new eval case ${task.id}` : `solidify: reused existing case ${task.id}`);
        } else {
          lines.push("solidify skipped (no current session id)");
        }
      } catch (error) {
        lines.push(`solidify skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
    },
  });

  // Operator escape hatch exposed to the agent. `retry_now` used to exist only
  // as a settings-panel button / POST /api/rsi/retry-queue, so an agent that
  // found a dead entry could not recover the loop by itself (there is no CLI
  // command). Re-queue dead entries here; the next drain runs them. Never run
  // the improvement inline: a 30min round must not block a tool call.
  pi.registerTool({
    name: "rsi_retry_now",
    label: "Re-queue exhausted auto-learn rounds",
    description:
      "Recover an auto-learn rule whose durable retry entry is `dead`. Puts dead entries back in the pending queue (one rule when `key` is given, otherwise all); the next session start or auto-learn event drains them. Use after fixing the reported root cause, or when rsi_evidence_status shows a dead entry that was not auto-healed. Does NOT run the improvement inline.",
    parameters: Type.Object({
      key: Type.Optional(Type.String({ description: "Rule id to re-queue (for example improve-on-session); omit to re-queue all dead entries." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        // A scoped key is `rule@hash` and can exceed 64 characters; truncating it
        // here made the match fail and the tool report "0 re-queued".
        const key = typeof params.key === "string" && params.key.length > 0 ? params.key.slice(0, 96) : undefined;
        const now = new Date();
        let count = 0;
        const queue = mutateRetryQueue(dataDir, (current) => {
          const rescheduled = rescheduleDeadRetryJobs(current, now, key);
          count = rescheduled.count;
          resetRevivalCountsForRules(dataDir, rescheduled.rules, defaultRetryQueueIO);
          return rescheduled.queue;
        }, defaultRetryQueueIO);
        const summary = retryQueueSummary(queue, now);
        const lines = [
          `retry_now: ${count} dead entry/entries re-queued`,
          `queue: ${summary.pending} pending (${summary.due} due), ${summary.running} running, ${summary.dead} dead`,
        ];
        if (count === 0 && summary.dead === 0) lines.push("no dead entries: nothing to do");
        lines.push("Next session start or auto-learn event will drain the queue; this tool does not run the round inline.");
        return { content: [{ type: "text", text: lines.join("\n") }], details: { count, ...summary } };
      } catch (error) {
        return { content: [{ type: "text", text: `rsi_retry_now failed: ${error instanceof Error ? error.message : String(error)}` }], details: {} };
      }
    },
  });

  // Read-only introspection. The closed loop lives in the backend, so without
  // this tool an agent inspecting only its own tool list wrongly concludes the
  // system has no verification / evidence / authority at all.
  pi.registerTool({
    name: "rsi_evidence_status",
    label: "Inspect RSI/RRSI status",
    description:
      "Read-only. Report which RSI/RRSI capabilities are actually enabled, which Harness components are writable, whether the multi-component improvement pipeline has run, the evidence artifacts (ledger/audit/best score/approvals), the last round's verdict and auto-learn rule activity. Use this instead of guessing the system's capabilities from the tools you can see.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      try {
        const status = await readRsiStatus({
          dir: dataDir,
          ...(ctx.cwd !== undefined && ctx.cwd.length > 0 ? { cwd: ctx.cwd } : {}),
        });
        return { content: [{ type: "text", text: formatRsiStatus(status) }], details: {} };
      } catch (error) {
        return { content: [{ type: "text", text: `rsi_evidence_status failed: ${error instanceof Error ? error.message : String(error)}` }], details: {} };
      }
    },
  });
}
