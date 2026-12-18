import type { Experience } from "../types.ts";
import type { EvalTask, ProposalItem, ProposalType } from "./types.ts";

const TYPE_LABEL: Record<ProposalType, string> = {
	heuristic: "Selected heuristics",
	warning: "Warnings and failure guards",
	example: "Facts and examples",
};

function clampConfidence(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, Math.round(value * 100) / 100));
}

export function tokenizeProposal(text: string): string[] {
	const normalized = text
		.toLowerCase()
		.replace(/[^a-z0-9一-龥]+/g, " ")
		.trim();
	if (normalized.length === 0) return [];
	const tokens: string[] = [];
	let cjk: string[] = [];
	const flush = (): void => {
		for (let index = 0; index < cjk.length; index += 1) {
			tokens.push(cjk[index] as string);
			if (index + 1 < cjk.length) tokens.push(`${cjk[index]}${cjk[index + 1]}`);
		}
		cjk = [];
	};
	for (const part of normalized.match(/[a-z0-9]+|[一-龥]/g) ?? []) {
		if (/^[一-龥]$/.test(part)) {
			cjk.push(part);
		} else {
			flush();
			tokens.push(part);
		}
	}
	flush();
	return tokens;
}

function tokensOf(experience: Experience): Set<string> {
	return new Set([
		...tokenizeProposal(experience.trigger),
		...tokenizeProposal(experience.action),
		...experience.tags.flatMap((tag) => tokenizeProposal(tag)),
	]);
}

function relevanceOf(experience: Experience, corpusTokens: Set<string>): number {
	const source = tokensOf(experience);
	if (source.size === 0) return 0;
	let shared = 0;
	for (const token of source) {
		if (corpusTokens.has(token)) shared += 1;
	}
	return shared / source.size;
}

function typeOf(experience: Experience): ProposalType {
	return experience.kind === "failure" ? "warning" : experience.kind === "fact" ? "example" : "heuristic";
}

export function selectProposalItems(
	experiences: Experience[],
	corpus: EvalTask[],
	maxExperiences: number,
): ProposalItem[] {
	const corpusTokens = new Set(corpus.flatMap((task) => tokenizeProposal(task.prompt)));
	const scored = experiences
		.map((experience) => {
			const relevance = relevanceOf(experience, corpusTokens);
			const weight = clampConfidence(experience.weight);
			return {
				experience,
				relevance,
				weight,
				score: 0.8 * relevance + 0.2 * weight,
			};
		})
		.filter((entry) => entry.relevance > 0)
		.sort((a, b) => b.score - a.score || b.weight - a.weight || a.experience.id.localeCompare(b.experience.id));
	const limit = Math.min(20, Math.max(1, Math.trunc(maxExperiences)));
	return scored.slice(0, limit).map(({ experience, weight }) => ({
		type: typeOf(experience),
		sourceId: experience.id,
		confidence: weight,
		trigger: experience.trigger.trim(),
		action: experience.action.trim(),
		bounds: experience.bounds.trim(),
	}));
}

function stripMarkers(value: string): string {
	return value
		.replaceAll("rsi:begin", "")
		.replaceAll("rsi:end", "")
		.replaceAll("<!--", "")
		.replaceAll("-->", "")
		.replace(/\s+/g, " ")
		.trim();
}

function inline(value: string): string {
	return stripMarkers(value).replaceAll("`", "'");
}

export function renderBlockBody(items: ProposalItem[]): string {
	const lines = [
		"## Learned guidance",
		"",
		"These lines are maintained by pi-rsi. Keep changes inside the rsi block.",
		"",
	];
	for (const type of ["heuristic", "warning", "example"] as const) {
		const group = items.filter((item) => item.type === type);
		if (group.length === 0) continue;
		lines.push(`### ${TYPE_LABEL[type]}`, "");
		for (const item of group) {
			const bounds = item.bounds.length > 0 ? `; bounds: \`${inline(item.bounds)}\`` : "";
			// The citation token is parsed with /experience:([A-Za-z0-9][A-Za-z0-9._-]*)/,
			// so keep the rendered id inside that alphabet: a stray `|`, backtick or
			// newline must not be able to reshape the line or inject a second field.
			const citation = item.sourceId.replace(/[^A-Za-z0-9._-]/g, "").replace(/^[^A-Za-z0-9]+/, "");
			const evidence = citation.length > 0 ? ` | evidence: experience:${citation}` : "";
			lines.push(
				`- **${inline(item.action)}** | trigger: \`${inline(item.trigger)}\`${bounds} | confidence: ${item.confidence.toFixed(2)}${evidence}`,
			);
		}
		lines.push("");
	}
	return lines.join("\n").trimEnd();
}
