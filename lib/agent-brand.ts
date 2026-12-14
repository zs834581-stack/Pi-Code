/**
 * Agent 品牌视觉（纯逻辑）：把发言人对到"官方品牌色 + 官方图标"。
 *
 * 图标来自项目自带的 public/provider-icons.svg（@lobehub/icons，MIT），
 * 这里只负责品牌识别与配色；没有官方标识的内部角色退回稳定色 + 首字。
 */

import { colorForSpeaker, initialsFor, type ChatSpeaker } from "./group-chat.ts";

export interface AgentBrand {
  label: string;
  /** 头像底色。 */
  background: string;
  /** 图标/文字颜色。 */
  foreground: string;
  /** 浅色底时的一圈描边。 */
  border?: string;
  /** provider-icons.svg 里的 symbol id。 */
  symbol?: string;
  /** 无图标时的文字。 */
  initials?: string;
  /** 单色图标（跟随 foreground）；false 表示图标自带多色。 */
  monochrome?: boolean;
}

/** 主 Agent：项目主题色 + π 字形（pi 没有官方 logo）。 */
const PI: AgentBrand = {
  label: "pi",
  background: "var(--accent)",
  foreground: "var(--accent-contrast)",
  initials: "π",
};

const ME: AgentBrand = {
  label: "me",
  background: "var(--bg-subtle)",
  foreground: "var(--text)",
  border: "var(--hairline)",
  initials: "我",
};

/**
 * 品牌表。单色图标用深色底 + 白图标；多色图标用白底 + 原色图标，
 * 避免彩色 logo 压在彩色底上看不清。
 */
const BRANDS: Record<string, AgentBrand> = {
  pi: PI,
  openai: { label: "OpenAI", background: "#0D0D0D", foreground: "#FFFFFF", symbol: "openai" },
  codex: { label: "Codex", background: "#0D0D0D", foreground: "#FFFFFF", symbol: "openai" },
  anthropic: { label: "Anthropic", background: "#D97757", foreground: "#FFFFFF", symbol: "anthropic" },
  claude: { label: "Claude", background: "#D97757", foreground: "#FFFFFF", symbol: "anthropic" },
  deepseek: { label: "DeepSeek", background: "#FFFFFF", foreground: "#4D6BFE", border: "#DCE3FF", symbol: "deepseek", monochrome: false },
  kimi: { label: "Kimi", background: "#FFFFFF", foreground: "#111111", border: "#E6E6E6", symbol: "kimi", monochrome: false },
  moonshot: { label: "Moonshot", background: "#111111", foreground: "#FFFFFF", symbol: "moonshot" },
  qwen: { label: "Qwen", background: "#FFFFFF", foreground: "#615CED", border: "#E2DEFF", symbol: "qwen", monochrome: false },
  zhipu: { label: "Zhipu", background: "#FFFFFF", foreground: "#2D5AF0", border: "#DDE6FF", symbol: "zhipu", monochrome: false },
  zai: { label: "Z.ai", background: "#111111", foreground: "#FFFFFF", symbol: "zai" },
  opencode: { label: "OpenCode", background: "#0F0F0F", foreground: "#FFFFFF", symbol: "opencode" },
  githubcopilot: { label: "Copilot", background: "#24292E", foreground: "#FFFFFF", symbol: "githubcopilot" },
  groq: { label: "Groq", background: "#F55036", foreground: "#FFFFFF", symbol: "groq" },
  xai: { label: "xAI", background: "#000000", foreground: "#FFFFFF", symbol: "xai" },
  grok: { label: "Grok", background: "#000000", foreground: "#FFFFFF", symbol: "grok" },
  mistral: { label: "Mistral", background: "#FFFFFF", foreground: "#FF7000", border: "#FFE3CC", symbol: "mistral", monochrome: false },
  minimax: { label: "MiniMax", background: "#FFFFFF", foreground: "#E2166E", border: "#FFD9E8", symbol: "minimax", monochrome: false },
  google: { label: "Google", background: "#FFFFFF", foreground: "#4285F4", border: "#E0E7FF", symbol: "google", monochrome: false },
  openrouter: { label: "OpenRouter", background: "#111111", foreground: "#FFFFFF", symbol: "openrouter" },
  vercel: { label: "Vercel", background: "#000000", foreground: "#FFFFFF", symbol: "vercel" },
  together: { label: "Together", background: "#FFFFFF", foreground: "#0F6FFF", border: "#DDE8FF", symbol: "together", monochrome: false },
  perplexity: { label: "Perplexity", background: "#FFFFFF", foreground: "#20808D", border: "#D6EEF0", symbol: "perplexity", monochrome: false },
  // 没有官方图标的两家：用品牌色 + 汉字/字母兜底。
  doubao: { label: "豆包", background: "#3B82F6", foreground: "#FFFFFF", initials: "豆" },
  workbuddy: { label: "WorkBuddy", background: "#0052D9", foreground: "#FFFFFF", initials: "W" },
};

/** 从发言人的 profile / 名字里认出品牌 key。 */
export function brandKeyFor(speaker: ChatSpeaker): string {
  const profile = (speaker.profile ?? "").toLowerCase();
  if (profile.startsWith("ext:")) return profile.slice(4).trim();
  const haystack = `${speaker.name} ${speaker.id} ${profile}`.toLowerCase();
  // 长 key 优先，避免 "zai" 抢先匹配 "zhipu" 之类。
  const keys = Object.keys(BRANDS).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    // pi 是主 Agent 的固定身份，不从名字里猜；其余按长 key 优先匹配。
    if (key === "pi") continue;
    if (haystack.includes(key)) return key;
  }
  return "";
}

/** 解析发言人的品牌视觉；未识别时退回稳定色 + 首字。 */
export function resolveAgentBrand(speaker?: ChatSpeaker | null): AgentBrand {
  if (!speaker) {
    return { label: "?", background: "var(--bg-subtle)", foreground: "var(--text-muted)", border: "var(--hairline)", initials: "?" };
  }
  if (speaker.role === "commander") return PI;
  if (speaker.id === "me") return ME;
  const key = brandKeyFor(speaker);
  const brand = key ? BRANDS[key] : undefined;
  if (brand) return brand;
  return {
    label: speaker.name || "Agent",
    background: colorForSpeaker(speaker.id),
    foreground: "#FFFFFF",
    initials: initialsFor(speaker.name || speaker.id),
  };
}
