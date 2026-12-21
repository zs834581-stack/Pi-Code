/**
 * Wire the durable retry queue into the auto-learn flywheel (fork glue).
 *
 * `runAutoLearnRule` stays the single implementation of guardrails + dispatch.
 * This module wraps it: a failed round is persisted, a healthy round clears its
 * backlog, and `drainAutoLearnRetries` replays due entries through the very same
 * `executeAutoLearnAction` the original round used. Retries deliberately skip
 * cooldown/max-per-day guardrails — those bound *new* unattended rounds, and
 * applying them to a recovery would silently postpone it forever. Bounds for
 * recovery live in the queue (attempts, backoff, lease, batch size).
 */
import { dedupeEvalTasks, hasEvalTasks, listEvalTasksSafe } from "./rsi-eval-ingest";
import { effectiveRsiSettings, skillsRootFor } from "./rsi-config";
import {
	autoLearnScopeCwd,
	executeAutoLearnAction,
	isAutoLearnFailure,
	isPermanentAutoLearnMessage,
	isRetryableAutoLearnFailure,
	recordAutoLearnOutcome,
	runAutoLearnRule,
	summarizeAutoLearnOutcome,
	type AutoLearnActionResult,
	type AutoLearnDeps,
	type AutoLearnOutcome,
	type RsiAutoLearnConfig,
	type RsiAutoLearnRule,
	type RuleContext,
} from "./rsi-autolearn";
import {
	autoReviveHealedDeadJobs,
	clearRetryJob,
	defaultRetryQueueIO,
	drainRetryQueue,
	mutateRetryQueue,
	resolveRetryQueueOptions,
	retryKeyFor,
	upsertRetryFailure,
	type RetryDrainResult,
	type RetryQueueIO,
	type RetryQueueOptions,
} from "./rsi-retry-queue";

export interface AutoLearnRetryDeps {
	io?: RetryQueueIO;
	options?: Partial<RetryQueueOptions>;
	/** Injected by tests; production uses the real action dependencies. */
	actionDeps?: AutoLearnDeps;
	hasEvals?: (dir: string) => Promise<boolean>;
	/** Whether the eval set can be read and de-duplicated into usable cases. */
	evalHealthy?: (dir: string) => Promise<boolean>;
}

/**
 * Fault classes this build fixed at the source. A `dead` entry carrying one of
 * these is a leftover from an older install, not a still-broken dataset:
 *   - eval overflow: the loader no longer has a physical line cap;
 *   - total timeout: the harness now fits the scored set to the wall clock,
 *     so a replay no longer re-runs an oversized round until it exhausts;
 *   - scratch cleanup (`EBUSY ... rmdir ...rsi-eval-`): a replay could hold a
 *     handle past its case, and the resulting `rm` failure aborted an otherwise
 *     scored round. Cleanup now never throws (the scratch copy is disposable),
 *     so this dead entry is a leftover, not a measurement failure.
 * Resource faults are included deliberately: with the one-shot revival of the
 * first version, an install that spent its single chance on eval overflow was
 * stranded the next time a (different) healed fault exhausted the queue.
 *   - wrapper mislabelling: older builds reported a completed, gate-rejected
 *     round as `error: recursive harness run: 0/N step(s) promoted`. The
 *     wrapper now carries the real `last.status`, and the eval store is
 *     healthy, so a dead entry with this shape is a leftover, not a broken
 *     dataset. A genuinely unmeasurable set is caught by the eval-health probe.
 */
export const HEALED_AUTOLEARN_FAULT =
	/eval task count exceeds maximum|total timeout after \d+ms|EBUSY: resource busy or locked, (?:rmdir|unlink|open) [^\n]*rsi-eval-|recursive harness run: \d+\/\d+ step\(s\) promoted/i;

async function defaultEvalHealthy(dir: string): Promise<boolean> {
	try {
		return dedupeEvalTasks(await listEvalTasksSafe(dir)).length > 0;
	} catch {
		return false;
	}
}

