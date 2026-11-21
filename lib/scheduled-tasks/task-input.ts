import { randomUUID } from "crypto";
import { existsSync, statSync } from "fs";
import { isAbsolute } from "path";
import { CONCRETE_TOOL_PRESET_VALUES, isConcreteToolPreset } from "../tool-presets";
import { systemTimezone, validateCron } from "./cron";
import { isValidTimezone, parseWindowClock, type MaintenanceWindow } from "./window";
import {
  DEFAULT_MAX_DURATION_MINUTES,
  MAX_DURATION_MINUTES,
  MAX_NAME_LENGTH,
  MAX_PROMPT_LENGTH,
  ScheduledTaskValidationError,
  isRsiIntent,
  type ScheduledRsiIntent,
  type ScheduledTask,
  type ScheduledThinkingLevel,
  type TaskSchedule,
} from "./types";

const THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const WRITE_PRESETS = new Set<string>(["default", "full"]);

function fail(message: string, key?: string, params?: Record<string, string | number>): never {
  throw new ScheduledTaskValidationError(message, key, params);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseName(value: unknown, otherNames: readonly string[]): string {
  if (typeof value !== "string" || !value.trim()) fail("name is required");
  const name = value.trim();
  if (name.length > MAX_NAME_LENGTH) fail(`name must be at most ${MAX_NAME_LENGTH} characters`);
  if (otherNames.some((other) => other.trim().toLowerCase() === name.toLowerCase())) {
    fail(`a task named "${name}" already exists`, "scheduled.error.nameTaken", { name });
  }
  return name;
}

function parsePrompt(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) fail("prompt is required");
  if (value.length > MAX_PROMPT_LENGTH) fail(`prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
  return value.trim();
}

function parseCwd(value: unknown): string {
  if (typeof value !== "string" || !value || !isAbsolute(value)) fail("cwd must be an absolute path");
  if (!existsSync(value) || !statSync(value).isDirectory()) {
    fail(`Directory does not exist: ${value}`, "scheduled.error.cwdMissing", { path: value });
  }
  return value;
}

function parseRsiIntent(value: unknown): ScheduledRsiIntent {
  if (value === undefined || value === null) return "none";
  if (!isRsiIntent(value)) fail("rsiIntent must be one of none, consolidate, extract, improve");
  return value;
}

function parseRsiSkill(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail("rsiSkill must be a string");
  const skill = value.trim();
  return skill.length === 0 ? undefined : skill;
}

/**
 * RSI tasks carry no prompt: the run executes the intent directly. The field
 * stays populated anyway so lists and run history have something to show.
 */
function parsePromptForIntent(value: unknown, intent: ScheduledRsiIntent): string {
  if (intent === "none") return parsePrompt(value);
  if (value === undefined || value === null) return `RSI: ${intent}`;
  if (typeof value !== "string") fail("prompt must be a string");
  if (value.length > MAX_PROMPT_LENGTH) fail(`prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
  return value.trim() || `RSI: ${intent}`;
}

export function parseSchedule(value: unknown, now: Date): TaskSchedule {
  if (!isRecord(value)) fail("schedule is required");
  if (value.kind === "manual") return { kind: "manual" };
  if (value.kind === "cron") {
    if (typeof value.expr !== "string" || !value.expr.trim()) fail("schedule.expr is required");
    const timezone = value.timezone === undefined ? systemTimezone() : value.timezone;
    if (typeof timezone !== "string" || !timezone) fail("schedule.timezone must be a string");
    const expr = value.expr.trim().split(/\s+/).join(" ");
    validateCron(expr, timezone, now);
    return { kind: "cron", expr, timezone };
  }
  if (value.kind === "once") {
    const at = typeof value.at === "string" ? new Date(value.at) : null;
    if (!at || Number.isNaN(at.getTime())) fail("schedule.at must be an ISO date");
    if (at.getTime() <= now.getTime()) fail("schedule.at must be in the future", "scheduled.error.oncePast");
    return { kind: "once", at: at.toISOString() };
  }
  return fail("schedule.kind must be manual, cron or once");
}

/**
 * A window without a zone inherits the cron schedule's zone, so the two fields
 * in the editor cannot disagree by accident. Tasks without a cron fall back to
 * the machine's zone, which is what the user sees in the time picker.
 */
function parseWindow(value: unknown, schedule: TaskSchedule): MaintenanceWindow | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) fail("window must be an object");
  if (parseWindowClock(value.start) === null) {
    fail("window.start must be a time like 02:00", "scheduled.error.windowTime", { field: "start" });
  }
  if (parseWindowClock(value.end) === null) {
    fail("window.end must be a time like 05:00", "scheduled.error.windowTime", { field: "end" });
  }
  const fallback = schedule.kind === "cron" ? schedule.timezone : systemTimezone();
  const timezone = typeof value.timezone === "string" && value.timezone.trim().length > 0
    ? value.timezone.trim()
    : fallback;
  if (!isValidTimezone(timezone)) fail(`Unknown time zone: ${timezone}`, "scheduled.error.timezone", { zone: timezone });
  return {
    start: (value.start as string).trim(),
    end: (value.end as string).trim(),
    timezone,
  };
}

