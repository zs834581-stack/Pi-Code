/**
 * browser.ts — Playwright 驱动真实 Chrome profile，通过 UI 发送并从 DOM 读取回复
 *
 * 为什么必须走 UI 而非直接 POST：
 *   千问聊天端点 chat2.qianwen.com/api/v2/chat 需要 bx-ua 签名，由阿里 baxia SDK
 *   在页面内部生成（含 DOM 指纹 + 行为数据）。实测手动调用 baxiaCommon.getUA()
 *   后仍返回 403 EX015 签名错误。
 *   ⇒ 只能让页面自己发请求，我们从 DOM 读取渲染后的回复文本。
 *
 * 风控防护（见 risk.ts）：
 *   - 请求间隔节流（含抖动 + 冷却后渐进恢复）
 *   - 拟人化输入：随机打字速度 + 随机停顿 + 鼠标移动
 *   - 错误分诊：EX015/额度/验证/网络 分别处置
 *   - 并发锁：同一时刻只允许一个 ask
 */

import { chromium, type BrowserContext, type Page } from "playwright";
import { profileDir, profileExists } from "./profile.js";
import {
  acquireLock,
  cachedSessionId,
  cooldownRemainingMs,
  markRequest,
  markSuccess,
  nextIntervalMs,
  recordFailure,
  releaseLock,
  sinceLastRequestMs,
} from "./risk.js";

export interface QwenReply {
  text: string;
  sessionId?: string;
  conversationUrl?: string;
}

export interface QwenBrowser {
  ready: () => Promise<void>;
  /** 在页面上开启一个新对话（回到新建会话态） */
  newSession: () => Promise<void>;
  ask: (
    text: string,
    opts?: { timeoutMs?: number; onDelta?: (d: string) => void; newSession?: boolean }
  ) => Promise<QwenReply>;
  url: () => string;
  close: () => Promise<void>;
}

const HOME = "https://www.qianwen.com/";

// ==================== 拟人化工具（缺口 2、3）====================

/** 随机整数 */
const ri = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));

/**
 * 拟人化打字：速度波动 + 偶尔停顿（模拟思考）。
 * 固定 30ms 恒速是明显的机器特征。
 */
async function humanType(page: Page, text: string): Promise<void> {
  for (const ch of text) {
    await page.keyboard.type(ch);
    // 基础速度 35-180ms
    let wait = ri(35, 180);
    // 标点后停顿更久（真人习惯）
    if (/[，。！？,.!?；;：:]/.test(ch)) wait += ri(150, 450);
    // 小概率"思考停顿"
    if (Math.random() < 0.04) wait += ri(300, 900);
    await page.waitForTimeout(wait);
  }
}

/** 拟人化点击：先移动鼠标到元素附近，再点击 */
async function humanClick(page: Page, selector: string, timeoutMs = 12000): Promise<void> {
  const loc = page.locator(selector).first();
  if ((await loc.count()) === 0) throw new Error(`元素未找到: ${selector}`);
  const box = await loc.boundingBox().catch(() => null);
  if (box) {
    // 先移动到目标附近（不是正中，带随机偏移）
    await page.mouse.move(
      box.x + box.width * (0.3 + Math.random() * 0.4),
      box.y + box.height * (0.3 + Math.random() * 0.4),
      { steps: ri(3, 9) }
    );
    await page.waitForTimeout(ri(80, 260));
  }
  await loc.click({ timeout: timeoutMs });
}

