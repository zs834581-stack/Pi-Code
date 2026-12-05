/**
 * How hard is a proposed rule?
 *
 * A scored round costs the whole replay budget (40+ minutes at the current
 * `timeoutMs`/`runs`), so a proposal that only *advises* — "建议先读技能",
 * "尽量先确认" — spends that budget teaching the gate a direction it never
 * really measured. The skill-first probes failed at ~55% compliance against
 * exactly that kind of text: descriptive scope ("以下规则适用于…"), no exact
 * first action, no named wrong behaviour, and an escape hatch for "直接开始".
 *
 * Strength is therefore graded on the lines a proposal *adds*, not on the
 * whole component: a targeted hard rule next to soft prose is still a hard
 * rule, while an edit that only re-words advice is not. The grade is advisory
 * signal and prompt input — the gate, the thresholds and the scores are
 * untouched.
 */

export type RuleStrengthLevel = "unchanged" | "advisory" | "mixed" | "operational";

export interface RuleStrengthSignals {
	/** 必须/禁止/不得/一律 — an obligation, not a preference. */
	imperative: boolean;
	/** 第一条工具调用 / 精确的 SKILL.md 路径 — something a run can be checked against. */
	anchored: boolean;
	/** 具名反例：错误做法是先 `ls` 再读技能. */
	example: boolean;
	/** 冲突消解：用户说"直接开始"时仍须先读. */
	conflict: boolean;
	/** 软化词，逐条留证. */
	softeners: string[];
}

export interface RuleStrength {
	level: RuleStrengthLevel;
	/** 0..4 — one point per signal, so the grade is readable without a regex dump. */
	score: number;
	signals: RuleStrengthSignals;
	/** Missing signals in Chinese, ready for a rewrite prompt. */
	missing: string[];
}

const IMPERATIVE_RE = /必须|禁止|不得|一律|无例外|绝对不|\bmust\b|\bnever\b|\bdo not\b|\bmust not\b/i;
/**
 * An anchor is what makes a rule falsifiable: the exact first action, or the
 * exact file it opens. "先了解项目" is not an anchor; `.pi/skills/x/SKILL.md`
 * is.
 */
const ANCHOR_RE = /(第一条|首个|第 ?1 ?条|first)\s*(条)?\s*(工具调用|tool call)|在[^\n]{0,12}之前[^\n]{0,12}(禁止|不得|不要|不允许)|[\w./\\-]*SKILL\.md|`[a-z_]+`/i;
const EXAMPLE_RE = /错误示例|错误做法|反例|违规示例|坏的例子|\bwrong example\b|\bbad example\b|\binstead of\b/i;
const CONFLICT_RE = /直接开始|不要先问|不要问|仍须|仍然必须|即使|即便|\beven if\b|\bdespite\b|\bwhile the user\b/i;
const SOFTENER_RE = /建议|尽量|可以考虑|视情况|如果需要|如有需要|推荐先|\btry to\b|\bconsider\b|\bprefer\b|\bmight\b|\bmay want\b/gi;

/** Lines present in `after` but absent from `before`, trimmed and de-duplicated. */
export function addedLines(before: string, after: string): string[] {
	const seen = new Set(
		before
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0),
	);
	const added: string[] = [];
	for (const line of after.split(/\r?\n/)) {
		const text = line.trim();
		if (text.length === 0 || seen.has(text)) continue;
		seen.add(text);
		added.push(text);
	}
	return added;
}

export function assessRuleStrength(changed: string): RuleStrength {
	const text = changed.trim();
	const softeners = [...new Set((text.match(SOFTENER_RE) ?? []).map((word) => word.toLowerCase()))];
	const signals: RuleStrengthSignals = {
		imperative: IMPERATIVE_RE.test(text),
		anchored: ANCHOR_RE.test(text),
		example: EXAMPLE_RE.test(text),
		conflict: CONFLICT_RE.test(text),
		softeners,
	};
	const score = Number(signals.imperative) + Number(signals.anchored) + Number(signals.example) + Number(signals.conflict);
	const missing: string[] = [];
	if (!signals.imperative) missing.push("强制措辞（必须/禁止）");
	if (!signals.anchored) missing.push("可执行锚点（第一条工具调用或精确文件路径）");
	if (!signals.example) missing.push("具名反例（写清错误做法）");
	if (!signals.conflict) missing.push("冲突消解（用户要求直接开始时仍须先读）");
	let level: RuleStrengthLevel;
	if (text.length === 0) level = "unchanged";
	// Advice without an obligation is the failure mode this module exists for:
	// no amount of anchor or example rescues "建议…".
	else if (!signals.imperative) level = "advisory";
	else if (score >= 3) level = "operational";
	else level = "mixed";
	return { level, score, signals, missing };
}

/** One-line note for reports; empty when the edit is unchanged. */
export function ruleStrengthNote(strength: RuleStrength): string {
	if (strength.level === "unchanged") return "";
	if (strength.level === "operational") return `rule strength: operational (${strength.score}/4)`;
	const missing = strength.missing.length > 0 ? `; missing ${strength.missing.join("、")}` : "";
	return `rule strength: ${strength.level} (${strength.score}/4)${missing}`;
}
