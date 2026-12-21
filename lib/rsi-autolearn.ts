/**
 * Auto-learn rules: turn RSI self-learning into an event-driven flywheel.
 *
 * The experience loop already runs automatically (before_agent_start recalls,
 * agent_settled extracts); this module adds the *heavier* steps — consolidate,
 * improve, and eval-solidify — as rules that fire when a lifecycle hook lands:
 *
 *   - "task_complete"  → agent_settled
 *   - "session_end"    → session_shutdown
 *
 * Every rule is gated by cooldown / max-per-day guardrails and (for improve)
 * an optional "only when eval cases exist" switch, so unattended self-edits stay
 * bounded. Dispatch reuses the exact code paths the scheduled tasks use
 * (runRsiTask / runImproveForProject / solidifySessionIntoEval) — no new model
 * path, no fork of the gated pipeline.
 *
 * This file is fork glue, deliberately outside lib/pi-rsi/: it must not import
 * rsi-config (that would create a cycle), and it never touches the vendored tree.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runRsiTask } from "./scheduled-tasks/rsi-runner";
import { runImproveForProject } from "./rsi-improve-service";
import type { ScheduledTask } from "./scheduled-tasks/types";
import type { ConcreteToolPreset } from "./tool-presets";
import { solidifySessionIntoEval, type EvalTask } from "./rsi-eval-ingest";
import { autoGenerateProjectSkill } from "./rsi-skill-gen.ts";
import { projectKey } from "./rsi-project-key.ts";
import {
	type RsiAutoLearnConfig,
	type RsiAutoLearnRule,
	type RsiAutoLearnTrigger,
	type RsiAutoLearnAction,
	DEFAULT_AUTO_LEARN_COOLDOWN_MIN,
} from "./rsi-autolearn-presets";

export type { RsiAutoLearnConfig, RsiAutoLearnRule, RsiAutoLearnTrigger, RsiAutoLearnAction } from "./rsi-autolearn-presets";
export { DEFAULT_AUTO_LEARN_COOLDOWN_MIN, DEFAULT_AUTO_LEARN_RULES, mergeAutoLearnRules, mergedAutoLearnRules } from "./rsi-autolearn-presets";

const MIN_COOLDOWN_MIN = 0;
const MAX_COOLDOWN_MIN = 60 * 24 * 7;
const MIN_PER_DAY = 1;
const MAX_PER_DAY = 1000;
const STATE_FILE = "auto-learn-state.json";

const TRIGGERS: readonly RsiAutoLearnTrigger[] = ["task_complete", "session_end"];
const ACTIONS: readonly RsiAutoLearnAction[] = [
	"extract",
	"consolidate",
	"generate_skill",
	"improve",
	"eval_solidify",
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberField(raw: unknown, min: number, max: number): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export function sanitizeAutoLearn(value: unknown): RsiAutoLearnConfig {
	if (!isRecord(value)) return { rules: [] };
	const rawRules = Array.isArray(value.rules) ? (value.rules as unknown[]) : [];
	const rules: RsiAutoLearnRule[] = [];
	for (const raw of rawRules) {
		if (!isRecord(raw)) continue;
		const id = typeof raw.id === "string" ? raw.id.slice(0, 64) : "";
		if (id.length === 0) continue;
		if (!TRIGGERS.includes(raw.on as RsiAutoLearnTrigger)) continue;
		if (!ACTIONS.includes(raw.action as RsiAutoLearnAction)) continue;
		const rule: RsiAutoLearnRule = {
			id,
			enabled: raw.enabled === true,
			on: raw.on as RsiAutoLearnTrigger,
			action: raw.action as RsiAutoLearnAction,
		};
		const cooldownMin = numberField(raw.cooldownMin, MIN_COOLDOWN_MIN, MAX_COOLDOWN_MIN);
		if (cooldownMin !== undefined) rule.cooldownMin = cooldownMin;
		const maxPerDay = numberField(raw.maxPerDay, MIN_PER_DAY, MAX_PER_DAY);
		if (maxPerDay !== undefined) rule.maxPerDay = maxPerDay;
		if (rule.action === "improve") {
			// An explicit `false` has to survive the write: the panel renders
			// `requireEvals !== false`, so dropping the field makes the switch read
			// as on after a reload while the engine (which tests `=== true`) has it
			// off. Only a missing key means "unset", never `false`.
			if (typeof raw.proposalOnly === "boolean") rule.proposalOnly = raw.proposalOnly;
			if (typeof raw.requireEvals === "boolean") rule.requireEvals = raw.requireEvals;
			if (typeof raw.rsiSkill === "string" && raw.rsiSkill.trim().length > 0) {
				rule.rsiSkill = raw.rsiSkill.trim().slice(0, 120);
			}
		}
		rules.push(rule);
	}
	const result: RsiAutoLearnConfig = { rules };
	const defaultCooldownMin = numberField(value.defaultCooldownMin, MIN_COOLDOWN_MIN, MAX_COOLDOWN_MIN);
	if (defaultCooldownMin !== undefined) result.defaultCooldownMin = defaultCooldownMin;
	const defaultMaxPerDay = numberField(value.defaultMaxPerDay, MIN_PER_DAY, MAX_PER_DAY);
	if (defaultMaxPerDay !== undefined) result.defaultMaxPerDay = defaultMaxPerDay;
	return result;
}

export interface AutoLearnRuleState {
	lastRunAt?: string;
	day?: string;
	count?: number;
	/** Outcome of the last completed unattended run; makes silent failures visible. */
	lastStatus?: string;
	lastSummary?: string;
	lastFinishedAt?: string;
}