function parseModel(value: unknown): ScheduledTask["model"] {
  if (value === null) return undefined;
  if (!isRecord(value) || typeof value.provider !== "string" || typeof value.modelId !== "string"
    || !value.provider || !value.modelId) {
    return fail("model must be { provider, modelId }");
  }
  return { provider: value.provider, modelId: value.modelId };
}

function parseThinking(value: unknown): ScheduledThinkingLevel | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string" || !THINKING_LEVELS.has(value)) fail("invalid thinkingLevel");
  return value as ScheduledThinkingLevel;
}

function parseMaxDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DURATION_MINUTES) {
    fail(`maxDurationMin must be an integer between 1 and ${MAX_DURATION_MINUTES}`);
  }
  return value;
}

export interface TaskInputContext {
  now: Date;
  /** Names of the other tasks, for the uniqueness check. */
  otherNames: readonly string[];
}

/**
 * Build a new task from request input. Every field is validated here, on the
 * server; the UI's own checks are a convenience only.
 */
export function buildTask(input: unknown, context: TaskInputContext): ScheduledTask {
  if (!isRecord(input)) fail("body must be an object");
  const toolPreset = input.toolPreset === undefined ? "read-only" : input.toolPreset;
  if (!isConcreteToolPreset(toolPreset)) {
    fail(`toolPreset must be one of ${CONCRETE_TOOL_PRESET_VALUES.join(", ")}`);
  }
  requireWriteAcknowledgement(toolPreset, input);

  const now = context.now.toISOString();
  const model = input.model === undefined ? undefined : parseModel(input.model);
  const thinkingLevel = input.thinkingLevel === undefined ? undefined : parseThinking(input.thinkingLevel);
  const description = typeof input.description === "string" && input.description.trim()
    ? input.description.trim()
    : undefined;
  const rsiIntent = parseRsiIntent(input.rsiIntent);
  const rsiSkill = parseRsiSkill(input.rsiSkill);
  const schedule = parseSchedule(input.schedule, context.now);
  const window = parseWindow(input.window, schedule);
  return {
    id: randomUUID(),
    name: parseName(input.name, context.otherNames),
    ...(description ? { description } : {}),
    prompt: parsePromptForIntent(input.prompt, rsiIntent),
    ...(rsiIntent === "none" ? {} : { rsiIntent }),
    ...(rsiSkill === undefined ? {} : { rsiSkill }),
    cwd: parseCwd(input.cwd),
    schedule,
    ...(window === undefined ? {} : { window }),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    toolPreset,
    maxDurationMin: input.maxDurationMin === undefined
      ? DEFAULT_MAX_DURATION_MINUTES
      : parseMaxDuration(input.maxDurationMin),
    enabled: input.enabled === undefined ? true : parseEnabled(input.enabled),
    createdAt: now,
    updatedAt: now,
    // Slots before creation are not this task's to catch up on.
    lastScheduledFor: now,
    consecutiveFailures: 0,
  };
}

function parseEnabled(value: unknown): boolean {
  if (typeof value !== "boolean") fail("enabled must be a boolean");
  return value;
}

