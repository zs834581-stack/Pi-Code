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
	GuardrailContext,
	GuardrailResult,
	ImprovementControl,
	ImprovementIdentity,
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
	/**
	 * R12 — injected guardrail (CheckSurface + Novelty). The engine defines the
	 * hook; the fork layer supplies the implementation, keeping the vendored tree
	 * self-contained. Optional so proposal-only / smoke callers stay unchanged.
	 */
	guardrail?: (context: GuardrailContext) => Promise<GuardrailResult> | GuardrailResult;
}

export interface ImproveRequest {
	cwd: string;
	rsiDir: string;
	config: ImproveConfig;
	deps: ImproveDeps;
	skill?: string;
	envSkill?: string;
	/** Explicit skills root, e.g. the agent's user-level skills dir for global scope. */
	skillsRoot?: string;
	proposalOnly?: boolean;
	dryRun?: boolean;
	force?: boolean;
	runs?: number;
	modelAvailable: boolean;
	/** R11 — full skill text of a chosen parent version to branch the proposal from. */
	parentBaselineText?: string;
	/** R11 — parent improvement id, recorded in the report for genealogy. */
	parentImprovementId?: string;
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

/**
 * Aggregate pass counts into an `ImprovementSummary`. Split out so the feedback
 * (train + gate) and held-out (sealed) sets can be summarised independently from
 * the same `details` rows — the sealed set is reported, never gated.
 */
function summarize(
	details: readonly ImprovementTaskResult[],
	runCount: number,
	totalTasks: number,
	judged: number,
	complete: boolean,
): ImprovementSummary {
	const threshold = Math.ceil(runCount / 2);
	let baselineTotal = 0;
	let candidateTotal = 0;
	for (const detail of details) {
		detail.win = detail.candidatePasses - detail.baselinePasses >= threshold;
		detail.regression = detail.baselinePasses - detail.candidatePasses >= threshold;
		baselineTotal += detail.baselinePasses;
		candidateTotal += detail.candidatePasses;
	}
	const totalExpected = totalTasks * runCount;
	const expectedChecks = totalExpected * 2;
	return {
		tasks: totalTasks,
		runs: runCount,
		baselinePassRate: totalExpected === 0 ? 0 : baselineTotal / totalExpected,
		candidatePassRate: totalExpected === 0 ? 0 : candidateTotal / totalExpected,
		wins: details.filter((detail) => detail.win).length,
		regressions: details.filter((detail) => detail.regression).length,
		complete,
		missingRuns: Math.max(0, expectedChecks - judged),
	};
}

function controlRunsFromEnv(): number {
	const raw = process.env.PI_RSI_EVAL_CONTROL_RUNS;
	if (raw === undefined) return 0;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value)) return 0;
	return Math.min(20, Math.max(0, value));
}

/** Stable label for the replay runner, used in run provenance (identity). */
function runtimeLabel(): string {
	const bin = process.env.PI_RSI_PI_BIN ?? "";
	return bin.length > 0 && bin !== "pi" ? "in-process" : "pi-cli";
}

/**
 * Provenance bundle: enough to decide whether two runs are comparable. Two runs
 * measured under a different eval corpus, gate policy, judge model or runtime
 * must never be compared as if they were the same experiment.
 */
function computeIdentity(
	tasks: readonly EvalTask[],
	config: ImproveConfig,
	judgeModel: string | undefined,
	runtime: string,
	createdAt: string,
): ImprovementIdentity {
	const corpus = tasks
		.map((task) => `${task.id}|${task.prompt}|${task.check.type}|${task.split ?? "train"}`)
		.sort()
		.join("\n");
	const gatePolicy = JSON.stringify(config.gate);
	return {
		evalSetHash: hashText(corpus),
		gateConfigHash: hashText(gatePolicy),
		judgeModel,
		runtime,
		createdAt,
	};
}

/**
 * Noise baseline: run the *unmodified* baseline skill `runCount` times over the
 * feedback tasks and return the distribution of baseline pass rate. A candidate
 * gain below a few standard deviations of this is run-to-run noise, not a real
 * improvement. Opt-in via `PI_RSI_EVAL_CONTROL_RUNS`; costs `runCount * tasks`
 * extra baseline evaluations.
 */
