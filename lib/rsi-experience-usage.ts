/**
 * Advisory lexical signals for lesson usage.
 *
 * A citation says the proposer named a lesson; the code-side citation fallback
 * says a lesson was offered to a component the candidate changed. Neither
 * proves the change actually reused the lesson's guidance. These helpers look
 * for a normalized clause of the lesson's action/trigger in a candidate body or
 * a session transcript entry. They are deliberately conservative (whole
 * punctuation-delimited clauses of at least 6 normalized characters) and stay
 * advisory: they never gate promotion, attribution or weight.
 */
import type { Experience } from "./pi-rsi/types.ts";

const MIN_FRAGMENT_CHARS = 6;

const normalize = (text: string): string => text.toLowerCase().replace(/\s+/g, "");

export function experienceUsageFragments(
	experience: Pick<Experience, "trigger" | "action">,
): string[] {
	const out = new Set<string>();
	for (const text of [experience.action, experience.trigger]) {
		for (const part of text.split(/[,.;:!?，。；：！？\n\r|]+/)) {
			const normalized = normalize(part);
			if (normalized.length >= MIN_FRAGMENT_CHARS) out.add(normalized);
		}
	}
	return [...out];
}

export function textAdoptsExperience(
	text: string,
	experience: Pick<Experience, "trigger" | "action">,
): boolean {
	if (text.length === 0) return false;
	const haystack = normalize(text);
	if (haystack.length === 0) return false;
	return experienceUsageFragments(experience).some((fragment) => haystack.includes(fragment));
}

function regexClassChar(char: string): string {
	if (char === "[" || char === "]" || char === "\\" || char === "^" || char === "-") {
		const code = char.codePointAt(0) ?? 0;
		return `\\x${code.toString(16).padStart(2, "0")}`;
	}
	return char;
}

/**
 * Regex equivalent of `textAdoptsExperience` for an eval check.
 *
 * Each normalized character is its own class separated by optional whitespace
 * and matched case-insensitively, so the pattern matches the same adoption
 * relation while `regexLiterals` sees no long literal run: a derived case does
 * not put its own lesson wording on the leakage blocklist.
 */
export function experienceUsageRegex(
	experience: Pick<Experience, "trigger" | "action">,
): string | undefined {
	const fragments = experienceUsageFragments(experience);
	if (fragments.length === 0) return undefined;
	return fragments
		.map((fragment) => `(?:${[...fragment].map((char) => `[${regexClassChar(char)}]`).join("\\s*")})`)
		.join("|");
}

/** Lessons whose action/trigger clause appears anywhere in a session transcript. */
export function detectExperienceUse(
	entries: unknown,
	experiences: readonly Pick<Experience, "id" | "trigger" | "action">[],
): string[] {
	const texts: string[] = [];
	for (const entry of Array.isArray(entries) ? entries : []) {
		try {
			const text = JSON.stringify(entry) ?? "";
			if (text.length > 0) texts.push(text);
		} catch {
			// An entry that cannot serialize must not stop the scan.
		}
	}
	if (texts.length === 0) return [];
	return experiences
		.filter((experience) => texts.some((text) => textAdoptsExperience(text, experience)))
		.map((experience) => experience.id)
		.sort();
}