/** Unattended runs that can change files or run commands need an explicit yes. */
function requireWriteAcknowledgement(preset: string, input: Record<string, unknown>): void {
  if (WRITE_PRESETS.has(preset) && input.acknowledgeUnattendedWrites !== true) {
    fail(
      "acknowledgeUnattendedWrites: true is required for a toolPreset that can change files or run commands",
      "scheduled.error.writeAck",
    );
  }
}

/**
 * Apply an edit to an existing task. Only the fields present in `patch` change.
 * Changing the schedule or re-enabling a task restarts its catch-up window, so
 * slots that passed under the old schedule, or while it was paused, are not replayed.
 */
export function applyTaskPatch(existing: ScheduledTask, patch: unknown, context: TaskInputContext): ScheduledTask {
  if (!isRecord(patch)) fail("body must be an object");
  const next: ScheduledTask = { ...existing };
  const nowIso = context.now.toISOString();

  if (patch.name !== undefined) next.name = parseName(patch.name, context.otherNames);
  if (patch.description !== undefined) {
    if (patch.description === null || (typeof patch.description === "string" && !patch.description.trim())) {
      delete next.description;
    } else if (typeof patch.description === "string") {
      next.description = patch.description.trim();
    } else {
      fail("description must be a string");
    }
  }
  if (patch.prompt !== undefined) next.prompt = parsePrompt(patch.prompt);
  if (patch.cwd !== undefined) next.cwd = parseCwd(patch.cwd);
  if (patch.rsiIntent !== undefined) {
    const intent = parseRsiIntent(patch.rsiIntent);
    if (intent === "none") delete next.rsiIntent;
    else next.rsiIntent = intent;
    // Switching to RSI work leaves the stored prompt alone; switching back needs one.
    if (intent === "none") next.prompt = parsePrompt(patch.prompt ?? next.prompt);
  }
  if (patch.rsiSkill !== undefined) {
    const skill = parseRsiSkill(patch.rsiSkill);
    if (skill === undefined) delete next.rsiSkill;
    else next.rsiSkill = skill;
  }
  if (patch.model !== undefined) {
    const model = parseModel(patch.model);
    if (model) next.model = model;
    else delete next.model;
  }
  if (patch.thinkingLevel !== undefined) {
    const level = parseThinking(patch.thinkingLevel);
    if (level) next.thinkingLevel = level;
    else delete next.thinkingLevel;
  }
  if (patch.toolPreset !== undefined) {
    if (!isConcreteToolPreset(patch.toolPreset)) {
      fail(`toolPreset must be one of ${CONCRETE_TOOL_PRESET_VALUES.join(", ")}`);
    }
    if (patch.toolPreset !== existing.toolPreset) requireWriteAcknowledgement(patch.toolPreset, patch);
    next.toolPreset = patch.toolPreset;
  }
  if (patch.maxDurationMin !== undefined) next.maxDurationMin = parseMaxDuration(patch.maxDurationMin);

  let restartWindow = false;
  if (patch.schedule !== undefined) {
    next.schedule = parseSchedule(patch.schedule, context.now);
    restartWindow = true;
    // A one-time task switches itself off once it has run. Giving it a new schedule is
    // asking for it to run again, so it comes back on (unless the same edit says otherwise).
    const finishedOnce = existing.schedule.kind === "once" && !existing.enabled && !existing.autoPausedReason;
    if (finishedOnce && patch.enabled === undefined && next.schedule.kind !== "manual") next.enabled = true;
  }
  if (patch.enabled !== undefined) {
    const enabled = parseEnabled(patch.enabled);
    if (enabled && !existing.enabled) {
      restartWindow = true;
      next.consecutiveFailures = 0;
      delete next.autoPausedReason;
    }
    next.enabled = enabled;
  }
  if (patch.window !== undefined) {
    // Last, so an edit that changes both the schedule and the window inherits
    // the new zone rather than the old one.
    const window = parseWindow(patch.window, next.schedule);
    if (window === undefined) delete next.window;
    else next.window = window;
  }
  if (restartWindow) next.lastScheduledFor = nowIso;
  next.updatedAt = nowIso;
  return next;
}