async function measureControlRuns(
	feedbackTasks: readonly EvalTask[],
	runCount: number,
	paths: ReturnType<typeof improvementPaths>,
	runner: ReplayRunner,
	judge: Judge,
	deadline: number,
	errors: string[],
	model: string | undefined,
): Promise<ImprovementControl> {
	const rates: number[] = [];
	for (let round = 0; round < runCount; round += 1) {
		let passes = 0;
		let total = 0;
		for (const task of feedbackTasks) {
			if (Date.now() > deadline) {
				errors.push(`control run ${round + 1}/${runCount} hit total timeout`);
				break;
			}
			const cwd = task.cwd ?? (await mkdtemp(join(tmpdir(), "pi-rsi-ctrl-")));
			const timeoutMs = Math.max(1, Math.min(task.timeoutMs ?? 120_000, Math.max(1, deadline - Date.now())));
			try {
				const outcome = await runner.run({
					prompt: task.prompt,
					skillPath: paths.baselinePath,
					cwd,
					timeoutMs,
					...(model === undefined ? {} : { model }),
				});
				const verdict = await judge.judge({ task, stdout: outcome.stdout, exitCode: outcome.exitCode, timedOut: outcome.timedOut });
				total += 1;
				if (verdict.pass) passes += 1;
			} catch (error) {
				errors.push(`control ${task.id}: ${messageOf(error)}`.slice(0, 300));
			} finally {
				if (task.cwd === undefined) await rm(cwd, { recursive: true, force: true });
			}
		}
		rates.push(total === 0 ? 0 : passes / total);
	}
	const mean = rates.reduce((sum, value) => sum + value, 0) / (rates.length || 1);
	const variance = rates.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (rates.length || 1);
	return { runs: runCount, mean, stddev: Math.sqrt(variance) };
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
			...(request.skillsRoot === undefined ? {} : { skillsRoot: request.skillsRoot }),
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

	// Provenance split: `sealed` tasks are held out (measured, never gated). The
	// feedback set (train + gate) is what the gate actually decides on.
	const feedbackTasks = tasks.filter((task) => task.split !== "sealed");
	const sealedTasks = tasks.filter((task) => task.split === "sealed");

	let experiences: Experience[];
	try {
		experiences = await loadExperiences(experienceFilePath(request.rsiDir));
	} catch (error) {
		return errorOutcome(`experience loading failed: ${messageOf(error)}`);
	}
	const items = selectProposalItems(experiences, tasks, request.config.maxExperiences);
	if (items.length === 0) return errorOutcome("no experiences relevant to the eval corpus");
	// R11 — a selected parent version supplies the skill skeleton the candidate is
	// built from. `baseHash` still hashes the on-disk skill (applyCandidate's race
	// guard); `baselineText` becomes baseline.md and the candidate's frame. With
	// no parent this is exactly the previous behaviour (resolved.text).
	const baselineText = request.parentBaselineText ?? resolved.text;
	const candidateText = replaceManagedBlock(baselineText, renderBlockBody(items));
	const baseHash = hashText(resolved.text);
	const baselineHash = hashText(baselineText);
	const candidateHash = hashText(candidateText);
	const id = newImprovementId(createdAtDate);
	const paths = improvementPaths(request.rsiDir, id);
	try {
		await prepareImprovement(paths, baselineText, candidateText);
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
		split: task.split,
		baselinePasses: 0,
		candidatePasses: 0,
		win: false,
		regression: false,
		failureReasons: [],
	}));
	let summary: ImprovementSummary = {
		tasks: tasks.length,
		runs: runCount,
		baselinePassRate: 0,
		candidatePassRate: 0,
		wins: 0,
		regressions: 0,
		complete: false,
		missingRuns: tasks.length * runCount * 2,
	};
	// Cheap, computed once so even a proposal-only report carries provenance.
	const identity = computeIdentity(tasks, request.config, request.config.model, runtimeLabel(), createdAt);
	let sealedSummary: ImprovementSummary | undefined;
	let sealedDetail: ImprovementTaskResult[] | undefined;
	let control: ImprovementControl | undefined;
	// R12 — computed immediately before the gate decision; reported on the run.
	let guardrail: GuardrailResult | undefined;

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
		sealedSummary,
		sealedDetail,
		identity,
		control,
		guardrail,
		...(request.parentImprovementId === undefined ? {} : { parentId: request.parentImprovementId }),
		...(baselineText === resolved.text ? {} : { baselineHash }),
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
	let sealedJudged = 0;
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

	// Noise baseline: measure the unmodified skill's pass-rate variance so a small
	// candidate gain can be judged against run-to-run noise, not just against zero.
	// Opt-in via PI_RSI_EVAL_CONTROL_RUNS; off by default to avoid the extra cost.
	const controlRuns = controlRunsFromEnv();
	if (controlRuns > 0 && request.modelAvailable && feedbackTasks.length > 0) {
		try {
			control = await measureControlRuns(
				feedbackTasks,
				controlRuns,
				paths,
				request.deps.runner,
				budgetedJudge,
				deadline,
				errors,
				request.config.model,
			);
		} catch (error) {
			errors.push(`control measurement failed: ${messageOf(error)}`.slice(0, 300));
		}
	}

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
			if (task.split === "sealed") sealedJudged += 1;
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

	// Summarise the feedback set (train + gate) and the held-out set (sealed)
	// independently. Only the feedback summary gates promotion; the sealed summary
	// is reported for honesty about generalisation.
	const feedbackDetails = details.filter((detail) => detail.split !== "sealed");
	const sealedDetails = details.filter((detail) => detail.split === "sealed");
	const feedbackJudged = judged - sealedJudged;
	const feedbackComplete =
		fatal === undefined && !totalTimedOut && !budgetExceeded && feedbackJudged === feedbackTasks.length * runCount * 2;
	const sealedComplete =
		sealedTasks.length === 0 ||
		(fatal === undefined && !totalTimedOut && !budgetExceeded && sealedJudged === sealedTasks.length * runCount * 2);

	summary = summarize(feedbackDetails, runCount, feedbackTasks.length, feedbackJudged, feedbackComplete);
	sealedSummary =
		sealedTasks.length === 0 ? undefined : summarize(sealedDetails, runCount, sealedTasks.length, sealedJudged, sealedComplete);
	sealedDetail = sealedTasks.length === 0 ? undefined : sealedDetails;

	// R12 — run the injected guardrail (declared surface + novelty) before the
	// gate. The callback may read recent candidates from rsiDir; a thrown error is
	// recorded as a rejection rather than silently bypassing the check.
	if (request.deps.guardrail !== undefined) {
		try {
			guardrail = await request.deps.guardrail({
				baselineText,
				candidateText,
				rsiDir: request.rsiDir,
				improvementId: id,
			});
		} catch (error) {
			guardrail = { ok: false, reason: `guardrail error: ${messageOf(error)}` };
		}
	}

	const gate = decideImprovement(summary, request.config.gate, { force: request.force, control, guardrail });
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
