import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hashText, isInside } from "./skill-block.ts";
import type { AppliedRecord } from "./types.ts";

const ID = /^imp_[0-9]{14}_[0-9a-f]{8}$/;

export interface ImprovementPaths {
	dir: string;
	baselinePath: string;
	candidatePath: string;
	reportJson: string;
	reportMd: string;
	appliedPath: string;
	backupPath: string;
}

export interface ApplyInput {
	paths: ImprovementPaths;
	id: string;
	skillRoot: string;
	skillPath: string;
	baseHash: string;
	candidateText: string;
	candidateHash: string;
	now: Date;
}

export interface RollbackInput {
	rsiDir: string;
	skillRoot: string;
	id?: string;
	now: Date;
}

export class AppliedUnrecordedError extends Error {
	readonly appliedHash: string;

	constructor(appliedHash: string, cause: unknown) {
		super(`candidate applied but record failed: ${cause instanceof Error ? cause.message : String(cause)}`);
		this.name = "AppliedUnrecordedError";
		this.appliedHash = appliedHash;
	}
}

function stamp(date: Date): string {
	return date
		.toISOString()
		.replace(/[-:.TZ]/g, "")
		.slice(0, 14);
}

export function validateImprovementId(id: string): string {
	if (!ID.test(id)) throw new Error(`invalid improvement id: ${id}`);
	return id;
}

export function newImprovementId(now: Date, suffix: string = randomUUID().slice(0, 8)): string {
	if (!/^[0-9a-f]{8}$/.test(suffix)) throw new Error(`invalid improvement suffix: ${suffix}`);
	return `imp_${stamp(now)}_${suffix}`;
}

export function improvementPaths(rsiDir: string, id: string): ImprovementPaths {
	const safe = validateImprovementId(id);
	const dir = join(rsiDir, "improvements", safe);
	return {
		dir,
		baselinePath: join(dir, "baseline.md"),
		candidatePath: join(dir, "candidate.md"),
		reportJson: join(dir, "report.json"),
		reportMd: join(dir, "report.md"),
		appliedPath: join(dir, "applied.json"),
		backupPath: join(rsiDir, "backups", `${safe}.md`),
	};
}

export async function writeTextAtomic(path: string, text: string, mode?: number): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, text, {
			encoding: "utf8",
			...(mode === undefined ? {} : { mode }),
		});
		await rename(temporary, path);
	} catch (error) {
		try {
			await unlink(temporary);
		} catch {
			// ignore cleanup failure
		}
		throw error;
	}
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function prepareImprovement(paths: ImprovementPaths, baseline: string, candidate: string): Promise<void> {
	await mkdir(paths.dir, { recursive: true });
	await writeTextAtomic(paths.baselinePath, baseline);
	await writeTextAtomic(paths.candidatePath, candidate);
}

function parseRecord(value: unknown, where: string): AppliedRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${where}: applied record must be an object`);
	}
	const raw = value as Record<string, unknown>;
	const required = ["id", "skillPath", "baseHash", "appliedHash", "candidateHash", "appliedAt"] as const;
	for (const field of required) {
		if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
			throw new Error(`${where}: invalid ${field}`);
		}
	}
	if (raw.rolledBackAt !== undefined && typeof raw.rolledBackAt !== "string") {
		throw new Error(`${where}: invalid rolledBackAt`);
	}
	return {
		id: validateImprovementId(raw.id as string),
		skillPath: raw.skillPath as string,
		baseHash: raw.baseHash as string,
		appliedHash: raw.appliedHash as string,
		candidateHash: raw.candidateHash as string,
		appliedAt: raw.appliedAt as string,
		...(raw.rolledBackAt === undefined ? {} : { rolledBackAt: raw.rolledBackAt as string }),
	};
}

export async function readApplied(path: string): Promise<AppliedRecord | undefined> {
	try {
		return parseRecord(JSON.parse(await readFile(path, "utf8")), path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function applyCandidate(input: ApplyInput): Promise<string> {
	if (!isInside(input.skillRoot, input.skillPath)) {
		throw new Error(`skill escapes project skills: ${input.skillPath}`);
	}
	if (hashText(input.candidateText) !== input.candidateHash) {
		throw new Error("candidate hash mismatch");
	}
	const current = await readFile(input.skillPath, "utf8");
	if (hashText(current) !== input.baseHash) throw new Error("skill changed since proposal");
	const info = await stat(input.skillPath);
	await mkdir(dirname(input.paths.backupPath), { recursive: true });
	await writeFile(input.paths.backupPath, current, { encoding: "utf8", flag: "wx", mode: info.mode });
	await writeTextAtomic(input.skillPath, input.candidateText, info.mode);
	const appliedHash = hashText(await readFile(input.skillPath, "utf8"));
	try {
		await writeJsonAtomic(input.paths.appliedPath, {
			id: input.id,
			skillPath: input.skillPath,
			baseHash: input.baseHash,
			appliedHash,
			candidateHash: input.candidateHash,
			appliedAt: input.now.toISOString(),
		} satisfies AppliedRecord);
	} catch (error) {
		throw new AppliedUnrecordedError(appliedHash, error);
	}
	return appliedHash;
}

export async function findLastApplied(rsiDir: string): Promise<AppliedRecord | undefined> {
	const dir = join(rsiDir, "improvements");
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const records: AppliedRecord[] = [];
	for (const name of names) {
		if (!ID.test(name)) continue;
		let record: AppliedRecord | undefined;
		try {
			record = await readApplied(join(dir, name, "applied.json"));
		} catch {
			continue;
		}
		if (record !== undefined && record.rolledBackAt === undefined) records.push(record);
	}
	records.sort((a, b) => b.appliedAt.localeCompare(a.appliedAt) || b.id.localeCompare(a.id));
	return records[0];
}

export async function rollbackImprovement(
	input: RollbackInput,
): Promise<{ record: AppliedRecord; skillPath: string; restoredHash: string }> {
	let record: AppliedRecord | undefined;
	if (input.id === undefined) {
		record = await findLastApplied(input.rsiDir);
		if (record === undefined) throw new Error("no applied improvement to roll back");
	} else {
		const paths = improvementPaths(input.rsiDir, input.id);
		record = await readApplied(paths.appliedPath);
		if (record === undefined) throw new Error(`no applied record: ${input.id}`);
	}
	if (!isInside(input.skillRoot, record.skillPath)) {
		throw new Error(`skill escapes project skills: ${record.skillPath}`);
	}
	if (record.rolledBackAt !== undefined) throw new Error(`improvement already rolled back: ${record.id}`);
	const paths = improvementPaths(input.rsiDir, record.id);
	const current = await readFile(record.skillPath, "utf8");
	if (hashText(current) !== record.appliedHash) throw new Error("skill changed since apply");
	const backup = await readFile(paths.backupPath, "utf8");
	const info = await stat(record.skillPath);
	await writeTextAtomic(record.skillPath, backup, info.mode);
	const updated: AppliedRecord = { ...record, rolledBackAt: input.now.toISOString() };
	await writeJsonAtomic(paths.appliedPath, updated);
	return { record: updated, skillPath: record.skillPath, restoredHash: hashText(backup) };
}
