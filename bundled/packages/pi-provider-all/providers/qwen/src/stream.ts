/**
 * stream.ts — Pi 的 streamSimple 实现（UI 驱动）
 *
 * 千问网页版必须由页面自己发请求（bx-ua 签名），所以这里：
 *   1. 取最后一条 user 文本
 *   2. 驱动真实页面输入 + 发送
 *   3. 监听 SSE，把文本增量转成 Pi 的 text_delta 事件
 */

import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { ensureQwenBrowser } from "./browser.js";
import { consumeQuota, cooldownRemainingMs, refundQuota } from "./risk.js";
import { recordPiTurn, shouldStartNewSession } from "./session.js";
import { isDisconnectedByPi } from "../../../shared/pi-auth.js";
import { stateDir } from "./profile.js";

const LOGIN_HINT =
  "千问未登录或登录已失效。请运行 `node login.mjs`（在本插件目录）" +
  "用浏览器扫码登录一次，登录态会保存到 profile 中。";

function placeholder(
  model: Model<Api>,
  errorMessage: string,
  aborted: boolean
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: aborted ? "[aborted]" : errorMessage }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    ...(errorMessage ? { errorMessage } : {}),
  } as unknown as AssistantMessage;
}

function isLoginError(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes("登录") ||
    m.includes("login") ||
    m.includes("baxia") ||
    m.includes("未就绪") ||
    m.includes("profile")
  );
}

export function createQwenStream(): (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
) => AssistantMessageEventStream {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    let quotaConsumed = false;
    void (async () => {
      try {
        // Pi 设置面板「断开连接」会删除 auth.json 条目；此处同步失效
        if (isDisconnectedByPi("qwen", stateDir())) {
          stream.push({
            type: "error",
            reason: "error",
            error: placeholder(
              model,
              "千问已在 Pi 设置面板断开连接。\n如需恢复：运行 /qwen.login；或 /qwen.reset 清理残留。",
              false
            ),
          });
          stream.end();
          return;
        }

        const msgs =
          (context as { messages?: Array<{ role: string; content: unknown[] }> })
            ?.messages ?? [];
        const lastUser =
          [...msgs]
            .reverse()
            .find((m) => m.role === "user")
            ?.content.filter((c) => (c as { type?: string }).type === "text")
            .map((c) => (c as { text: string }).text)
            .join("") || "";
        const text = lastUser || "你好";

        // 冷却检查
        const cool = cooldownRemainingMs();
        if (cool > 0) {
          stream.push({
            type: "error", reason: "error",
            error: placeholder(model, `千问冷却中，还需约 ${Math.ceil(cool / 60000)} 分钟（主动限流）。`, false),
          });
          stream.end();
          return;
        }

        // 总量配额（小时 30 / 5分钟 3）——只有冷却不够，长时间使用仍会累积触发风控
        const quota = consumeQuota();
        if (!quota.ok) {
          const msg =
            quota.reason === "short-window"
              ? `千问短窗口限流：5 分钟内已发 ${quota.shortUsed}/${quota.shortMax} 次。\n约 ${Math.ceil(quota.resetInMs / 1000)} 秒后可再发。`
              : `千问本小时请求额度已用完（${quota.used}/${quota.max}）。\n约 ${Math.ceil(quota.resetInMs / 60000)} 分钟后重置。`;
          stream.push({
            type: "error", reason: "error",
            error: placeholder(model, msg, false),
          });
          stream.end();
          return;
        }

        // 标记配额已消耗；请求失败时要退还（避免白耗导致窗口占满）
        quotaConsumed = true;

        // 会话同步：Pi 历史骤减 → 千问也新建会话；否则续聊同一千问会话
        const sessionDecision = shouldStartNewSession(msgs.length, text);

        const browser = await ensureQwenBrowser();
        stream.push({ type: "start" } as never);

        let started = false;
        let textSoFar = "";

        const reply = await browser.ask(text, {
          newSession: sessionDecision.isNew,
          onDelta: (delta) => {
            if (options?.signal?.aborted) return;
            if (!started) {
              started = true;
              stream.push({ type: "text_start", text: "" } as never);
            }
            textSoFar += delta;
            stream.push({ type: "text_delta", delta } as never);
          },
        });

        if (options?.signal?.aborted) {
          stream.push({
            type: "error",
            reason: "aborted",
            error: placeholder(model, "[aborted]", true),
          });
          stream.end();
          return;
        }

        if (!reply.text) {
          stream.push({
            type: "error",
            reason: "error",
            error: placeholder(
              model,
              `千问未返回文本（可能额度用尽或页面异常）。当前页面：${reply.conversationUrl ?? "-"}`,
              false
            ),
          });
          stream.end();
          return;
        }

        // 记录本次 Pi 历史长度，供下次判断是否新会话
        recordPiTurn(msgs.length, text, reply.sessionId);

        if (started) {
          stream.push({ type: "text_end", text: textSoFar } as never);
        }
        stream.push({
          type: "done",
          message: placeholder(model, "", false),
        } as never);
        stream.end();
      } catch (error) {
        const aborted = options?.signal?.aborted === true;
        // 请求失败：退还配额，避免一次失败就占满 5 分钟窗口
        if (quotaConsumed && !aborted) refundQuota();
        const raw = error instanceof Error ? error.message : String(error);
        // browser.ask 已给出分诊建议（签名/额度/验证/网络），直接透传；
        // 只有 profile/登录相关才替换为引导文案。
        const message = aborted
          ? raw
          : /profile|login|登录态|未就绪/.test(raw)
            ? LOGIN_HINT
            : raw;
        stream.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: placeholder(model, message, aborted),
        });
        stream.end();
      }
    })();
    return stream;
  };
}
