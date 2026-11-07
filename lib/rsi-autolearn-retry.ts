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
import { hasEvalTasks } from "./rsi-eval-ingest";
import {
	executeAutoLearnAction,
	isAutoLearnFailure,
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
	clearRetryJob,
	defaultRetryQueueIO,
	drainRetryQueue,
	mutateRetryQueue,
	resolveRetryQueueOptions,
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
}

function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function recordOutcome(dir: string, ruleId: string, outcome: AutoLearnOutcome, deps: AutoLearnRetryDeps): void {
	try {
		if (deps.actionDeps === undefined) {
			recordAutoLearnOutcome(dir, ruleId, outcome);
		} else {
			recordAutoLearnOutcome(dir, ruleId, outcome, new Date(), {
				loadState: deps.actionDeps.loadState,
				saveState: deps.actionDeps.saveState,
			});
		}
	} catch {
		// Status bookkeeping must never turn a recovery into a session error.
	}
}

function enqueueRuleFailure(
	dir: string,
	rule: RsiAutoLearnRule,
	ctx: Pick<RuleContext, "cwd" | "sessionId">,
	message: string,
	deps: AutoLearnRetryDeps,
): void {
	const io = deps.io ?? defaultRetryQueueIO;
	const options = resolveRetryQueueOptions(deps.options);
	try {
		mutateRetryQueue(dir, (queue) => upsertRetryFailure(queue, {
			rule,
			cwd: ctx.cwd,
			...(ctx.sessionId.length > 0 ? { sessionId: ctx.sessionId } : {}),
			lastError: message,
		}, io.now(), options), io, options);
	} catch {
		// A full disk must not break the session that failed in the first place.
	}
}

function clearRuleRetry(dir: string, ruleId: string, deps: AutoLearnRetryDeps): void {
	const io = deps.io ?? defaultRetryQueueIO;
	const options = resolveRetryQueueOptions(deps.options);
	try {
		mutateRetryQueue(dir, (queue) => clearRetryJob(queue, ruleId), io, options);
	} catch {
		// best effort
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
		recordOutcome(ctx.dir, rule.id, { status: "error", summary: message }, deps);
		enqueueRuleFailure(ctx.dir, rule, ctx, message, deps);
		return { ran: true, detail: { error: message } };
	}
	if (!result.ran) return result;
	const outcome = summarizeAutoLearnOutcome(result.detail);
	if (isAutoLearnFailure(result.detail)) {
		enqueueRuleFailure(ctx.dir, rule, ctx, `${outcome.status}: ${outcome.summary}`, deps);
	} else {
		// A later healthy round proves the fault cleared; drop its backlog.
		clearRuleRetry(ctx.dir, rule.id, deps);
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
	return drainRetryQueue(dir, {
		io,
		...(deps.options === undefined ? {} : { options: deps.options }),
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
			if (disabled.has(job.rule.id)) {
				// The operator turned the rule off: do not resurrect it from a
				// stale queue entry, but keep the status line honest.
				recordOutcome(dir, job.rule.id, {
					status: "skipped",
					summary: "rule disabled; dropped from retry queue",
				}, deps);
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
				cwd: job.cwd.length > 0 ? job.cwd : cwd,
				sessionId: job.sessionId ?? "",
				hasEvals,
				now: new Date(),
			};
			const detail = deps.actionDeps === undefined
				? await executeAutoLearnAction(job.rule, ctx)
				: await executeAutoLearnAction(job.rule, ctx, deps.actionDeps);
			if (isAutoLearnFailure(detail)) {
				const outcome = summarizeAutoLearnOutcome(detail);
				throw new Error(`${outcome.status}: ${outcome.summary}`);
			}
			recordOutcome(dir, job.rule.id, summarizeAutoLearnOutcome(detail), deps);
		},
	});
}
