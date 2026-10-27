import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experienceFilePath, loadExperiences } from "../store.ts";
import type { Experience } from "../types.ts";
import { evaluateCheck } from "./checks.ts";
import type { ImproveConfig } from "./config.ts";
import { loadEvalTasks } from "./evalset.ts";
import { decideImprovement } from "./gate.ts";
import {
	AppliedUnrecordedError,
	applyCandidate,
	improvementPaths,
	newImprovementId,
	prepareImprovement,
	writeJsonAtomic,
	writeTextAtomic,
} from "./promote.ts";
import { renderBlockBody, selectProposalItems } from "./proposal.ts";
import { hashText, replaceManagedBlock, resolveSkill } from "./skill-block.ts";
import type {
	EvalTask,
	ImprovementReport,
	ImprovementSummary,
	ImprovementTaskResult,
	Judge,
	ReplayRunner,
} from "./types.ts";

export interface ImproveDeps {
	runner: ReplayRunner;
	judge: Judge;
	now: () => Date;
}

export interface ImproveRequest {
	cwd: string;
	rsiDir: string;
	config: ImproveConfig;
	deps: ImproveDeps;
	skill?: string;
	envSkill?: string;
	proposalOnly?: boolean;
	dryRun?: boolean;
	force?: boolean;
	runs?: number;
	modelAvailable: boolean;
}

export interface ImproveOutcome {
	ok: boolean;
	status: ImprovementReport["status"] | "error";
	message: string;
	report?: ImprovementReport;
	improvementId?: string;
}

class BudgetExceededError extends Error {
	constructor() {
		super("model call budget exceeded");
		this.name = "BudgetExceededError";
	}
}

class TotalTimeoutError extends Error {
	constructor() {
		super("total eval timeout exceeded");
		this.name = "TotalTimeoutError";
	}
}

class FatalRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FatalRunError";
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function estimateImprovementCalls(tasks: number, runs: number, rubricTasks: number): number {
	return 2 * tasks * runs + 2 * runs * rubricTasks;
}

export function clampImprovementRuns(value: number | undefined, fallback: number): number {
	const raw = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
	return Math.min(5, Math.max(1, raw));
}

function errorOutcome(message: string): ImproveOutcome {
	return { ok: false, status: "error", message };
}

function renderMarkdown(report: ImprovementReport): string {
	const lines = [
		`# pi-rsi improvement ${report.id}`,
		"",
		`- status: ${report.status}`,
		`- skill: ${report.skill}`,
		`- path: ${report.skillPath}`,
		`- gate: ${report.gate.promote ? "pass" : "reject"} (${report.gate.reason})`,
		`- runs: ${report.runs}; tasks: ${report.tasks}; actual calls: ${report.actualCalls}; estimated: ${report.estimatedCalls}`,
		`- baseline: ${(report.summary.baselinePassRate * 100).toFixed(1)}%; candidate: ${(report.summary.candidatePassRate * 100).toFixed(1)}%`,
		`- wins: ${report.summary.wins}; regressions: ${report.summary.regressions}; complete: ${report.summary.complete}`,
		"",
		"| task | check | baseline | candidate | win | regression |",
		"| --- | --- | ---: | ---: | --- | --- |",
		...report.tasksDetail.map(
			(task) =>
				`| ${task.id} | ${task.check} | ${task.baselinePasses} | ${task.candidatePasses} | ${task.win} | ${task.regression} |`,
		),
		"",
		"## Errors",
		"",
		...(report.errors.length === 0 ? ["none"] : report.errors.map((error) => `- ${error}`)),
		"",
	];
	return lines.join("\n");
}

async function writeReportFiles(paths: ReturnType<typeof improvementPaths>, report: ImprovementReport): Promise<void> {
	await writeJsonAtomic(paths.reportJson, report);
	await writeTextAtomic(paths.reportMd, renderMarkdown(report));
}