export interface AutoLearnState {
	[ruleId: string]: AutoLearnRuleState;
}

function dayKey(date: Date): string {
	return date.toISOString().slice(0, 10);
}

export function loadAutoLearnState(dir: string): AutoLearnState {
	try {
		const raw = readFileSync(join(dir, STATE_FILE), "utf8");
		const parsed = JSON.parse(raw);
		return isRecord(parsed) ? (parsed as AutoLearnState) : {};
	} catch {
		return {};
	}
}

export function saveAutoLearnState(dir: string, state: AutoLearnState): void {
	const path = join(dir, STATE_FILE);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		try {
			renameSync(tmp, path);
		} catch {
			/* best effort */
		}
		throw error;
	}
}

export interface RuleContext {
	dir: string;
	cwd: string;
	sessionId: string;
	/** Whether the eval set is non-empty (gates improve). */
	hasEvals: boolean;
	now: Date;
	/**
	 * Configured `skillCwd` (rsi-config.json). When present, skill generation
	 * writes there instead of the session cwd, so the skills stay in one project
	 * across sessions.
	 */
	skillCwd?: string;
	/** Resolved skills root (global dir when skillScope=global). */
	skillsRoot?: string;
	/**
	 * The live session's model (`provider/id`), when an action fires from a
	 * session. Used only when no model is configured in the settings panel.
	 */
	model?: string;
}

/** Pure guardrail decision — exported so the UI and tests can preview behaviour. */
export function shouldRunRule(
	rule: RsiAutoLearnRule,
	config: RsiAutoLearnConfig,
	state: AutoLearnState,
	ctx: RuleContext,
): boolean {
	return evaluateRule(rule, config, state, ctx).run;
}

export type RuleBlockReason = "disabled" | "cooldown" | "daily-cap" | "no-evals";

export interface RuleDecision {
	run: boolean;
	reason?: RuleBlockReason;
	/** Minutes since the last run, when one is on record. */
	elapsedMin?: number;
	/** Minutes left in the cooldown, when `reason === "cooldown"`. */
	waitMin?: number;
}

/**
 * Why a rule did or did not run, in the caller's words.
 *
 * `shouldRunRule` answered a boolean and nothing else, so an unattended round
 * that never happened left one word — `guardrail` — in a status field. That is
 * indistinguishable from a broken trigger, and it was the reason "the rule has
 * not fired since 12-03" could not be explained without reading code. The
 * decision now carries the reason and the numbers behind it.
 */
