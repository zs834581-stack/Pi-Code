import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openSessionManager, resolveSessionPath } from "./session-reader";
import { loadEvalTasks, validateTask } from "./pi-rsi/improve/evalset";
import type { Check, EvalSplit, EvalTask } from "./pi-rsi/improve/types";
import { buildDigest, inferOutcome, type TranscriptEntry } from "./pi-rsi/episode";
import {
	SealedFrozenError,
	readSealedLock,
	recordSealedAppend,
	verifySealed,
	type SealedIntegrity,
} from "./rsi-sealed-lock";

/**
 * Turns sessions into eval cases. This is fork glue, not engine code: it reads
 * the desktop session store, so it lives outside `lib/pi-rsi/` — a fork-only
 * file inside the vendored tree cannot be expressed as an upstream patch and
 * would make `rsi:sync:check` fail (see docs/agents/rsi-roadmap.md, R1).
 */

/**
 * Writes solidified eval cases next to the hand-written ones. The improvement
 * pipeline already scans every `*.jsonl` under `<rsiDir>/evals`, so dropping a
 * new file here feeds the flywheel without touching existing eval sets.
 */
export const SOLIDIFIED_EVALS_FILE = "solidified.jsonl";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function evalsDir(dir: string): string {
	return join(dir, "evals");
}

/** Read eval tasks, tolerating a missing or partially-written evals directory. */
export async function listEvalTasksSafe(dir: string, maxTasks = 1000): Promise<EvalTask[]> {
	try {
		return await loadEvalTasks(evalsDir(dir), maxTasks);
	} catch {
		return [];
	}
}

/** Whether any regression eval case exists — gates the improve auto-learn rule. */
export async function hasEvalTasks(dir: string): Promise<boolean> {
	try {
		return (await listEvalTasksSafe(dir)).length > 0;
	} catch {
		return false;
	}
}

/**
 * R13 — integrity of the frozen sealed evaluator. Pure read; used by the evals
 * API (to surface protection status) and by the improve entry point (to refuse
 * running against a tampered/unfrozen sealed set).
 */
export async function readSealedIntegrity(dir: string): Promise<SealedIntegrity> {
	const tasks = await listEvalTasksSafe(dir);
	const lock = await readSealedLock(dir);
	return verifySealed(tasks, lock);
}

/**
 * R13 — guard shared by every write/delete path. If a sealed set exists it must
 * be fully frozen and match the lock; otherwise we refuse to touch evals at all,
 * so nobody can silently evolve on top of a tampered evaluator.
 */
async function assertSealedSetIntact(existing: readonly EvalTask[], dir: string): Promise<void> {
	if (!existing.some((task) => task.split === "sealed")) return;
	const lock = await readSealedLock(dir);
	if (!verifySealed(existing, lock).ok) {
		throw new SealedFrozenError(
			"sealed eval integrity check failed (modified, missing, unfrozen case, or checksum mismatch); repair or re-freeze the sealed set first",
		);
	}
}

/** Append one eval task as a JSON line, rejecting duplicate ids and malformed tasks. */
export async function appendEvalTask(
	dir: string,
	task: EvalTask,
	file: string = SOLIDIFIED_EVALS_FILE,
): Promise<string> {
	const target = join(evalsDir(dir), file);
	await mkdir(evalsDir(dir), { recursive: true });
	const existing = await listEvalTasksSafe(dir);
	// R13: never write on top of a tampered/unfrozen sealed set.
	await assertSealedSetIntact(existing, dir);
	const duplicate = existing.find((candidate) => candidate.id === task.id);
	if (duplicate !== undefined) {
		if (duplicate.split === "sealed") {
			throw new SealedFrozenError(`sealed eval case ${task.id} is frozen and read-only`);
		}
		throw new Error(`eval id already exists: ${task.id}`);
	}
	// Re-validate through the same path the improvement pipeline uses.
	validateTask(task, "append");
	await writeFile(target, `${JSON.stringify(task)}\n`, { flag: "a" });
	// R13: a newly curated sealed case is frozen on append (append-only, never a
	// rewrite of an existing frozen case — the duplicate guard above enforces that).
	if (task.split === "sealed") {
		await recordSealedAppend(dir, [...existing, task]);
	}
	return target;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => typeof block === "object" && block !== null && (block as { type?: string }).type === "text")
		.map((block) => String((block as { text?: unknown }).text ?? ""))
		.join("\n")
		.trim();
}

function firstUserPrompt(entries: readonly TranscriptEntry[]): string {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message?.role !== "user") continue;
		const text = textOfContent(entry.message.content);
		if (text.length > 0) return text;
	}
	throw new Error("session has no user message to use as the eval prompt");
}

