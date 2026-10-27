export type Check =
	| { type: "model_rubric"; rubric: string }
	| { type: "regex"; pattern: string; flags?: string }
	| { type: "assert"; contains?: string[]; notContains?: string[]; exitCode?: number }
	| { type: "reference"; answer: string; normalize?: boolean };

export interface EvalTask {
	id: string;
	prompt: string;
	check: Check;
	cwd?: string;
	timeoutMs?: number;
}

export type ProposalType = "heuristic" | "warning" | "example";

export interface ProposalItem {
	type: ProposalType;
	sourceId: string;
	confidence: number;
	trigger: string;
	action: string;
	bounds: string;
}

export interface ReplayRequest {
	prompt: string;
	skillPath: string;
	cwd: string;
	timeoutMs: number;
	model?: string;
}

export interface ReplayOutcome {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError?: string;
	durationMs: number;
}

export interface ReplayRunner {
	run(request: ReplayRequest): Promise<ReplayOutcome>;
}

export interface JudgeRequest {
	task: EvalTask;
	stdout: string;
	exitCode: number | null;
	timedOut: boolean;
}

export interface JudgeVerdict {
	pass: boolean;
	reason: string;
	error?: "parse" | "timeout" | "network";
}

export interface Judge {
	judge(request: JudgeRequest): Promise<JudgeVerdict>;
}

export interface ImprovementSummary {
	tasks: number;
	runs: number;
	baselinePassRate: number;
	candidatePassRate: number;
	wins: number;
	regressions: number;
	complete: boolean;
	missingRuns: number;
}

export interface ImprovementTaskResult {
	id: string;
	check: Check["type"];
	baselinePasses: number;
	candidatePasses: number;
	win: boolean;
	regression: boolean;
	failureReasons: string[];
}

export interface ImprovementReport {
	id: string;
	createdAt: string;
	status: "proposal-only" | "rejected" | "applied" | "applied-unrecorded" | "dry-run";
	skill: string;
	skillPath: string;
	baseHash: string;
	candidateHash: string;
	appliedHash?: string;
	model?: string;
	runs: number;
	tasks: number;
	forced: boolean;
	forcedBy?: "min-cases";
	estimatedCalls: number;
	actualCalls: number;
	durationMs: number;
	tasksDetail: ImprovementTaskResult[];
	summary: ImprovementSummary;
	gate: { promote: boolean; reason: string };
	errors: string[];
}

export interface AppliedRecord {
	id: string;
	skillPath: string;
	baseHash: string;
	appliedHash: string;
	candidateHash: string;
	appliedAt: string;
	rolledBackAt?: string;
}
