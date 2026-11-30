/**
 * 引用对话：把另一段对话的最近几条内容整理成前缀，附在用户消息前。
 *
 * 纯函数，便于单测；取数由调用方完成（群聊里复用 /api/group-chat）。
 */

export interface QuoteLine {
  author: string;
  text: string;
}

/** 最多带几条、每条多长、整体多长：避免把引用塞成一个新任务。 */
export const QUOTE_MAX_LINES = 6;
export const QUOTE_LINE_CHARS = 240;
export const QUOTE_TOTAL_CHARS = 1200;

export function formatSessionQuote(
  label: string,
  lines: readonly QuoteLine[],
  maxChars: number = QUOTE_TOTAL_CHARS,
): string {
  const body = lines
    .filter((line) => typeof line.text === "string" && line.text.trim().length > 0)
    .slice(-QUOTE_MAX_LINES)
    .map((line) => `- ${line.author}：${line.text.replace(/\s+/g, " ").trim().slice(0, QUOTE_LINE_CHARS)}`)
    .join("\n");

  if (!body) return "";
  const trimmed = body.length > maxChars ? `${body.slice(0, maxChars)}…` : body;
  return `【引用对话：${label}】\n${trimmed}\n\n---\n\n`;
}
