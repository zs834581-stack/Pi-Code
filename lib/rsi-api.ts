import type { RsiConfig } from "./pi-rsi/config.ts";
import { consolidateStore, planConsolidation } from "./pi-rsi/consolidate.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import { redact } from "./pi-rsi/redact.ts";
import { selectExperiences } from "./pi-rsi/score.ts";
import {
  defaultRsiDir,
  experienceFilePath,
  loadArchive,
  loadExperiences,
  listPending,
  resolveExperience,
  rewriteExperiences,
  saveArchive,
} from "./pi-rsi/store.ts";
import type { Experience, ExperienceKind } from "./pi-rsi/types.ts";
import { effectiveRsiSettings } from "./rsi-config.ts";
import {
  retryPendingExperiences,
  type PendingReplayComplete,
  type PendingRetryResult,
} from "./rsi-maintenance.ts";
import { retireStaleExperiences, runRsiVerify } from "./rsi-verify.ts";

export interface RsiStatus {
  active: number;
  total: number;
  pending: number;
  archived: number;
  top: Experience[];
}

export interface RsiListFilter {
  kind?: ExperienceKind;
  tag?: string;
  query?: string;
  includeInactive?: boolean;
  limit?: number;
}

export type RsiUpdatePatch = Partial<
  Pick<Experience, "kind" | "tags" | "trigger" | "action" | "evidence" | "bounds" | "aliases" | "weight">
>;

const KINDS: readonly ExperienceKind[] = ["procedure", "failure", "fact"];
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

function byWeight(left: Experience, right: Experience): number {
  return right.weight - left.weight || left.id.localeCompare(right.id);
}

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(value)));
}

/** Counts and the strongest active experiences, mirroring `/rsi-status`. */
export async function rsiStatus(dir: string = defaultRsiDir()): Promise<RsiStatus> {
  const [list, pending, archived] = await Promise.all([
    loadExperiences(experienceFilePath(dir)),
    listPending(dir),
    loadArchive(dir),
  ]);
  const active = list.filter((experience) => experience.weight > 0);
  return {
    active: active.length,
    total: list.length,
    pending: pending.length,
    archived: archived.length,
    top: [...active].sort(byWeight).slice(0, 5),
  };
}

/** List active experiences, newest weight first unless a query reorders by relevance. */
export async function rsiList(
  dir: string = defaultRsiDir(),
  filter: RsiListFilter = {},
): Promise<Experience[]> {
  const limit = clampLimit(filter.limit);
  const tag = filter.tag?.trim().toLowerCase();
  let list = await loadExperiences(experienceFilePath(dir));
  if (filter.includeInactive !== true) list = list.filter((experience) => experience.weight > 0);
  if (filter.kind !== undefined) list = list.filter((experience) => experience.kind === filter.kind);
  if (tag !== undefined && tag.length > 0) {
    list = list.filter((experience) => experience.tags.some((value) => value.toLowerCase() === tag));
  }
  const query = filter.query?.trim();
  if (query !== undefined && query.length > 0) {
    return selectExperiences(list, {
      query,
      ...(tag === undefined || tag.length === 0 ? {} : { tags: [tag] }),
      limit,
    });
  }
  return [...list].sort(byWeight).slice(0, limit);
}

/** Patch one experience. Text fields are redacted before they reach the store. */
export async function rsiUpdate(
  dir: string = defaultRsiDir(),
  id: string,
  patch: RsiUpdatePatch,
  now: Date = new Date(),
): Promise<Experience | undefined> {
  const file = experienceFilePath(dir);
  return withStoreLock(dir, async () => {
    const list = await loadExperiences(file);
    const found = resolveExperience(list, id);
    if (found === undefined) return undefined;
    if (patch.kind !== undefined && !KINDS.includes(patch.kind)) {
      throw new Error(`invalid experience kind: ${String(patch.kind)}`);
    }
    const next: Experience = {
      ...found,
      tags: [...found.tags],
      aliases: [...found.aliases],
      stats: { ...found.stats },
      updatedAt: now.toISOString(),
    };
    if (patch.kind !== undefined) next.kind = patch.kind;
    if (patch.tags !== undefined) {
      next.tags = patch.tags.map((tag) => redact(tag)).filter((tag) => tag.length > 0);
    }
    if (patch.trigger !== undefined) next.trigger = redact(patch.trigger);
    if (patch.action !== undefined) next.action = redact(patch.action);
    if (patch.evidence !== undefined) next.evidence = redact(patch.evidence);
    if (patch.bounds !== undefined) next.bounds = redact(patch.bounds);
    if (patch.aliases !== undefined) next.aliases = [...patch.aliases];
    if (patch.weight !== undefined && Number.isFinite(patch.weight)) {
      next.weight = Math.min(found.maxWeight, Math.max(0, patch.weight));
    }
    await rewriteExperiences(
      file,
      list.map((experience) => (experience.id === found.id ? next : experience)),
    );
    return next;
  });
}

