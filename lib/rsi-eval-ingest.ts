import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import { openSessionManager, resolveSessionPath } from "./session-reader";
import { loadEvalTasks, validateTask } from "./pi-rsi/improve/evalset";
import type { Check, EvalSplit, EvalTask } from "./pi-rsi/improve/types";
import { buildDigest, inferOutcome, type TranscriptEntry } from "./pi-rsi/episode";
import {
	mergeChecks,
	sameConjunction,
	validateChecks,
	type CheckedTask,
} from "./rsi-eval-partial";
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

/**
 * Storage bound for auto-solidified cases. The producer used to append one
 * line per new session forever while the consumer scores a fixed budget, so
 * the file grew without bound and any line-count cap eventually tripped. This
 * is deliberately well above the default `improve.maxTasks` (20): scoring is
 * trimmed by `selectEvalTasks()`, while this number only bounds the store.
 */
export const DEFAULT_SOLIDIFY_MAX_TASKS = 200;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function evalsDir(dir: string): string {
	return join(dir, "evals");
}

/**
 * Read eval tasks, tolerating a missing or partially-written evals directory.
 *
 * Unbounded on purpose: the vendored loader counts physical lines against
 * `maxTasks`, so a file that grew past the old 1000-line default made this
 * return `[]` silently. That disabled the sealed-integrity guard and zeroed
 * every status statistic while the loop kept appending. The scoring budget is
 * applied later by `selectEvalTasks()` on the de-duplicated set, not here.
 */
export interface EvalStoreRead {
	tasks: CheckedTask[];
	/** Set when the directory exists but at least one file cannot be parsed. */
	error?: string;
}

/**
 * Mount the fork-only `checks` field onto the tasks the vendored loader returned.
 *
 * The loader validates and rebuilds each task from its known keys, so `checks`
 * is silently dropped there. This second pass reads the same lines and attaches
 * the validated array by id; it never re-implements load/validate/dedupe. A
 * mismatch is an error, not a silent downgrade: a `check` that is not the
 * conjunction of its `checks` would give legacy readers a different verdict
 * than the harness, which is exactly the ambiguity this field must not create.
 */
async function mountPartialChecks(folder: string, tasks: CheckedTask[]): Promise<void> {
	if (tasks.length === 0) return;
	let names: string[];
	try {
		names = (await readdir(folder)).filter((name) => name.endsWith(".jsonl")).sort();
	} catch {
		return;
	}
	const byId = new Map<string, Check[]>();
	for (const name of names) {
		const text = await readFile(join(folder, name), "utf8");
		const lines = text.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			const line = (lines[index] ?? "").trim();
			if (line.length === 0) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				// The loader already rejected the store; nothing to mount here.
				continue;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
			const raw = parsed as Record<string, unknown>;
			if (typeof raw.id !== "string" || !Array.isArray(raw.checks)) continue;
			byId.set(raw.id, validateChecks(raw.checks, `${name}:${index + 1}`));
		}
	}
	for (const task of tasks) {
		const checks = byId.get(task.id);
		if (checks === undefined) continue;
		if (!sameConjunction(checks, task.check)) {
			throw new Error(
				`eval ${task.id}: check is not the conjunction of checks (legacy readers would disagree)`,
			);
		}
		task.checks = checks;
	}
}

/**
 * Read the eval store and keep the parse error instead of hiding it. Status and
 * API paths use this so a broken file reads as "unreadable", not as "0 cases";
 * `listEvalTasksSafe` stays for callers that only need the cases.
 */
