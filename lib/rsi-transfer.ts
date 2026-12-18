import { randomUUID } from "node:crypto";
import { redact } from "./pi-rsi/redact.ts";
import { isExperience, normalizeExperience } from "./pi-rsi/store.ts";
import type { Experience } from "./pi-rsi/types.ts";

/**
 * Moving experiences between machines.
 *
 * The store is one global `experience.jsonl`, so "promote to global" is moot —
 * everything already is. What is missing is carrying that knowledge to another
 * machine and reconciling it on arrival without losing what either side learned.
 * Everything here is pure: the routes own the filesystem, this owns the rules.
 */

/** Name of the downloaded file; import accepts exactly what export writes. */
export { exportFileName } from "./rsi-transfer-name.ts";

/** Envelope version written by `GET /api/rsi/export`; import refuses anything newer. */
export const TRANSFER_VERSION = 1;

export interface RsiExportBundle {
  version: number;
  exportedAt: string;
  experiences: Experience[];
}

export interface RsiRename {
  /** The id the incoming row carried, which already existed locally with other content. */
  from: string;
  to: string;
}

export interface RsiImportSummary {
  added: number;
  duplicate: number;
  skippedInvalid: number;
  renamed: RsiRename[];
}

export interface RsiMergePlan extends RsiImportSummary {
  /** The store as it would look after the import; `replace` writes exactly this. */
  next: Experience[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clone(experience: Experience): Experience {
  return {
    ...experience,
    tags: [...experience.tags],
    aliases: [...experience.aliases],
    stats: { ...experience.stats },
  };
}

/**
 * Text keeps the redaction rules the extractor applies: an import is the other
 * direction data leaves a machine, so a hand-edited file must not be a way to
 * smuggle a token or a home path into the store.
 */
export function sanitizeForTransfer(experience: Experience): Experience {
  const next = clone(experience);
  next.trigger = redact(next.trigger);
  next.action = redact(next.action);
  next.evidence = redact(next.evidence);
  next.bounds = redact(next.bounds);
  next.tags = next.tags.map((tag) => redact(tag)).filter((tag) => tag.length > 0);
  if (next.originCwd !== undefined) next.originCwd = redact(next.originCwd);
  return next;
}

/** Everything that makes two rows the same lesson; stats/weights/timestamps are not content. */
function contentKey(experience: Experience): string {
  return JSON.stringify([
    experience.kind,
    [...experience.tags].sort(),
    experience.trigger,
    experience.action,
    experience.evidence,
    experience.bounds,
  ]);
}

export function exportBundle(list: readonly Experience[], now: Date = new Date()): RsiExportBundle {
  return {
    version: TRANSFER_VERSION,
    exportedAt: now.toISOString(),
    experiences: list.map(sanitizeForTransfer),
  };
}

/** One JSON object per line: diffable, appendable, and what the panel downloads. */
export function serializeJsonl(list: readonly Experience[]): string {
  if (list.length === 0) return "";
  return `${list.map((experience) => JSON.stringify(experience)).join("\n")}\n`;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Rows from an export envelope, a bare array, or newline-delimited JSON.
 *
 * A truncated or hand-mangled line is counted, never thrown: one bad row in the
 * middle of a file must not cost the other 200.
 */
export function readImportRows(raw: unknown): { rows: unknown[]; skippedInvalid: number } {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text.length === 0) return { rows: [], skippedInvalid: 0 };
    const whole = tryParse(text);
    if (Array.isArray(whole)) return { rows: whole, skippedInvalid: 0 };
    if (isRecord(whole)) {
      assertSupportedVersion(whole);
      if (Array.isArray(whole.experiences)) return { rows: whole.experiences, skippedInvalid: 0 };
      // A single JSON object: the one-line JSONL case.
      return { rows: [whole], skippedInvalid: 0 };
    }
    const rows: unknown[] = [];
    let skippedInvalid = 0;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const parsed = tryParse(trimmed);
      if (parsed === undefined) skippedInvalid += 1;
      else rows.push(parsed);
    }
    return { rows, skippedInvalid };
  }
  if (Array.isArray(raw)) return { rows: raw, skippedInvalid: 0 };
  if (isRecord(raw)) {
    assertSupportedVersion(raw);
    if (Array.isArray(raw.experiences)) return { rows: raw.experiences, skippedInvalid: 0 };
  }
  throw new Error("Expected an export object, an array of experiences, or newline-delimited JSON");
}

