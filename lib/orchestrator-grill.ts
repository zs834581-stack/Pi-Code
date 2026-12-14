/**
 * goal-grill：拆解前先问必要决策，避免方向错了再返工。
 *
 * 只做"问"，不阻塞主链：拿不到问题（模型不可用/已足够清晰）时返回空数组，
 * 调用方直接进入拆解，绝不让追问环节成为新的失败点。
 */

export const GRILL_SYSTEM_PROMPT = `You are a planning reviewer. Before a goal is decomposed into subtasks, check whether any decision is missing that would change the plan.

Rules:
- Ask at most 3 questions, only about decisions that materially change the implementation (scope, target platform, data model, breaking changes, acceptance bar).
- Do not ask about things you can infer from the goal or the repository.
- If the goal is already unambiguous, return an empty list.
- Reply with ONLY a JSON object: {"questions":["...","..."]}
- No markdown, no prose, no code fences.`;

export const MAX_GRILL_QUESTIONS = 3;

/** 从模型回复里提取问题；兼容 JSON、编号列表、项目符号三种形状。 */
export function parseGrillQuestions(text: string): string[] {
  const raw = text?.trim() ?? "";
  if (!raw) return [];

  const questions: string[] = [];
  try {
    const data = JSON.parse(raw);
    const list = Array.isArray(data) ? data : Array.isArray(data?.questions) ? data.questions : [];
    for (const item of list) {
      if (typeof item === "string" && item.trim()) questions.push(item.trim());
    }
  } catch {
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(?:[-*]|\d+[.)])\s+(.+)$/);
      if (match) questions.push(match[1].trim());
    }
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const question of questions) {
    const normalized = question.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(question);
    if (unique.length >= MAX_GRILL_QUESTIONS) break;
  }
  return unique;
}

/** 拼给模型的输入；只给目标和可用角色，不塞整个仓库。 */
export function buildGrillPrompt(goal: string, profiles: readonly string[]): string {
  return [
    `Goal:`,
    goal,
    "",
    `Available profiles: ${profiles.join(", ") || "(none)"}`,
    "",
    "Return only the JSON object.",
  ].join("\n");
}

/** 用户回答后拼接成新的目标文本；回答为空则原样返回。 */
export function mergeGrillAnswers(goal: string, answers: string): string {
  const extra = answers?.trim();
  if (!extra) return goal;
  return `${goal}\n\n补充说明（回答澄清问题）：\n${extra}`;
}