export async function readEvalStore(
	dir: string,
	maxTasks: number = Number.MAX_SAFE_INTEGER,
): Promise<EvalStoreRead> {
	const folder = evalsDir(dir);
	// A fresh install has no evals directory yet: that is an empty store, not an
	// unreadable one. `loadEvalTasks` throws ENOENT, which used to make the
	// sealed-integrity preflight refuse every improve round before
	// seedDecidableEvals could create the directory — a permanent cold-start
	// deadlock.
	if (!existsSync(folder)) return { tasks: [] };
	try {
		const tasks = (await loadEvalTasks(folder, maxTasks)) as CheckedTask[];
		await mountPartialChecks(folder, tasks);
		return { tasks };
	} catch (error) {
		return { tasks: [], error: error instanceof Error ? error.message : String(error) };
	}
}

export async function listEvalTasksSafe(dir: string, maxTasks = Number.MAX_SAFE_INTEGER): Promise<EvalTask[]> {
	return (await readEvalStore(dir, maxTasks)).tasks;
}

/** Whether any regression eval case exists — gates the improve auto-learn rule. */
/**
 * Collapse repeated prompts. Re-solidifying the same question used to append
 * -1, -2, ... and give it ten times the weight of every other case; the loader
 * now trims to one case per (split, prompt). Shared by the round selection and
 * the status report so "stored" and "scored" cannot disagree.
 */
export function dedupeEvalTasks(
	tasks: readonly EvalTask[],
	protectedIds?: ReadonlySet<string>,
): EvalTask[] {
	const seen = new Map<string, number>();
	const unique: EvalTask[] = [];
	for (const task of tasks) {
		const prompt = task.prompt.trim();
		if (prompt.length === 0) {
			unique.push(task);
			continue;
		}
		const key = `${task.split ?? "train"}\0${prompt}`;
		const index = seen.get(key);
		if (index === undefined) {
			seen.set(key, unique.length);
			unique.push(task);
			continue;
		}
		const kept = unique[index] as EvalTask;
		const keptProtected = protectedIds?.has(kept.id) === true;
		const incomingProtected = protectedIds?.has(task.id) === true;
		// An experience-bound case is the only kind that can turn a measured
		// flip into `necessary` provenance. Letting a same-prompt decidable case
		// replace it dropped the binding before scoring, so the loop's evidence
		// edge could never close. Bound cases win the collision in either order.
		if (incomingProtected && !keptProtected) {
			unique[index] = task;
			continue;
		}
		if (keptProtected) continue;
		// A decidable check is more trustworthy than a rubric for the same prompt,
		// so an upgraded case replaces the earlier one instead of being dropped.
		if (kept.check.type === "model_rubric" && task.check.type !== "model_rubric") {
			unique[index] = task;
		}
	}
	return unique;
}

/**
 * Rewrite the split of existing cases in place.
 *
 * Only used to grow the sealed holdout (see `rsi-holdout`): `train` cases may be
 * promoted, and the caller never passes an id that is already frozen — a frozen
 * sealed case is protected by its own lock, which this function deliberately does
 * not touch. Returns how many stored lines changed, so a caller can tell "the
 * selection was already applied" from "the ids were not in the store".
 */
export async function writeEvalSplit(
	dir: string,
	ids: ReadonlySet<string>,
	split: EvalSplit,
): Promise<number> {
	if (ids.size === 0) return 0;
	// A split change is a whole-file read-modify-replace like an append: without
	// the same lock a concurrent solidify can append a line this rewrite drops,
	// or this rewrite can publish a file the append is still building.
	return withEvalStoreLock(dir, () => writeEvalSplitLocked(dir, ids, split));
}

