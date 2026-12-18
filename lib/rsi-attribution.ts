/**
 * Experience → improvement → skill version: the attribution ledger.
 *
 * The loop can already say which round promoted what. It could not say *why* in
 * terms of stored knowledge: `ledger.jsonl` records a hypothesis written in prose,
 * `lineage.json` records a version, and neither points at the lesson the round
 * actually used. So "this experience improved the skill" was untestable — the one
 * claim recursive self-improvement depends on.
 *
 * A proposal earns attribution by citing the lesson it used (`evidence:
 * experience:<id>`), the same way a contract claim earns admission by naming its
 * witness. A citation that names an unknown id is dropped here rather than
 * recorded as if it were real. Attribution is bookkeeping, never a gate: a
 * promoted change without citations is still promoted, it just cannot claim a
 * lesson as its cause.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { withStoreLock } from "./pi-rsi/lock.ts";

export const ATTRIBUTION_FILE = "attribution.jsonl";

export interface AttributionTriple {
	at: string;
	experienceId: string;
	improvementId: string;
	/** Skill version assigned by lineage at promotion time. */
	skillVersion?: number;
	/**
	 * The case this lesson flipped in the promoting round, when the round
	 * measured it as necessary.
	 *
	 * `provenance.jsonl` answers "this case needs this lesson" and
	 * `attribution.jsonl` answers "this lesson is credited with this version";
	 * without the case id the two records could not be joined, so "which case
	 * moved because of which lesson" was unanswerable outside a live process.
	 */
	taskId?: string;
	/** Component the routing rule offered the lesson to. */
	component?: string;
	/**
	 * Project skill folder the component maps to (`demo` for
	 * `.pi/skills/demo/SKILL.md`).
	 *
	 * `reuse.jsonl` identifies a skill by folder name while a component is
	 * identified by its config id (`skill`), so joining the two on `component`
	 * silently matched nothing and the only negative feedback edge never fired.
	 * The name is resolved once, at promotion time, from the component's path.
	 */
	skill?: string;
	/** The lesson routed to one component but the round changed another. */
	misrouted?: boolean;
	/**
	 * Advisory: a normalized clause of the lesson's action/trigger appears in
	 * the changed component's candidate body. Distinguishes "offered" from
	 * "shows signs of being reused"; never changes attribution or gates.
	 */
	adoptionSignal?: boolean;
}

/** `experience:exp_abc`, tolerating backticks and punctuation around it. */
const CITATION = /experience:([A-Za-z0-9][A-Za-z0-9._-]*)/g;

/**
 * The name `reuse.jsonl` will record for a component's file.
 *
 * Detection in a session is path-based (`<cwd>/.pi/skills/demo/SKILL.md`), so the
 * folder — not the component id — is the shared key between a promotion and a
 * later reuse observation.
 */
export function skillFolderName(path: string): string | undefined {
	const file = basename(path);
	const folder = file === "SKILL.md" ? basename(dirname(path)) : basename(path, ".md");
	return folder.length > 0 ? folder : undefined;
}

export function parseExperienceCitations(text: string): string[] {
	const found = new Set<string>();
	CITATION.lastIndex = 0;
	for (let match = CITATION.exec(text); match !== null; match = CITATION.exec(text)) {
		const id = match[1];
		if (id !== undefined) found.add(id);
	}
	return [...found];
}

export async function recordAttribution(dir: string, triples: readonly AttributionTriple[]): Promise<number> {
	if (triples.length === 0) return 0;
	// Every jsonl log is append-only but a concurrent appender can interleave
	// bytes; the store lock keeps each batch on its own complete lines.
	await withStoreLock(dir, async () => {
		await mkdir(dir, { recursive: true });
		await appendFile(
			join(dir, ATTRIBUTION_FILE),
			`${triples.map((triple) => JSON.stringify(triple)).join("\n")}\n`,
			"utf8",
		);
	});
	return triples.length;
}

export async function readAttribution(dir: string): Promise<AttributionTriple[]> {
	let text: string;
	try {
		text = await readFile(join(dir, ATTRIBUTION_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const triples: AttributionTriple[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<AttributionTriple>;
			if (typeof value.experienceId !== "string" || typeof value.improvementId !== "string") continue;
			triples.push({
				at: typeof value.at === "string" ? value.at : "",
				experienceId: value.experienceId,
				improvementId: value.improvementId,
				...(typeof value.skillVersion === "number" ? { skillVersion: value.skillVersion } : {}),
				...(typeof value.taskId === "string" && value.taskId.length > 0 ? { taskId: value.taskId } : {}),
				...(typeof value.component === "string" ? { component: value.component } : {}),
				...(typeof value.skill === "string" && value.skill.length > 0 ? { skill: value.skill } : {}),
				...(value.misrouted === true ? { misrouted: true } : {}),
				...(value.adoptionSignal === true ? { adoptionSignal: true } : {}),
			});
		} catch {
			// Torn line: keep the rest.
		}
	}
	return triples;
}

/** What one lesson is credited with — the reverse query the loop could not answer. */
export function attributionFor(
	triples: readonly AttributionTriple[],
	experienceId: string,
): { improvements: string[]; versions: number[]; tasks: string[]; misrouted: number } {
	const mine = triples.filter((triple) => triple.experienceId === experienceId);
	return {
		improvements: [...new Set(mine.map((triple) => triple.improvementId))],
		versions: [...new Set(mine.map((triple) => triple.skillVersion).filter((version): version is number => version !== undefined))],
		tasks: [...new Set(mine.map((triple) => triple.taskId).filter((task): task is string => task !== undefined))],
		misrouted: mine.filter((triple) => triple.misrouted === true).length,
	};
}
