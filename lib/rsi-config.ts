import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_RSI_CONFIG, loadConfig, type RsiConfig } from "./pi-rsi/config.ts";
import {
	DEFAULT_IMPROVE_CONFIG,
	loadImproveConfig,
	mergeImproveConfig,
	type ImproveConfig,
	type ImproveOverrides,
} from "./pi-rsi/improve/config.ts";
import { defaultRsiDir } from "./pi-rsi/store.ts";
import {
	type RsiAutoLearnConfig,
	type RsiAutoLearnRule,
	sanitizeAutoLearn,
	mergeAutoLearnRules,
} from "./rsi-autolearn.ts";
import {
	resolveGuardrailConfig,
	type RsiGuardrailConfig,
	type RsiNoveltyConfig,
	type RsiSurfaceConfig,
} from "./rsi-guardrail.ts";
import {
	DEFAULT_HARNESS_SETTINGS,
	type HarnessComponentConfig,
	type HarnessKind,
	type HarnessMode,
	type RsiHarnessConfig,
} from "./rsi-harness-surface.ts";

export const RSI_CONFIG_FILE = "rsi-config.json";

/** Single-round pipeline: the loop stops after one gated edit. */
export const DEFAULT_RECURSION_DEPTH = 1;

export interface RsiMaintenanceConfig {
	/** Retry queued extractions once per session in the background. */
	autoRetryPending: boolean;
	/** Upper bound on queued extractions retried in one run. */
	retryPendingMax: number;
	/** Experiences older than this (days) with no proven success are retired to the archive. */
	experienceTtlDays: number;
	/** Upper bound on experiences a model re-judges per verify pass (0 disables model verify). */
	verifyBatchMax: number;
	/** Master switch for the model-driven re-judgement pass. */
	verifyEnabled: boolean;
}

export interface RsiFileConfig {
	config?: Partial<RsiConfig>;
	improve?: ImproveOverrides;
	maintenance?: Partial<RsiMaintenanceConfig>;
	autoLearn?: RsiAutoLearnConfig;
	/** R12 — declared mutation surface + CheckSurface + Novelty guardrail. */
	guardrail?: RsiGuardrailConfig;
	/** RRSI — multi-component Harness surface + evidence regime. */
	harness?: RsiHarnessConfig;
	/**
	 * Project folder that owns `.pi/skills`. When set, skill generation, the
	 * skill list and the improve/rollback routes use it instead of the current
	 * session's cwd, so the skills no longer vanish when the session switches
	 * projects. Empty/absent means "use the session cwd".
	 */
	skillCwd?: string;
	/**
	 * Where RSI skills live. "project" (default) writes to `<cwd>/.pi/skills`
	 * and is only loaded by that project's sessions. "global" writes to the
	 * agent's user-level skills dir (`getAgentDir()/skills`, normally
	 * `~/.pi/agent/skills`) which pi loads in every project, so lessons learned
	 * in one conversation are available to all of them. `skillCwd` is ignored
	 * in global mode.
	 */
	skillScope?: "project" | "global";
	/**
	 * RRSI — gated steps one improve invocation may run (1 = the single-round
	 * pipeline). Every entry point (auto-learn, scheduled task, API, extension
	 * tool) resolves through this value, so a depth above 1 makes the loop
	 * refine from the freshly written baseline instead of stopping at one
	 * edit. Clamped to 1..5 by `clampRecursiveDepth`.
	 */
	recursionDepth?: number;
	/**
	 * Holdout size the loop grows to before scoring. The default (8) assumes a
	 * store with enough measured contract cases; a small store cannot supply
	 * them, so rounds report a shortfall instead of failing. Lower it to make
	 * the floor reachable when the eval set is deliberately small.
	 */
	sealedFloor?: number;
}

export interface EffectiveRsiSettings {
	file: RsiFileConfig;
	config: RsiConfig;
	improve: ImproveConfig;
	maintenance: RsiMaintenanceConfig;
	autoLearn: RsiAutoLearnConfig;
	guardrail: RsiGuardrailConfig;
	harness: RsiHarnessConfig;
	/** Gated steps one improve run may take; 1 keeps the single-round pipeline. */
	recursionDepth: number;
	/** Configured holdout floor, absent when the built-in default applies. */
	sealedFloor?: number;
}

