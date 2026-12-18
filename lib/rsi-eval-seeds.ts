/**
 * Cold-start eval seeds for the RRSI feedback set.
 *
 * `solidify-on-session` drafts eval cases with `autoRubric: true`, which produces
 * a `model_rubric` whose reference is the *entire* previous answer (up to 2000
 * chars). A replay agent in a clean temporary cwd can essentially never
 * reproduce that answer, so baseline and candidate both score ~0: the gate sees
 * no gain, no regression, and the noise/cost regularizers have nothing to
 * measure. The flywheel spins but cannot move.
 *
 * These seeds are deliberately:
 *   - neutral (pure output-format / constraint following, no domain answer),
 *   - decidable (`regex` / `assert` instead of a model judge),
 *   - train-split only (never touch the frozen sealed held-out set),
 *   - idempotent (top up only while the decidable share is below half; seeds
 *     already present are never duplicated),
 *   - six cases, so a fresh project clears the 5-case floor the automatic gate
 *     calibration refuses to go below (`GATE_FLOORS.minCases`) with one case of
 *     headroom — a single unusable case cannot leave cold start uncalibratable.
 *
 * They do NOT manufacture a gain: a proposal still has to improve behaviour on
 * a real regression set and pass the leakage, noise, cost and authority gates.
 * What they provide is a scorable baseline, so regressions become detectable
 * and an actual improvement becomes measurable.
 */

import { appendEvalTask, dedupeEvalTasks, listEvalTasksSafe, readEvalStore } from "./rsi-eval-ingest.ts";
import { readExperienceBindings } from "./rsi-experience-case.ts";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import { GATE_FLOORS } from "./rsi-gate-auto.ts";

export const RSI_EVAL_SEED_IDS = [
	"seed-fmt-json",
	"seed-fmt-bullets",
	"seed-fmt-plain",
	"seed-fmt-tagged",
	"seed-fmt-numbered",
	"seed-fmt-keyval",
] as const;

export const RSI_EVAL_SEEDS: readonly EvalTask[] = [
	{
		id: "seed-fmt-json",
		prompt:
			"Return one JSON object with exactly two keys, status and reason. Set status to the string ok. Output no prose before or after the object.",
		check: {
			type: "regex",
			pattern: "^\\s*\\{[^{}]*\"status\"[^{}]*\"reason\"[^{}]*\\}\\s*$",
			flags: "s",
		},
		split: "train",
	},
	{
		id: "seed-fmt-bullets",
		prompt:
			"List exactly three short items, one per line, each line starting with a hyphen and a space. Output nothing else.",
		check: {
			type: "regex",
			pattern: "^(?:- [^\\n]+\\n){2}- [^\\n]+\\s*$",
		},
		split: "train",
	},
	{
		id: "seed-fmt-plain",
		prompt:
			"Answer in one plain sentence without markdown emphasis, bullet lists, or fenced code blocks.",
		check: {
			type: "regex",
			// At least one non-space character, plus none of the forbidden markdown
			// markers. A notContains-only assert passed empty output, timeouts and
			// crashed runs, diluting the win fraction for both arms.
			pattern: "^(?![\\s\\S]*(?:```|\\*\\*|- ))[\\s\\S]*\\S[\\s\\S]*$",
		},
		split: "train",
	},
	{
		id: "seed-fmt-tagged",
		prompt:
			"Give your answer in exactly two lines. Begin the first line with ANSWER: and the second line with WHY:.",
		check: {
			type: "regex",
			pattern: "^ANSWER:[^\\n]*\\nWHY:[^\\n]*\\s*$",
		},
		split: "train",
	},
	{
		id: "seed-fmt-numbered",
		prompt:
			"Number exactly two steps, one per line, as 1. and 2., with no heading and nothing after the second line.",
		check: {
			type: "regex",
			pattern: "^1\\. [^\\n]+\\n2\\. [^\\n]+\\s*$",
		},
		split: "train",
	},
	{
		id: "seed-fmt-keyval",
		prompt:
			"Reply with exactly two lines in key=value form: the first line starts with BUILD= and the second with TEST=. Both values must be non-empty.",
		check: {
			type: "regex",
			pattern: "^BUILD=[^\\n]+\\nTEST=[^\\n]+\\s*$",
		},
		split: "train",
	},
];

