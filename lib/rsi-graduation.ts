/**
 * Experience graduation — the hop between "this lesson reached a skill" and
 * "keep teaching it".
 *
 * Until now a lesson that a promotion had already written into `.pi/skills`
 * stayed in the active pool at full strength: the recall prompt injected it
 * again at session start, and the next skill digest reproduced it. The store
 * could not tell "learned, not yet applied" from "applied, still being
 * repeated", so the loop's own success looked like redundancy.
 *
 * A graduation record is the missing state. It names the project, the skill and
 * the version a lesson landed in, and it is `revoked` when that version is
 * rolled back — at which point the lesson is an unapplied recollection again
 * and returns to the pools. The state is a sidecar: `Experience` is vendored and
 * stays untouched, exactly like the source foreign key.
 *
 * What this does *not* do is silence recall. Real-session injection is served by
 * the vendored extension, which reads the store directly; graduation instead
 * de-prioritises a lesson in the two pools this fork owns — the proposer's window
 * and the project skill digest — and makes the state visible in `rsi_status`.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { projectKey } from "./rsi-project-key.ts";

export const GRADUATION_FILE = "graduation.jsonl";

export interface GraduationRecord {
	at: string;
	experienceId: string;
	/** Project the skill belongs to; a lesson may graduate in several projects. */
	cwd: string;
	/** Skill folder (`demo`), the same key `reuse.jsonl` and attribution use. */
	skill: string;
	/** Skill version the lesson landed in. */
	version: number;
	improvementId: string;
	/** `revoked` once the carrying version was rolled back. */
	state: "live" | "revoked";
	revokedAt?: string;
	reason?: string;
}

export interface GraduationInput {
	experienceId: string;
	cwd: string;
	skill: string;
	version: number;
	improvementId: string;
}

function keyOf(record: { cwd: string; skill: string; experienceId: string }): string {
	return `${normalizeCwd(record.cwd)}\u0000${record.skill}\u0000${record.experienceId}`;
}

function normalizeCwd(cwd: string): string {
	return projectKey(cwd);
}

export function graduationPath(dir: string): string {
	return join(dir, GRADUATION_FILE);
}

/**
 * Record (or re-record) graduations. A later line for the same
 * (project, skill, lesson) wins, so landing the same lesson in a newer version
 * simply advances it instead of accumulating duplicates.
 */
export async function recordGraduations(
	dir: string,
	inputs: readonly GraduationInput[],
	now: Date = new Date(),
): Promise<number> {
	if (inputs.length === 0) return 0;
	await mkdir(dir, { recursive: true });
	const at = now.toISOString();
	const lines = inputs.map((input) =>
		JSON.stringify({
			at,
			experienceId: input.experienceId,
			cwd: normalizeCwd(input.cwd),
			skill: input.skill,
			version: input.version,
			improvementId: input.improvementId,
			state: "live",
		} satisfies GraduationRecord),
	);
	await appendFile(graduationPath(dir), `${lines.join("\n")}\n`, "utf8");
	return inputs.length;
}

/** Folded view: one record per (project, skill, lesson), the last line wins. */
export async function readGraduations(dir: string): Promise<GraduationRecord[]> {
	const text = await readFile(graduationPath(dir), "utf8").catch(() => "");
	const folded = new Map<string, GraduationRecord>();
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<GraduationRecord>;
			if (typeof value.experienceId !== "string" || typeof value.skill !== "string") continue;
			if (typeof value.cwd !== "string" || typeof value.version !== "number") continue;
			folded.set(keyOf({ cwd: value.cwd, skill: value.skill, experienceId: value.experienceId }), {
				at: typeof value.at === "string" ? value.at : "",
				experienceId: value.experienceId,
				cwd: value.cwd,
				skill: value.skill,
				version: value.version,
				improvementId: typeof value.improvementId === "string" ? value.improvementId : "",
				state: value.state === "revoked" ? "revoked" : "live",
				...(typeof value.revokedAt === "string" ? { revokedAt: value.revokedAt } : {}),
				...(typeof value.reason === "string" ? { reason: value.reason } : {}),
			});
		} catch {
			// A torn line must not hide the rest of the history.
		}
	}
	return [...folded.values()];
}

/**
 * Live graduations as `experienceId → record`, optionally narrowed to one
 * project and/or one skill. Filtering by project matters: graduating a lesson
 * into project A's skill says nothing about project B, whose recall may still
 * need it.
 */
export function liveGraduations(
	records: readonly GraduationRecord[],
	filter: { cwd?: string; cwds?: readonly string[]; skill?: string } = {},
): Map<string, GraduationRecord> {
	// `cwd` and `cwds` are one project scope: a session opened outside the
	// configured `skillCwd` still owns the graduations recorded against that
	// folder, so callers may pass every spelling of the project they resolved.
	const targets = new Set<string>();
	if (filter.cwd !== undefined) targets.add(normalizeCwd(filter.cwd));
	for (const value of filter.cwds ?? []) {
		if (value.length > 0) targets.add(normalizeCwd(value));
	}
	const live = new Map<string, GraduationRecord>();
	for (const record of records) {
		if (record.state !== "live") continue;
		if (targets.size > 0 && !targets.has(normalizeCwd(record.cwd))) continue;
		if (filter.skill !== undefined && record.skill !== filter.skill) continue;
		live.set(record.experienceId, record);
	}
	return live;
}

/**
 * Revoke every graduation a rolled-back run produced.
 *
 * Called by the rollback path, not by the caller: a restored skill no longer
 * contains the lesson, so leaving the record live would permanently hide a
 * lesson that is no longer applied anywhere.
 */
export async function revokeGraduationsForImprovement(
	dir: string,
	improvementId: string,
	reason: string,
	now: Date = new Date(),
): Promise<number> {
	const records = await readGraduations(dir);
	const affected = records.filter((record) => record.state === "live" && record.improvementId === improvementId);
	if (affected.length === 0) return 0;
	await mkdir(dir, { recursive: true });
	const at = now.toISOString();
	const lines = affected.map((record) =>
		JSON.stringify({
			...record,
			state: "revoked",
			revokedAt: at,
			reason,
		} satisfies GraduationRecord),
	);
	await appendFile(graduationPath(dir), `${lines.join("\n")}\n`, "utf8");
	return affected.length;
}

/** One-line description for status and ledger evidence. */
export function describeGraduations(records: readonly GraduationRecord[]): string {
	const live = records.filter((record) => record.state === "live");
	if (live.length === 0) return "no graduated lessons";
	const skills = new Set(live.map((record) => record.skill));
	return `${live.length} graduated lesson(s) across ${skills.size} skill(s)`;
}
