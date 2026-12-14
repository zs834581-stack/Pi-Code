import type { Check, EvalTask, Judge, JudgeVerdict, ReplayOutcome } from "./types.ts";

export interface CheckOutcome {
	stdout: string;
	exitCode: number | null;
	timedOut: boolean;
}

export interface CheckResult {
	pass: boolean;
	reason: string;
	judgeError?: boolean;
}

function normalizeAnswer(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

async function rubric(task: EvalTask, outcome: CheckOutcome, judge: Judge): Promise<CheckResult> {
	if (outcome.timedOut) return { pass: false, reason: "task timed out" };
	if (outcome.exitCode !== 0) {
		return { pass: false, reason: `nonzero exit code: ${outcome.exitCode ?? "null"}` };
	}
	let verdict: JudgeVerdict;
	try {
		verdict = await judge.judge({
			task,
			stdout: outcome.stdout,
			exitCode: outcome.exitCode,
			timedOut: outcome.timedOut,
		});
	} catch (error) {
		return {
			pass: false,
			reason: `judge error: ${error instanceof Error ? error.message : String(error)}`,
			judgeError: true,
		};
	}
	return {
		pass: verdict.pass,
		reason: verdict.reason,
		...(verdict.error === undefined ? {} : { judgeError: true }),
	};
}

export async function evaluateCheck(task: EvalTask, outcome: ReplayOutcome, judge: Judge): Promise<CheckResult> {
	const check: Check = task.check;
	if (check.type === "model_rubric") return rubric(task, outcome, judge);
	if (check.type === "regex") {
		const regex = new RegExp(check.pattern, check.flags);
		return regex.test(outcome.stdout)
			? { pass: true, reason: "regex matched" }
			: { pass: false, reason: `regex did not match: ${check.pattern}` };
	}
	if (check.type === "reference") {
		const expected = check.normalize === true ? normalizeAnswer(check.answer) : check.answer.trim();
		const actual = check.normalize === true ? normalizeAnswer(outcome.stdout) : outcome.stdout.trim();
		return actual === expected
			? { pass: true, reason: "reference matched" }
			: { pass: false, reason: "reference mismatch" };
	}
	if (check.exitCode !== undefined && outcome.exitCode !== check.exitCode) {
		return {
			pass: false,
			reason: `exit code ${outcome.exitCode ?? "null"}; expected ${check.exitCode}`,
		};
	}
	for (const needle of check.contains ?? []) {
		if (!outcome.stdout.includes(needle)) {
			return { pass: false, reason: `missing required text: ${needle}` };
		}
	}
	for (const needle of check.notContains ?? []) {
		if (outcome.stdout.includes(needle)) {
			return { pass: false, reason: `forbidden text present: ${needle}` };
		}
	}
	return { pass: true, reason: "assertions passed" };
}
