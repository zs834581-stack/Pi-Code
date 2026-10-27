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

export function tokenize(text: string): string[] {
	const tokens = text
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((token) => token.length >= 2 && !STOPWORDS.has(token));
	return [...new Set(tokens)];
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
		if (tags.has(token)) score += FIELD_WEIGHT.tag;
		if (trigger.has(token)) score += FIELD_WEIGHT.trigger;
		if (action.has(token)) score += FIELD_WEIGHT.action;
		if (evidence.has(token)) score += FIELD_WEIGHT.evidence;
	}
	for (const tag of queryTags) {
		if (tags.has(tag.toLowerCase())) score += FIELD_WEIGHT.tag;
	}
	if (score === 0) return 0;
	const total = experience.stats.succeeded + experience.stats.failed;
	const reliability = (experience.stats.succeeded + 1) / (total + 2);
	return score * (0.5 + experience.weight) * (0.5 + reliability);
}

export function selectExperiences(list: readonly Experience[], query: ExperienceQuery): Experience[] {
	const tokens = tokenize(query.query);
	const queryTags = query.tags ?? [];
	const scored = list
		.filter((experience) => experience.weight > 0)
		.filter(
			(experience) =>
				experience.originCwd === undefined || query.cwd === undefined || experience.originCwd === query.cwd,
		)
		.map((experience) => ({ experience, score: scoreExperience(experience, tokens, queryTags) }))
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score || a.experience.id.localeCompare(b.experience.id));
	return scored.slice(0, query.limit ?? 5).map((entry) => entry.experience);
}
