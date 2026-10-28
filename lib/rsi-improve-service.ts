import { completeRsiText } from "./rsi-completion";
import { effectiveRsiSettings } from "./rsi-config";
import { openRsiCompletion } from "./rsi-runtime";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay";
import { createJudge } from "./pi-rsi/improve/judge";
import { runImprovement } from "./pi-rsi/improve/run";
import type { ImprovementReport } from "./pi-rsi/improve/types";

/**
 * The improve pipeline as both the HTTP route and the scheduler need it:
 * resolve the RSI settings, wire the replay runner and judge, and run.
 *
 * Keeping this out of the route means an unattended scheduled run performs the
 * exact same gated flow as clicking "Improve" in the settings panel — one
 * implementation, so the two can never drift.
 */
export interface ImproveRunOptions {
	/** RSI data directory (reports, evals, applied records). */
	dir: string;
	/** Project folder whose `.pi/skills` is being improved. */
	cwd: string;
	skill?: string;
	runs?: number;
	proposalOnly?: boolean;
	dryRun?: boolean;
	force?: boolean;
}

export interface ImproveRunResult {
	ok: boolean;
	status: string;
	message: string;
	improvementId?: string;
	report?: ImprovementReport;
}

function judgeFor(
	completion: NonNullable<Awaited<ReturnType<typeof openRsiCompletion>>>,
	model: string | undefined,
	timeoutMs: number,
) {
	return createJudge(
		{
			complete: (prompt, judgeOptions) =>
				completeRsiText(completion.runtime, completion.model, {
					systemPrompt: "You grade agent eval output. Return only the requested JSON object.",
					prompt,
					maxTokens: 400,
					temperature: 0,
					signal: AbortSignal.timeout(judgeOptions.timeoutMs),
				}).then((text) => ({ text })),
		},
		{ ...(model === undefined ? {} : { model }), timeoutMs },
	);
}

export async function runImproveForProject(options: ImproveRunOptions): Promise<ImproveRunResult> {
	const settings = effectiveRsiSettings(options.dir);
	const proposalOnly = options.proposalOnly === true;
	const completion = proposalOnly
		? undefined
		: await openRsiCompletion(settings.improve.model ?? settings.config.model);
	const replay = chooseReplayStrategy({
		env: process.env,
		dataDir: options.dir,
		filePiBin: settings.file.improve?.piBin,
	});
	const runner = createReplayRunnerFor(replay);
	const judge = completion === undefined
		? {
				async judge() {
					return { pass: false, reason: "no judge model available", error: "network" as const };
				},
			}
		: judgeFor(completion, settings.improve.model, settings.improve.timeoutMs);

	const outcome = await runImprovement({
		cwd: options.cwd,
		rsiDir: options.dir,
		config: settings.improve,
		deps: { runner, judge, now: () => new Date() },
		...(options.skill === undefined ? {} : { skill: options.skill }),
		...(process.env.PI_RSI_SKILL === undefined ? {} : { envSkill: process.env.PI_RSI_SKILL }),
		proposalOnly,
		dryRun: options.dryRun === true,
		force: options.force === true,
		...(options.runs === undefined ? {} : { runs: options.runs }),
		modelAvailable: completion !== undefined,
	});

	return {
		ok: outcome.ok,
		status: outcome.status,
		message: outcome.message,
		...(outcome.improvementId === undefined ? {} : { improvementId: outcome.improvementId }),
		...(outcome.report === undefined ? {} : { report: outcome.report }),
	};
}