function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function recordOutcome(
	dir: string,
	ruleId: string,
	outcome: AutoLearnOutcome,
	deps: AutoLearnRetryDeps,
	cwd?: string,
): void {
	try {
		if (deps.actionDeps === undefined) {
			// `undefined` keeps `recordAutoLearnOutcome`'s own default deps.
			recordAutoLearnOutcome(dir, ruleId, outcome, new Date(), undefined, cwd);
		} else {
			recordAutoLearnOutcome(dir, ruleId, outcome, new Date(), {
				loadState: deps.actionDeps.loadState,
				saveState: deps.actionDeps.saveState,
			}, cwd);
		}
	} catch (error) {
		// Status bookkeeping must never turn a recovery into a session error,
		// but swallowing it hid a failed state write from every diagnosis.
		console.warn(`[rsi] failed to record retry outcome for ${ruleId}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function enqueueRuleFailure(
	dir: string,
	rule: RsiAutoLearnRule,
	ctx: Pick<RuleContext, "cwd" | "skillCwd" | "sessionId">,
	message: string,
	permanent: boolean,
	deps: AutoLearnRetryDeps,
): void {
	const io = deps.io ?? defaultRetryQueueIO;
	const options = resolveRetryQueueOptions(deps.options);
	try {
		mutateRetryQueue(dir, (queue) => upsertRetryFailure(queue, {
			rule,
			// One entry per project, not per session folder: sessions mapped onto
			// the same configured `skillCwd` replay the same improve round.
			cwd: autoLearnScopeCwd(ctx.cwd, ctx.skillCwd),
			...(ctx.sessionId.length > 0 ? { sessionId: ctx.sessionId } : {}),
			lastError: message,
			...(permanent ? { permanent: true } : {}),
		}, io.now(), options), io, options);
	} catch (error) {
		// A full disk must not break the session that failed in the first place.
		console.warn(`[rsi] failed to enqueue retry for ${rule.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function clearRuleRetry(dir: string, ruleId: string, cwd: string, deps: AutoLearnRetryDeps): void {
	const io = deps.io ?? defaultRetryQueueIO;
	const options = resolveRetryQueueOptions(deps.options);
	try {
		// Scoped key: a healthy round in this project must not clear another
		// project's failed entry for the same rule.
		mutateRetryQueue(dir, (queue) => clearRetryJob(queue, retryKeyFor(ruleId, cwd)), io, options);
	} catch (error) {
		console.warn(`[rsi] failed to clear retry entry for ${ruleId}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Run one lifecycle-triggered rule and keep the durable queue in sync.
 * Never throws: unattended work must not surface as a session error.
 */
export async function runAutoLearnRuleWithRetry(
	rule: RsiAutoLearnRule,
	config: RsiAutoLearnConfig,
	ctx: RuleContext,
	deps: AutoLearnRetryDeps = {},
): Promise<AutoLearnActionResult> {
	let result: AutoLearnActionResult;
	try {
		result = deps.actionDeps === undefined
			? await runAutoLearnRule(rule, config, ctx)
			: await runAutoLearnRule(rule, config, ctx, deps.actionDeps);
	} catch (error) {
		// State I/O or guardrail failure: the action never ran, so it is exactly
		// the kind of transient break the queue exists to survive.
		const message = `auto-learn dispatch failed: ${messageOf(error)}`;
		recordOutcome(
			ctx.dir,
			rule.id,
			{ status: "error", summary: message },
			deps,
			autoLearnScopeCwd(ctx.cwd, ctx.skillCwd),
		);
		// Dispatch/state I/O is the transient class the queue exists for.
		enqueueRuleFailure(ctx.dir, rule, ctx, message, false, deps);
		return { ran: true, detail: { error: message } };
	}
	if (!result.ran) return result;
	const outcome = summarizeAutoLearnOutcome(result.detail);
	if (isAutoLearnFailure(result.detail)) {
		enqueueRuleFailure(
			ctx.dir,
			rule,
			ctx,
			`${outcome.status}: ${outcome.summary}`,
			!isRetryableAutoLearnFailure(result.detail),
			deps,
		);
	} else {
		// A later healthy round proves the fault cleared; drop its backlog.
		clearRuleRetry(ctx.dir, rule.id, autoLearnScopeCwd(ctx.cwd, ctx.skillCwd), deps);
	}
	return result;
}

/**
 * Replay due failures. Called at session start and on every auto-learn event;
 * `drainRetryQueue` serializes concurrent calls and the lease protects crashes.
 */
export async function drainAutoLearnRetries(
	dir: string,
	config: RsiAutoLearnConfig,
	cwd = "",
	deps: AutoLearnRetryDeps = {},
): Promise<RetryDrainResult> {
	const io = deps.io ?? defaultRetryQueueIO;
	const evalSource = deps.hasEvals ?? hasEvalTasks;
	const disabled = new Set(config.rules.filter((rule) => !rule.enabled).map((rule) => rule.id));

	// An older build can leave `improve-on-session` dead on a fault the current
	// code fixed (eval-overflow, or a 30min total timeout from an unplanned
	// scoring set). Once the eval set is usable again, re-queue that entry so the
	// loop resumes without a human trimming the file and clicking retry_now.
	// Revivals are counted, cooldown-limited and capped (see
	// autoReviveHealedDeadJobs); real data faults (invalid JSON, sealed integrity,
	// duplicate ids) are deliberately not healable.
	const resolvedOptions = resolveRetryQueueOptions(deps.options);
	const healthy = deps.evalHealthy ?? defaultEvalHealthy;
	try {
		const hasHealedDead = io.load(dir).jobs.some(
			(job) => job.status === "dead" && HEALED_AUTOLEARN_FAULT.test(job.lastError),
		);
		if (hasHealedDead && (await healthy(dir))) {
			// The per-entry counter dies with the entry; the per-rule lifetime
			// counter is what makes "at most 3 revivals" a real budget. Read and
			// write it inside the queue lock, and take max() — a record left by an
			// older build can already have used revivals this file never saw.
			mutateRetryQueue(dir, (current) => {
				const lifetime = io.loadRevivals?.(dir) ?? {};
				const next = autoReviveHealedDeadJobs(
					current,
					(job) => HEALED_AUTOLEARN_FAULT.test(job.lastError),
					io.now(),
					{},
					(job) => lifetime[job.rule.id] ?? 0,
				).queue;
				for (const before of current.jobs) {
					if (before.status !== "dead") continue;
					const after = next.jobs.find((job) => job.key === before.key);
					if (after?.status === "pending") {
						lifetime[before.rule.id] = Math.max(
							lifetime[before.rule.id] ?? 0,
							after.autoReviveCount ?? 0,
						);
					}
				}
				io.saveRevivals?.(dir, lifetime);
				return next;
			}, io, resolvedOptions);
		}
	} catch {
		// A failed health probe must not block the normal drain.
	}
	return drainRetryQueue(dir, {
		io,
		...(deps.options === undefined ? {} : { options: deps.options }),
		// A replayed deterministic fault must end exactly like a first-round one:
		// exhausted, not one attempt closer to exhausted.
		isPermanentFailure: (error) => isPermanentAutoLearnMessage(error.message),
		// An improve rule with requireEvals must wait for a usable eval set;
		// waiting is not a failed attempt.
		shouldDefer: async (job) => {
			if (job.rule.action !== "improve" || job.rule.requireEvals !== true) return false;
			try {
				return !(await evalSource(dir));
			} catch {
				return true;
			}
		},
		run: async (job) => {
			// Re-derive the same skill context the original round had: a replay
			// without `skillCwd`/`skillsRoot` writes `generate_skill` into the
			// project's `.pi/skills` (a duplicate) and runs `improve` against the
			// session cwd instead of the configured skill workspace.
			const jobCwd = job.cwd.length > 0 ? job.cwd : cwd;
			let skillCwd: string | undefined;
			let skillsRoot: string | undefined;
			try {
				const file = effectiveRsiSettings(dir).file;
				skillCwd = file.skillCwd?.trim() || undefined;
				skillsRoot = skillsRootFor(jobCwd, file);
			} catch {
				// Unreadable config falls back to the session cwd defaults.
			}
			const scopeCwd = autoLearnScopeCwd(jobCwd, skillCwd);
			if (disabled.has(job.rule.id)) {
				// The operator turned the rule off: do not resurrect it from a
				// stale queue entry, but keep the status line honest.
				recordOutcome(dir, job.rule.id, {
					status: "skipped",
					summary: "rule disabled; dropped from retry queue",
				}, deps, scopeCwd);
				return;
			}
			let hasEvals = false;
			try {
				hasEvals = await evalSource(dir);
			} catch {
				// The action itself will report the eval problem if it matters.
			}
			const ctx: RuleContext = {
				dir,
				cwd: jobCwd,
				sessionId: job.sessionId ?? "",
				hasEvals,
				now: new Date(),
				...(skillCwd === undefined ? {} : { skillCwd }),
				...(skillsRoot === undefined ? {} : { skillsRoot }),
			};
			const detail = deps.actionDeps === undefined
				? await executeAutoLearnAction(job.rule, ctx)
				: await executeAutoLearnAction(job.rule, ctx, deps.actionDeps);
			if (isAutoLearnFailure(detail)) {
				const outcome = summarizeAutoLearnOutcome(detail);
				throw new Error(`${outcome.status}: ${outcome.summary}`);
			}
			recordOutcome(dir, job.rule.id, summarizeAutoLearnOutcome(detail), deps, scopeCwd);
		},
	});
}
