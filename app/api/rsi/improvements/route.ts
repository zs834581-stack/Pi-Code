import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { NextResponse } from "next/server";
import { improvementPaths, readApplied, validateImprovementId } from "@/lib/pi-rsi/improve/promote";
import type { AppliedRecord, ImprovementReport } from "@/lib/pi-rsi/improve/types";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { readLedger, type LedgerEntry } from "@/lib/rsi-ledger";

export const dynamic = "force-dynamic";

/** Legacy single-skill rounds use `imp_*`; the default harness path uses `harness-*`. */
const ID = /^(imp_[0-9]{14}_[0-9a-f]{8}|harness-[0-9]{12}-[0-9a-z]{4,8})$/;
const HARNESS_ID = /^harness-[0-9]{12}-[0-9a-z]{4,8}$/;

function isHarnessId(id: string): boolean {
	return HARNESS_ID.test(id);
}

/** Harness ids are not accepted by the vendored path helper; build the four paths we read. */
function harnessPaths(dir: string, id: string) {
	const root = join(dir, "improvements", id);
	return {
		dir: root,
		baselinePath: join(root, "baseline.md"),
		candidatePath: join(root, "candidate.md"),
		reportJson: join(root, "report.json"),
		appliedPath: join(root, "applied.json"),
	};
}

const EMPTY_SUMMARY: SummaryLite = {
	tasks: 0,
	runs: 0,
	baselinePassRate: 0,
	candidatePassRate: 0,
	wins: 0,
	regressions: 0,
	complete: false,
	missingRuns: 0,
};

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

async function readLedgerMap(dir: string): Promise<Map<string, LedgerEntry>> {
	try {
		return new Map((await readLedger(dir)).map((entry) => [entry.id, entry]));
	} catch {
		return new Map();
	}
}

async function findLedgerEntry(dir: string, id: string): Promise<LedgerEntry | undefined> {
	return (await readLedgerMap(dir)).get(id);
}

/**
 * Harness applied.json uses `{ at, components, score }` instead of the legacy
 * `{ appliedAt, skillPath, appliedHash }`, so `readApplied` rejects it. Read the
 * harness shape directly so a promoted round still shows when it was applied.
 */
