import { NextResponse } from "next/server";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { appendEvalTask, deleteEvalTask, listEvalTasksSafe, solidifySessionIntoEval } from "@/lib/rsi-eval-ingest";
import type { Check, EvalTask } from "@/lib/pi-rsi/improve/types";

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

export async function GET() {
	try {
		const tasks = await listEvalTasksSafe(rsiDir());
		return NextResponse.json({
			tasks: tasks.map((task) => ({
				id: task.id,
				prompt: task.prompt,
				checkType: task.check.type,
				cwd: task.cwd,
			})),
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

	try {
		// Session mode: derive the prompt from a completed session.
		if (typeof body.sessionId === "string" && body.sessionId.length > 0) {
			const check = parseCheck(body);
			const task = await solidifySessionIntoEval(dir, {
				sessionId: body.sessionId,
				...(check ? { check } : {}),
				...(body.autoRubric === true ? { autoRubric: true } : {}),
				...(typeof body.id === "string" && body.id.length > 0 ? { id: body.id } : {}),
				...(typeof body.cwd === "string" && body.cwd.length > 0 ? { cwd: body.cwd } : {}),
				...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
			});
			return NextResponse.json({ task });
		}

		// Explicit mode: a fully specified eval task.
		if (typeof body.id !== "string" || body.id.length === 0) return errorResponse("Missing id");
		if (typeof body.prompt !== "string" || body.prompt.length === 0) return errorResponse("Missing prompt");
		const check = parseCheck(body);
		if (check === undefined) return errorResponse("Missing or invalid check");
		const task: EvalTask = {
			id: body.id,
			prompt: body.prompt,
			check,
			...(typeof body.cwd === "string" && body.cwd.length > 0 ? { cwd: body.cwd } : {}),
			...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
		};
		await appendEvalTask(dir, task);
		return NextResponse.json({ task });
	} catch (error) {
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
		return NextResponse.json({ deleted: true });
	} catch (error) {
		return errorResponse(error instanceof Error ? error.message : String(error), 500);
	}
}