export function evaluateRule(
	rule: RsiAutoLearnRule,
	config: RsiAutoLearnConfig,
	state: AutoLearnState,
	ctx: RuleContext,
): RuleDecision {
	if (!rule.enabled) return { run: false, reason: "disabled" };
	const cooldownMin = rule.cooldownMin ?? config.defaultCooldownMin ?? DEFAULT_AUTO_LEARN_COOLDOWN_MIN;
	// Cooldown and daily budget are *per project*: one global window meant a
	// session in project A consumed project B's budget, so a busy project could
	// starve every other project's unattended round and look like a dead rule.
	// The bare rule id is still consulted as a migration floor: entries written
	// before the split carry a `lastRunAt` that no longer advances, so it blocks
	// at most one extra window after the upgrade instead of double-running.
	const scopeCwd = autoLearnScopeCwd(ctx.cwd, ctx.skillCwd);
	const scoped = state[autoLearnStateKey(rule.id, scopeCwd)];
	// A capability budget is shared across rules that do the same work; the count
	// below stays per rule, so two improve rules still get their own daily caps.
	const shared = state[autoLearnCooldownKey(rule.id, rule.action, scopeCwd)];
	const legacy = state[rule.id];
	const lastRunAt = newestIso(scoped?.lastRunAt, shared?.lastRunAt, legacy?.lastRunAt);
	if (lastRunAt !== undefined) {
		const elapsedMin = (ctx.now.getTime() - new Date(lastRunAt).getTime()) / 60_000;
		// A clock rollback leaves lastRunAt in the future. Treating that as
		// "still cooling down" blocks the rule until wall time catches up.
		if (elapsedMin >= 0 && elapsedMin < cooldownMin) {
			return {
				run: false,
				reason: "cooldown",
				elapsedMin: Math.round(elapsedMin),
				waitMin: Math.max(1, Math.round(cooldownMin - elapsedMin)),
			};
		}
	}
	const maxPerDay = rule.maxPerDay ?? config.defaultMaxPerDay ?? Number.POSITIVE_INFINITY;
	if (scoped?.day === dayKey(ctx.now) && (scoped.count ?? 0) >= maxPerDay) {
		return { run: false, reason: "daily-cap", elapsedMin: lastRunAt === undefined ? undefined : Math.round((ctx.now.getTime() - new Date(lastRunAt).getTime()) / 60_000) };
	}
	if (rule.action === "improve" && rule.requireEvals === true && !ctx.hasEvals) return { run: false, reason: "no-evals" };
	return { run: true };
}

/**
 * Guardrail key for one rule in one project.
 *
 * Exported so status/reporting can aggregate the scoped entries without
 * re-deriving the key (and without guessing how a path was normalized).
 */
export function autoLearnStateKey(ruleId: string, cwd: string): string {
	return `${ruleId}@${projectKey(cwd)}`;
}

/**
 * Actions that spend one shared *capability* budget instead of a per-rule habit.
 *
 * `improve-on-task` and `improve-on-session` can both be enabled, and with a
 * per-rule key each opened its own 30-minute window: one project could start 90
 * rounds a day (30 + 60) where the intent was 30. Both replay the same eval set
 * and rewrite the same components, so the second round cannot learn anything the
 * first did not already measure — it only burns replay budget and flips
 * `applied.json` between two baselines. The key deliberately does not start with
 * a rule id, so `latestRunEntry` (and the status report built on it) never
 * mistakes it for a rule.
 */
const SHARED_COOLDOWN_ACTIONS: ReadonlySet<RsiAutoLearnAction> = new Set<RsiAutoLearnAction>(["improve"]);

export function autoLearnCooldownKey(ruleId: string, action: RsiAutoLearnAction, cwd: string): string {
	return SHARED_COOLDOWN_ACTIONS.has(action) ? `improve@${projectKey(cwd)}` : autoLearnStateKey(ruleId, cwd);
}