async function readHarnessApplied(path: string): Promise<{ appliedAt: string; rolledBackAt?: string } | undefined> {
	const raw = await readJsonSafe<{ at?: unknown; rolledBackAt?: unknown }>(path);
	if (raw === undefined || typeof raw.at !== "string") return undefined;
	return {
		appliedAt: raw.at,
		...(typeof raw.rolledBackAt === "string" ? { rolledBackAt: raw.rolledBackAt } : {}),
	};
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

/**
 * What a round recorded before `report.json` existed can actually prove.
 *
 * The ledger keeps the score, the two deltas, the gate reason and the contrast,
 * but not the per-task pass counts, so the old handler filled the summary with
 * zeros and the UI showed "0.0% vs 0.0%" next to "wins: 1 < 2" — numbers that
 * were never measured. Returning `null` lets the UI say "no report for this
 * round" instead of inventing a measurement.
 */
interface LedgerEvidence {
	score: number;
	deltaS: number;
	deltaC: number;
	reason: string;
	contrast?: string;
	components: string[];
	round: number;
}

/**
 * `report.json` is written by the harness path, which adds fork-only fields on
 * top of the vendored `ImprovementReport` (partial-credit bookkeeping). Reading
 * it through the narrower type would drop them from the response.
 */
type HarnessReportFile = ImprovementReport & { partialCases?: number; hurtRate?: number };

function summaryLite(report: ImprovementReport): SummaryLite {
	const summary = report.summary ?? EMPTY_SUMMARY;
	return {
		tasks: summary.tasks ?? 0,
		runs: summary.runs ?? 0,
		baselinePassRate: summary.baselinePassRate ?? 0,
		candidatePassRate: summary.candidatePassRate ?? 0,
		wins: summary.wins ?? 0,
		regressions: summary.regressions ?? 0,
		complete: summary.complete === true,
		missingRuns: summary.missingRuns ?? 0,
	};
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const id = url.searchParams.get("id");
	const dir = rsiDir();
	try {
		if (id !== null && id.length > 0) {
			if (!ID.test(id)) validateImprovementId(id);
			const paths = isHarnessId(id) ? harnessPaths(dir, id) : improvementPaths(dir, id);
			// The harness applied record has its own shape (`at`+`components`), which
			// the vendored reader rejects with a parse error; reading it through
			// `readApplied` made one promoted harness round fail the whole list and
			// its own detail with 500.
			const applied = isHarnessId(id) ? undefined : await readApplied(paths.appliedPath);
			const [report, baseline, candidate] = await Promise.all([
				readJsonSafe<HarnessReportFile>(paths.reportJson),
				readTextSafe(paths.baselinePath),
				readTextSafe(paths.candidatePath),
			]);
			if (report === undefined) {
				// Rounds recorded before report.json was written still have a ledger
				// entry plus baseline/candidate bundles; show them instead of 404.
				const entry = isHarnessId(id) ? await findLedgerEntry(dir, id) : undefined;
				if (entry === undefined) return errorResponse(`no report for ${id}`, 404);
				const diff = baseline !== undefined && candidate !== undefined ? lineDiff(baseline, candidate) : [];
				const ledger: LedgerEvidence = {
					score: entry.score,
					deltaS: entry.deltaS,
					deltaC: entry.deltaC,
					reason: entry.reason,
					components: entry.components,
					round: entry.round,
					...(entry.contrast === undefined ? {} : { contrast: entry.contrast }),
				};
				return NextResponse.json({
					id,
					createdAt: entry.createdAt,
					status: entry.accepted ? "applied" : "rejected",
					skill: entry.components.join(", "),
					skillPath: "",
					runs: 0,
					tasks: 0,
					estimatedCalls: 0,
					actualCalls: entry.deltaC,
					durationMs: 0,
					forced: false,
					// Deliberately null, not zeros: this round has no measurement on
					// disk, and a fabricated 0.0% reads as "both arms scored zero".
					summary: null,
					tasksDetail: [],
					gate: { promote: entry.accepted, reason: entry.reason },
					errors: [],
					baseline: baseline ?? "",
					candidate: candidate ?? "",
					diff,
					applied: null,
					ledgerOnly: true,
					ledger,
				});
			}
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
				...(report.partialCases === undefined ? {} : { partialCases: report.partialCases }),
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
						? (isHarnessId(id) ? (await readHarnessApplied(paths.appliedPath)) ?? null : null)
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
		const ledger = await readLedgerMap(dir);
		for (const name of names) {
			if (!ID.test(name)) continue;
			const report = await readJsonSafe<ImprovementReport>(join(dir, "improvements", name, "report.json"));
			const appliedPath = join(dir, "improvements", name, "applied.json");
			const applied: AppliedRecord | undefined = isHarnessId(name) ? undefined : await readApplied(appliedPath);
			const appliedView =
				applied === undefined
					? (isHarnessId(name) ? (await readHarnessApplied(appliedPath)) ?? null : null)
					: { appliedAt: applied.appliedAt, rolledBackAt: applied.rolledBackAt };
			if (report === undefined) {
				// Pre-report.json harness rounds: the ledger still carries the verdict.
				const entry = ledger.get(name);
				if (entry === undefined) continue;
				items.push({
					id: name,
					status: entry.accepted ? "applied" : "rejected",
					skill: entry.components.join(", "),
					skillPath: "",
					createdAt: entry.createdAt,
					gate: { promote: entry.accepted, reason: entry.reason },
					summary: EMPTY_SUMMARY,
					applied: appliedView,
				});
				continue;
			}
			items.push({
				id: report.id,
				status: report.status,
				skill: report.skill,
				skillPath: report.skillPath,
				createdAt: report.createdAt,
				gate: report.gate ?? { promote: false, reason: "" },
				summary: summaryLite(report),
				applied: appliedView,
			});
		}
		items.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
		return NextResponse.json({ items });
	} catch (error) {
		return errorResponse(messageOf(error), 500);
	}
}