export const DEFAULT_RSI_MAINTENANCE: RsiMaintenanceConfig = {
  autoRetryPending: false,
  retryPendingMax: 3,
  experienceTtlDays: 180,
  verifyBatchMax: 20,
  verifyEnabled: true,
};

interface NumberSpec {
  min: number;
  max: number;
  int: boolean;
}

const CONFIG_NUMBERS: Record<string, NumberSpec> = {
  timeoutMs: { min: 1000, max: 60000, int: true },
  maxChars: { min: 500, max: 50000, int: true },
  maxPerSession: { min: 1, max: 10, int: true },
  maxActive: { min: 50, max: 5000, int: true },
  pendingTtlDays: { min: 1, max: 90, int: true },
  pendingMax: { min: 1, max: 500, int: true },
  mergeThreshold: { min: 0.1, max: 0.95, int: false },
};

const IMPROVE_NUMBERS: Record<string, NumberSpec> = {
  runs: { min: 1, max: 5, int: true },
  timeoutMs: { min: 1000, max: 600000, int: true },
  totalTimeoutMs: { min: 60000, max: 7200000, int: true },
  maxTasks: { min: 1, max: 100, int: true },
  maxCalls: { min: 10, max: 1000, int: true },
  maxExperiences: { min: 1, max: 20, int: true },
};

const GATE_NUMBERS: Record<string, NumberSpec> = {
  minCases: { min: 1, max: 100, int: true },
  minAbsoluteGain: { min: 0, max: 1, int: false },
  maxRegressions: { min: 0, max: 100, int: true },
  minWinFraction: { min: 0, max: 1, int: false },
  minRuns: { min: 3, max: 5, int: true },
};

const AUTO_EXTRACT_MODES = new Set(["off", "signal", "always"]);

const HARNESS_KINDS = new Set(["skill", "project-rules", "recall-prompt", "context", "subagent", "tool-policy"]);
const HARNESS_MODES = new Set(["managed-block", "whole-file", "json-keys"]);
const HARNESS_AUTHORITY_MODES = new Set(["allow", "deny", "review"]);

const HARNESS_SPECS: Record<string, Record<string, NumberSpec>> = {
	exploration: { coldWindow: { min: 1, max: 50, int: true } },
	leakage: { minMatchChars: { min: 4, max: 64, int: true } },
	noise: { controlRuns: { min: 0, max: 20, int: true }, delta: { min: 0, max: 0.5, int: false } },
	cost: { beta0: { min: 0, max: 1000, int: true }, beta1: { min: 0, max: 1000, int: true } },
	edits: {
		base: { min: 1, max: 100, int: true },
		min: { min: 1, max: 100, int: true },
		annealRounds: { min: 1, max: 200, int: true },
	},
	ledger: { window: { min: 1, max: 200, int: true } },
	prune: {
		window: { min: 1, max: 200, int: true },
		minRounds: { min: 1, max: 100, int: true },
		minYield: { min: 0, max: 1, int: false },
	},
};

function harnessSection<T extends object>(raw: unknown, specs: Record<string, NumberSpec>): T {
	const result: Record<string, unknown> = {};
	if (!isRecord(raw)) return result as unknown as T;
	for (const [key, spec] of Object.entries(specs)) {
		const value = numberField(raw[key], spec);
		if (value !== undefined) result[key] = value;
	}
	if (typeof raw.enabled === "boolean") result.enabled = raw.enabled;
	return result as unknown as T;
}