/**
 * The project folder a rule's guardrail state and shared cooldown are keyed by.
 *
 * `skillCwd` redirects the work of every session into one project skill folder.
 * Keying the budget by the session cwd spent a fresh 30-round window for each
 * folder those sessions happened to be opened in, while all of them wrote the
 * same skill.
 */
export function autoLearnScopeCwd(cwd: string, skillCwd?: string): string {
	const configured = skillCwd?.trim();
	return configured !== undefined && configured.length > 0 ? configured : cwd;
}

function newestIso(...values: Array<string | undefined>): string | undefined {
	let best: string | undefined;
	let bestAt = Number.NEGATIVE_INFINITY;
	for (const value of values) {
		if (value === undefined) continue;
		const at = new Date(value).getTime();
		if (!Number.isFinite(at) || at <= bestAt) continue;
		best = value;
		bestAt = at;
	}
	return best;
}

/**
 * The run record that should be shown for a rule, across every project it ran in.
 *
 * Guardrail state is per project, so the rule id alone no longer points at a
 * `lastRunAt`. Status has to answer "when did this rule last run anywhere" and
 * must not silently report "never" because the newest record lives under
 * `<rule>@<project>`.
 */
export function latestRunEntry(state: AutoLearnState, ruleId: string): AutoLearnRuleState | undefined {
	const prefix = `${ruleId}@`;
	let best: AutoLearnRuleState | undefined;
	let bestAt = Number.NEGATIVE_INFINITY;
	for (const [key, entry] of Object.entries(state)) {
		if (key !== ruleId && !key.startsWith(prefix)) continue;
		const at = entry.lastRunAt === undefined ? Number.NEGATIVE_INFINITY : new Date(entry.lastRunAt).getTime();
		if (!Number.isFinite(at) || at <= bestAt) continue;
		best = entry;
		bestAt = at;
	}
	return best;
}

export type AutoLearnActionResult =
	| { ran: false; reason: "disabled" | "guardrail" }
	| { ran: true; detail: unknown };

/** Build the synthetic scheduled task for extract/consolidate/improve. */
export function buildAutoLearnTask(rule: RsiAutoLearnRule, ctx: RuleContext, nowIso: string): ScheduledTask {
	const intent = rule.action === "eval_solidify" || rule.action === "generate_skill"
		? "extract"
		: (rule.action as "extract" | "consolidate" | "improve");
	return {
		id: `auto-learn:${rule.id}`,
		name: `RSI auto-learn: ${rule.action} (${rule.on})`,
		prompt: `RSI: ${rule.action}`,
		rsiIntent: intent,
		...(rule.action === "improve" && rule.rsiSkill ? { rsiSkill: rule.rsiSkill } : {}),
		cwd: ctx.cwd,
		schedule: { kind: "manual" },
		toolPreset: "none" as ConcreteToolPreset,
		maxDurationMin: 30,
		enabled: true,
		createdAt: nowIso,
		updatedAt: nowIso,
		consecutiveFailures: 0,
	};
}

export interface AutoLearnDeps {
	runRsiTask: typeof runRsiTask;
	runImprove: typeof runImproveForProject;
	solidify: typeof solidifySessionIntoEval;
	/** Experience → SKILL.md; the only step that actually creates a skill. */
	generateSkill: typeof autoGenerateProjectSkill;
	loadState: (dir: string) => AutoLearnState;
	saveState: (dir: string, state: AutoLearnState) => void;
}

const defaultDeps: AutoLearnDeps = {
	runRsiTask,
	runImprove: runImproveForProject,
	solidify: solidifySessionIntoEval,
	generateSkill: autoGenerateProjectSkill,
	loadState: loadAutoLearnState,
	saveState: saveAutoLearnState,
};

export interface AutoLearnOutcome {
	status: string;
	summary: string;
}

