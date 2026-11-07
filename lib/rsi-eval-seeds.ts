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
 *   - idempotent (seeded once, only when no decidable case exists).
 *
 * They do NOT manufacture a gain: a proposal still has to improve behaviour on
 * a real regression set and pass the leakage, noise, cost and authority gates.
 * What they provide is a scorable baseline, so regressions become detectable
 * and an actual improvement becomes measurable.
 */

import { appendEvalTask, listEvalTasksSafe } from "./rsi-eval-ingest.ts";
import type { EvalTask } from "./pi-rsi/improve/types.ts";

export const RSI_EVAL_SEED_IDS = [
	"seed-fmt-json",
	"seed-fmt-bullets",
	"seed-fmt-plain",
	"seed-fmt-tagged",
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
			type: "assert",
			notContains: ["```", "**", "- "],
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
export async function seedDecidableEvals(dir: string): Promise<{
	added: string[];
	quality: EvalSetQuality;
}> {
	const existing = await listEvalTasksSafe(dir);
	const before = evalSetQuality(existing);
	if (before.decidable > 0) return { added: [], quality: before };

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
	const after = await listEvalTasksSafe(dir);
	return { added, quality: evalSetQuality(after) };
}