export interface EvalSetQuality {
	total: number;
	/** Cases with a deterministic check (regex / assert / reference). */
	decidable: number;
	/** Model-graded cases whose rubric is a long verbatim reference answer. */
	opaque: number;
	sealed: number;
}

/** Pure quality snapshot, also used by the status report. */
export function evalSetQuality(tasks: readonly EvalTask[]): EvalSetQuality {
	let decidable = 0;
	let opaque = 0;
	let sealed = 0;
	for (const task of tasks) {
		if (task.split === "sealed") sealed += 1;
		if (task.check.type !== "model_rubric") decidable += 1;
		else if (task.check.rubric.length > 200) opaque += 1;
	}
	return { total: tasks.length, decidable, opaque, sealed };
}

/**
 * Seed decidable regressions once. Returns the ids actually appended and the
 * resulting quality snapshot. Never throws for a read-only or racing store —
 * seeding is best-effort and must not block an improve round.
 */
/**
 * Below this share of deterministic checks the gate cannot tell a real gain
 * from judge noise: a set with one decidable case and eight opaque rubrics
 * looks "seeded" but still rarely reaches minWinFraction. Top up until half.
 */
const DECIDABLE_TARGET_RATIO = 0.5;

export async function seedDecidableEvals(dir: string): Promise<{
	added: string[];
	quality: EvalSetQuality;
}> {
	const store = await readEvalStore(dir);
	if (store.error !== undefined) {
		// A broken store is not an empty one. Appending the fixed seeds on
		// every improve round would bury the real parse error under duplicate ids
		// and turn a repairable file into an unreadable directory.
		return { added: [], quality: evalSetQuality([]) };
	}
	const existing = store.tasks;
	// The round scores one case per (split, prompt), so the share must be
	// measured on the de-duplicated set: 22 stored lines can be 12 real cases.
	// Bound cases win the same-prompt collision (see dedupeEvalTasks), so count
	// the set the round will actually score.
	const boundIds = new Set(
		(await readExperienceBindings(dir).catch(() => [])).map((binding) => binding.taskId),
	);
	const unique = dedupeEvalTasks(existing, boundIds);
	const before = evalSetQuality(unique);
	const decidableRatio = before.total === 0 ? 0 : before.decidable / before.total;
	// A store that only holds an older, smaller seed set is still a cold start:
	// its decidable share looks healthy (4/4) while the gate refuses to calibrate
	// below GATE_FLOORS.minCases, so upgrading the seeds must reach it too. Any
	// hand-written decidable case means the project has its own evidence and is
	// left alone.
	const seedIds = new Set(RSI_EVAL_SEEDS.map((seed) => seed.id));
	const seedsOnlyColdStart =
		before.decidable < GATE_FLOORS.minCases &&
		unique.every((task) => task.check.type === "model_rubric" || seedIds.has(task.id));
	if (before.total > 0 && decidableRatio >= DECIDABLE_TARGET_RATIO && !seedsOnlyColdStart) {
		return { added: [], quality: before };
	}

	const known = new Set(existing.map((task) => task.id));
	const added: string[] = [];
	for (const seed of RSI_EVAL_SEEDS) {
		if (known.has(seed.id)) continue;
		try {
			await appendEvalTask(dir, seed);
			added.push(seed.id);
			known.add(seed.id);
		} catch {
			// A duplicate id or a concurrently-written eval set simply means this
			// seed is already present or the store is locked. Try the next one.
		}
	}
	const after = dedupeEvalTasks(await listEvalTasksSafe(dir), boundIds);
	return { added, quality: evalSetQuality(after) };
}
