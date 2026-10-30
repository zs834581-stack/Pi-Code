import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Check, EvalSplit, EvalTask } from "./types.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function record(value: unknown, where: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${where}: task must be an object`);
	}
	return value as Record<string, unknown>;
}

function requiredString(raw: Record<string, unknown>, field: string, where: string): string {
	const value = raw[field];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`${where}: ${field} must be a non-empty string`);
	}
	return value.trim();
}

function stringList(raw: Record<string, unknown>, field: string, where: string): string[] | undefined {
	if (raw[field] === undefined) return undefined;
	const value = raw[field];
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`${where}: ${field} must be a non-empty string array`);
	}
	return value.map((item, index) => {
		if (typeof item !== "string" || item.length === 0) {
			throw new Error(`${where}: ${field}[${index}] must be a non-empty string`);
		}
		return item;
	});
}

function validateCheck(value: unknown, where: string): Check {
	const raw = record(value, `${where}: check`);
	const type = requiredString(raw, "type", where);
	if (type === "model_rubric") {
		return { type, rubric: requiredString(raw, "rubric", where) };
	}
	if (type === "regex") {
		const pattern = requiredString(raw, "pattern", where);
		const flags = raw.flags === undefined ? undefined : requiredString(raw, "flags", where);
		try {
			new RegExp(pattern, flags);
		} catch {
			throw new Error(`${where}: invalid regex pattern`);
		}
		return { type, pattern, ...(flags === undefined ? {} : { flags }) };
	}
	if (type === "assert") {
		const contains = stringList(raw, "contains", where);
		const notContains = stringList(raw, "notContains", where);
		if (contains === undefined && notContains === undefined && raw.exitCode === undefined) {
			throw new Error(`${where}: assert needs contains, notContains, or exitCode`);
		}
		if (raw.exitCode !== undefined && (typeof raw.exitCode !== "number" || !Number.isInteger(raw.exitCode))) {
			throw new Error(`${where}: exitCode must be an integer`);
		}
		return {
			type,
			...(contains === undefined ? {} : { contains }),
			...(notContains === undefined ? {} : { notContains }),
			...(raw.exitCode === undefined ? {} : { exitCode: raw.exitCode as number }),
		};
	}
	if (type === "reference") {
		const normalize = raw.normalize === undefined ? undefined : raw.normalize;
		if (normalize !== undefined && typeof normalize !== "boolean") {
			throw new Error(`${where}: normalize must be a boolean`);
		}
		return {
			type,
			answer: requiredString(raw, "answer", where),
			...(normalize === undefined ? {} : { normalize }),
		};
	}
	throw new Error(`${where}: unknown check type: ${type}`);
}

export function validateTask(value: unknown, where: string): EvalTask {
	const raw = record(value, where);
	const id = requiredString(raw, "id", where);
	if (!ID.test(id) || id.includes("..")) throw new Error(`${where}: invalid id: ${id}`);
	const prompt = requiredString(raw, "prompt", where);
	const check = validateCheck(raw.check, where);
	if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || raw.cwd.trim().length === 0)) {
		throw new Error(`${where}: cwd must be a non-empty string`);
	}
	if (
		raw.timeoutMs !== undefined &&
		(typeof raw.timeoutMs !== "number" || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1)
	) {
		throw new Error(`${where}: timeoutMs must be a positive integer`);
	}
	const split: EvalSplit | undefined =
		raw.split === "train" || raw.split === "gate" || raw.split === "sealed" ? raw.split : undefined;
	return {
		id,
		prompt,
		check,
		...(raw.cwd === undefined ? {} : { cwd: raw.cwd as string }),
		...(raw.timeoutMs === undefined ? {} : { timeoutMs: raw.timeoutMs as number }),
		...(split === undefined ? {} : { split }),
	};
}

export async function loadEvalTasks(dir: string, maxTasks: number): Promise<EvalTask[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new Error(`cannot read evals directory ${dir} (${code ?? "error"})`);
	}
	const files = names.filter((name) => name.endsWith(".jsonl")).sort();
	const tasks: EvalTask[] = [];
	const seen = new Set<string>();
	for (const file of files) {
		const path = join(dir, file);
		const text = await readFile(path, "utf8");
		const lines = text.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			const line = (lines[index] ?? "").trim();
			if (line.length === 0) continue;
			const where = `${file}:${index + 1}`;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				throw new Error(`${where}: invalid JSON`);
			}
			const task = validateTask(parsed, where);
			if (seen.has(task.id)) throw new Error(`${where}: duplicate eval id: ${task.id}`);
			seen.add(task.id);
			if (task.cwd !== undefined) {
				try {
					if (!(await stat(task.cwd)).isDirectory()) throw new Error("not a directory");
				} catch {
					throw new Error(`${where}: cwd is not a directory: ${task.cwd}`);
				}
			}
			tasks.push(task);
			if (tasks.length > maxTasks) {
				throw new Error(`${where}: eval task count exceeds maximum ${maxTasks}`);
			}
		}
	}
	return tasks.sort((a, b) => a.id.localeCompare(b.id));
}
