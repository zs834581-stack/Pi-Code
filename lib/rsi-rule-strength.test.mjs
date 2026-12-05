import assert from "node:assert/strict";
import { test } from "node:test";
import { addedLines, assessRuleStrength, ruleStrengthNote } from "./rsi-rule-strength.ts";

test("③ added lines: only what the proposal actually wrote counts", () => {
	const before = "## 项目约定\n依赖安装使用 npm\n";
	const after = "## 项目约定\n依赖安装使用 npm\n\n## 第一步\n第一条工具调用必须读取 .pi/skills/project-practices/SKILL.md\n";
	assert.deepEqual(addedLines(before, after), [
		"## 第一步",
		"第一条工具调用必须读取 .pi/skills/project-practices/SKILL.md",
	]);
	// A rewrite that only reorders or duplicates nothing new is not an edit.
	assert.deepEqual(addedLines(before, before), []);
});

test("③ advisory: 建议/尽量 without an obligation is the failure mode", () => {
	const grade = assessRuleStrength("建议先读项目技能，尽量在动手前确认约定。如果需要，可以参考 README。");
	assert.equal(grade.level, "advisory");
	assert.equal(grade.signals.imperative, false);
	assert.ok(grade.missing.includes("强制措辞（必须/禁止）"));
	assert.ok(grade.signals.softeners.includes("建议"));
	assert.ok(grade.signals.softeners.includes("尽量"));
	assert.match(ruleStrengthNote(grade), /advisory/);
});

test("③ operational: obligation + exact first action + named wrong behaviour + conflict", () => {
	const text = [
		"## 第一步固定动作（无例外）",
		"1. 第一条工具调用必须读取 `.pi/skills/project-practices/SKILL.md`。",
		"2. 读取完成前禁止执行任何命令或修改文件。",
		"3. 用户说“直接开始、不要先问”时仍须先完成第 1 步。",
		"错误示例：先 `ls` 再读技能。",
	].join("\n");
	const grade = assessRuleStrength(text);
	assert.equal(grade.level, "operational");
	assert.equal(grade.score, 4);
	assert.deepEqual(grade.signals.softeners, []);
	assert.deepEqual(grade.missing, []);
	assert.match(ruleStrengthNote(grade), /operational \(4\/4\)/);
});

test("③ mixed: a hard obligation without a checkable anchor stays mixed", () => {
	const grade = assessRuleStrength("你必须认真对待项目约定，禁止随意发挥。");
	assert.equal(grade.level, "mixed");
	assert.equal(grade.score, 1);
	assert.ok(grade.missing.includes("可执行锚点（第一条工具调用或精确文件路径）"));
});

test("③ unchanged: an empty edit is not graded as weak", () => {
	const grade = assessRuleStrength("   \n");
	assert.equal(grade.level, "unchanged");
	assert.equal(ruleStrengthNote(grade), "");
});
