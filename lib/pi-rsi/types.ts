export type ExperienceKind = "procedure" | "failure" | "fact";

export interface ExperienceStats {
	injected: number;
	adopted: number;
	succeeded: number;
	failed: number;
}

export interface Experience {
	id: string;
	kind: ExperienceKind;
	tags: string[];
	trigger: string;
	action: string;
	evidence: string;
	bounds: string;
	aliases: string[];
	errorFingerprint?: string;
	originCwd?: string;
	createdAt: string;
	updatedAt: string;
	stats: ExperienceStats;
	maxWeight: 1;
	weight: number;
}

export interface ExperienceInput {
	kind: ExperienceKind;
	tags: string[];
	trigger: string;
	action: string;
	evidence: string;
	bounds: string;
	aliases?: string[];
	errorFingerprint?: string;
	originCwd?: string;
}

export interface ExperienceQuery {
	query: string;
	tags?: string[];
	cwd?: string;
	limit?: number;
}
