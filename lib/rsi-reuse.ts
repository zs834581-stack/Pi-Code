/**
 * Reuse telemetry — the last hop of the loop, the one that used to be one-way.
 *
 * A promoted skill is copied into the active skills root (`.pi/skills` in a
 * project, `~/.pi/agent/skills` in global scope) and then loaded by the agent
 * whenever it opens that project. Until now nothing recorded that this had
 * happened: the loop could push changes out and never learn whether they were
 * ever read, so "landed and reused" was an assumption rather than an observation.
 *
 * This module reads the session transcript (already captured by the host) and
 * records which skill the session actually touched. Detection is deliberately
 * mechanical: a `SKILL.md` path under a `skills/` root appearing in a tool call. That is a proxy — the host may inject a skill without a read — so the
 * record is labelled with its signal and never used to credit a score. Its job is
 * to answer "was this skill used at all", which is the question that decides
 * whether a promotion had any effect in real work.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { withStoreLock } from "./pi-rsi/lock.ts";

export const REUSE_FILE = "reuse.jsonl";
export const EXPERIENCE_REUSE_FILE = "experience-reuse.jsonl";

export interface ExperienceUse {
	at: string;
	sessionId?: string;
	experienceId: string;
	/** Advisory: a normalized lesson clause appeared in the session transcript. */
	signal: "transcript";
}

export interface SkillUse {
	at: string;
	sessionId?: string;
	skill: string;
	/** How the skill was observed: an explicit file read is the strongest signal. */
	signal: "read";
}

/**
 * `C:\repo\.pi\skills\<name>\SKILL.md` (project scope) or
 * `C:\Users\me\.pi\agent\skills\<name>\SKILL.md` (global scope).
 *
 * Both pi skill roots end in `skills/<name>/SKILL.md`; requiring a path
 * separator before `skills` keeps unrelated folders such as `myskills` out.
 * Separators are matched as runs because the transcript is searched as JSON: a
 * Windows path arrives backslash-doubled, so a single-separator pattern would
 * silently miss every native path. Without the global form, a skill written to
 * the user-level dir could be loaded by every conversation yet never counted
 * as reused — the loop would look unrun even while working.
 */
const SKILL_PATH = /(?:^|[\\/])skills[\\/]+([A-Za-z0-9][A-Za-z0-9._-]*)[\\/]+SKILL\.md/gi;

/**
 * Distinct project skills named anywhere in the transcript.
 *
 * Deduplicated on purpose: a session that reads the same skill five times is one
 * reuse event, not five, otherwise the count would measure verbosity.
 */
export function detectSkillUse(entries: unknown): string[] {
	const seen = new Set<string>();
	for (const entry of Array.isArray(entries) ? entries : []) {
		let text: string;
		try {
			text = JSON.stringify(entry) ?? "";
		} catch {
			continue;
		}
		SKILL_PATH.lastIndex = 0;
		for (let match = SKILL_PATH.exec(text); match !== null; match = SKILL_PATH.exec(text)) {
			const name = match[1];
			if (name !== undefined) seen.add(name);
		}
	}
	return [...seen].sort();
}

export async function appendReuse(dir: string, uses: readonly SkillUse[]): Promise<void> {
	if (uses.length === 0) return;
	await withStoreLock(dir, async () => {
		await mkdir(dir, { recursive: true });
		await appendFile(join(dir, REUSE_FILE), `${uses.map((use) => JSON.stringify(use)).join("\n")}\n`, "utf8");
	});
}

/** Lesson-level reuse telemetry; advisory only, never used by gates or weights. */
export async function appendExperienceReuse(dir: string, uses: readonly ExperienceUse[]): Promise<void> {
	if (uses.length === 0) return;
	await withStoreLock(dir, async () => {
		await mkdir(dir, { recursive: true });
		await appendFile(
			join(dir, EXPERIENCE_REUSE_FILE),
			`${uses.map((use) => JSON.stringify(use)).join("\n")}\n`,
			"utf8",
		);
	});
}

export async function readExperienceReuse(dir: string): Promise<ExperienceUse[]> {
	let text: string;
	try {
		text = await readFile(join(dir, EXPERIENCE_REUSE_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const uses: ExperienceUse[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<ExperienceUse>;
			if (typeof value.experienceId !== "string" || value.experienceId.length === 0) continue;
			uses.push({
				at: typeof value.at === "string" ? value.at : "",
				...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
				experienceId: value.experienceId,
				signal: "transcript",
			});
		} catch {
			// Torn line: keep the rest of the history readable.
		}
	}
	return uses;
}

export async function readReuse(dir: string): Promise<SkillUse[]> {
	let text: string;
	try {
		text = await readFile(join(dir, REUSE_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const uses: SkillUse[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<SkillUse>;
			if (typeof value.skill !== "string" || value.skill.length === 0) continue;
			uses.push({
				at: typeof value.at === "string" ? value.at : "",
				...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
				skill: value.skill,
				signal: "read",
			});
		} catch {
			// Torn line: keep the rest of the history readable.
		}
	}
	return uses;
}

/** Per-skill counts; `sessions` is what matters, not repeated reads. */
export function summarizeReuse(uses: readonly SkillUse[]): Record<string, { sessions: number; uses: number }> {
	const summary: Record<string, { sessions: number; uses: number }> = {};
	for (const use of uses) {
		const row = (summary[use.skill] ??= { sessions: 0, uses: 0 });
		row.uses += 1;
		if (use.sessionId !== undefined) row.sessions += 1;
	}
	return summary;
}