/** 等待 baxia SDK 就绪（bx-ua 能生成完整签名） */
async function waitBaxia(page: Page, timeoutMs = 45000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const len = await page
      .evaluate(() => {
        try {
          return String((window as any).baxiaCommon?.getUA?.() ?? "").length;
        } catch {
          return 0;
        }
      })
      .catch(() => 0);
    if (len > 100) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

/**
 * 从 DOM 读取全部 AI 回复正文。
 *
 * 千问 DOM 结构（实测）：
 *   .markdown-pc-special-class
 *     └ .qk-markdown
 *         ├ .qk-md-paragraph   ← 正文段落
 *         ├ hr.qk-md-hr        ← 分隔线：正文结束（之后是推荐追问）
 *         └ .qk-md-paragraph
 */
async function readAllReplies(page: Page): Promise<string[]> {
  return await page
    .evaluate(() => {
      const NL = String.fromCharCode(10);
      const cards = [
        ...document.querySelectorAll(".markdown-pc-special-class"),
      ] as HTMLElement[];
      return cards.map((card) => {
        const root = (card.querySelector(".qk-markdown") as HTMLElement) || card;
        const parts: string[] = [];
        for (const child of [...root.children]) {
          const el = child as HTMLElement;
          if (el.tagName === "HR" || el.classList.contains("qk-md-hr")) break;
          const t = (el.innerText || "").trim();
          if (t) parts.push(t);
        }
        return parts.join(NL);
      });
    })
    .catch(() => [] as string[]);
}

/** 检测页面上是否出现验证/额度提示 */
async function detectBlock(page: Page): Promise<string | null> {
  const r = await page
    .evaluate(() => {
      const t = document.body.innerText || "";
      if (/请完成验证|滑动验证|拖动|人机验证|captcha/i.test(t)) return "验证";
      if (/次数已用完|额度不足|今日次数|本次对话已达上限/.test(t)) return "额度";
      return null;
    })
    .catch(() => null);
  return r;
}

export async function launchQwenBrowser(): Promise<QwenBrowser> {
  if (!profileExists()) {
    throw new Error(
      `千问 Chrome profile 不存在：${profileDir()}\n` +
        `请先运行：node setup-profile.mjs 然后 node login.mjs 完成登录`
    );
  }

  const ctx: BrowserContext = await chromium.launchPersistentContext(profileDir(), {
    headless: false,
    channel: "chrome",
    args: ["--disable-blink-features=AutomationControlled"],
    viewport: { width: 1320, height: 900 },
  });

  // 注入轻微反自动化检测规避（navigator.webdriver 等）
  await ctx.addInitScript(() => {
    try {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    } catch {}
  });

  const page: Page = ctx.pages()[0] ?? (await ctx.newPage());
  let readyDone = false;

  async function ready(): Promise<void> {
    if (readyDone) return;
    await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(ri(2500, 4000));
    if (!(await waitBaxia(page))) {
      throw new Error("千问 baxia SDK 未就绪（页面加载失败或登录失效）");
    }
    readyDone = true;
  }

  /** 刷新页面并重新等 baxia（用于 EX015 恢复） */
  async function reloadPage(): Promise<boolean> {
    readyDone = false;
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(ri(2500, 4000));
    const ok = await waitBaxia(page);
    readyDone = ok;
    return ok;
  }

  /**
   * 开启千问新对话。
   * 千问首页 / 是新建态；点“新对话”也回到新建态。
   * 优先点侧边栏“新对话”，失败则导航到首页。
   */
  async function newSession(): Promise<void> {
    // 已在首页则直接可用
    if (new URL(page.url()).pathname === "/") {
      await page.waitForTimeout(ri(300, 900));
      return;
    }
    // 尝试点“新对话”
    try {
      const nc = page.locator('text=新对话').first();
      if ((await nc.count()) > 0) {
        await humanClick(page, 'text=新对话', 8000);
        await page.waitForTimeout(ri(1200, 2600));
        return;
      }
    } catch {}
    // 兜底：回首页（首页即新建态）
    await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(ri(1500, 3000));
    await waitBaxia(page);
  }
  async function doAsk(
    text: string,
    opts?: { timeoutMs?: number; onDelta?: (d: string) => void }
  ): Promise<QwenReply> {
    const timeoutMs = opts?.timeoutMs ?? 180000;

    const before = await readAllReplies(page);

    // 输入框：拟人化点击 + 随机停顿 + 波动打字
    await humanClick(page, '[contenteditable="true"]', 15000);
    await page.waitForTimeout(ri(250, 800));
    await humanType(page, text);
    await page.waitForTimeout(ri(400, 1200));

    // 发送：拟人化点击按钮
    if ((await page.locator('[aria-label="发送消息"]').count()) > 0) {
      await humanClick(page, '[aria-label="发送消息"]', 8000).catch(() =>
        page.keyboard.press("Enter")
      );
    } else {
      await page.keyboard.press("Enter");
    }

    const t0 = Date.now();
    let last = "";
    let stable = 0;
    while (Date.now() - t0 < timeoutMs) {
      await page.waitForTimeout(800);

      // 缺口 4：中途检测验证/额度提示
      const blocked = await detectBlock(page);
      if (blocked) {
        throw new Error(blocked === "验证" ? "页面上出现人机验证" : "额度已用尽");
      }

      const now = await readAllReplies(page);
      let cur = "";
      if (now.length > before.length) {
        cur = now[now.length - 1];
      } else if (now.length === before.length && now.length > 0) {
        const tail = now[now.length - 1];
        if (tail !== before[before.length - 1]) cur = tail;
      }

      if (cur.length > last.length) {
        const delta = cur.slice(last.length);
        last = cur;
        stable = 0;
        opts?.onDelta?.(delta);
      } else if (cur.length > 0) {
        stable++;
        if (stable >= 4) break;
      }
    }

    const m = page.url().match(/\/chat\/([0-9a-f]{16,})/);
    return { text: last, sessionId: m?.[1], conversationUrl: page.url() };
  }

  async function ask(
    text: string,
    opts?: { timeoutMs?: number; onDelta?: (d: string) => void; newSession?: boolean }
  ): Promise<QwenReply> {
    // 缺口 5：冷却检查
    const cool = cooldownRemainingMs();
    if (cool > 0) {
      const mins = Math.ceil(cool / 60000);
      throw new Error(
        `千问冷却中，还需约 ${mins} 分钟。\n` +
          `（这是主动限流，避免加深风控标记。可删除 ${riskStatePathHint()} 强制重置）`
      );
    }

    // 缺口 7：并发锁
    if (!acquireLock()) {
      throw new Error("千问正在处理上一个请求，请稍后（并发会互相踩输入框）");
    }

    try {
      // 会话同步：需要新会话时先切到新建态

      if (opts?.newSession) {

        await ready();

        await newSession();

      }


      // 缺口 1：请求间隔节流（含抖动 + 渐进恢复）
      const since = sinceLastRequestMs();
      const wait = Math.max(0, nextIntervalMs() - since);
      if (Number.isFinite(wait) && wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }

      await ready();
      markRequest();

      try {
        const r = await doAsk(text, opts);
        if (!r.text) throw new Error("页面未返回文本");
        markSuccess(r.sessionId);
        return r;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const { verdict } = recordFailure(msg);
        // EX015 / 网络 / 空回复 → 刷新页面后重试一次
        if (verdict.retryAfterReload) {
          const ok = await reloadPage();
          if (ok) {
            try {
              const r2 = await doAsk(text, opts);
              if (r2.text) {
                markSuccess(r2.sessionId);
                return r2;
              }
            } catch (e2) {
              const m2 = e2 instanceof Error ? e2.message : String(e2);
              recordFailure(m2);
              throw new Error(`${verdict.advice}\n（刷新重试仍失败：${m2.slice(0, 120)}）`);
            }
          }
        }
        throw new Error(`${verdict.advice}\n原始错误：${msg.slice(0, 160)}`);
      }
    } finally {
      releaseLock();
    }
  }

  return {
    ready,
    newSession,
    ask,
    url: () => page.url(),
    async close() {
      await ctx.close().catch(() => {});
    },
  };
}

function riskStatePathHint(): string {
  const base = process.env["LOCALAPPDATA"] ?? "";
  return `${base}\\pi-provider-qwen\\risk-state.json`;
}

// ==================== 单例 ====================

let singleton: QwenBrowser | null = null;

export async function ensureQwenBrowser(): Promise<QwenBrowser> {
  if (singleton) return singleton;
  singleton = await launchQwenBrowser();
  return singleton;
}

export async function closeQwenBrowser(): Promise<void> {
  if (singleton) {
    await singleton.close();
    singleton = null;
  }
}