/** Whitelist + clamp the RRSI config; an unchecked value could relax the gate itself. */
export function sanitizeHarness(value: unknown): RsiHarnessConfig {
	if (!isRecord(value)) return {};
	const out: RsiHarnessConfig = {};
	if (typeof value.enabled === "boolean") out.enabled = value.enabled;
	if (Array.isArray(value.components)) {
		const components: HarnessComponentConfig[] = [];
		for (const raw of value.components.slice(0, 20)) {
			if (!isRecord(raw)) continue;
			const component: HarnessComponentConfig = {};
			const id = stringField(raw.id, 64);
			if (id !== undefined) component.id = id;
			if (typeof raw.kind === "string" && HARNESS_KINDS.has(raw.kind)) {
				component.kind = raw.kind as HarnessKind;
			}
			const path = stringField(raw.path, 500);
			if (path !== undefined) component.path = path;
			if (typeof raw.mode === "string" && HARNESS_MODES.has(raw.mode)) {
				component.mode = raw.mode as HarnessMode;
			}
			if (typeof raw.enabled === "boolean") component.enabled = raw.enabled;
			if (Array.isArray(raw.allowKeys)) {
				component.allowKeys = raw.allowKeys
					.filter((key): key is string => typeof key === "string" && /^[a-zA-Z0-9_.-]+$/.test(key))
					.slice(0, 50);
			}
			components.push(component);
		}
		out.components = components;
	}
	out.exploration = harnessSection<NonNullable<RsiHarnessConfig["exploration"]>>(value.exploration, HARNESS_SPECS.exploration!);
	out.leakage = harnessSection<NonNullable<RsiHarnessConfig["leakage"]>>(value.leakage, HARNESS_SPECS.leakage!);
	out.noise = harnessSection<NonNullable<RsiHarnessConfig["noise"]>>(value.noise, HARNESS_SPECS.noise!);
	out.cost = harnessSection<NonNullable<RsiHarnessConfig["cost"]>>(value.cost, HARNESS_SPECS.cost!);
	out.edits = harnessSection<NonNullable<RsiHarnessConfig["edits"]>>(value.edits, HARNESS_SPECS.edits!);
	out.ledger = harnessSection<NonNullable<RsiHarnessConfig["ledger"]>>(value.ledger, HARNESS_SPECS.ledger!);
	out.prune = harnessSection<NonNullable<RsiHarnessConfig["prune"]>>(value.prune, HARNESS_SPECS.prune!);
	if (isRecord(value.authority)) {
		const mode = value.authority.mode;
		// A typo must not silently relax the gate: unknown values become "review"
		// (strict) instead of being dropped and resolved back to "allow".
		out.authority = {
			mode: mode === undefined || mode === "allow"
				? "allow"
				: mode === "deny" || mode === "review" ? mode : "review",
		};
	}
	return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberField(raw: unknown, spec: NumberSpec): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const value = spec.int ? Math.trunc(raw) : raw;
  return Math.min(spec.max, Math.max(spec.min, value));
}

function stringField(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return value.length === 0 || value.length > maxLength ? undefined : value;
}

function numbersFrom(
  raw: Record<string, unknown>,
  specs: Record<string, NumberSpec>,
): Record<string, number | undefined> {
  const result: Record<string, number | undefined> = {};
  for (const [key, spec] of Object.entries(specs)) {
    if (key in raw) result[key] = numberField(raw[key], spec);
  }
  return result;
}

