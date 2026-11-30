/**
 * Client-safe auto-learn presets and types.
 *
 * This module is intentionally free of any server-only import (no node:fs, no
 * scheduled-task runner) so the settings UI can import it without pulling the
 * whole RSI server graph into the browser bundle. The dispatch logic that needs
 * the filesystem lives in lib/rsi-autolearn.ts and re-exports from here.
 */

export type RsiAutoLearnTrigger = "task_complete" | "session_end";
export type RsiAutoLearnAction =
	| "extract"
	| "consolidate"
	| "generate_skill"
	| "improve"
	| "eval_solidify";

export interface RsiAutoLearnRule {
	id: string;
	enabled: boolean;
	on: RsiAutoLearnTrigger;
	action: RsiAutoLearnAction;
	/** Minimum minutes between two runs of this rule. Falls back to config default. */
	cooldownMin?: number;
	/** Maximum runs of this rule per rolling day. Falls back to config default (unbounded). */
	maxPerDay?: number;
	/** improve only: grade and report, do not write the skill. */
	proposalOnly?: boolean;
	/** improve only: skip unless the eval set is non-empty (decideImprovement needs data). */
	requireEvals?: boolean;
	/** improve only: target skill; empty means the project's sole/first managed skill. */
	rsiSkill?: string;
}

export interface RsiAutoLearnConfig {
	rules: RsiAutoLearnRule[];
	defaultCooldownMin?: number;
	defaultMaxPerDay?: number;
}

export const DEFAULT_AUTO_LEARN_COOLDOWN_MIN = 30;

/**
 * The panel always shows these presets; stored rules overlay them by id.
 * Keeping the template here (and in the engine) lets the UI seed toggles without
 * importing server code.
 *
 * `skill-on-session` is the missing link between the experience store and the
 * improve pipeline: without a `SKILL.md` on disk the pipeline has no target and
 * silently falls back to rewriting `recall-prompt` forever.
 */
export const DEFAULT_AUTO_LEARN_RULES: readonly RsiAutoLearnRule[] = [
	{ id: "extract-on-task", enabled: true, on: "task_complete", action: "extract", cooldownMin: 15 },
	{ id: "consolidate-on-task", enabled: true, on: "task_complete", action: "consolidate", cooldownMin: 60 },
	{ id: "skill-on-session", enabled: true, on: "session_end", action: "generate_skill", cooldownMin: 60 },
	{
		id: "improve-on-session",
		enabled: true,
		on: "session_end",
		action: "improve",
		cooldownMin: 120,
		requireEvals: true,
	},
	{ id: "solidify-on-session", enabled: true, on: "session_end", action: "eval_solidify", cooldownMin: 30 },
	// R15 — in-session progress. The session_end rules only fire when a session
	// closes, so a long single conversation never advanced cased/landed/graduated
	// and status reported an "unrun" loop even though the capability was ready.
	// These task_complete mirrors keep the loop turning mid-session. They have
	// their own cooldown state (id-based, like every rule) and a longer window
	// than their session counterparts, so an automatic round is still bounded;
	// concurrent improvements are additionally serialized by tryClaimImprovementCwd.
	{
		id: "improve-on-task",
		enabled: true,
		on: "task_complete",
		action: "improve",
		cooldownMin: 180,
		requireEvals: true,
	},
	{ id: "solidify-on-task", enabled: true, on: "task_complete", action: "eval_solidify", cooldownMin: 45 },
];

/** Merge stored rules over the preset template so the panel always shows every preset. */
export function mergedAutoLearnRules(config: RsiAutoLearnConfig): RsiAutoLearnRule[] {
	const byId = new Map(config.rules.map((rule) => [rule.id, rule]));
	return DEFAULT_AUTO_LEARN_RULES.map((preset) => byId.get(preset.id) ?? { ...preset });
}

/**
 * Effective rules for the runtime, not just the panel.
 *
 * A stored `autoLearn` block written before a preset existed used to shadow it
 * entirely: the panel showed `skill-on-session` enabled while nothing ever ran
 * it. Presets are the product defaults, so they apply unless the stored config
 * overrides that id; rules with custom ids are appended untouched.
 */
export function mergeAutoLearnRules(config: RsiAutoLearnConfig): RsiAutoLearnConfig {
	const byId = new Map(config.rules.map((rule) => [rule.id, rule]));
	const presetIds = new Set(DEFAULT_AUTO_LEARN_RULES.map((preset) => preset.id));
	return {
		...config,
		rules: [
			...DEFAULT_AUTO_LEARN_RULES.map((preset) => byId.get(preset.id) ?? { ...preset }),
			...config.rules.filter((rule) => !presetIds.has(rule.id)),
		],
	};
}