/** Collapse the heterogeneous action results into one short, UI-safe line. */
export function summarizeAutoLearnOutcome(detail: unknown): AutoLearnOutcome {
	if (isRecord(detail)) {
		if (typeof detail.error === "string") {
			return { status: "error", summary: detail.error.slice(0, 300) };
		}
		if (typeof detail.status === "string" && typeof detail.message === "string") {
			return { status: detail.status.slice(0, 60), summary: detail.message.slice(0, 300) };
		}
		if (typeof detail.summary === "string") {
			return { status: detail.ok === true ? "ok" : "error", summary: detail.summary.slice(0, 300) };
		}
		if (typeof detail.evalId === "string") {
			return { status: "ok", summary: `eval ${detail.evalId}`.slice(0, 300) };
		}
	}
	// An unknown shape must not read as success: a broken action contract
	// otherwise skipped both the error counter and the retry queue silently.
	return { status: "error", summary: `unrecognized auto-learn result: ${String(detail)}`.slice(0, 300) };
}

/**
 * Is this outcome a transient failure worth queueing? A gate `rejected` verdict
 * or an authority denial is legitimate negative evidence, not an error —
 * retrying it would only burn replay budget. Errors, thrown actions and an
 * unreadable eval set are retryable.
 */
export function isAutoLearnFailure(detail: unknown): boolean {
	if (!isRecord(detail)) return true;
	// A scored round that ended in a gate/authority rejection is negative
	// evidence, not a transport fault. Older wrappers labelled such a round
	// `status:"error"` with `message:"recursive harness run: 0/N ..."`; the
	// harnessReport still carries the decisive gate reason. Retrying it only
	// burns replay budget and ends in a dead entry, so classify by the real
	// verdict when a report is present.
	if (isCompletedGateRejection(detail)) return false;
	if (typeof detail.error === "string") return true;
	if (detail.status === "error") return true;
	// A skip is not a failed round. `runImproveForProject` returns `ok:false,
	// status:"skipped"` when another round already holds the per-project claim;
	// queueing that as a failure spent five attempts discovering that a healthy
	// concurrent round had already done the work. An empty experience store uses
	// the same status for "nothing to distil yet" and is equally not a fault.
	if (detail.status === "skipped") return false;
	if (isRecord(detail.harnessReport) && typeof detail.harnessReport.evalLoadError === "string") return true;
	if (detail.ok === false && detail.status !== "rejected" && detail.status !== "denied") return true;
	// Only a result with a known success/failure field is a legitimate no-op.
	return !("ok" in detail || "status" in detail || "summary" in detail || "evalId" in detail || "message" in detail || "harnessReport" in detail);
}

/**
 * Faults that replaying the identical round cannot fix: data or configuration,
 * not transport. Recording them as exhausted immediately keeps the queue
 * honest — six identical "eval task count exceeds maximum" failures end in a
 * dead entry that hides the real, actionable cause. A missing/unmounted cwd is
 * deliberately NOT listed: that directory can come back, so it stays retryable.
 */
const PERMANENT_AUTOLEARN_FAILURE =
	/eval task count exceeds maximum|duplicate eval id|eval id already exists|invalid id|sealed eval integrity|no writable harness components|invalid JSON|session not found|session outcome is|scoring budget infeasible|scoring budget affords only one case/i;

/** Exported so the retry drain classifies a thrown replay error the same way. */
export function isPermanentAutoLearnMessage(message: string): boolean {
	return PERMANENT_AUTOLEARN_FAILURE.test(message);
}

export function isRetryableAutoLearnFailure(detail: unknown): boolean {
	if (!isAutoLearnFailure(detail) || !isRecord(detail)) return isAutoLearnFailure(detail);
	const parts = [
		typeof detail.error === "string" ? detail.error : "",
		typeof detail.message === "string" ? detail.message : "",
		isRecord(detail.harnessReport) && typeof detail.harnessReport.evalLoadError === "string"
			? detail.harnessReport.evalLoadError
			: "",
	];
	return !isPermanentAutoLearnMessage(parts.join(" "));
}

/**
 * True when a wrapper reported `error` but the underlying harness round
 * actually scored and was rejected by a gate/authority decision, not by a
 * load/transport fault. Those are legitimate completed observations.
 */
