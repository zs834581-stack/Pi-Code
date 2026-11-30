import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import { effectiveSkillCwd, readRsiFileConfig, skillsRootFor } from "@/lib/rsi-config";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import {
	generateSkill,
	listProjectSkills,
	previewSkill,
	SkillGenError,
	type SkillGenOptions,
} from "@/lib/rsi-skill-gen";
import type { ExperienceKind } from "@/lib/pi-rsi/types";

export const dynamic = "force-dynamic";

const KINDS: readonly ExperienceKind[] = ["procedure", "failure", "fact"];

function errorResponse(message: string, status = 400): NextResponse {
	return NextResponse.json({ error: message }, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
	const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined;
}

function parseOptions(body: Record<string, unknown>): SkillGenOptions {
	const cwd = optionalString(body.cwd);
	const name = optionalString(body.name);
	if (!cwd) throw new SkillGenError("unsafe-path", "cwd required");
	if (!name) throw new SkillGenError("invalid-name", "name required");
	const kindRaw = optionalString(body.kind);
	const kind = kindRaw && KINDS.includes(kindRaw as ExperienceKind) ? (kindRaw as ExperienceKind) : undefined;
	return {
		cwd,
		name,
		description: optionalString(body.description),
		tag: optionalString(body.tag),
		kind,
		limit: positiveInt(body.limit),
		overwrite: body.overwrite === true,
		dir: resolvePiRsiDataDir({ env: process.env }),
	};
}

function statusFor(error: SkillGenError): number {
	switch (error.code) {
		case "exists":
			return 409;
		case "invalid-name":
		case "no-experiences":
			return 400;
		default:
			return 403;
	}
}

function failure(error: unknown): NextResponse {
	if (error instanceof SkillGenError) return errorResponse(error.message, statusFor(error));
	return errorResponse(error instanceof Error ? error.message : String(error), 500);
}

/** GET /api/rsi/skill?cwd=<path> — project skills plus the tag vocabulary in use. */
export async function GET(req: Request) {
	const { searchParams } = new URL(req.url);
	const requested = searchParams.get("cwd");
	if (!requested) return errorResponse("cwd required");
	const file = readRsiFileConfig(resolvePiRsiDataDir({ env: process.env }));
	const cwd = effectiveSkillCwd(requested, file);
	if (!(await isCwdAllowed(cwd))) return errorResponse("Access denied", 403);
	try {
		const skillsRoot = skillsRootFor(requested, file);
		return NextResponse.json({ cwd, skills: await listProjectSkills(cwd, skillsRoot) });
	} catch (error) {
		return failure(error);
	}
}

/** POST /api/rsi/skill — render a skeleton, or write it when `preview` is false. */
export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("invalid JSON body");
	}
	if (!isRecord(body)) return errorResponse("invalid body");
	try {
		const parsed = parseOptions(body);
		const file = readRsiFileConfig(resolvePiRsiDataDir({ env: process.env }));
		const options: SkillGenOptions = {
			...parsed,
			cwd: effectiveSkillCwd(parsed.cwd, file),
			skillsRoot: skillsRootFor(parsed.cwd, file),
		};
		if (!(await isCwdAllowed(options.cwd))) return errorResponse("Access denied", 403);
		const preview = body.preview === true;
		const result = preview ? await previewSkill(options) : await generateSkill(options);
		return NextResponse.json({
			cwd: options.cwd,
			name: result.name,
			path: result.path,
			description: result.description,
			content: result.content,
			created: result.created,
			experiences: result.experiences.map((exp) => ({
				id: exp.id,
				kind: exp.kind,
				trigger: exp.trigger,
				tags: exp.tags,
			})),
		});
	} catch (error) {
		return failure(error);
	}
}
