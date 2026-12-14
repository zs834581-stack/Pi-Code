/**
 * Where a lesson came from.
 *
 * An experience carried `originCwd` and nothing else: the store could say which
 * project taught it, not which conversation. That made three later steps
 * guesswork — re-checking a lesson against its transcript, deciding whether a
 * verifying case overlaps the case that produced it, and turning the lesson into
 * an eval case at all (the only producer matched rare words across *all*
 * sessions, which is why 418 experiences yielded one case).
 *
 * The transcript is the source of truth, so the binding is read from it rather
 * than added to the vendored `rsi_remember` tool: every stored lesson leaves
 * `Stored exp_xxx.` in the tool result, and the settle hook that already reads
 * that transcript records the id here. Sidecar on purpose — `lib/pi-rsi` stays
 * vendored and replaceable, and this file survives a re-sync.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const EXPERIENCE_SOURCE_FILE = "contracts/experience-source.jsonl";

export interface ExperienceSource {
	at: string;
	experienceId: string;
	sessionId?: string;
	cwd?: string;
	/** How the session that produced the lesson ended, when the host said. */
	outcome?: "completed" | "aborted" | "error" | "unknown";
}

/** `Stored exp_abc123.` — the only text the remember tool returns. */
const STORED_ID = /Stored\s+(exp_[A-Za-z0-9]+)/g;
const REMEMBER_TOOL = /rsi_remember/;

/**
 * Ids stored in this transcript slice.
 *
 * Scoped to entries that mention the tool name, so an unrelated sentence that
 * happens to contain "Stored exp_…" cannot forge a binding.
 */
export function detectRememberedIds(entries: unknown): string[] {
	const seen = new Set<string>();
	for (const entry of Array.isArray(entries) ? entries : []) {
		let text: string;
		try {
			text = JSON.stringify(entry) ?? "";
		} catch {
			continue;
		}
		if (!REMEMBER_TOOL.test(text)) continue;
		STORED_ID.lastIndex = 0;
		for (let match = STORED_ID.exec(text); match !== null; match = STORED_ID.exec(text)) {
			const id = match[1];
			if (id !== undefined) seen.add(id);
		}
	}
	return [...seen].sort();
}

export async function recordExperienceSources(dir: string, records: readonly ExperienceSource[]): Promise<number> {
	if (records.length === 0) return 0;
	await mkdir(join(dir, "contracts"), { recursive: true });
	await appendFile(
		join(dir, EXPERIENCE_SOURCE_FILE),
		`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
		"utf8",
	);
	return records.length;
}

/** Last record wins: a later settle may know the outcome an earlier one did not. */
export async function readExperienceSources(dir: string): Promise<Map<string, ExperienceSource>> {
	const text = await readFile(join(dir, EXPERIENCE_SOURCE_FILE), "utf8").catch(() => "");
	const sources = new Map<string, ExperienceSource>();
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<ExperienceSource>;
			if (typeof value.experienceId !== "string" || value.experienceId.length === 0) continue;
			sources.set(value.experienceId, {
				at: typeof value.at === "string" ? value.at : "",
				experienceId: value.experienceId,
				...(typeof value.sessionId === "string" && value.sessionId.length > 0 ? { sessionId: value.sessionId } : {}),
				...(typeof value.cwd === "string" && value.cwd.length > 0 ? { cwd: value.cwd } : {}),
				...(value.outcome === "completed" || value.outcome === "aborted" || value.outcome === "error"
					? { outcome: value.outcome }
					: {}),
			});
		} catch {
			// Torn line: keep the rest of the ledger readable.
		}
	}
	return sources;
}

export async function sourceOf(dir: string, experienceId: string): Promise<ExperienceSource | undefined> {
	return (await readExperienceSources(dir)).get(experienceId);
}