function isCompletedGateRejection(detail: Record<string, unknown>): boolean {
	if (!isRecord(detail.harnessReport)) return false;
	const report = detail.harnessReport;
	// A load fault, timeout or spawn failure is a real error regardless of the
	// gate reason text; only treat a report as a settled gate verdict when it
	// carries a completed score and summary.
	if (typeof report.evalLoadError === "string") return false;
	if (typeof report.gateReason !== "string" || report.gateReason.length === 0) return false;
	const gateReason = report.gateReason;
	if (/eval set load failed|total timeout after|replay unavailable|spawn error/i.test(gateReason)) return false;
	// A settled round carries a score and a summary; replay faults leave both
	// at zero/undefined. This keeps a dead runner from being mistaken for a
	// legitimate gate verdict.
	if (typeof report.score === "number" && report.score < 0) return false;
	if (report.summary === undefined) return false;
	return /rejected|denied|no measurable|noise|cost|regression|minCases|minRuns|winFraction|absoluteGain|no gain|below|insufficient|promotion blocked/i.test(gateReason);
}

/**
 * Execute one rule's action and nothing else: no guardrails, no state writes.
 * The durable retry queue replays this exact function, so a retried round can
 * never fork the pipeline or bypass the evidence regime that the original run
 * went through. Errors propagate to the caller.
 */
export async function executeAutoLearnAction(
	rule: RsiAutoLearnRule,
	ctx: RuleContext,
	deps: AutoLearnDeps = defaultDeps,
): Promise<unknown> {
	if (rule.action === "eval_solidify") {
		const task: EvalTask = await deps.solidify(ctx.dir, {
			sessionId: ctx.sessionId,
			autoRubric: true,
			cwd: ctx.cwd,
		});
		return { evalId: task.id };
	}
	if (rule.action === "improve") {
		// The improve pipeline reads/writes the skill at the configured skills
		// root (global scope: `~/.pi/agent/skills`). Use the configured skill
		// folder when present, otherwise an unattended round silently repairs
		// `recall-prompt` in the session cwd while the real skill elsewhere is
		// never improved. `skillsRoot` keeps generation and improvement aligned.
		const skillCwd = ctx.skillCwd?.trim() || ctx.cwd;
		return deps.runImprove({
			dir: ctx.dir,
			cwd: skillCwd,
			...(ctx.skillsRoot === undefined ? {} : { skillsRoot: ctx.skillsRoot }),
			...(rule.rsiSkill ? { skill: rule.rsiSkill } : {}),
			...(ctx.model === undefined ? {} : { model: ctx.model }),
			proposalOnly: rule.proposalOnly === true,
		});
	}
	if (rule.action === "generate_skill") {
		// Distil the project's proven experiences into a SKILL.md at the
		// configured skills root (global scope writes to `~/.pi/agent/skills`).
		// A project with no usable experiences is a skip, not a failed round: the
		// next session retries once the store has grown.
		const generated = await deps.generateSkill({
			cwd: ctx.skillCwd?.trim() || ctx.cwd,
			dir: ctx.dir,
			...(ctx.skillsRoot === undefined ? {} : { skillsRoot: ctx.skillsRoot }),
		});
		if (generated.ok) {
			return {
				ok: true,
				status: "generated",
				summary: `skill ${generated.name} (${generated.experiences} experience${generated.experiences === 1 ? "" : "s"})`,
				skill: generated.name,
				path: generated.path,
			};
		}
		// Path/name failures are real errors, not "nothing to distil yet": marking
		// them skipped hid broken generated names from the error stat and the
		// retry queue forever.
		if (generated.code === "unsafe-path" || generated.code === "invalid-name") {
			return { ok: false, status: "error", error: `skill generation failed (${generated.code}): ${generated.message}` };
		}
		return { ok: true, status: "skipped", summary: `no skill generated: ${generated.message}` };
	}
	return deps.runRsiTask(buildAutoLearnTask(rule, ctx, ctx.now.toISOString()), ctx.dir, undefined, ctx.model);
}