/** Remove one experience. Returns false when the id or alias is unknown. */
export async function rsiDelete(dir: string = defaultRsiDir(), id: string): Promise<boolean> {
  const file = experienceFilePath(dir);
  return withStoreLock(dir, async () => {
    const list = await loadExperiences(file);
    const found = resolveExperience(list, id);
    if (found === undefined) return false;
    await rewriteExperiences(
      file,
      list.filter((experience) => experience.id !== found.id),
    );
    return true;
  });
}

/**
 * Move one experience to `archive/experience.jsonl` without deleting it.
 *
 * The observation panel needs this for zombies (injected many times, never
 * adopted): dropping the row would lose the evidence that the lesson was tried
 * and did not take, which is exactly what a later consolidation wants to see.
 */
export async function rsiArchive(
  dir: string = defaultRsiDir(),
  id: string,
  now: Date = new Date(),
): Promise<Experience | undefined> {
  const file = experienceFilePath(dir);
  return withStoreLock(dir, async () => {
    const list = await loadExperiences(file);
    const found = resolveExperience(list, id);
    if (found === undefined) return undefined;
    const archived: Experience = {
      ...found,
      tags: [...found.tags],
      aliases: [...found.aliases],
      stats: { ...found.stats },
      updatedAt: now.toISOString(),
    };
    const archive = await loadArchive(dir);
    await saveArchive(dir, [...archive.filter((entry) => entry.id !== archived.id), archived]);
    await rewriteExperiences(
      file,
      list.filter((experience) => experience.id !== found.id),
    );
    return archived;
  });
}

export interface RsiConsolidateOptions {
  config: Pick<
    RsiConfig,
    "maxActive" | "mergeThreshold" | "pendingTtlDays" | "pendingMax" | "maxPerSession" | "timeoutMs"
  >;
  dryRun?: boolean;
  /** Replays queued extractions when present; without it pending items stay queued. */
  complete?: PendingReplayComplete;
  /** Bound on pending items replayed in one run. */
  maxPending?: number;
  now?: () => Date;
  /** Run the TTL / staleness retirement pass (自动淘汰过期经验). Off by default. */
  runRetire?: boolean;
  /** Run the model re-judgement pass (模型驱动验证). Off by default; needs `complete`. */
  runVerify?: boolean;
}

export interface RsiConsolidateSummary {
  merges: number;
  revived: string[];
  archivedIds: string[];
  active: number;
}

export interface RsiConsolidateResult {
  pending: PendingRetryResult;
  plan: RsiConsolidateSummary;
  /** Set when `runRetire` ran: experiences archived for being stale/outdated. */
  retired?: { count: number; ids: string[] };
  /** Set when `runVerify` ran: model re-judgement outcome. */
  verified?: {
    checked: number;
    verified: string[];
    retired: string[];
    inconclusive: number;
    failures?: Array<{ id: string; error: string }>;
  };
}

function summarizePlan(plan: { merges: unknown[]; revived: string[]; archivedIds: string[]; active: unknown[] }): RsiConsolidateSummary {
  return {
    merges: plan.merges.length,
    revived: plan.revived,
    archivedIds: plan.archivedIds,
    active: plan.active.length,
  };
}

/** Mirror `/rsi-consolidate`: replay pending extractions, then merge/revive/archive. */
export async function rsiRunConsolidate(
  dir: string = defaultRsiDir(),
  options: RsiConsolidateOptions,
): Promise<RsiConsolidateResult> {
  const now = options.now?.() ?? new Date();
  if (options.dryRun === true) {
    const pending = await listPending(dir);
    const plan = planConsolidation({
      active: await loadExperiences(experienceFilePath(dir)),
      archived: await loadArchive(dir),
      maxActive: options.config.maxActive,
      threshold: options.config.mergeThreshold,
      now,
    });
    return {
      pending: { attempted: 0, processed: 0, kept: pending.length, skipped: 0, experiences: 0 },
      plan: summarizePlan(plan),
    };
  }

  const pending = await retryPendingExperiences(
    dir,
    {
      ...(options.complete === undefined ? {} : { complete: options.complete }),
      config: options.config,
      ...(options.maxPending === undefined ? {} : { max: options.maxPending }),
      now: () => now,
    },
    now,
  );
  const plan = await consolidateStore(dir, {
    maxActive: options.config.maxActive,
    threshold: options.config.mergeThreshold,
    now,
  });
  const result: RsiConsolidateResult = { pending, plan: summarizePlan(plan) };

  // Closed-loop maintenance: retire stale experience, then re-judge with the model.
  // Both are opt-in so the replay/merge tests stay deterministic; the autolearn
  // flywheel and the manual /rsi-consolidate button enable them.
  if (options.runRetire === true) {
    const settings = effectiveRsiSettings(dir);
    result.retired = await retireStaleExperiences(dir, {
      ttlDays: settings.maintenance.experienceTtlDays,
      staleWeight: 0.5,
      now,
    });
  }
  if (options.runVerify === true && options.complete !== undefined) {
    const settings = effectiveRsiSettings(dir);
    if (settings.maintenance.verifyEnabled && settings.maintenance.verifyBatchMax > 0) {
      result.verified = await runRsiVerify(dir, {
        complete: options.complete,
        max: settings.maintenance.verifyBatchMax,
        now,
      });
    }
  }
  return result;
}