/** Keep known fields, clamp numbers to the same bounds as the env loader, and drop everything else. */
export function sanitizeRsiFileConfig(value: unknown): RsiFileConfig {
  if (!isRecord(value)) return {};
  const result: RsiFileConfig = {};

  if (isRecord(value.config)) {
    const raw = value.config;
    const config: Partial<RsiConfig> = {};
    if (typeof raw.autoExtract === "string" && AUTO_EXTRACT_MODES.has(raw.autoExtract)) {
      config.autoExtract = raw.autoExtract as RsiConfig["autoExtract"];
    }
    const model = stringField(raw.model, 200);
    if (model !== undefined) config.model = model;
    for (const [key, number] of Object.entries(numbersFrom(raw, CONFIG_NUMBERS))) {
      if (number !== undefined) (config as Record<string, unknown>)[key] = number;
    }
    result.config = config;
  }

  if (isRecord(value.improve)) {
    const raw = value.improve;
    const improve: NonNullable<RsiFileConfig["improve"]> = {};
    const piBin = stringField(raw.piBin, 1000);
    if (piBin !== undefined) improve.piBin = piBin;
    const model = stringField(raw.model, 200);
    if (model !== undefined) improve.model = model;
    for (const [key, number] of Object.entries(numbersFrom(raw, IMPROVE_NUMBERS))) {
      if (number !== undefined) (improve as Record<string, unknown>)[key] = number;
    }
    if (isRecord(raw.gate)) {
      const gate: NonNullable<NonNullable<RsiFileConfig["improve"]>["gate"]> = {};
      for (const [key, number] of Object.entries(numbersFrom(raw.gate, GATE_NUMBERS))) {
        if (number !== undefined) (gate as Record<string, unknown>)[key] = number;
      }
      improve.gate = gate;
    }
    result.improve = improve;
  }

	if (isRecord(value.maintenance)) {
		const raw = value.maintenance;
		const maintenance: Partial<RsiMaintenanceConfig> = {};
		if (typeof raw.autoRetryPending === "boolean") maintenance.autoRetryPending = raw.autoRetryPending;
		const retryPendingMax = numberField(raw.retryPendingMax, { min: 1, max: 20, int: true });
		if (retryPendingMax !== undefined) maintenance.retryPendingMax = retryPendingMax;
		const experienceTtlDays = numberField(raw.experienceTtlDays, { min: 1, max: 3650, int: true });
		if (experienceTtlDays !== undefined) maintenance.experienceTtlDays = experienceTtlDays;
		const verifyBatchMax = numberField(raw.verifyBatchMax, { min: 0, max: 100, int: true });
		if (verifyBatchMax !== undefined) maintenance.verifyBatchMax = verifyBatchMax;
		if (typeof raw.verifyEnabled === "boolean") maintenance.verifyEnabled = raw.verifyEnabled;
		result.maintenance = maintenance;
	}

	if (isRecord(value.autoLearn)) {
		result.autoLearn = sanitizeAutoLearn(value.autoLearn);
	}

	if (isRecord(value.guardrail)) {
		const raw = value.guardrail;
		const guardrail: RsiGuardrailConfig = {};
		if (typeof raw.enabled === "boolean") guardrail.enabled = raw.enabled;
		if (isRecord(raw.surface)) {
			const surface: RsiSurfaceConfig = {};
			if (typeof raw.surface.allowOutsideChanges === "boolean") {
				surface.allowOutsideChanges = raw.surface.allowOutsideChanges;
			}
			guardrail.surface = surface;
		}
		if (isRecord(raw.novelty)) {
			const novelty: RsiNoveltyConfig = {};
			if (typeof raw.novelty.enabled === "boolean") novelty.enabled = raw.novelty.enabled;
			const threshold = numberField(raw.novelty.threshold, { min: 0, max: 1, int: false });
			if (threshold !== undefined) novelty.threshold = threshold;
			const window = numberField(raw.novelty.window, { min: 1, max: 50, int: true });
			if (window !== undefined) novelty.window = window;
			guardrail.novelty = novelty;
		}
		result.guardrail = guardrail;
	}

	if (isRecord(value.harness)) {
		result.harness = sanitizeHarness(value.harness);
	}

	const skillCwd = stringField(value.skillCwd, 1000);
	if (skillCwd !== undefined) result.skillCwd = skillCwd;
	if (value.skillScope === "project" || value.skillScope === "global") {
		result.skillScope = value.skillScope;
	}
	const recursionDepth = numberField(value.recursionDepth, { min: 1, max: 5, int: true });
	if (recursionDepth !== undefined) result.recursionDepth = recursionDepth;
	const sealedFloor = numberField(value.sealedFloor, { min: 1, max: 32, int: true });
	if (sealedFloor !== undefined) result.sealedFloor = sealedFloor;

	return result;
}

export function rsiConfigPath(dir: string = defaultRsiDir()): string {
  return join(dir, RSI_CONFIG_FILE);
}

/**
 * Skills are written next to a project (`.pi/skills`). Prefer the configured
 * `skillCwd` so a fixed folder owns them regardless of the active session.
 */
export function effectiveSkillCwd(sessionCwd: string, file: RsiFileConfig): string {
	const configured = file.skillCwd?.trim();
	return configured !== undefined && configured.length > 0 ? configured : sessionCwd;
}

/**
 * The user-level skills directory pi loads in every project. Kept in one place
 * so the writer (skill-gen), the reader (list) and the improver all agree.
 * Falls back to `~/.pi/agent/skills` when the agent dir cannot be resolved.
 */
export function globalSkillsDir(): string {
	try {
		return join(getAgentDir(), "skills");
	} catch {
		return join(homedir(), ".pi", "agent", "skills");
	}
}

/**
 * Single source of truth for the RSI skills root.
 *
 * - `skillScope: "global"` → the agent's user skills dir, loaded by every
 *   conversation in every project.
 * - otherwise → `<effectiveSkillCwd>/.pi/skills`, the project-scoped default.
 *
 * Every RSI consumer (generation, listing, harness surface, improve) resolves
 * through here so a single config switch moves the whole loop to global scope.
 */
export function skillsRootFor(sessionCwd: string, file: RsiFileConfig): string {
	if (file.skillScope === "global") return globalSkillsDir();
	return join(effectiveSkillCwd(sessionCwd, file), ".pi", "skills");
}