async function writeEvalSplitLocked(
	dir: string,
	ids: ReadonlySet<string>,
	split: EvalSplit,
): Promise<number> {
	const folder = evalsDir(dir);
	let names: string[];
	try {
		names = (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return 0;
	}
	let changed = 0;
	for (const name of names) {
		const path = join(folder, name);
		const text = await readFile(path, "utf8").catch(() => undefined);
		if (text === undefined) continue;
		let touched = false;
		const lines = text.split(/\r?\n/).map((line) => {
			const trimmed = line.trim();
			if (trimmed.length === 0) return line;
			try {
				const parsed = JSON.parse(trimmed) as { id?: unknown; split?: unknown };
				if (typeof parsed.id !== "string" || !ids.has(parsed.id)) return line;
				if (parsed.split === split) return line;
				touched = true;
				changed += 1;
				return JSON.stringify({ ...parsed, split });
			} catch {
				return line;
			}
		});
		if (!touched) continue;
		const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
		await writeFile(tmp, lines.join("\n"), "utf8");
		await rename(tmp, path);
	}
	return changed;
}

/**
 * Whether auto-solidification must stop adding feedback cases. The producer
 * counts de-duplicated cases, not physical lines: repeated prompts must not
 * consume the store's budget. Sealed cases are the frozen gate anchor and stay
 * writable even when the store is full.
 */
export function evalStoreAtCapacity(
	existing: readonly EvalTask[],
	task: EvalTask,
	capacity: number = DEFAULT_SOLIDIFY_MAX_TASKS,
): boolean {
	// Sealed cases are the frozen gate anchor, protected by their own lock and
	// bounded by curation, not by automatic solidification. Counting them here
	// let a large sealed set starve every new train case out of the store.
	return task.split !== "sealed" &&
		dedupeEvalTasks(existing).filter((entry) => entry.split !== "sealed").length >= capacity;
}

export async function hasEvalTasks(dir: string): Promise<boolean> {
	// Presence, not parseability. A malformed eval set must still count as
	// present so improve runs and reports the real load error; otherwise the
	// retry drain defers forever on `requireEvals` and the loop silently stalls.
	try {
		const folder = evalsDir(dir);
		for (const name of await readdir(folder)) {
			if (!name.endsWith(".jsonl")) continue;
			const text = await readFile(join(folder, name), "utf8");
			if (text.split(/\r?\n/).some((line) => line.trim().length > 0)) return true;
		}
		return false;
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
	const lock = await readSealedLock(dir);
	const store = await readEvalStore(dir);
	if (store.error !== undefined) {
		// listEvalTasksSafe() used to swallow this into `[]`. With no lock yet,
		// verifySealed would then report ok:true and let the improve preflight
		// run against an unreadable evaluator. Name the violation instead.
		return {
			...verifySealed([], lock),
			ok: false,
			violations: [{ type: "missing", id: `eval-set-unreadable: ${store.error}` }],
			unreadable: store.error,
		};
	}
	return verifySealed(store.tasks, lock);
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

/**
 * Serialise eval writes, in this process and across processes.
 *
 * Two layers, because they close different windows:
 *
 * - The promise chain keeps concurrent callers inside one process from reading
 *   the same snapshot, generating the same id and both appending (which makes
 *   `loadEvalTasks` reject the whole store as `duplicate eval id`).
 * - `.lock` under the evals directory is an exclusive `mkdir` shared with every
 *   other process. The agent process solidifies a session while the server
 *   process serves the evals panel; each append is a read-modify-*replace* of a
 *   whole `.jsonl`, so without the file lock the later replace silently drops
 *   the other process's line. The window is short (read + one rename), hence the
 *   short wait: a writer that cannot get the lock in ten seconds reports a
 *   retryable failure instead of stalling a replay.
 *
 * Readers do not take it: every rewrite is an atomic replace, so `loadEvalTasks`
 * always sees a complete file, old or new. A round that loses a case to a
 * concurrent delete between snapshot and replay is a separate, pre-existing
 * condition — this lock only stops writers from losing each other's work.
 */
let evalWriteChain: Promise<unknown> = Promise.resolve();

function serializedEvalWrite<T>(work: () => Promise<T>): Promise<T> {
	const run = evalWriteChain.then(work, work);
	evalWriteChain = run.then(() => undefined, () => undefined);
	return run;
}

function withEvalWriteLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
	return withStoreLock(evalsDir(dir), work, { waitMs: 10_000, staleMs: 30_000, pollMs: 25 });
}

/**
 * Run a read-modify-write of the eval store under both write layers.
 *
 * Every rewrite publishes a whole `*.jsonl`, so any path that reads the store,
 * decides, and writes it back is the same critical section as an append — even
 * when it is not the append path. It is exported because two other modules own
 * such a rewrite: the split promotion that grows the holdout (`rsi-holdout`) and
 * the fixture backfill that rewrites `cwd` (`rsi-eval-fixtures`). Both used to
 * write outside the lock, so a concurrent solidify or delete could publish a
 * file that dropped the other writer's change.
 */
export function withEvalStoreLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
	return serializedEvalWrite(() => withEvalWriteLock(dir, work));
}

/** Append one eval task as a JSON line, rejecting duplicate ids and malformed tasks. */
export function appendEvalTask(
	dir: string,
	task: EvalTask,
	file: string = SOLIDIFIED_EVALS_FILE,
): Promise<string> {
	return withEvalStoreLock(dir, () => appendEvalTaskLocked(dir, task, file));
}

async function appendEvalTaskLocked(
	dir: string,
	task: EvalTask,
	file: string,
): Promise<string> {
	const target = join(evalsDir(dir), file);
	await mkdir(evalsDir(dir), { recursive: true });
	// Repair a crash mid-write BEFORE reading the store: a trailing half line
	// makes the loader reject every case in the directory. A complete JSON line
	// that merely lacks its newline is kept and terminated below.
	let current = "";
	try {
		current = await readFile(target, "utf8");
	} catch (error) {
		// Only a missing file means "empty". Treating EACCES/EBUSY/EPERM as empty
		// would rewrite the whole store with just the new line, deleting every
		// previously solidified case.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const lastNewline = current.lastIndexOf("\n");
	const trailing = lastNewline === -1 ? current : current.slice(lastNewline + 1);
	if (trailing.length > 0) {
		try {
			JSON.parse(trailing);
		} catch {
			current = lastNewline === -1 ? "" : current.slice(0, lastNewline + 1);
			replaceFileAtomicSync(target, current);
		}
	}
	// Read strictly: a broken file must not look like an empty set, or the sealed
	// guard and the duplicate-id check both run against nothing and a duplicate
	// id is appended on top of an already-broken store.
	const store = await readEvalStore(dir);
	if (store.error !== undefined) throw new Error(`eval set load failed: ${store.error}`);
	const existing = store.tasks;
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
	// `validateTask` is vendored and discards `checks`; the fork contract is
	// validated here so a bad sub-check never reaches the store.
	const checks = (task as CheckedTask).checks;
	if (checks !== undefined) {
		const validated = validateChecks(checks, `append ${task.id}`);
		if (!sameConjunction(validated, task.check)) {
			throw new Error(`append ${task.id}: check is not the conjunction of checks`);
		}
	}
	const prefix = current.length === 0 || current.endsWith("\n") ? current : `${current}\n`;
	// Atomic replace: a concurrent reader sees either the old complete file or
	// the new one, never a half-written JSON line.
	replaceFileAtomicSync(target, `${prefix}${JSON.stringify(task)}\n`);
	// R13: a newly curated sealed case is frozen on append. `existing` was read
	// after the repair and inside the append chain, so the lock cannot erase a
	// sealed case written by a concurrent append.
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
	/**
	 * P2b — graded checks for this case. `check` must equal their conjunction;
	 * when `check` is omitted it is derived from them.
	 */
	checks?: Check[];
	/** When no explicit check is given, draft a model_rubric from the session's final answer. */
	autoRubric?: boolean;
	cwd?: string;
	timeoutMs?: number;
	/** Provenance split for the new case; defaults to `train` (feedback). Use `sealed` to hold a case out. */
	split?: EvalSplit;
	/** Caller-supplied id; validated and de-duplicated against existing tasks. */
	id?: string;
	/** Cap on de-duplicated stored cases for auto-solidification. */
	maxTasks?: number;
}

/**
 * Turn a completed session into a regression eval case. Reads the session
 * transcript server-side, derives the prompt from the first user message, and
 * refuses sessions that did not finish successfully (we never capture a failure
 * as a regression target).
 */
export interface SolidifyResult {
	task: EvalTask;
	/** False when the same (prompt, split) already existed and was returned. */
	created: boolean;
	/** Present when the case was not written because the store is at capacity. */
	skipped?: "capacity";
}

const ASSERT_TOKEN_LIMIT = 80;
/**
 * How many distinct anchors an auto-derived `assert` requires. Two is enough to
 * prove the run reproduced the artifact *and* its symptom; three starts to fail
 * the baseline for reasons unrelated to the skill.
 */
const ASSERT_ANCHORS = 2;

/**
 * POSIX errno names. The token pattern `E[A-Z]{3,}` also matches ordinary
 * prose words (`ERROR`, `EXIT`, `EXEC`, `EVENT`), and an assertion on one of
 * those passes for both arms, so it measures nothing. Only a real errno — or a
 * numeric E-code such as `E1234` — is treated as a reproducible signal.
 */
const ERRNO_CODES = new Set([
	"E2BIG", "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EAGAIN",
	"EALREADY", "EBADF", "EBADMSG", "EBUSY", "ECANCELED", "ECHILD", "ECONNABORTED",
	"ECONNREFUSED", "ECONNRESET", "EDEADLK", "EDESTADDRREQ", "EDOM", "EDQUOT",
	"EEXIST", "EFAULT", "EFBIG", "EHOSTDOWN", "EHOSTUNREACH", "EIDRM", "EILSEQ",
	"EINPROGRESS", "EINTR", "EINVAL", "EIO", "EISCONN", "EISDIR", "ELOOP", "EMFILE",
	"EMLINK", "EMSGSIZE", "EMULTIHOP", "ENAMETOOLONG", "ENETDOWN", "ENETRESET",
	"ENETUNREACH", "ENFILE", "ENOBUFS", "ENODATA", "ENODEV", "ENOENT", "ENOEXEC",
	"ENOLCK", "ENOLINK", "ENOMEM", "ENOMSG", "ENOPROTOOPT", "ENOSPC", "ENOSR",
	"ENOSTR", "ENOSYS", "ENOTBLK", "ENOTCONN", "ENOTDIR", "ENOTEMPTY",
	"ENOTRECOVERABLE", "ENOTSOCK", "ENOTSUP", "ENOTTY", "ENXIO", "EOPNOTSUPP",
	"EOVERFLOW", "EOWNERDEAD", "EPERM", "EPFNOSUPPORT", "EPIPE", "EPROTO",
	"EPROTONOSUPPORT", "EPROTOTYPE", "ERANGE", "EROFS", "ESHUTDOWN",
	"ESOCKTNOSUPPORT", "ESPIPE", "ESRCH", "ESTALE", "ETIME", "ETIMEDOUT", "ETXTBSY",
	"EUSERS", "EXDEV",
]);

/** `EACCES` and `E404` are codes; `ERROR` and `EXIT` are just words. */
function isErrorCode(token: string): boolean {
	return !/^E[A-Z]+$/.test(token) || ERRNO_CODES.has(token);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Distinct anchors the answer had to mention: filenames, URLs, errno codes.
 * Shared by the binary and the partial extractors so the two can never disagree
 * about which tokens are evidence.
 */
function anchorTokens(text: string): string[] {
	const tokens = text.match(
		/\b(?:[\w.-]+\.(?:js|ts|tsx|jsx|mjs|cjs|json|md|py|sh|yml|yaml|toml|ini|cfg|exe|dll|zip|tar|gz|log)|https?:\/\/[^\s)>\]]+|E[A-Z]{3,})\b/g,
	) ?? [];
	return [...new Set(tokens)]
		.filter((value) => value.length >= 3 && value.length <= ASSERT_TOKEN_LIMIT && isErrorCode(value));
}

/**
 * Derive a deterministic check from a completed session's final answer.
 *
 * `autoRubric` used to store the whole answer as a model-graded rubric. A replay
 * agent in a clean cwd can essentially never reproduce that answer, so both arms
 * score zero and the gate sees only judge noise. Prefer an assertion the answer
 * itself proves — JSON shape, ANSWER/WHY lines, a filename/URL/error code, or a
 * command — and fall back to the rubric only when none is available.
 */
export function extractDecidableCheck(answer: string): Check | undefined {
	const text = answer.trim();
	if (text.length === 0) return undefined;

	// 1. A JSON object: match its key shape, not its wording.
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			const parsed: unknown = JSON.parse(text.slice(start, end + 1));
			if (isPlainObject(parsed)) {
				const keys = Object.keys(parsed)
					.filter((key) => /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(key))
					.slice(0, 6);
				if (keys.length > 0) {
					const body = keys.map((key) => `"${key}"\\s*:`).join("[\\s\\S]*?");
					return { type: "regex", pattern: `\\{[\\s\\S]*${body}[\\s\\S]*\\}`, flags: "s" };
				}
			}
		} catch {
			// Not JSON; keep looking.
		}
	}

	// 2. An explicit two-line ANSWER:/WHY: format.
	if (/^\s*ANSWER:[^\n]*\nWHY:[^\n]*/m.test(text)) {
		return { type: "regex", pattern: "^\\s*ANSWER:[^\\n]*\\nWHY:[^\\n]*", flags: "m" };
	}

	// 3. A filename, URL or error code the answer had to mention.
	//
	// One token is a weak assertion: a candidate that merely repeats the word
	// passes, so the case cannot separate a better skill from the same skill.
	// Requiring two distinct anchors makes a pass mean "the run reproduced both
	// the artifact and the symptom", which a prompt-only tweak cannot fake.
	const anchors = anchorTokens(text).slice(0, ASSERT_ANCHORS);
	if (anchors.length > 0) return { type: "assert", contains: anchors };

	// 4. The first line of a fenced command block.
	const command = /```(?:bash|sh|shell|powershell|cmd)?\s*\n\s*([^\n]{3,120})\n/.exec(text)?.[1]?.trim();
	if (command !== undefined && command.length > 0) return { type: "assert", contains: [command] };

	return undefined;
}

/**
 * P2b — the same decision as a graded rule, when the answer proves two anchors.
 *
 * Two independent anchors become two assertions, so a candidate that reproduces
 * the artefact but not the symptom scores 0.5 instead of 0. The conjunction is
 * exactly `extractDecidableCheck()`'s assert, which keeps the legacy `check`
 * identical for old readers. Anything that cannot be split (a JSON-shape regex,
 * ANSWER/WHY, a single command) stays binary.
 */
export function extractDecidableChecks(answer: string): Check[] | undefined {
	const text = answer.trim();
	if (text.length === 0) return undefined;
	const anchors = anchorTokens(text).slice(0, ASSERT_ANCHORS);
	if (anchors.length < 2) return undefined;
	return anchors.map((anchor) => ({ type: "assert", contains: [anchor] }));
}

/**
 * The existing case a solidify for this prompt/split would collide with.
 * A decidable row anywhere among the matches wins over a rubric row: picking
 * only the first match let a rubric ahead of an existing decidable row trigger
 * another append on every solidify.
 */
export function findDuplicateEvalTask(
	existing: readonly EvalTask[],
	prompt: string,
	split: string,
): EvalTask | undefined {
	const target = prompt.trim();
	if (target.length === 0) return undefined;
	const matches = existing.filter((task) => task.prompt.trim() === target && (task.split ?? "train") === split);
	return matches.find((task) => task.check.type !== "model_rubric") ?? matches[0];
}

export async function solidifySessionIntoEvalDetailed(dir: string, opts: SolidifyOptions): Promise<SolidifyResult> {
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
	let checks = opts.checks;
	if (checks !== undefined) {
		checks = validateChecks(checks, `solidify ${opts.sessionId}`);
		if (check === undefined) {
			check = mergeChecks(checks);
			if (check === undefined) throw new Error("checks do not have a conjunction to use as the single check");
		} else if (!sameConjunction(checks, check)) {
			throw new Error("check is not the conjunction of checks");
		}
	}
	if (check === undefined) {
		if (opts.autoRubric === true) {
			const answer = lastAssistantText(entries).slice(0, 2000);
			checks = extractDecidableChecks(answer);
			check = (checks === undefined ? undefined : mergeChecks(checks))
				?? extractDecidableCheck(answer)
				?? {
					type: "model_rubric",
					rubric: `The agent's response should be consistent with the outcome of this reference run:\n${answer}`,
				};
		} else {
			throw new Error("a check is required: pass check, or set autoRubric to draft one");
		}
	}

	const store = await readEvalStore(dir);
	if (store.error !== undefined) throw new Error(`eval set load failed: ${store.error}`);
	const existing = store.tasks;
	const split = opts.split ?? "train";
	// Re-solidifying the same prompt used to append -1, -2, ... on every session
	// and inflate the eval set until maxTasks tripped. One prompt is one case per
	// split; a held-out twin is still allowed, and an empty prompt is never
	// treated as a match.
	const duplicate = findDuplicateEvalTask(existing, prompt, split);
	if (duplicate !== undefined) {
		// A decidable check is strictly better for the same prompt: keep the old
		// line for provenance, but write the decidable version so the round can
		// actually score it. dedupeEvalTasks prefers it over the rubric.
		const upgrade = duplicate.check.type === "model_rubric" && check.type !== "model_rubric";
		if (!upgrade) return { task: duplicate, created: false };
	}

	const id = opts.id !== undefined && ID.test(opts.id) && !opts.id.includes("..")
		? opts.id
		: uniqueEvalId(opts.sessionId, existing);

	const task: CheckedTask = {
		id,
		prompt,
		check,
		...(checks === undefined ? {} : { checks }),
		split,
		...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
		...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
	};
	// Stop the producer when the de-duplicated store reaches its bound.
	if (evalStoreAtCapacity(existing, task, opts.maxTasks ?? DEFAULT_SOLIDIFY_MAX_TASKS)) {
		return { task, created: false, skipped: "capacity" };
	}
	await appendEvalTask(dir, task);
	return { task, created: true };
}

/** Callers that only need the case (and its id) keep the original signature. */
export async function solidifySessionIntoEval(dir: string, opts: SolidifyOptions): Promise<EvalTask> {
	return (await solidifySessionIntoEvalDetailed(dir, opts)).task;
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
	// A deletion is the same read-modify-*replace* as an append: without both
	// layers a concurrent solidify can append a line that this rewrite drops, or
	// the delete's rewrite publishes a file the append was still building.
	return serializedEvalWrite(() => withEvalWriteLock(dir, () => deleteEvalTaskLocked(dir, id)));
}

async function deleteEvalTaskLocked(dir: string, id: string): Promise<boolean> {
	// R13: a frozen sealed case can never be deleted, and no deletion is allowed
	// while the sealed set is not intact.
	const store = await readEvalStore(dir);
	if (store.error !== undefined) throw new Error(`eval set load failed: ${store.error}`);
	const existing = store.tasks;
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
			// Atomic replace, like the append path: a reader mid-scan must not see a
			// truncated store, and a crash must not leave one behind.
			replaceFileAtomicSync(path, kept.join("\n"));
			return true;
		}
	}
	return false;
}

export type { Check, EvalTask };
