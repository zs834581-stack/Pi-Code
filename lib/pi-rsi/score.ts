import type { Experience, ExperienceQuery } from "./types.ts";

const STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"when",
	"then",
	"than",
	"into",
	"your",
	"you",
	"are",
	"was",
	"not",
	"use",
	"using",
	"can",
	"will",
	"should",
	"must",
	"does",
	"did",
	"how",
	"what",
	"why",
	"all",
	"any",
	"its",
	"it",
	"it's",
	"where",
	"which",
	"there",
	"their",
]);

const FIELD_WEIGHT = { tag: 5, trigger: 2, action: 1, evidence: 0.5 };

/**
 * CJK scripts do not separate words with spaces, so the whitespace split below
 * leaves a whole Chinese sentence as ONE token. Such a token only matches an
 * experience containing the identical sentence, which in practice never
 * happens: 44% of a real store is Chinese and those rows were never recalled
 * once. Expanding every CJK run into overlapping bigrams ("继续执行" ->
 * 继续/续执/执行) restores the partial overlap the ASCII path gets for free.
 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_SEGMENT = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)/;
const CJK_BIGRAM = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2}$/;
/** A two-character fragment is weaker evidence than a whole word. */
const CJK_BIGRAM_WEIGHT = 0.4;

/** Overlapping bigrams of a CJK run; a single character is not evidence. */
function bigrams(run: string): string[] {
	if (run.length < 2) return [];
	if (run.length === 2) return [run];
	const out: string[] = [];
	for (let index = 0; index + 1 < run.length; index += 1) out.push(run.slice(index, index + 2));
	return out;
}

export function tokenize(text: string): string[] {
	const tokens = text
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((token) => token.length >= 2 && !STOPWORDS.has(token));
	const expanded: string[] = [];
	for (const token of tokens) {
		if (!CJK.test(token)) {
			expanded.push(token);
			continue;
		}
		// "auth失败" must still contribute its latin half.
		for (const part of token.split(CJK_SEGMENT)) {
			if (part.length === 0) continue;
			if (CJK.test(part)) expanded.push(...bigrams(part));
			else if (part.length >= 2) expanded.push(part);
		}
	}
	return [...new Set(expanded)];
}

export function scoreExperience(
	experience: Experience,
	tokens: readonly string[],
	queryTags: readonly string[],
): number {
	if (experience.weight <= 0) return 0;
	const tags = new Set(experience.tags.map((tag) => tag.toLowerCase()));
	const trigger = new Set(tokenize(experience.trigger));
	const action = new Set(tokenize(experience.action));
	const evidence = new Set(tokenize(experience.evidence));
	let score = 0;
	for (const token of tokens) {
		const weight = CJK_BIGRAM.test(token) ? CJK_BIGRAM_WEIGHT : 1;
		if (tags.has(token)) score += FIELD_WEIGHT.tag * weight;
		if (trigger.has(token)) score += FIELD_WEIGHT.trigger * weight;
		if (action.has(token)) score += FIELD_WEIGHT.action * weight;
		if (evidence.has(token)) score += FIELD_WEIGHT.evidence * weight;
	}
	for (const tag of queryTags) {
		if (tags.has(tag.toLowerCase())) score += FIELD_WEIGHT.tag;
	}
	if (score === 0) return 0;
	const total = experience.stats.succeeded + experience.stats.failed;
	const reliability = (experience.stats.succeeded + 1) / (total + 2);
	return score * (0.5 + experience.weight) * (0.5 + reliability);
}

/** Cap on the fallback injection: enough to move the store, few enough to stay quiet. */
const FALLBACK_LIMIT = 3;

/**
 * A single CJK bigram hitting `action` scores ~0.6, which is a coincidental
 * character overlap ("执行" in an unrelated lesson), not a reason to inject.
 * One bigram on `trigger` scores ~1.2 and survives; below this the query is
 * treated as having no usable overlap and the rotation fallback takes over.
 */
const MIN_SCORE = 1;

/**
 * Cross-project recall has to clear a higher bar than in-project recall.
 *
 * A lesson learned in another repository may still be the right lesson: a store
 * accumulated in one project is offered to a new one, and the new project has no
 * rows of its own, so an in-project-only search returns nothing forever (measured:
 * 0/12 real prompts hit, while the same store holds 418 rows).
 *
 * The floor is applied to the *best* candidate, not to each row, and it is set
 * above what a single term can produce: one tag match scores ~5.6 and one
 * trigger word ~2.25, so 8 requires that several things matched. Measured on 12
 * real prompts, genuine hits landed at 11.3-24.8 and the coincidental ones at
 * 5.3; a per-row floor of 2 let the latter through.
 */
const CROSS_PROJECT_MIN_SCORE = 8;

export function selectExperiences(list: readonly Experience[], query: ExperienceQuery): Experience[] {
	const limit = query.limit ?? 5;
	const tokens = tokenize(query.query);
	const queryTags = query.tags ?? [];
	const projectLesson = (experience: Experience): boolean =>
		experience.originCwd === undefined || query.cwd === undefined || experience.originCwd === query.cwd;
	const usable = list.filter((experience) => experience.weight > 0);
	// Exact recall stays inside the project: a lesson learned elsewhere has no
	// claim on this prompt. `global` lessons (no origin) are always in scope.
	const inScope = usable.filter(projectLesson);
	const rank = (pool: readonly Experience[]): Array<{ experience: Experience; score: number }> =>
		pool
			.map((experience) => ({ experience, score: scoreExperience(experience, tokens, queryTags) }))
			.sort((a, b) => b.score - a.score || a.experience.id.localeCompare(b.experience.id));
	const scored = rank(inScope)
		.filter((entry) => entry.score >= MIN_SCORE)
		.slice(0, limit)
		.map((entry) => entry.experience);
	if (scored.length > 0 || query.fallback !== true) return scored;
	// Nothing in this project describes the prompt. A cross-project lesson that
	// shares its terms is still evidence — it was recalled for a reason — so try
	// that before rotating, which ignores the prompt completely.
	const elsewhere = rank(usable.filter((experience) => !projectLesson(experience))).filter(
		(entry) => entry.score >= MIN_SCORE,
	);
	if ((elsewhere[0]?.score ?? 0) >= CROSS_PROJECT_MIN_SCORE) {
		return elsewhere.slice(0, Math.min(limit, FALLBACK_LIMIT)).map((entry) => entry.experience);
	}
	// Nothing overlapped: a short instruction ("continue", "fix it") shares no
	// token with any lesson. Injecting the least-exposed lessons is strictly
	// better than injecting nothing — the store keeps flowing, and the settled
	// hook rewards or demotes each one from the real outcome of this turn.
	//
	// The pool is the whole store, not just this project: a fresh project has
	// almost no lessons of its own, so a same-project-only rotation would keep
	// re-injecting the same two rows and leave 85% of the store untouched
	// forever. Project rows still come first; cross-project rows only fill the
	// remainder, and every one of them is subject to the same credit/penalty
	// bookkeeping as a locally learned lesson.
	return [...usable]
		.sort(
			(a, b) =>
				Number(!projectLesson(a)) - Number(!projectLesson(b)) ||
				a.stats.injected - b.stats.injected ||
				b.weight - a.weight ||
				(b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
				a.id.localeCompare(b.id),
		)
		.slice(0, Math.min(limit, FALLBACK_LIMIT));
}
