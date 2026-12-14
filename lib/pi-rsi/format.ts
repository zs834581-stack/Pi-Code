import type { Experience } from "./types.ts";

export const EXPERIENCE_SECTION = "experience";
export const MAX_SECTION_CHARS = 4000;

export function formatExperience(experience: Experience): string {
	const tags = experience.tags.length > 0 ? ` tags: ${experience.tags.join(", ")}` : "";
	return [
		`- ${experience.id} [${experience.kind}]${tags}`,
		`  When: ${experience.trigger}`,
		`  Do: ${experience.action}`,
		`  Why: ${experience.evidence}`,
		`  Valid only: ${experience.bounds}`,
	].join("\n");
}

export function formatExperienceSection(
	list: readonly Experience[],
	maxChars: number = MAX_SECTION_CHARS,
): string | undefined {
	if (list.length === 0) return undefined;
	const header =
		"Reusable experience from earlier sessions. Apply an item only when its trigger matches the current task, and check its evidence before acting. Report a wrong item with /rsi-credit <id> bad.";
	const selected: string[] = [];
	let size = header.length + 2;
	for (const experience of list) {
		const block = formatExperience(experience);
		if (size + block.length + 1 > maxChars) break;
		selected.push(block);
		size += block.length + 1;
	}
	if (selected.length === 0) return undefined;
	return `${header}\n\n${selected.join("\n")}`;
}
