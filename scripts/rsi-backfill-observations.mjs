#!/usr/bin/env node
/**
 * Backfill session observations from the host's own transcripts.
 *
 * The observation row (`lib/rsi-session-watch.ts`) is written live on every
 * settle, which means the first promotion on an existing install has an *empty*
 * post-cohort and an *empty* pre-cohort: there is nothing to compare, so a
 * real-session regression can never be detected in reasonable time.
 *
 * The transcripts already on disk contain everything needed: the session's cwd,
 * its model, the exact harness section that was injected into its system prompt
 * (`message.sections["rsi-harness"]`), and its tool calls and outcomes. This
 * walks them once and writes the same rows with `source: "backfill"`, so the
 * promotion's baseline cohort exists immediately.
 *
 * It is idempotent: a session id already present in `session-observations.jsonl`
 * is skipped (use `--force` to append a fresh copy). Read-only on the transcripts
 * and on every other RSI file.
 *
 * Usage:
 *   node scripts/rsi-backfill-observations.mjs [--dir <rsiDir>] [--sessions <dir>]
 *     [--dry] [--json] [--force] [--quiet]
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename, resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const watch = await jiti.import("../lib/rsi-session-watch.ts");

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
	const index = argv.indexOf(`--${name}`);
	return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
};

const rsiDir = resolve(value("dir", join(homedir(), ".pi", "agent", "rsi")));
const sessionsDir = resolve(value("sessions", join(homedir(), ".pi", "agent", "sessions")));
const dry = flag("dry");
const json = flag("json");
const force = flag("force");
const quiet = flag("quiet");

async function listSessionFiles(root) {
	const files = [];
	async function walk(dir) {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && path.endsWith(".jsonl")) files.push(path);
		}
	}
	await walk(root);
	return files.sort();
}

function parseTranscript(text) {
	const entries = [];
	let sessionId;
	let cwd;
	let model;
	let injected;
	let at;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (parsed.type === "session") {
			if (typeof parsed.id === "string") sessionId = parsed.id;
			if (typeof parsed.cwd === "string") cwd = parsed.cwd;
			if (typeof parsed.timestamp === "string") at = parsed.timestamp;
			continue;
		}
		if (parsed.type === "model_change") {
			if (typeof parsed.provider === "string" && typeof parsed.modelId === "string") {
				model = `${parsed.provider}/${parsed.modelId}`;
			}
			continue;
		}
		if (parsed.type !== "message" || typeof parsed !== "object" || parsed.message === undefined) continue;
		entries.push(parsed);
		if (typeof parsed.timestamp === "string") at = parsed.timestamp;
		// The system message carries every injected section; only the harness one
		// is the promoted component, and it is stored verbatim.
		const sections = parsed.message?.sections;
		if (injected === undefined && sections !== undefined && typeof sections["rsi-harness"] === "string") {
			const text = sections["rsi-harness"];
			if (text.trim().length > 0) injected = text;
		}
	}
	return { entries, sessionId, cwd, model, injected, at };
}

const existing = await watch.readObservations(rsiDir).catch(() => []);
const known = new Set(existing.map((row) => row.sessionId).filter((id) => id !== undefined));

const files = await listSessionFiles(sessionsDir);
const rows = [];
let skipped = 0;
for (const file of files) {
	let parsed;
	try {
		parsed = parseTranscript(await readFile(file, "utf8"));
	} catch {
		continue;
	}
	if (parsed.entries.length === 0) continue;
	// A session whose transcript lost its header still has work in it; fall back
	// to the filename so it is recorded once rather than every run.
	const sessionId = parsed.sessionId ?? basename(file, ".jsonl").split("_").pop();
	if (!force && sessionId !== undefined && known.has(sessionId)) {
		skipped += 1;
		continue;
	}
	const signals = watch.summarizeSession(parsed.entries);
	rows.push({
		at: parsed.at ?? new Date().toISOString(),
		...(sessionId === undefined ? {} : { sessionId }),
		...(parsed.cwd === undefined ? {} : { cwd: parsed.cwd }),
		...(parsed.model === undefined ? {} : { model: parsed.model }),
		...(parsed.injected === undefined ? {} : { promptHash: watch.promptFingerprint(parsed.injected) }),
		...signals,
		source: "backfill",
	});
}

if (!dry) {
	for (const row of rows) await watch.observeSession(rsiDir, row);
}

/** Cohorts are keyed by the bytes a session received: "no prompt" is a cohort. */
function cohortKey(row) {
	return row.promptHash === undefined ? "none" : row.promptHash.slice(0, 12);
}

function stats(rows) {
	const sessions = rows.length;
	const calls = rows.reduce((sum, row) => sum + row.toolCalls, 0);
	const errors = rows.reduce((sum, row) => sum + row.toolErrors, 0);
	const failed = rows.filter((row) => row.outcome === "error").length;
	const compliant = rows.filter((row) => row.compliance).length;
	return {
		sessions,
		toolCalls: calls,
		toolErrors: errors,
		errorRate: sessions === 0 ? 0 : failed / sessions,
		toolErrorRate: calls === 0 ? 0 : errors / calls,
		complianceRate: sessions === 0 ? 0 : compliant / sessions,
	};
}

const groups = new Map();
for (const row of rows) {
	const key = `${cohortKey(row)}|${row.model ?? "?"}`;
	groups.set(key, [...(groups.get(key) ?? []), row]);
}

if (json) {
	const report = {
		rsiDir,
		sessionsDir,
		files: files.length,
		written: dry ? 0 : rows.length,
		dry,
		skipped,
		rows,
		cohorts: [...groups.entries()].map(([key, list]) => ({ key, ...stats(list) })),
	};
	console.log(JSON.stringify(report, null, 2));
} else {
	if (!quiet) {
		console.log(`transcripts ${files.length} → new observations ${rows.length}${dry ? " (dry run, not written)" : ""}, skipped ${skipped} already-known`);
		for (const row of rows) {
			console.log(
				[
					(row.sessionId ?? "?").slice(0, 8),
					(row.cwd ?? "?").replace(/\\/g, "/"),
					row.model ?? "?",
					row.promptHash === undefined ? "prompt=none" : `prompt=${row.promptHash.slice(0, 8)}`,
					`calls=${row.toolCalls}`,
					`errs=${row.toolErrors}`,
					`outcome=${row.outcome}`,
					`compliant=${row.compliance ? "yes" : "no"}`,
				].join(" | "),
			);
		}
	}
	for (const [key, list] of groups) {
		const s = stats(list);
		console.log(
			`cohort ${key}: ${s.sessions} session(s), error ${(s.errorRate * 100).toFixed(1)}%, tool-error ${(s.toolErrorRate * 100).toFixed(1)}%, compliant ${(s.complianceRate * 100).toFixed(1)}%`,
		);
	}
}