function lastAssistantText(entries: readonly TranscriptEntry[]): string {
	let last = "";
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const text = textOfContent(entry.message.content);
		if (text.length > 0) last = text;
	}
	return last;
}

/** Build a collision-free id derived from the source session id. */
export function uniqueEvalId(sessionId: string, existing: readonly EvalTask[]): string {
	const base = `sess-${sessionId.slice(0, 8)}`;
	const used = new Set(existing.map((task) => task.id));
	let id = base;
	let suffix = 1;
	while (used.has(id)) {
		id = `${base}-${suffix}`;
		suffix += 1;
	}
	return id;
}

export interface SolidifyOptions {
	sessionId: string;
	check?: Check;
	/** When no explicit check is given, draft a model_rubric from the session's final answer. */
	autoRubric?: boolean;
	cwd?: string;
	timeoutMs?: number;
	/** Provenance split for the new case; defaults to `train` (feedback). Use `sealed` to hold a case out. */
	split?: EvalSplit;
	/** Caller-supplied id; validated and de-duplicated against existing tasks. */
	id?: string;
}

/**
 * Turn a completed session into a regression eval case. Reads the session
 * transcript server-side, derives the prompt from the first user message, and
 * refuses sessions that did not finish successfully (we never capture a failure
 * as a regression target).
 */
export async function solidifySessionIntoEval(dir: string, opts: SolidifyOptions): Promise<EvalTask> {
	const filePath = await resolveSessionPath(opts.sessionId);
	if (filePath === null) throw new Error(`session not found: ${opts.sessionId}`);
	const manager = openSessionManager(filePath);
	const entries = manager.getEntries() as unknown as TranscriptEntry[];

	const prompt = firstUserPrompt(entries);
	const outcome = inferOutcome(entries, false);
	if (outcome !== "completed") {
		throw new Error(`session outcome is "${outcome}"; only solidify completed sessions`);
	}

	let check = opts.check;
	if (check === undefined) {
		if (opts.autoRubric === true) {
			const answer = lastAssistantText(entries).slice(0, 2000);
			check = {
				type: "model_rubric",
				rubric: `The agent's response should be consistent with the outcome of this reference run:\n${answer}`,
			};
		} else {
			throw new Error("a check is required: pass check, or set autoRubric to draft one");
		}
	}

	const existing = await listEvalTasksSafe(dir);
	const id = opts.id !== undefined && ID.test(opts.id) && !opts.id.includes("..")
		? opts.id
		: uniqueEvalId(opts.sessionId, existing);

	const task: EvalTask = {
		id,
		prompt,
		check,
		split: opts.split ?? "train",
		...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
		...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
	};
	await appendEvalTask(dir, task);
	return task;
}

/** Best-effort one-line preview of a session, used for UI hints. */
export function sessionDigestPreview(entries: readonly TranscriptEntry[], maxChars = 240): string {
	return buildDigest(entries, maxChars);
}

/**
 * Remove an eval task by id. Scans every `*.jsonl` under the evals directory and
 * rewrites the one that holds the matching line, so hand-written and solidified
 * cases can both be deleted from the UI.
 */
export async function deleteEvalTask(dir: string, id: string): Promise<boolean> {
	// R13: a frozen sealed case can never be deleted, and no deletion is allowed
	// while the sealed set is not intact.
	const existing = await listEvalTasksSafe(dir);
	const target = existing.find((task) => task.id === id);
	if (target !== undefined && target.split === "sealed") {
		throw new SealedFrozenError(`sealed eval case ${id} is frozen and read-only; deletion refused`);
	}
	await assertSealedSetIntact(existing, dir);

	const dirPath = evalsDir(dir);
	let names: string[];
	try {
		names = await readdir(dirPath);
	} catch {
		return false;
	}
	for (const file of names.filter((name) => name.endsWith(".jsonl"))) {
		const path = join(dirPath, file);
		const text = await readFile(path, "utf8");
		const lines = text.split(/\r?\n/);
		const kept: string[] = [];
		let removed = false;
		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.length === 0) {
				kept.push(line);
				continue;
			}
			try {
				const parsed = JSON.parse(trimmed) as { id?: unknown };
				if (parsed.id === id) {
					removed = true;
					continue;
				}
			} catch {
				// Keep malformed lines untouched.
			}
			kept.push(line);
		}
		if (removed) {
			await writeFile(path, kept.join("\n"), "utf8");
			return true;
		}
	}
	return false;
}

export type { Check, EvalTask };