export async function runImprovement(request: ImproveRequest): Promise<ImproveOutcome> {
	const started = Date.now();
	const createdAtDate = request.deps.now();
	const createdAt = createdAtDate.toISOString();
	const runCount = clampImprovementRuns(request.runs, request.config.runs);

	let resolved: Awaited<ReturnType<typeof resolveSkill>>;
	try {
		resolved = await resolveSkill({
			cwd: request.cwd,
			...(request.skill === undefined ? {} : { name: request.skill }),
			...(request.envSkill === undefined ? {} : { envSkill: request.envSkill }),
		});
	} catch (error) {
		return errorOutcome(`skill resolution failed: ${messageOf(error)}`);
	}

	let tasks: EvalTask[];
	try {
		tasks = await loadEvalTasks(join(request.rsiDir, "evals"), request.config.maxTasks);
	} catch (error) {
		return errorOutcome(`eval loading failed: ${messageOf(error)}`);
	}
	if (tasks.length === 0) return errorOutcome("no eval tasks in .pi/rsi/evals");

	let experiences: Experience[];
	try {
		experiences = await loadExperiences(experienceFilePath(request.rsiDir));
	} catch (error) {
		return errorOutcome(`experience loading failed: ${messageOf(error)}`);
	}
	const items = selectProposalItems(experiences, tasks, request.config.maxExperiences);
	if (items.length === 0) return errorOutcome("no experiences relevant to the eval corpus");
	const candidateText = replaceManagedBlock(resolved.text, renderBlockBody(items));
	const baseHash = hashText(resolved.text);
	const candidateHash = hashText(candidateText);
	const id = newImprovementId(createdAtDate);
	const paths = improvementPaths(request.rsiDir, id);
	try {
		await prepareImprovement(paths, resolved.text, candidateText);
	} catch (error) {
		return errorOutcome(`cannot prepare improvement workspace: ${messageOf(error)}`);
	}

	const actualCalls = { value: 0 };
	const rubricTasks = tasks.filter((task) => task.check.type === "model_rubric").length;
	const estimatedCalls = estimateImprovementCalls(tasks.length, runCount, rubricTasks);
	const errors: string[] = [];
	const details: ImprovementTaskResult[] = tasks.map((task) => ({
		id: task.id,
		check: task.check.type,
		baselinePasses: 0,
		candidatePasses: 0,
		win: false,
		regression: false,
		failureReasons: [],
	}));
	const summary: ImprovementSummary = {
		tasks: tasks.length,
		runs: runCount,
		baselinePassRate: 0,
		candidatePassRate: 0,
		wins: 0,
		regressions: 0,
		complete: false,
		missingRuns: tasks.length * runCount * 2,
	};

	const build = (
		status: ImprovementReport["status"],
		gate: { promote: boolean; reason: string },
	): ImprovementReport => ({
		id,
		createdAt,
		status,
		skill: resolved.name,
		skillPath: resolved.path,
		baseHash,
		candidateHash,
		...(request.config.model === undefined ? {} : { model: request.config.model }),
		runs: runCount,
		tasks: tasks.length,
		forced: request.force === true,
		...(request.force === true && tasks.length < request.config.gate.minCases
			? { forcedBy: "min-cases" as const }
			: {}),
		estimatedCalls,
		actualCalls: actualCalls.value,
		durationMs: Date.now() - started,
		tasksDetail: details,
		summary,
		gate,
		errors,
	});

	const save = async (report: ImprovementReport, ok: boolean, message: string): Promise<ImproveOutcome> => {
		try {
			await writeReportFiles(paths, report);
		} catch (error) {
			return {
				ok: false,
				status: "error",
				message: `report write failed: ${messageOf(error)}`,
				report,
				improvementId: id,
			};
		}
		return { ok, status: report.status, message, report, improvementId: id };
	};

	if (request.proposalOnly === true) {
		const gate = { promote: false, reason: "proposal-only" };
		return save(
			build("proposal-only", gate),
			true,
			`Proposal ${id}: ${items.length} items across ${tasks.length} eval tasks; no model calls`,
		);
	}

	if (tasks.length < request.config.gate.minCases && request.force !== true) {
		const gate = decideImprovement(summary, request.config.gate, { force: false });
		return save(build("rejected", gate), false, `Rejected ${id}: ${gate.reason}`);
	}
	if (estimatedCalls > request.config.maxCalls) {
		const gate = {
			promote: false,
			reason: `budget: ${estimatedCalls} calls > ${request.config.maxCalls}`,
		};
		return save(build("rejected", gate), false, `Rejected ${id}: ${gate.reason}`);
	}
	if (rubricTasks > 0 && !request.modelAvailable) {
		const gate = { promote: false, reason: "no judge model available" };
		return save(build("rejected", gate), false, `Rejected ${id}: ${gate.reason}`);
	}

	const deadline = started + request.config.totalTimeoutMs;
	let judged = 0;
	let fatal: string | undefined;
	let totalTimedOut = false;
	let budgetExceeded = false;

	const spend = (): void => {
		if (actualCalls.value >= request.config.maxCalls) {
			budgetExceeded = true;
			throw new BudgetExceededError();
		}
		actualCalls.value += 1;
	};
	const budgetedJudge: Judge = {
		async judge(judgeRequest) {
			spend();
			return request.deps.judge.judge(judgeRequest);
		},
	};

	const runArm = async (
		task: EvalTask,
		detail: ImprovementTaskResult,
		arm: "baseline" | "candidate",
		run: number,
	): Promise<void> => {
		if (Date.now() > deadline) {
			totalTimedOut = true;
			throw new TotalTimeoutError();
		}
		spend();
		const workspace = task.cwd === undefined ? await mkdtemp(join(tmpdir(), "pi-rsi-eval-")) : undefined;
		try {
			const cwd = workspace ?? task.cwd;
			if (cwd === undefined) throw new Error("missing eval cwd");
			const remaining = Math.max(1, deadline - Date.now());
			const timeoutMs = Math.max(1, Math.min(task.timeoutMs ?? request.config.timeoutMs, remaining));
			const outcome = await request.deps.runner.run({
				prompt: task.prompt,
				skillPath: arm === "baseline" ? paths.baselinePath : paths.candidatePath,
				cwd,
				timeoutMs,
				...(request.config.model === undefined ? {} : { model: request.config.model }),
			});
			if (outcome.spawnError !== undefined) {
				fatal = outcome.spawnError;
				throw new FatalRunError(outcome.spawnError);
			}
			const verdict = await evaluateCheck(task, outcome, budgetedJudge);
			judged += 1;
			if (verdict.pass) {
				if (arm === "baseline") detail.baselinePasses += 1;
				else detail.candidatePasses += 1;
			} else if (detail.failureReasons.length < 5) {
				detail.failureReasons.push(`${arm}#${run}: ${verdict.reason}`.slice(0, 300));
			}
			if (verdict.judgeError === true) {
				errors.push(`judge ${task.id}: ${verdict.reason}`.slice(0, 300));
			}
		} finally {
			if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
		}
	};

	outer: for (let index = 0; index < tasks.length; index += 1) {
		const task = tasks[index] as EvalTask;
		const detail = details[index] as ImprovementTaskResult;
		for (let run = 1; run <= runCount; run += 1) {
			for (const arm of ["baseline", "candidate"] as const) {
				try {
					await runArm(task, detail, arm, run);
				} catch (error) {
					if (error instanceof BudgetExceededError) {
						errors.push(`budget exceeded at task ${task.id}`);
						break outer;
					}
					if (error instanceof TotalTimeoutError) {
						errors.push(`total timeout at task ${task.id}`);
						break outer;
					}
					fatal = messageOf(error);
					errors.push(`fatal: ${fatal}`);
					break outer;
				}
			}
		}
	}

	const threshold = Math.ceil(runCount / 2);
	let baselineTotal = 0;
	let candidateTotal = 0;
	for (const detail of details) {
		detail.win = detail.candidatePasses - detail.baselinePasses >= threshold;
		detail.regression = detail.baselinePasses - detail.candidatePasses >= threshold;
		baselineTotal += detail.baselinePasses;
		candidateTotal += detail.candidatePasses;
	}
	const totalExpected = tasks.length * runCount;
	const expectedChecks = totalExpected * 2;
	summary.baselinePassRate = totalExpected === 0 ? 0 : baselineTotal / totalExpected;
	summary.candidatePassRate = totalExpected === 0 ? 0 : candidateTotal / totalExpected;
	summary.wins = details.filter((detail) => detail.win).length;
	summary.regressions = details.filter((detail) => detail.regression).length;
	summary.complete = fatal === undefined && !totalTimedOut && !budgetExceeded && judged === expectedChecks;
	summary.missingRuns = Math.max(0, expectedChecks - judged);

	const gate = decideImprovement(summary, request.config.gate, { force: request.force });
	let status: ImprovementReport["status"] = request.dryRun === true ? "dry-run" : "rejected";
	let appliedHash: string | undefined;
	if (gate.promote && request.dryRun !== true) {
		try {
			appliedHash = await applyCandidate({
				paths,
				id,
				skillRoot: resolved.root,
				skillPath: resolved.path,
				baseHash,
				candidateText,
				candidateHash,
				now: request.deps.now(),
			});
			status = "applied";
		} catch (error) {
			if (error instanceof AppliedUnrecordedError) {
				appliedHash = error.appliedHash;
				status = "applied-unrecorded";
				errors.push(error.message);
			} else {
				status = "rejected";
				errors.push(`apply failed: ${messageOf(error)}`);
			}
		}
	}

	const report = build(status, gate);
	if (appliedHash !== undefined) report.appliedHash = appliedHash;
	const ok = status === "applied" || status === "applied-unrecorded" || status === "dry-run";
	const message =
		status === "applied"
			? `Applied ${id}: ${gate.reason}`
			: status === "applied-unrecorded"
				? `Applied ${id} but the record failed; inspect the report before rollback`
				: status === "dry-run"
					? `Dry run ${id}: ${gate.reason}`
					: `Rejected ${id}: ${gate.reason}`;
	return save(report, ok, message);
}