export interface RsiFileConfigRead {
  file: RsiFileConfig;
  error?: string;
}

/** Read + sanitize the file. Runtime callers treat any failure as "no file". */
export function readRsiFileConfig(dir: string = defaultRsiDir()): RsiFileConfig {
  return readRsiFileConfigResult(dir).file;
}

export function readRsiFileConfigResult(dir: string = defaultRsiDir()): RsiFileConfigRead {
  const path = rsiConfigPath(dir);
  if (!existsSync(path)) return { file: {} };
  try {
    return { file: sanitizeRsiFileConfig(JSON.parse(readFileSync(path, "utf8"))) };
  } catch (error) {
    return { file: {}, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Effective settings: file values win over env, which wins over built-in defaults. */
export function effectiveRsiSettings(
	dir: string = defaultRsiDir(),
	env: Record<string, string | undefined> = process.env,
): EffectiveRsiSettings {
	const file = readRsiFileConfig(dir);
	const improve = mergeImproveConfig(loadImproveConfig(env), file.improve ?? {});
	const config = { ...loadConfig(env), ...(file.config ?? {}) };
	// Maintenance paths (verify, pending replay, scheduled extract, extension
	// tools) read `config.model`. A panel that only configured `improve.model`
	// left it undefined, so those completions silently fell back to the first
	// available model — often an unreachable provider. Use the configured
	// improve model as the fallback; an explicit `config.model` still wins.
	const resolvedConfig =
		config.model === undefined && improve.model !== undefined
			? { ...config, model: improve.model }
			: config;
	return {
		file,
		config: resolvedConfig,
		improve,
		maintenance: { ...DEFAULT_RSI_MAINTENANCE, ...(file.maintenance ?? {}) },
		// Presets are product defaults: a stored block only overrides the ids it
		// actually contains, so a rule added in a later version still runs without
		// the user re-saving the panel.
		autoLearn: mergeAutoLearnRules(file.autoLearn ?? { rules: [] }),
		guardrail: file.guardrail ?? {},
		harness: file.harness ?? {},
		// Depth 1 is the single-round pipeline; the clamp lives in
		// `rsi-recursion.ts`, so a bad file value can never widen the loop here.
		recursionDepth: file.recursionDepth ?? DEFAULT_RECURSION_DEPTH,
		...(file.sealedFloor === undefined ? {} : { sealedFloor: file.sealedFloor }),
	};
}

/**
 * The model the user configured for RSI/RRSI. `config.model` is the settings
 * panel's model (empty there means "follow the session model"); `improve.model`
 * is the older env/file key and only serves as a fallback.
 */
export function configuredModelSpec(
	settings: Pick<EffectiveRsiSettings, "config" | "improve">,
): string | undefined {
	const direct = settings.config.model?.trim();
	if (direct !== undefined && direct.length > 0) return direct;
	const improve = settings.improve.model?.trim();
	return improve !== undefined && improve.length > 0 ? improve : undefined;
}

/**
 * Model spec for one RSI/RRSI validation or extraction call.
 *
 * The user's configured model always wins; without one the calling session's
 * own model is used; `undefined` means no restriction — the runtime resolves
 * its default available model (web jobs and scheduled tasks have no session).
 */
export function resolveRsiModelSpec(
	settings: Pick<EffectiveRsiSettings, "config" | "improve">,
	sessionModel?: string,
): string | undefined {
	const configured = configuredModelSpec(settings);
	if (configured !== undefined) return configured;
	const live = sessionModel?.trim();
	return live !== undefined && live.length > 0 ? live : undefined;
}

/** `provider/id` for a live session's model, when the context has one. */
export function sessionModelSpec(model: { provider: string; id: string } | undefined): string | undefined {
	return model === undefined ? undefined : `${model.provider}/${model.id}`;
}

/** Replace the file with a sanitized payload (missing fields fall back to env/defaults). */
export function writeRsiFileConfig(dir: string, value: unknown): RsiFileConfig {
  const payload = sanitizeRsiFileConfig(value);
  const path = rsiConfigPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return payload;
}

export const RSI_CONFIG_DEFAULTS = {
  config: DEFAULT_RSI_CONFIG,
  improve: DEFAULT_IMPROVE_CONFIG,
  maintenance: DEFAULT_RSI_MAINTENANCE,
  guardrail: resolveGuardrailConfig(undefined),
  harness: DEFAULT_HARNESS_SETTINGS,
};