/**
 * Persist the outcome of a completed rule run. Re-reads state first: sibling
 * rules fire concurrently from the same lifecycle hook, so writing the pre-run
 * snapshot would clobber their counts.
 *
 * Two keys are written on purpose. The bare rule id stays the rule-level
 * "last outcome anywhere" the settings panel shows (a single-view report has no
 * project selector, and dropping it made a rule look like it never fired when
 * its last run was in another project). `cwd`, when known, also records the same
 * outcome under the project-scoped guardrail key, so a per-project reader can
 * answer "what happened the last time *this* project ran the rule" instead of
 * inheriting another project's error.
 */
export function recordAutoLearnOutcome(
	dir: string,
	ruleId: string,
	outcome: AutoLearnOutcome,
	now: Date = new Date(),
	deps: Pick<AutoLearnDeps, "loadState" | "saveState"> = defaultDeps,
	cwd?: string,
): void {
	const state = deps.loadState(dir);
	const fields = {
		lastStatus: outcome.status,
		lastSummary: outcome.summary,
		lastFinishedAt: now.toISOString(),
	};
	state[ruleId] = { ...(state[ruleId] ?? {}), ...fields };
	if (cwd !== undefined && cwd.length > 0) {
		const scoped = autoLearnStateKey(ruleId, cwd);
		// Merge, never replace: this entry also carries the cooldown counters.
		state[scoped] = { ...(state[scoped] ?? {}), ...fields };
	}
	deps.saveState(dir, state);
}

function recordRun(state: AutoLearnState, rule: RsiAutoLearnRule, ctx: RuleContext): void {
	const scopeCwd = autoLearnScopeCwd(ctx.cwd, ctx.skillCwd);
	const key = autoLearnStateKey(rule.id, scopeCwd);
	const day = dayKey(ctx.now);
	const at = ctx.now.toISOString();
	const prev = state[key];
	state[key] = prev?.day === day
		? { lastRunAt: at, day, count: (prev.count ?? 0) + 1 }
		: { lastRunAt: at, day, count: 1 };
	// Stamp the shared window too, so the *other* rule that spends the same
	// capability sees this run. Its own entry keeps the per-rule count (and the
	// `lastRunAt` the status report reads), which is why both are written.
	const sharedKey = autoLearnCooldownKey(rule.id, rule.action, scopeCwd);
	if (sharedKey === key) return;
	state[sharedKey] = { ...(state[sharedKey] ?? {}), lastRunAt: at };
}

/**
 * Evaluate guardrails, then fire the rule's action. State is recorded before the
 * action so a slow/failed run still counts against the cooldown — never loops.
 * Returns { ran: false } when guardrails block it (not an error).
 */
export async function runAutoLearnRule(
	rule: RsiAutoLearnRule,
	config: RsiAutoLearnConfig,
	ctx: RuleContext,
	deps: AutoLearnDeps = defaultDeps,
): Promise<AutoLearnActionResult> {
	if (!rule.enabled) return { ran: false, reason: "disabled" };
	const state = deps.loadState(ctx.dir);
	if (!shouldRunRule(rule, config, state, ctx)) return { ran: false, reason: "guardrail" };
	recordRun(state, rule, ctx);
	deps.saveState(ctx.dir, state);
	let detail: unknown;
	try {
		detail = await executeAutoLearnAction(rule, ctx, deps);
	} catch (error) {
		detail = { error: error instanceof Error ? error.message : String(error) };
	}
	// Persistence is part of the rule, not the caller: every unattended round —
	// including a rejection or an error — must be visible to the status report.
	const result: AutoLearnActionResult = { ran: true, detail };
	try {
		recordAutoLearnOutcome(ctx.dir, rule.id, summarizeAutoLearnOutcome(detail), new Date(), deps, autoLearnScopeCwd(ctx.cwd, ctx.skillCwd));
	} catch (error) {
		// Auto-learn must never surface as a session error, but a hidden state
		// write failure made the panel's last outcome silently stale.
		console.warn(`[rsi] failed to record auto-learn outcome for ${rule.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return result;
}
