import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_EXPERIENCE_WEIGHT, type Experience, type ExperienceInput } from "./types.ts";

export const EXPERIENCE_FILE = "experience.jsonl";

export function defaultRsiDir(): string {
	return process.env.PI_RSI_DIR ?? join(homedir(), ".pi", "agent", "rsi");
}

export function experienceFilePath(dir: string = defaultRsiDir()): string {
	return join(dir, EXPERIENCE_FILE);
}

export function archiveFilePath(dir: string = defaultRsiDir()): string {
	return join(dir, "archive", "experience.jsonl");
}

export function pendingDir(dir: string = defaultRsiDir()): string {
	return join(dir, "pending");
}

export function debugDir(dir: string = defaultRsiDir()): string {
	return join(dir, "debug");
}

function stamp(now: Date): string {
	return now
		.toISOString()
		.replace(/[-:.TZ]/g, "")
		.slice(0, 14);
}

export interface PendingExtraction {
	digest: string;
	errors: Array<{ tool: string; text: string }>;
	cwd: string;
	reason: string;
	origin: string;
	createdAt: string;
}

export interface PendingEntry {
	path: string;
	item: PendingExtraction;
}

function newId(now: Date): string {
	const stamp = now
		.toISOString()
		.replace(/[-:.TZ]/g, "")
		.slice(0, 14);
	return `exp_${stamp}_${randomUUID().slice(0, 8)}`;
}

export function createExperience(input: ExperienceInput, now: Date = new Date()): Experience {
	return {
		id: newId(now),
		kind: input.kind,
		tags: [...input.tags],
		trigger: input.trigger,
		action: input.action,
		evidence: input.evidence,
		bounds: input.bounds,
		aliases: input.aliases === undefined ? [] : [...input.aliases],
		errorFingerprint: input.errorFingerprint,
		originCwd: input.originCwd,
		createdAt: now.toISOString(),
		updatedAt: now.toISOString(),
		stats: { injected: 0, adopted: 0, succeeded: 0, failed: 0 },
		maxWeight: MAX_EXPERIENCE_WEIGHT,
		weight: 1,
	};
}

export function isExperience(value: unknown): value is Experience {
	if (typeof value !== "object" || value === null) return false;
	const exp = value as Partial<Experience>;
	return (
		typeof exp.id === "string" &&
		typeof exp.kind === "string" &&
		Array.isArray(exp.tags) &&
		typeof exp.trigger === "string" &&
		typeof exp.action === "string" &&
		typeof exp.evidence === "string" &&
		typeof exp.bounds === "string" &&
		typeof exp.createdAt === "string" &&
		typeof exp.updatedAt === "string" &&
		typeof exp.weight === "number" &&
		typeof exp.stats === "object" &&
		exp.stats !== null
	);
}

export function normalizeExperience(experience: Experience): Experience {
	const { stats, ...rest } = experience;
	return {
		...rest,
		aliases: Array.isArray(experience.aliases) ? [...experience.aliases] : [],
		stats: {
			injected: stats.injected ?? 0,
			adopted: stats.adopted ?? 0,
			succeeded: stats.succeeded ?? 0,
			failed: stats.failed ?? 0,
		},
		maxWeight: MAX_EXPERIENCE_WEIGHT,
	};
}

export function resolveExperience(list: readonly Experience[], id: string): Experience | undefined {
	return list.find((experience) => experience.id === id) ?? list.find((experience) => experience.aliases.includes(id));
}

export async function loadExperiences(file: string): Promise<Experience[]> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const list: Experience[] = [];
	const corrupt: string[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isExperience(parsed)) list.push(normalizeExperience(parsed));
			else corrupt.push(trimmed);
		} catch {
			corrupt.push(trimmed);
		}
	}
	if (corrupt.length > 0) {
		const backup = join(dirname(file), "backup");
		await mkdir(backup, { recursive: true });
		await writeFile(join(backup, `experience-${Date.now()}.corrupt.jsonl`), `${corrupt.join("\n")}\n`, "utf8");
	}
	return list;
}

export async function appendExperience(file: string, exp: Experience): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, `${JSON.stringify(exp)}\n`, { encoding: "utf8", flag: "a" });
}

export async function rewriteExperiences(file: string, list: readonly Experience[]): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.${randomUUID()}.tmp`;
	const body = list.map((exp) => JSON.stringify(exp)).join("\n");
	await writeFile(tmp, list.length === 0 ? "" : `${body}\n`, "utf8");
	await rename(tmp, file);
}

export async function appendExperiences(file: string, list: readonly Experience[]): Promise<void> {
	if (list.length === 0) return;
	await mkdir(dirname(file), { recursive: true });
	const body = list.map((experience) => JSON.stringify(experience)).join("\n");
	await writeFile(file, `${body}\n`, { encoding: "utf8", flag: "a" });
}

export async function loadArchive(dir: string = defaultRsiDir()): Promise<Experience[]> {
	return loadExperiences(archiveFilePath(dir));
}

export async function saveArchive(dir: string, list: readonly Experience[]): Promise<void> {
	await rewriteExperiences(archiveFilePath(dir), list);
}

export async function writePending(dir: string, item: PendingExtraction, now: Date = new Date()): Promise<string> {
	const file = join(pendingDir(dir), `${stamp(now)}-${randomUUID().slice(0, 8)}.json`);
	await mkdir(pendingDir(dir), { recursive: true });
	await writeFile(file, JSON.stringify(item), "utf8");
	return file;
}

export async function listPending(dir: string = defaultRsiDir()): Promise<PendingEntry[]> {
	let names: string[];
	try {
		names = await readdir(pendingDir(dir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const entries: PendingEntry[] = [];
	for (const name of names.filter((value) => value.endsWith(".json")).sort()) {
		const path = join(pendingDir(dir), name);
		try {
			const item = JSON.parse(await readFile(path, "utf8")) as PendingExtraction;
			if (typeof item.digest === "string" && typeof item.createdAt === "string") entries.push({ path, item });
		} catch {
			await rm(path, { force: true });
		}
	}
	return entries;
}

export async function removePending(path: string): Promise<void> {
	await rm(path, { force: true });
}

export async function prunePending(dir: string, ttlDays: number, max: number, now: Date = new Date()): Promise<number> {
	const entries = await listPending(dir);
	const cutoff = now.getTime() - ttlDays * 24 * 60 * 60 * 1000;
	let removed = 0;
	const keep: PendingEntry[] = [];
	for (const entry of entries) {
		const created = Date.parse(entry.item.createdAt);
		if (Number.isFinite(created) && created < cutoff) {
			await removePending(entry.path);
			removed += 1;
		} else {
			keep.push(entry);
		}
	}
	while (keep.length > max) {
		const oldest = keep.shift();
		if (oldest === undefined) break;
		await removePending(oldest.path);
		removed += 1;
	}
	return removed;
}