function assertSupportedVersion(envelope: Record<string, unknown>): void {
  const version = envelope.version;
  if (typeof version !== "number") return;
  if (version > TRANSFER_VERSION) {
    throw new Error(`Export version ${version} is newer than this build supports (${TRANSFER_VERSION})`);
  }
}

export interface MergeOptions {
  now?: Date;
  /** Id allocator for renamed rows; injected by tests so ids are predictable. */
  newId?: (taken: ReadonlySet<string>) => string;
}

function allocateId(
  taken: ReadonlySet<string>,
  allocate: (taken: ReadonlySet<string>) => string,
): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = allocate(taken);
    if (!taken.has(id)) return id;
  }
  throw new Error("Could not allocate a free experience id");
}

/**
 * Fold incoming rows into the local store.
 *
 * Same id and same content: a duplicate. Keep the higher weight (the other machine
 * may have used the lesson more) but keep our own counters — `stats` describes what
 * happened *here*, and overwriting them would fake adoption.
 *
 * Same id, different content: rename the incoming row. Silently overwriting the
 * local one would delete a lesson this machine learned, which is the one thing an
 * import must never do.
 */
export function planMerge(
  local: readonly Experience[],
  incoming: readonly unknown[],
  options: MergeOptions = {},
): RsiMergePlan {
  const now = options.now ?? new Date();
  const allocate: (taken: ReadonlySet<string>) => string =
    options.newId ??
    (() => {
      const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
      return `exp_${stamp}_${randomUUID().slice(0, 8)}`;
    });

  const next = local.map(clone);
  const index = new Map<string, Experience>();
  // Aliases are real identifiers too: a candidate whose id equals an alias of
  // an existing lesson used to miss the index and be appended as a second row
  // claiming the same id.
  const aliasIndex = new Map<string, Experience>();
  const taken = new Set<string>();
  for (const experience of next) {
    index.set(experience.id, experience);
    taken.add(experience.id);
    for (const alias of experience.aliases) {
      taken.add(alias);
      if (!index.has(alias)) aliasIndex.set(alias, experience);
    }
  }

  let added = 0;
  let duplicate = 0;
  let skippedInvalid = 0;
  const renamed: RsiRename[] = [];

  for (const raw of incoming) {
    if (!isExperience(raw)) {
      skippedInvalid += 1;
      continue;
    }
    const candidate = sanitizeForTransfer(normalizeExperience(raw));
    const existing = index.get(candidate.id) ?? aliasIndex.get(candidate.id);
    if (existing === undefined) {
      next.push(candidate);
      index.set(candidate.id, candidate);
      taken.add(candidate.id);
      for (const alias of candidate.aliases) {
        taken.add(alias);
        if (!index.has(alias)) aliasIndex.set(alias, candidate);
      }
      added += 1;
      continue;
    }
    if (contentKey(existing) === contentKey(candidate)) {
      duplicate += 1;
      if (candidate.weight > existing.weight) {
        existing.weight = Math.min(existing.maxWeight, candidate.weight);
      }
      continue;
    }
    const id = allocateId(taken, allocate);
    const copy: Experience = { ...candidate, id, aliases: [] };
    next.push(copy);
    index.set(id, copy);
    taken.add(id);
    renamed.push({ from: candidate.id, to: id });
  }

  return { added, duplicate, skippedInvalid, renamed, next };
}

/** Drop the row list from a summary so the API never ships the whole store by accident. */
export function summarize(plan: RsiMergePlan): RsiImportSummary {
  return {
    added: plan.added,
    duplicate: plan.duplicate,
    skippedInvalid: plan.skippedInvalid,
    renamed: plan.renamed,
  };
}
