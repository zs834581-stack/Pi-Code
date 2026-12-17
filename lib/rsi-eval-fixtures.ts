/**
 * Reproducible workspaces for solidified eval cases.
 *
 * A case that asserts on `catalog.ts` or `git.exe` was recorded against the
 * session's real project. Replaying it in an empty temp dir scores zero for
 * both arms no matter what the candidate says, so the case cannot contribute
 * signal — it only dilutes the pass rate. Instead of dropping such a case (which
 * loses the capability it was meant to protect), this module snapshots the files
 * the assertion points at into `<rsiDir>/fixtures/<taskId>/` and replays from a
 * throwaway copy of that snapshot.
 *
 * Design rules:
 *   - read-only towards the source project: files are copied out, never written;
 *   - bounded: depth, file count and byte budget keep a snapshot finite;
 *   - honest: a token that cannot be located is reported as `missing`, never
 *     fabricated, so a round can still say why a case stayed flat.
 */
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { withEvalStoreLock } from "./rsi-eval-ingest.ts";
import { readSealedLock, sealedTaskHash } from "./rsi-sealed-lock.ts";
import { checksOf } from "./rsi-eval-partial.ts";

export const FIXTURES_DIR = "fixtures";

/** Directories that never belong to a case's workspace snapshot. */
const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".next",
	".next-desktop",
	".turbo",
	"dist",
	"build",
	"coverage",
	".cache",
	"test-results",
	"playwright-report",
]);

const MAX_DEPTH = 5;
const MAX_SCAN_ENTRIES = 4_000;
const MAX_FIXTURE_FILES = 40;
const MAX_FIXTURE_BYTES = 8 * 1024 * 1024;
/** Replaying from a recorded project copies at most this much of it. */
const MAX_WORKSPACE_FILES = 400;
const MAX_WORKSPACE_BYTES = 24 * 1024 * 1024;

export interface FixtureResult {
	taskId: string;
	sourceCwd: string;
	/** Paths copied into the snapshot, relative to the source workspace. */
	copied: string[];
	/** Tokens the assertion referenced that could not be found. */
	missing: string[];
	fixtureCwd: string;
	skippedReason?: string;
}

export interface FixtureBackfillReport {
	dir: string;
	dryRun: boolean;
	tasks: FixtureResult[];
	/** Cases whose assertion referenced nothing file-shaped (explanatory only). */
	notFileShaped: string[];
	written: number;
	file?: string;
	backup?: string;
	/**
	 * Frozen (`sealed`) cases left exactly as they were. Their content hash is
	 * the holdout lock's integrity anchor — and `sealedTaskHash` covers `cwd` —
	 * so rewriting one scores as tampering and refuses every later round.
	 */
	frozen?: string[];
}

/** A token is file-shaped when it looks like a path or carries a file suffix. */
export function looksLikePath(token: string): boolean {
	const value = token.trim();
	if (value.length < 3 || value.length > 200) return false;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false; // URL
	if (/\s/.test(value)) return false;
	if (value.includes("/") || value.includes("\\")) return true;
	return /\.[a-z0-9]{1,8}$/i.test(value);
}

/**
 * Pull file-shaped tokens out of an assertion. Only `assert` and `regex` checks
 * can reference workspace artefacts; a rubric never does.
 */
