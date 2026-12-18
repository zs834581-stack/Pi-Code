export type ExperienceKind = "procedure" | "failure" | "fact";

/**
 * Upper bound of an experience's weight. Starting at 1 leaves headroom for
 * evidence-driven feedback to move weight both up and down; a ceiling of 1
 * clamped every starting lesson at its maximum and made feedback a no-op.
 */
export const MAX_EXPERIENCE_WEIGHT = 2;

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
	maxWeight: number;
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
	/**
	 * Automatic recall only: when no lesson shares a token with the prompt,
	 * inject a rotation of the least-exposed lessons instead of nothing.
	 * An explicit `rsi_recall` search must stay exact, so it omits this.
	 */
	fallback?: boolean;
}
