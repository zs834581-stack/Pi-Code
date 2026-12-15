import { NextResponse } from "next/server";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import {
	appendEvalTask,
	deleteEvalTask,
	readEvalStore,
	readSealedIntegrity,
	solidifySessionIntoEvalDetailed,
	withEvalStoreLock,
} from "@/lib/rsi-eval-ingest";
import { freezeSealed, SealedFrozenError } from "@/lib/rsi-sealed-lock";
import {
	checksOf,
	mergeChecks,
	sameConjunction,
	validateChecks,
	type CheckedTask,
} from "@/lib/rsi-eval-partial";
import type { Check, EvalSplit } from "@/lib/pi-rsi/improve/types";

const SPLITS: readonly EvalSplit[] = ["train", "gate", "sealed"];

export const dynamic = "force-dynamic";

function rsiDir(): string {
	return resolvePiRsiDataDir({ env: process.env });
}

function errorResponse(message: string, status = 400): NextResponse {
	return NextResponse.json({ error: message }, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate the provenance `split` field; rejects anything outside train/gate/sealed. */
function parseSplit(value: unknown): EvalSplit | undefined {
	if (typeof value !== "string") return undefined;
	return (SPLITS as readonly string[]).includes(value) ? (value as EvalSplit) : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (Array.isArray(value)) {
		const items = value.map((item) => (typeof item === "string" ? item : String(item))).filter((item) => item.length > 0);
		return items.length > 0 ? items : undefined;
	}
	if (typeof value === "string" && value.length > 0) return [value];
	return undefined;
}

/**
 * Build a Check from either an explicit `check` object or convenience fields
 * (checkType + the fields for that type). Returns undefined when the supplied
 * data cannot form a valid check; the caller then rejects with a clear message.
 */
function parseCheck(body: Record<string, unknown>): Check | undefined {
	if (isRecord(body.check)) {
		const check = body.check;
		const type = check.type;
		if (type === "model_rubric") return typeof check.rubric === "string" && check.rubric.length > 0
			? { type, rubric: check.rubric }
			: undefined;
		if (type === "regex") return typeof check.pattern === "string" && check.pattern.length > 0
			? { type, pattern: check.pattern, ...(typeof check.flags === "string" && check.flags.length > 0 ? { flags: check.flags } : {}) }
			: undefined;
		if (type === "assert") {
			const contains = asStringArray(check.contains);
			const notContains = asStringArray(check.notContains);
			const exitCode = typeof check.exitCode === "number" ? check.exitCode : undefined;
			if (contains === undefined && notContains === undefined && exitCode === undefined) return undefined;
			return { type, ...(contains ? { contains } : {}), ...(notContains ? { notContains } : {}), ...(exitCode !== undefined ? { exitCode } : {}) };
		}
		if (type === "reference") return typeof check.answer === "string" && check.answer.length > 0
			? { type, answer: check.answer, ...(check.normalize === true ? { normalize: true } : {}) }
			: undefined;
		return undefined;
	}

	const type = body.checkType;
	if (type === "model_rubric") {
		const rubric = typeof body.rubric === "string" ? body.rubric : "";
		return rubric.length > 0 ? { type, rubric } : undefined;
	}
	if (type === "regex") {
		const pattern = typeof body.pattern === "string" ? body.pattern : "";
		return pattern.length > 0 ? { type, pattern, ...(typeof body.flags === "string" && body.flags.length > 0 ? { flags: body.flags } : {}) } : undefined;
	}
	if (type === "assert") {
		const contains = asStringArray(body.contains);
		const notContains = asStringArray(body.notContains);
		const exitCode = typeof body.exitCode === "number" ? body.exitCode : undefined;
		if (contains === undefined && notContains === undefined && exitCode === undefined) return undefined;
		return { type, ...(contains ? { contains } : {}), ...(notContains ? { notContains } : {}), ...(exitCode !== undefined ? { exitCode } : {}) };
	}
	if (type === "reference") {
		const answer = typeof body.answer === "string" ? body.answer : "";
		return answer.length > 0 ? { type, answer, ...(body.normalize === true ? { normalize: true } : {}) } : undefined;
	}
	return undefined;
}

/**
 * Parse the optional `checks` array. A malformed array is a request error, not
 * something to silently drop: the caller asked for a graded case.
 */
function parseChecks(body: Record<string, unknown>): { checks?: Check[]; error?: string } {
	if (body.checks === undefined) return {};
	try {
		return { checks: validateChecks(body.checks, "checks") };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** Serializable view of the frozen sealed evaluator (R13). */
async function sealedView(dir: string) {
	const integrity = await readSealedIntegrity(dir);
	return {
		frozen: integrity.frozen,
		count: integrity.count,
		lockedCount: integrity.lockedCount,
		checksum: integrity.checksum,
		recordedChecksum: integrity.recordedChecksum,
		ok: integrity.ok,
		violations: integrity.violations,
		unfrozen: integrity.unfrozen,
	};
}

export async function GET() {
	try {
		const dir = rsiDir();
		// Keep the parse error visible: an unreadable file must not look like an
		// empty set in the panel.
		const store = await readEvalStore(dir);
		return NextResponse.json({
			tasks: store.tasks.map((task) => ({
				id: task.id,
				prompt: task.prompt,
				checkType: task.check.type,
				checkCount: checksOf(task).length,
				cwd: task.cwd,
				split: task.split ?? "train",
			})),
			sealed: await sealedView(dir),
			...(store.error === undefined ? {} : { evalLoadError: store.error }),
		});
	} catch (error) {
		return errorResponse(error instanceof Error ? error.message : String(error), 500);
	}
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body");
	}
	if (!isRecord(body)) return errorResponse("Expected a JSON object");
	const dir = rsiDir();
	const parsedChecks = parseChecks(body);
	if (parsedChecks.error !== undefined) return errorResponse(parsedChecks.error);

	try {
		// Session mode: derive the prompt from a completed session.
		if (typeof body.sessionId === "string" && body.sessionId.length > 0) {
			const check = parseCheck(body);
			if (check !== undefined && parsedChecks.checks !== undefined && !sameConjunction(parsedChecks.checks, check)) {
				return errorResponse("check is not the conjunction of checks");
			}
			const { task, created, skipped } = await solidifySessionIntoEvalDetailed(dir, {
				sessionId: body.sessionId,
				...(check ? { check } : {}),
				...(parsedChecks.checks === undefined ? {} : { checks: parsedChecks.checks }),
				...(body.autoRubric === true ? { autoRubric: true } : {}),
				...(typeof body.id === "string" && body.id.length > 0 ? { id: body.id } : {}),
				...(typeof body.cwd === "string" && body.cwd.length > 0 ? { cwd: body.cwd } : {}),
				...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
				...(parseSplit(body.split) !== undefined ? { split: parseSplit(body.split) } : {}),
			});
			return NextResponse.json({ task, created, ...(skipped === undefined ? {} : { skipped }) });
		}

		// Explicit mode: a fully specified eval task.
		if (typeof body.id !== "string" || body.id.length === 0) return errorResponse("Missing id");
		if (typeof body.prompt !== "string" || body.prompt.length === 0) return errorResponse("Missing prompt");
		// A graded case may omit `check`; it is then the conjunction of `checks`.
		const check = parseCheck(body)
			?? (parsedChecks.checks === undefined ? undefined : mergeChecks(parsedChecks.checks));
		if (check === undefined) return errorResponse("Missing or invalid check");
		if (parsedChecks.checks !== undefined && !sameConjunction(parsedChecks.checks, check)) {
			return errorResponse("check is not the conjunction of checks");
		}
		const split = parseSplit(body.split);
		const task: CheckedTask = {
			id: body.id,
			prompt: body.prompt,
			check,
			...(parsedChecks.checks === undefined ? {} : { checks: parsedChecks.checks }),
			...(typeof body.cwd === "string" && body.cwd.length > 0 ? { cwd: body.cwd } : {}),
			...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
			...(split !== undefined ? { split } : {}),
		};
		await appendEvalTask(dir, task);
		return NextResponse.json({ task, sealed: await sealedView(dir) });
	} catch (error) {
		if (error instanceof SealedFrozenError) return errorResponse(error.message, 403);
		return errorResponse(error instanceof Error ? error.message : String(error), 500);
	}
}

export async function DELETE(req: Request) {
	const url = new URL(req.url);
	const id = url.searchParams.get("id");
	if (id === null || id.length === 0) return errorResponse("Missing id");
	try {
		const removed = await deleteEvalTask(rsiDir(), id);
		if (!removed) return errorResponse(`No eval task ${id}`, 404);
		return NextResponse.json({ deleted: true, sealed: await sealedView(rsiDir()) });
	} catch (error) {
		if (error instanceof SealedFrozenError) return errorResponse(error.message, 403);
		return errorResponse(error instanceof Error ? error.message : String(error), 500);
	}
}

/**
 * R13 — curation entry point: freeze (or re-freeze after adding a new sealed
 * case by hand) the current sealed subset and record its checksum. Refuses to
 * launder a modified/missing frozen case. Body: `{ "action": "freeze" }`.
 */
export async function PUT(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body");
	}
	if (!isRecord(body) || body.action !== "freeze") return errorResponse("Unknown action");
	try {
		const dir = rsiDir();
		// Read and freeze in the same critical section as every other eval store
		// writer: a concurrent append between the read and the lock write left the
		// new sealed case on disk but out of the lock (unfrozen), and the next
		// append or integrity check could not tell it from tampering.
		const unreadable = await withEvalStoreLock(dir, async () => {
			const store = await readEvalStore(dir);
			// Freezing an empty set because the file is unreadable would launder a
			// broken evaluator: refuse and report the parse error instead.
			if (store.error !== undefined) return store.error;
			await freezeSealed(dir, store.tasks);
			return undefined;
		});
		if (unreadable !== undefined) {
			return errorResponse(`cannot freeze a sealed set that cannot be read: ${unreadable}`, 409);
		}
		return NextResponse.json({ sealed: await sealedView(dir) });
	} catch (error) {
		if (error instanceof SealedFrozenError) return errorResponse(error.message, 403);
		return errorResponse(error instanceof Error ? error.message : String(error), 500);
	}
}