export function fixtureTargets(task: EvalTask): string[] {
	const tokens: string[] = [];
	const push = (value: string): void => {
		// Split on whitespace and wrapping punctuation only. Splitting on `:`
		// turned `https://host/a.ts` into `//host/a.ts`, which looks like a path.
		for (const piece of value.split(/[\s,;()"'`]+/)) {
			const token = piece.replace(/^[.\\/]+/, "").replace(/[.\\/]+$/, "");
			if (token.length === 0) continue;
			if (looksLikePath(token) && !tokens.includes(token)) tokens.push(token);
		}
	};
	if (task.check.type === "assert") {
		for (const value of task.check.contains ?? []) push(value);
		for (const value of task.check.notContains ?? []) push(value);
	} else if (task.check.type === "regex") {
		// Strip regex metacharacters so `^ANSWER:(.+)$` does not look like a path.
		push(task.check.pattern.replace(/[\\^$*+?()[\]{}|]/g, " "));
	}
	// A partial case's second anchor can reference a different file; without it
	// the replay workspace would miss the artefact that assertion needs.
	for (const check of checksOf(task)) {
		if (check === task.check) continue;
		if (check.type === "assert") {
			for (const value of check.contains ?? []) push(value);
			for (const value of check.notContains ?? []) push(value);
		} else if (check.type === "regex") {
			push(check.pattern.replace(/[\\^$*+?()[\]{}|]/g, " "));
		}
	}
	return tokens.slice(0, 20);
}

function inside(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function safeTaskId(id: string): string | undefined {
	if (id.length === 0 || id.length > 96) return undefined;
	if (id.includes("..") || id.includes("/") || id.includes("\\")) return undefined;
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return undefined;
	return id;
}

export function fixtureDirFor(dir: string, taskId: string): string | undefined {
	const safe = safeTaskId(taskId);
	return safe === undefined ? undefined : join(dir, FIXTURES_DIR, safe);
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

async function isDir(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

/** Breadth-first search for a file by name, bounded in depth and visit count. */
async function findByBasename(root: string, name: string): Promise<string | undefined> {
	const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
	let visited = 0;
	let best: string | undefined;
	while (queue.length > 0) {
		const current = queue.shift() as { path: string; depth: number };
		let entries;
		try {
			entries = await readdir(current.path, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			visited += 1;
			if (visited > MAX_SCAN_ENTRIES) return best;
			const path = join(current.path, entry.name);
			if (entry.isFile() && entry.name === name) {
				// Prefer the shallowest match; ties keep the first seen.
				if (best === undefined || path.length < best.length) best = path;
			} else if (entry.isDirectory() && current.depth < MAX_DEPTH && !SKIP_DIRS.has(entry.name)) {
				queue.push({ path, depth: current.depth + 1 });
			}
		}
	}
	return best;
}

async function locate(sourceCwd: string, token: string): Promise<{ abs: string; rel: string } | undefined> {
	// Store the relative path with forward slashes: it is written into JSONL and
	// read on machines other than the one that produced it.
	const posix = (value: string): string => value.split(sep).join("/");
	const direct = resolve(sourceCwd, token);
	if (inside(sourceCwd, direct) && (await isFile(direct))) {
		return { abs: direct, rel: posix(relative(sourceCwd, direct)) };
	}
	const found = await findByBasename(sourceCwd, basename(token));
	if (found === undefined || !inside(sourceCwd, found)) return undefined;
	return { abs: found, rel: posix(relative(sourceCwd, found)) };
}

/**
 * Snapshot the files a case asserts on. Idempotent: an existing snapshot is
 * refreshed, never duplicated. Returns `skippedReason` instead of throwing when
 * the source workspace is gone, so a backfill can report every case at once.
 */
export async function buildEvalFixture(options: {
	dir: string;
	task: EvalTask;
	sourceCwd?: string;
	/** Locate and report only; never create the snapshot. */
	dryRun?: boolean;
}): Promise<FixtureResult> {
	const sourceCwd = options.sourceCwd ?? options.task.cwd ?? "";
	const fixtureCwd = fixtureDirFor(options.dir, options.task.id);
	const result: FixtureResult = {
		taskId: options.task.id,
		sourceCwd,
		copied: [],
		missing: [],
		fixtureCwd: fixtureCwd ?? "",
	};
	if (fixtureCwd === undefined) {
		result.skippedReason = "task id is not fixture-safe";
		return result;
	}
	if (sourceCwd.length === 0 || !(await isDir(sourceCwd))) {
		result.skippedReason = `source workspace is missing: ${sourceCwd || "(none)"}`;
		result.missing = fixtureTargets(options.task);
		return result;
	}
	const targets = fixtureTargets(options.task);
	if (targets.length === 0) {
		result.skippedReason = "assertion references no file";
		return result;
	}
	let bytes = 0;
	for (const token of targets) {
		const found = await locate(sourceCwd, token);
		if (found === undefined) {
			result.missing.push(token);
			continue;
		}
		if (result.copied.length >= MAX_FIXTURE_FILES) {
			result.skippedReason = `file budget reached (${MAX_FIXTURE_FILES})`;
			break;
		}
		let size = 0;
		try {
			size = (await stat(found.abs)).size;
		} catch {
			result.missing.push(token);
			continue;
		}
		if (bytes + size > MAX_FIXTURE_BYTES) {
			result.skippedReason = `byte budget reached (${MAX_FIXTURE_BYTES})`;
			break;
		}
		const dest = resolve(fixtureCwd, found.rel);
		if (!inside(fixtureCwd, dest) && dest !== fixtureCwd) {
			result.missing.push(token);
			continue;
		}
		if (options.dryRun !== true) {
			await mkdir(dirname(dest), { recursive: true });
			await copyFile(found.abs, dest);
		}
		bytes += size;
		if (!result.copied.includes(found.rel)) result.copied.push(found.rel);
	}
	return result;
}

async function copyTree(from: string, to: string): Promise<number> {
	let files = 0;
	let bytes = 0;
	const walk = async (source: string, target: string, depth: number): Promise<void> => {
		if (files >= MAX_WORKSPACE_FILES || bytes >= MAX_WORKSPACE_BYTES) return;
		let entries;
		try {
			entries = await readdir(source, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files >= MAX_WORKSPACE_FILES || bytes >= MAX_WORKSPACE_BYTES) return;
			const sourcePath = join(source, entry.name);
			const targetPath = join(target, entry.name);
			if (entry.isDirectory()) {
				if (depth >= 4 || SKIP_DIRS.has(entry.name)) continue;
				await mkdir(targetPath, { recursive: true });
				await walk(sourcePath, targetPath, depth + 1);
			} else if (entry.isFile()) {
				let size = 0;
				try {
					size = (await stat(sourcePath)).size;
				} catch {
					continue;
				}
				if (bytes + size > MAX_WORKSPACE_BYTES) continue;
				await mkdir(dirname(targetPath), { recursive: true });
				await copyFile(sourcePath, targetPath);
				files += 1;
				bytes += size;
			}
		}
	};
	await walk(from, to, 0);
	return files;
}

export interface ReplayWorkspace {
	cwd: string;
	source: "fixture" | "cwd" | "empty";
	files: number;
	cleanup: () => Promise<void>;
}

/**
 * Materialise a throwaway copy of the case's workspace. The snapshot wins over
 * the recorded project: the snapshot is what the assertion was written against
 * and cannot be mutated by a replay.
 */
/** `AGENTS.md` is the context file pi loads into every session from the cwd. */
export const REPLAY_RULES_FILE = "AGENTS.md";
const HARNESS_MARKER_RE = /^<!-- rsi-harness:(?:begin id="[^"]*"|end) -->\r?\n?/gm;
const HARNESS_BLOCK_RE = /<!-- rsi-harness:begin id="[^"]*" -->[\s\S]*?<!-- rsi-harness:end -->\s*/g;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

/**
 * Turn one arm's harness bundle into the text the agent actually reads.
 *
 * The bundle is also handed to the runner as a skill, but a skill is
 * progressive-disclosure: its body is not in context until the agent chooses
 * to open the file, and the frontmatter is identical for both arms. Measured
 * on this machine, a rule written in the body changed nothing while the same
 * sentence in a context file was obeyed immediately — so two arms that differ
 * only in bundle text were identical to the model, which is why every round
 * reported "no measurable gain". The body goes into `AGENTS.md` so the arm
 * difference exists where the agent reads.
 */
export function replayRulesText(bundle: string): string {
	return bundle.replace(FRONTMATTER_RE, "").replace(HARNESS_MARKER_RE, "").trim();
}

/**
 * Write the arm's rules into the scratch workspace's context file.
 *
 * An `AGENTS.md` copied from the project is kept, but any block a previous
 * round left in it is dropped first: two copies of the same managed block made
 * the rules accumulate round over round and drift away from what is measured.
 */
async function writeReplayRules(cwd: string, rules: string): Promise<void> {
	const path = join(cwd, REPLAY_RULES_FILE);
	const existing = await readFile(path, "utf8").catch(() => "");
	const kept = existing.replace(HARNESS_BLOCK_RE, "").replace(HARNESS_MARKER_RE, "").trim();
	const text = [kept, rules].filter((part) => part.length > 0).join("\n\n");
	await writeFile(path, `${text}\n`, "utf8");
}

export async function prepareReplayWorkspace(options: {
	dir: string;
	task: EvalTask;
	tmpRoot?: string;
	/** One arm's composed bundle; written to AGENTS.md so the arm is readable. */
	rules?: string;
}): Promise<ReplayWorkspace> {
	const scratch = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "rsi-eval-"));
	// Contract: cleanup never throws. The scratch copy is disposable, and on
	// Windows a replay process can hold a handle past the case's end, so `rm`
	// raises EBUSY. Letting that escape turns one unreclaimable temp directory
	// into a failed round — the leftovers are the OS temp cleaner's problem.
	const cleanup = async (): Promise<void> => {
		await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
	};
	const rules = options.rules === undefined ? undefined : replayRulesText(options.rules);
	if (rules !== undefined && rules.length > 0) await writeReplayRules(scratch, rules);
	const fixtureCwd = fixtureDirFor(options.dir, options.task.id);
	if (fixtureCwd !== undefined && (await isDir(fixtureCwd))) {
		const files = await copyTree(fixtureCwd, scratch);
		if (rules !== undefined && rules.length > 0) await writeReplayRules(scratch, rules);
		return { cwd: scratch, source: "fixture", files, cleanup };
	}
	if (options.task.cwd !== undefined && (await isDir(options.task.cwd))) {
		const files = await copyTree(options.task.cwd, scratch);
		if (rules !== undefined && rules.length > 0) await writeReplayRules(scratch, rules);
		return { cwd: scratch, source: "cwd", files, cleanup };
	}
	return { cwd: scratch, source: "empty", files: 0, cleanup };
}

export interface BackfillOptions {
	/** Only report, never touch the store. */
	dryRun?: boolean;
	/** Refuse to snapshot a workspace larger than this (guard against a wrong cwd). */
	maxSourceFiles?: number;
}

/**
 * Attach snapshots to every solidified case that still points at a real project
 * and rewrite its `cwd` to the snapshot. The store is rewritten line by line so
 * ordering, comments and hand-written cases survive; a timestamped backup is
 * written first.
 *
 * Three rules protect the evaluator:
 *
 *   - a frozen `sealed` case is never rewritten. `sealedTaskHash` covers `cwd`,
 *     so moving a sealed case to its snapshot reads as `modified` to the
 *     holdout lock: the improve preflight, the round itself and `freezeSealed`
 *     all refuse afterwards, and nothing in the product could undo it. The
 *     snapshot is a replay convenience, never worth an exam;
 *   - the snapshot copies happen *outside* the eval store lock. Copying up to
 *     twenty thousand source files takes far longer than the lock's short stall
 *     window, so doing it under the lock made a concurrent append time out or
 *     steal the lock and overwrite each other; the lock only covers the short
 *     read-modify-replace of the rewritten line(s);
 *   - the rewrite happens under the eval store lock against a fresh read, and
 *     only touches lines whose exact content was planned (same id, cwd and
 *     bytes): a line appended or edited in the meantime is left alone.
 */
export async function backfillEvalFixtures(
	dir: string,
	options: BackfillOptions = {},
): Promise<FixtureBackfillReport> {
	const evalsDir = join(dir, "evals");
	const dryRun = options.dryRun === true;
	const empty: FixtureBackfillReport = { dir, dryRun, tasks: [], notFileShaped: [], written: 0 };
	// Nothing to do (and no directory to create) before a store exists.
	if (!existsSync(evalsDir)) return empty;
	const scan = await scanBackfill(dir, dryRun);
	const report = scan.report;
	for (const pending of scan.pending) {
		const { entry, task, rawCwd } = pending;
		if (options.maxSourceFiles !== undefined) {
			const count = await countFiles(rawCwd);
			if (count > options.maxSourceFiles) {
				entry.result = {
					taskId: task.id,
					sourceCwd: rawCwd,
					copied: [],
					missing: fixtureTargets(task),
					fixtureCwd: fixtureDirFor(dir, task.id) ?? "",
					skippedReason: `source workspace has ${count} files (limit ${options.maxSourceFiles})`,
				};
				continue;
			}
		}
		const result = await buildEvalFixture({
			dir,
			task: { ...task, cwd: rawCwd },
			sourceCwd: rawCwd,
			dryRun,
		});
		entry.result = result;
		if (result.copied.length === 0) continue;
		report.written += 1;
		pending.fixtureCwd = result.fixtureCwd;
	}
	report.tasks = scan.entries.map((entry) => entry.result as FixtureResult);
	if (scan.frozen.length > 0) report.frozen = scan.frozen;
	if (dryRun || report.written === 0) return report;
	return withEvalStoreLock(dir, () => applyBackfill(scan.pending, report));
}

interface BackfillEntry {
	result?: FixtureResult;
}

interface BackfillPending {
	entry: BackfillEntry;
	file: string;
	rawCwd: string;
	rawLine: string;
	task: EvalTask;
	/** Set only when a snapshot was actually copied and must be written back. */
	fixtureCwd?: string;
}

interface BackfillScan {
	report: FixtureBackfillReport;
	entries: BackfillEntry[];
	pending: BackfillPending[];
	frozen: string[];
}

async function scanBackfill(dir: string, dryRun: boolean): Promise<BackfillScan> {
	const evalsDir = join(dir, "evals");
	const report: FixtureBackfillReport = { dir, dryRun, tasks: [], notFileShaped: [], written: 0 };
	const entries: BackfillEntry[] = [];
	const pending: BackfillPending[] = [];
	const frozen: string[] = [];
	let names: string[] = [];
	try {
		names = (await readdir(evalsDir)).filter((name) => name.endsWith(".jsonl")).sort();
	} catch {
		return { report, entries, pending, frozen };
	}
	for (const name of names) {
		const path = join(evalsDir, name);
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			let raw: Record<string, unknown>;
			try {
				raw = JSON.parse(trimmed) as Record<string, unknown>;
			} catch {
				continue;
			}
			const task = raw as unknown as EvalTask;
			if (typeof task.id !== "string" || typeof task.prompt !== "string") continue;
			// The frozen holdout is read-only by contract, not by convention: a
			// `cwd` edit changes `sealedTaskHash` and permanently disables the gate.
			if (task.split === "sealed") {
				frozen.push(task.id);
				continue;
			}
			const targets = fixtureTargets(task);
			if (targets.length === 0) {
				report.notFileShaped.push(task.id);
				continue;
			}
			if (typeof raw.cwd !== "string" || raw.cwd.length === 0) {
				entries.push({
					result: {
						taskId: task.id,
						sourceCwd: "",
						copied: [],
						missing: targets,
						fixtureCwd: fixtureDirFor(dir, task.id) ?? "",
						skippedReason: "case records no cwd",
					},
				});
				continue;
			}
			const existing = fixtureDirFor(dir, task.id);
			if (existing !== undefined && resolve(raw.cwd) === resolve(existing)) {
				// Already snapshotted: rebuilding from the snapshot would copy a
				// directory onto itself on the next run.
				continue;
			}
			const entry: BackfillEntry = {};
			entries.push(entry);
			pending.push({ entry, file: path, rawCwd: raw.cwd, rawLine: trimmed, task });
		}
	}
	return { report, entries, pending, frozen };
}

async function applyBackfill(
	pending: readonly BackfillPending[],
	report: FixtureBackfillReport,
): Promise<FixtureBackfillReport> {
	const byFile = new Map<string, Map<string, { rawLine: string; fixtureCwd: string }>>();
	for (const item of pending) {
		if (item.fixtureCwd === undefined) continue;
		const map = byFile.get(item.file) ?? new Map<string, { rawLine: string; fixtureCwd: string }>();
		map.set(`${item.task.id}\u0000${item.rawCwd}`, { rawLine: item.rawLine, fixtureCwd: item.fixtureCwd });
		byFile.set(item.file, map);
	}
	for (const [path, replacements] of byFile) {
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch {
			continue;
		}
		let changed = false;
		const next = text.split(/\r?\n/).map((line) => {
			const trimmed = line.trim();
			if (trimmed.length === 0) return line;
			let raw: Record<string, unknown>;
			try {
				raw = JSON.parse(trimmed) as Record<string, unknown>;
			} catch {
				return line;
			}
			const pattern =
				typeof raw.id === "string" && typeof raw.cwd === "string"
					? replacements.get(`${raw.id}\u0000${raw.cwd}`)
					: undefined;
			if (pattern === undefined) return line;
			// Only the exact line that was planned is rewritten: a concurrent
			// append, delete or hand edit must survive this rewrite untouched.
			if (raw.split === "sealed" || trimmed !== pattern.rawLine) return line;
			changed = true;
			return JSON.stringify({ ...raw, cwd: pattern.fixtureCwd });
		});
		if (!changed) continue;
		const backup = `${path}.bak-${Date.now()}`;
		// Keep the original in place until the rewrite is on disk, so a failed
		// write cannot leave the store missing.
		await copyFile(path, backup);
		// Atomic replace: a concurrent reader sees the old complete file or the
		// new one, never a half-written line. A bare `writeFile` here could also
		// publish a truncated store if the process died mid-write.
		replaceFileAtomicSync(path, next.join("\n"));
		report.backup ??= backup;
		report.file ??= path;
	}
	return report;
}

async function countFiles(root: string): Promise<number> {
	let files = 0;
	const walk = async (path: string, depth: number): Promise<void> => {
		if (files > MAX_SCAN_ENTRIES) return;
		let entries;
		try {
			entries = await readdir(path, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isFile()) files += 1;
			else if (entry.isDirectory() && depth < 2 && !SKIP_DIRS.has(entry.name)) {
				await walk(join(path, entry.name), depth + 1);
			}
			if (files > MAX_SCAN_ENTRIES) return;
		}
	};
	await walk(root, 0);
	return files;
}

/** True when a task would replay from a snapshot rather than an empty dir. */
export async function hasFixture(dir: string, taskId: string): Promise<boolean> {
	const path = fixtureDirFor(dir, taskId);
	return path !== undefined && (await isDir(path));
}

/**
 * Undo the damage an older backfill did to the frozen holdout.
 *
 * Before the sealed skip above existed, `backfillEvalFixtures` moved *every*
 * case to its snapshot, including sealed ones. `sealedTaskHash` covers `cwd`, so
 * each such case stopped matching the holdout lock — and because the vendored
 * loader refuses a task whose `cwd` is gone, the whole eval store became
 * unreadable rather than merely "modified". The improve preflight refuses, and
 * nothing in the product could put it back.
 *
 * The repair reverts the `cwd`, it does not re-freeze the lock: re-freezing is
 * the operation an attacker wants, and it would only ratify whatever is on disk.
 * A case is repaired only when its content, with the pre-rewrite `cwd` — still
 * recoverable from the timestamped `.bak-*` file the backfill wrote — hashes
 * exactly to the frozen entry. That proves the snapshot move was the only
 * change, so restoring that `cwd` returns the case to the bytes the lock already
 * vouches for. Anything that fails the proof is reported, never touched.
 */
export async function repairSealedCwdDrift(
	dir: string,
): Promise<{ repaired: string[]; unresolved: string[] }> {
	return withEvalStoreLock(dir, async () => {
		const lock = await readSealedLock(dir);
		if (lock === undefined || lock.frozen !== true) return { repaired: [], unresolved: [] };
		const evalsDir = join(dir, "evals");
		let names: string[];
		try {
			names = (await readdir(evalsDir)).filter((name) => name.endsWith(".jsonl")).sort();
		} catch {
			return { repaired: [], unresolved: [] };
		}
		const origin = await backupCwds(dir);
		const entries = new Map(lock.entries.map((entry) => [entry.id, entry]));
		const repaired: string[] = [];
		const unresolved: string[] = [];
		const rewritten: Array<{ path: string; text: string }> = [];
		for (const name of names) {
			const path = join(evalsDir, name);
			const text = await readFile(path, "utf8").catch(() => undefined);
			if (text === undefined) continue;
			let changed = false;
			const lines = text.split(/\r?\n/).map((line) => {
				const trimmed = line.trim();
				if (trimmed.length === 0) return line;
				let raw: Record<string, unknown>;
				try {
					raw = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					return line;
				}
				const task = raw as unknown as EvalTask;
				if (typeof task.id !== "string") return line;
				const entry = entries.get(task.id);
				// Only frozen sealed cases are protected here; everything else is
				// out of scope for this repair.
				if (entry === undefined || task.split !== "sealed") return line;
				if (sealedTaskHash(task) === entry.hash) return line;
				const fixtureCwd = fixtureDirFor(dir, task.id);
				const previous = origin.get(task.id);
				if (
					fixtureCwd === undefined ||
					previous === undefined ||
					task.cwd === undefined ||
					resolve(task.cwd) !== resolve(fixtureCwd) ||
					previous === task.cwd
				) {
					unresolved.push(task.id);
					return line;
				}
				// The proof: same content, original cwd, frozen hash.
				if (sealedTaskHash({ ...task, cwd: previous }) !== entry.hash) {
					unresolved.push(task.id);
					return line;
				}
				changed = true;
				repaired.push(task.id);
				return JSON.stringify({ ...raw, cwd: previous });
			});
			if (changed) rewritten.push({ path, text: lines.join("\n") });
		}
		// All-or-nothing: a partially repaired store is a store nobody verified.
		if (repaired.length === 0 || unresolved.length > 0) return { repaired: [], unresolved };
		for (const file of rewritten) replaceFileAtomicSync(file.path, file.text);
		return { repaired, unresolved };
	});
}

/** `id → cwd` from the newest backfill backup that mentions the case. */
async function backupCwds(dir: string): Promise<Map<string, string>> {
	const evalsDir = join(dir, "evals");
	let names: string[];
	try {
		names = (await readdir(evalsDir)).filter((name) => /\.jsonl\.bak-\d+$/.test(name)).sort().reverse();
	} catch {
		return new Map();
	}
	const found = new Map<string, string>();
	for (const name of names) {
		let text: string;
		try {
			text = await readFile(join(evalsDir, name), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			try {
				const parsed = JSON.parse(trimmed) as { id?: unknown; cwd?: unknown };
				if (typeof parsed.id !== "string" || typeof parsed.cwd !== "string") continue;
				if (parsed.cwd.length === 0 || found.has(parsed.id)) continue;
				found.set(parsed.id, parsed.cwd);
			} catch {
				// A torn line in a backup is not evidence of anything.
			}
		}
	}
	return found;
}

/** Describe a snapshot for the settings panel without leaking absolute paths. */
export function describeFixture(result: FixtureResult): string {
	if (result.skippedReason !== undefined) return result.skippedReason;
	const parts = [`${result.copied.length} file(s)`];
	if (result.missing.length > 0) parts.push(`missing: ${result.missing.slice(0, 3).join(", ")}`);
	return parts.join("; ");
}
