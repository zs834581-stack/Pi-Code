import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { NextResponse } from "next/server";
import { improvementPaths, readApplied, validateImprovementId } from "@/lib/pi-rsi/improve/promote";
import type { AppliedRecord, ImprovementReport } from "@/lib/pi-rsi/improve/types";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";

export const dynamic = "force-dynamic";

const ID = /^imp_[0-9]{14}_[0-9a-f]{8}$/;

function rsiDir(): string {
	return resolvePiRsiDataDir({ env: process.env });
}

function errorResponse(message: string, status = 400): NextResponse {
	return NextResponse.json({ error: message }, { status });
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type DiffOp = " " | "+" | "-";
interface DiffLine {
	op: DiffOp;
	text: string;
}

/** Compact LCS line diff. Returns [] when either side is too large (caller falls back to raw text). */
function lineDiff(a: string, b: string): DiffLine[] {
	const aLines = a.split("\n");
	const bLines = b.split("\n");
	const n = aLines.length;
	const m = bLines.length;
	const limit = 8000;
	if (n > limit || m > limit) return [];
	const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i -= 1) {
		for (let j = m - 1; j >= 0; j -= 1) {
			dp[i][j] = aLines[i] === bLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (aLines[i] === bLines[j]) {
			out.push({ op: " ", text: aLines[i] });
			i += 1;
			j += 1;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			out.push({ op: "-", text: aLines[i] });
			i += 1;
		} else {
			out.push({ op: "+", text: bLines[j] });
			j += 1;
		}
	}
	while (i < n) {
		out.push({ op: "-", text: aLines[i] });
		i += 1;
	}
	while (j < m) {
		out.push({ op: "+", text: bLines[j] });
		j += 1;
	}
	return out;
}

async function readJsonSafe<T>(path: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function readTextSafe(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

interface SummaryLite {
	tasks: number;
	runs: number;
	baselinePassRate: number;
	candidatePassRate: number;
	wins: number;
	regressions: number;
	complete: boolean;
	missingRuns: number;
}

function summaryLite(report: ImprovementReport): SummaryLite {
	return {
		tasks: report.summary.tasks,
		runs: report.summary.runs,
		baselinePassRate: report.summary.baselinePassRate,
		candidatePassRate: report.summary.candidatePassRate,
		wins: report.summary.wins,
		regressions: report.summary.regressions,
		complete: report.summary.complete,
		missingRuns: report.summary.missingRuns,
	};
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const id = url.searchParams.get("id");
	const dir = rsiDir();
	try {
		if (id !== null && id.length > 0) {
			validateImprovementId(id);
			const paths = improvementPaths(dir, id);
			const [report, baseline, candidate, applied] = await Promise.all([
				readJsonSafe<ImprovementReport>(paths.reportJson),
				readTextSafe(paths.baselinePath),
				readTextSafe(paths.candidatePath),
				readApplied(paths.appliedPath),
			]);
			if (report === undefined) return errorResponse(`no report for ${id}`, 404);
			const diff = baseline !== undefined && candidate !== undefined ? lineDiff(baseline, candidate) : [];
			return NextResponse.json({
				id: report.id,
				createdAt: report.createdAt,
				status: report.status,
				skill: report.skill,
				skillPath: report.skillPath,
				runs: report.runs,
				tasks: report.tasks,
				estimatedCalls: report.estimatedCalls,
				actualCalls: report.actualCalls,
				durationMs: report.durationMs,
				forced: report.forced,
				summary: summaryLite(report),
				tasksDetail: report.tasksDetail,
				sealedSummary: report.sealedSummary,
				sealedDetail: report.sealedDetail,
				identity: report.identity,
				control: report.control,
				guardrail: report.guardrail,
				parentId: report.parentId,
				baselineHash: report.baselineHash,
				gate: report.gate,
				errors: report.errors,
				baseline: baseline ?? "",
				candidate: candidate ?? "",
				diff,
				applied:
					applied === undefined
						? null
						: {
								appliedAt: applied.appliedAt,
								rolledBackAt: applied.rolledBackAt,
								skillPath: applied.skillPath,
								appliedHash: applied.appliedHash,
							},
			});
		}

		let names: string[];
		try {
			names = await readdir(join(dir, "improvements"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return NextResponse.json({ items: [] });
			throw error;
		}
		const items: Array<{
			id: string;
			status: string;
			skill: string;
			skillPath: string;
			createdAt: string;
			gate: { promote: boolean; reason: string };
			summary: SummaryLite;
			applied: { appliedAt: string; rolledBackAt?: string } | null;
		}> = [];
		for (const name of names) {
			if (!ID.test(name)) continue;
			const report = await readJsonSafe<ImprovementReport>(join(dir, "improvements", name, "report.json"));
			if (report === undefined) continue;
			const applied: AppliedRecord | undefined = await readApplied(join(dir, "improvements", name, "applied.json"));
			items.push({
				id: report.id,
				status: report.status,
				skill: report.skill,
				skillPath: report.skillPath,
				createdAt: report.createdAt,
				gate: report.gate,
				summary: summaryLite(report),
				applied:
					applied === undefined
						? null
						: { appliedAt: applied.appliedAt, rolledBackAt: applied.rolledBackAt },
			});
		}
		items.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
		return NextResponse.json({ items });
	} catch (error) {
		return errorResponse(messageOf(error), 500);
	}
}
