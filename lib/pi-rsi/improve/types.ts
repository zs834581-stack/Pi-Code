export type Check =
	| { type: "model_rubric"; rubric: string }
	| { type: "regex"; pattern: string; flags?: string }
	| { type: "assert"; contains?: string[]; notContains?: string[]; exitCode?: number }
	| { type: "reference"; answer: string; normalize?: boolean };

/**
 * Provenance split for an eval task, mirroring RSIHub's train/gate/sealed
 * division. `sealed` tasks are measured as a held-out set but never used to
 * gate promotion, so a gain on the feedback set cannot be mistaken for
 * generalization. `train` and `gate` both feed the gated loop; `sealed` does not.
 */
export type EvalSplit = "train" | "gate" | "sealed";

export interface EvalTask {
	id: string;
	prompt: string;
	check: Check;
	cwd?: string;
	timeoutMs?: number;
	split?: EvalSplit;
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
	split?: EvalSplit;
	baselinePasses: number;
	candidatePasses: number;
	win: boolean;
	regression: boolean;
	failureReasons: string[];
}

/**
 * Provenance for a run: everything needed to decide whether two runs are
 * comparable. Two runs measured under a different eval set, gate policy, judge
 * model, or runtime must not be compared as if they were the same conditions.
 */
export interface ImprovementIdentity {
	/** Hash of the eval corpus (id + prompt + check + split) the run measured against. */
	evalSetHash: string;
	/** Hash of the gate policy + relevant config that decided promotion. */
	gateConfigHash: string;
	judgeModel?: string;
	/** Which replay runner produced the trajectories (e.g. "in-process" | "pi-cli"). */
	runtime: string;
	createdAt: string;
}

/**
 * Noise baseline: the pass-rate distribution of the *unmodified* skill, measured
 * by running the baseline `controlRuns` times. A candidate gain smaller than a
 * few standard deviations of this is indistinguishable from run-to-run noise.
 */
export interface ImprovementControl {
	runs: number;
	/** Mean baseline pass rate across the control runs, 0..1. */
	mean: number;
	/** Population standard deviation of the baseline pass rate, 0..1. */
	stddev: number;
}

/**
 * R12 — context handed to the injected guardrail before the gate decides. The
 * vendored engine stays self-contained: the actual CheckSurface / Novelty
 * implementation is supplied by the fork layer through `ImproveDeps.guardrail`.
 */
export interface GuardrailContext {
	/** Skill text the candidate was generated from (current skill, or a chosen parent). */
	baselineText: string;
	/** The proposed new skill text. */
	candidateText: string;
	/** RSI data dir, so the guardrail can read recent candidates for Novelty. */
	rsiDir: string;
	/** This run's id; excluded from its own Novelty comparison. */
	improvementId: string;
}

export interface GuardrailSurfaceCheck {
	ok: boolean;
	/** The declared mutable surface, e.g. "managed-block" or "unrestricted". */
	declared: string;
	/** Number of changed lines outside the declared surface. */
	outsideChanges: number;
}

export interface GuardrailNoveltyCheck {
	/** Whether the proposal was skipped as a near-duplicate. */
	skipped: boolean;
	/** Highest similarity (0..1) against recent candidates. */
	score: number;
	/** Id of the most similar recent candidate, if any. */
	similarTo?: string;
	/** Similarity threshold at/above which a proposal counts as a duplicate. */
	threshold: number;
	/** How many recent candidates were compared. */
	compared: number;
}

export interface GuardrailResult {
	ok: boolean;
	/** Human-readable reason when ok === false. */
	reason?: string;
	surface?: GuardrailSurfaceCheck;
	novelty?: GuardrailNoveltyCheck;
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
	/** Feedback set (train + gate) aggregate — this is what gates promotion. */
	summary: ImprovementSummary;
	/** Held-out aggregate over `sealed` tasks; reported for honesty, never gates. */
	sealedSummary?: ImprovementSummary;
	/** Per-task results restricted to `sealed` tasks (mirrors `tasksDetail` shape). */
	sealedDetail?: ImprovementTaskResult[];
	identity?: ImprovementIdentity;
	control?: ImprovementControl;
	/** R12 — declared-surface + novelty guardrail result (advisory fields + gate reason). */
	guardrail?: GuardrailResult;
	/** R11 — improvement id this proposal branched from, when a parent was selected. */
	parentId?: string;
	/** R11 — hash of the actual baseline.md when it differs from `baseHash` (parent branch). */
	baselineHash?: string;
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
