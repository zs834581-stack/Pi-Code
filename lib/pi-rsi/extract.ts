import { fingerprint, normalizeError } from "./attribution.ts";
import type { ExperienceInput, ExperienceKind } from "./types.ts";

const KINDS: readonly ExperienceKind[] = ["procedure", "failure", "fact"];

export class ExtractParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExtractParseError";
	}
}

export const EXTRACTION_SYSTEM_PROMPT = [
	"You extract reusable experience from a coding session transcript.",
	"Return only a JSON array with 0 to 3 objects. Return [] when nothing was verified.",
	"Each object has: kind (procedure|failure|fact), tags (string[]), trigger, action, evidence, bounds.",
	"Optional sourceTool and sourceError must be copied verbatim from a real tool error in the transcript.",
	"Use only facts visible in the transcript. Never include secrets, tokens, private keys, credentials, personal data,",
	"speculation, or generic advice. bounds must state where the lesson stops being valid.",
].join(" ");

export function buildExtractionPrompt(digest: string, cwd: string): string {
	return ["Session transcript:", digest, "", `Working directory: ${cwd}`, "", "Return the JSON array now."].join("\n");
}

function clipString(value: unknown, min: number, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length < min || trimmed.length > max) return undefined;
	return trimmed;
}

function readTags(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const tags = value
		.filter((tag): tag is string => typeof tag === "string")
		.map((tag) => tag.trim())
		.filter((tag) => tag.length > 0 && tag.length <= 32);
	if (tags.length > 8) return undefined;
	return [...new Set(tags)];
}

function matchError(
	sourceTool: string | undefined,
	sourceError: string | undefined,
	errors: ReadonlyArray<{ tool: string; text: string }>,
): { tool: string; text: string } | undefined {
	if (sourceTool === undefined || sourceError === undefined) return undefined;
	const wanted = normalizeError(sourceError);
	if (wanted.length === 0) return undefined;
	return errors.find((error) => {
		if (error.tool.toLowerCase() !== sourceTool.trim().toLowerCase()) return false;
		const actual = normalizeError(error.text);
		return actual.includes(wanted) || wanted.includes(actual);
	});
}

function readInput(value: unknown, errors: ReadonlyArray<{ tool: string; text: string }>): ExperienceInput | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	const kind = raw.kind;
	if (typeof kind !== "string" || !KINDS.includes(kind as ExperienceKind)) return undefined;
	const tags = readTags(raw.tags);
	const trigger = clipString(raw.trigger, 8, 300);
	const action = clipString(raw.action, 8, 600);
	const evidence = clipString(raw.evidence, 0, 600) ?? "";
	const bounds = clipString(raw.bounds, 1, 300);
	if (tags === undefined || trigger === undefined || action === undefined || bounds === undefined) return undefined;
	const input: ExperienceInput = { kind: kind as ExperienceKind, tags, trigger, action, evidence, bounds };
	const match = matchError(
		typeof raw.sourceTool === "string" ? raw.sourceTool : undefined,
		typeof raw.sourceError === "string" ? raw.sourceError : undefined,
		errors,
	);
	if (match !== undefined) input.errorFingerprint = fingerprint(match.tool, match.text);
	return input;
}

function extractJsonArray(text: string): unknown {
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const body = (fenced?.[1] ?? text).trim();
	const start = body.indexOf("[");
	const end = body.lastIndexOf("]");
	if (start < 0 || end <= start) throw new ExtractParseError("no JSON array in model output");
	try {
		return JSON.parse(body.slice(start, end + 1)) as unknown;
	} catch {
		throw new ExtractParseError("invalid JSON in model output");
	}
}

export interface ParsedExtraction {
	/** Number of entries in the raw JSON array, before per-item validation. */
	rawCount: number;
	inputs: ExperienceInput[];
}

/**
 * Parse the extraction JSON array while keeping the raw array length.
 * `rawCount === 0` means the model returned a valid empty array (`[]`);
 * `rawCount > 0 && inputs.length === 0` means every row failed validation,
 * which is not the same thing and must stay an error.
 */
export function parseExtractionArray(
	text: string,
	errors: ReadonlyArray<{ tool: string; text: string }>,
	maxItems: number,
): ParsedExtraction {
	const parsed = extractJsonArray(text);
	if (!Array.isArray(parsed)) throw new ExtractParseError("expected a JSON array");
	const inputs: ExperienceInput[] = [];
	for (const item of parsed) {
		if (inputs.length >= maxItems) break;
		const input = readInput(item, errors);
		if (input !== undefined) inputs.push(input);
	}
	return { rawCount: parsed.length, inputs };
}

export function parseExtraction(
	text: string,
	errors: ReadonlyArray<{ tool: string; text: string }>,
	maxItems: number,
): ExperienceInput[] {
	return parseExtractionArray(text, errors, maxItems).inputs;
}

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
