/**
 * browser.ts — Playwright 驱动：维持已登录豆包页面 + 浏览器内签名 + fetch + SSE 回传
 *
 * 原理（复刻 doubao2api/browser_client.py）：
 *  - 豆包反爬要求每个 LLM 请求带 a_bogus 签名，只能由真实浏览器 JS 算：
 *      window.bdms.frontierSign(queryString) → { a_bogus } 或 "X-Bogus..." 字符串
 *  - 维持一个已登录的 doubao.com 页面，在 page 内 fetch('/chat/completion?...&a_bogus=')
 *    （credentials:'include' 带 cookie + 指纹），SSE 流逐块通过 expose_function 回传
 */
import { chromium, } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
const DOUBAO_URL = "https://www.doubao.com";
const CHAT_URL = `${DOUBAO_URL}/chat/`;
/**
 * 默认的真实 Chrome profile 目录（复制版，避开默认目录的调试限制）。
 * 优先级：DOUBAO_CHROME_PROFILE 环境变量 > %LOCALAPPDATA%\pi-provider-doubao\chrome-profile
 */
export function defaultProfileDir() {
    // 与 loginBrowser.profileDir() 保持同一路径（登录与使用必须用同一个 profile）
    const env = (process.env["DOUBAO_CHROME_PROFILE"] ?? "").trim();
    if (env)
        return env;
    try {
        const base = process.env["LOCALAPPDATA"] ?? path.join(homedir(), "AppData", "Local");
        return path.join(base, "pi-provider-doubao", "chrome-profile");
    }
    catch {
        return "";
    }
}
export function buildQueryParams(cred, msToken, webTabId, live) {
    const version = live?.pc_version || cred.pcVersion || "3.45.7";
    // 实时值优先（每次会话不同）；credential 里的旧值仅作最后 fallback
    // device_id：拦截到的可能是空串（部分接口不带），空时回退到 credential 的真实值。
    // 实测 completion 必须带非空 device_id，空串会被 shark_admin 判异常。
    const deviceId = (live?.device_id && live.device_id.length > 0)
        ? live.device_id
        : (cred.deviceParams?.device_id || "");
    const webId = live?.web_id || cred.deviceParams?.web_id || "";
    const teaUuid = live?.tea_uuid || webId;
    const region = live?.region || cred.deviceParams?.region || "CN";
    const p = {
        aid: "497858",
        device_id: deviceId,
        device_platform: "web",
        doubao_device_platform: "web",
        doubao_pc_version: version,
        fp: cred.deviceParams?.fp ?? "",
        language: live?.language || "zh",
        pc_version: version,
        pkg_type: "release_version",
        real_aid: "497858",
        region,
        samantha_web: live?.samantha_web || "1",
        sys_region: live?.sys_region || region,
        tea_uuid: teaUuid,
        tz_name: live?.tz_name || "Asia/Shanghai",
        "use-olympus-account": "1",
        version_code: "20800",
        web_id: webId,
        web_platform: "browser",
        web_tab_id: webTabId,
    };
    // 注意：真实 UI 请求的 query **不带 msToken**（带了反成异常特征），也不带 X-Bogus。
    // 签名统一用 a_bogus（见 signUrl）。
    return p;
}
export function buildChatPayload(opts) {
    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    const botId = opts.botId || "0";
    // 实测 UI 的 local_conversation_id 形如 local_ + 16 位随机数字（非时间戳）。
    // 用 13 位 ms 时间戳会偏离真实格式。
    const localConvId = opts.localConvId ??
        (opts.needCreate
            ? "local_" +
                Array.from({ length: 16 }, () => Math.floor(Math.random() * 10)).join("")
            : "");
    // 实测 UI 默认发 reasoning_effort=3（不是 0）——之前“改成 0”是错的，会偏离真人请求。
    const reasonNum = opts.useDeepThink === false ? 0 : 3;
    const reasonStr = String(reasonNum);
    const payload = {
        client_meta: {
            local_conversation_id: localConvId,
            conversation_id: opts.conversationId,
            bot_id: botId,
            last_section_id: "",
            last_message_index: null,
            local_permissions: [
                { permission_name: "ACCESS_COARSE_LOCATION", status: 3 },
                { permission_name: "ACCESS_FINE_LOCATION", status: 3 },
                { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 3 },
            ],
        },
        messages: [
            {
                local_message_id: opts.msgUuid,
                content_block: [
                    {
                        block_type: 10000,
                        content: {
                            text_block: { text: opts.text, icon_url: "", icon_url_dark: "", summary: "" },
                            pc_event_block: "",
                        },
                        block_id: randomUuid(),
                        parent_id: "",
                        meta_info: [],
                        extra_info: {},
                        append_fields: [],
                    },
                ],
                message_status: 0,
            },
        ],
        option: {
            send_message_scene: "",
            create_time_ms: nowMs,
            collect_id: "",
            is_audio: false,
            answer_with_suggest: false,
            agent_mode: 2,
            tts_switch: false,
            // 实测 UI：need_deep_think 固定为 0（数字），与 reasoning_effort=3 无关
            need_deep_think: opts.useDeepThink ? 3 : 0,
            click_clear_context: false,
            from_suggest: false,
            is_regen: false,
            is_replace: false,
            is_from_click_option: false,
            is_from_click_softlink: false,
            disable_sse_cache: false,
            select_text_action: "",
            is_select_text: false,
            resend_for_regen: false,
            scene_type: 0,
            unique_key: randomUuid(),
            start_seq: 0,
            need_create_conversation: opts.needCreate,
            conversation_init_option: { need_ack_conversation: true },
            conversation_init_ext: { model_item_key: "0", reasoning_effort: reasonStr, mode_id: "1" },
            regen_query_id: [],
            edit_query_id: [],
            regen_instruction: "",
            no_replace_for_regen: false,
            message_from: 0,
            shared_app_name: "",
            shared_app_id: "",
            sse_recv_event_options: { support_chunk_delta: true },
            support_lazy_fetch_stream: true,
            is_ai_playground: false,
            is_old_user: true,
            general_task_param: { server_do_compare: true },
            recovery_option: { is_recovery: false, req_create_time_sec: nowSec, append_sse_event_scene: 0 },
            message_storage_type: 0,
            related_deleted_message_ids: {},
            connector_info_list: [],
            model_config: { model_item_key: "0", model_extra_params: {}, reasoning_effort: reasonNum },
            aggregate_params: {
                mention_skill_list: "[]",
                mention_plugin_list: "[]",
                mention_ext: "[{}]",
                conversation_mode: "1",
                mode_id: "1",
                model_item_key: "0",
                agent_mode: "2",
                reasoning_effort: reasonStr,
                provider_id: "",
            },
            conversation_mode: 1,
        },
        user_context: [],
        ext: {
            agent_mode: "2",
            // 实测 UI：use_deep_think 固定为 "0"
            use_deep_think: opts.useDeepThink ? "3" : "0",
            sub_conv_firstmet_type: opts.needCreate ? "1" : "0",
            general_task_param: JSON.stringify({ server_do_compare: true }),
            collection_id: "",
            is_finish: "1",
            conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
            commerce_credit_config_enable: "0",
        },
    };
    return JSON.stringify(payload);
}
export function randomUuid() {
    if (typeof globalThis.crypto?.randomUUID === "function")
        return globalThis.crypto.randomUUID();
    const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** 提取 SSE data 块里的助手增量文本 */
export function extractDelta(json, event) {
    if (!json || typeof json !== "object")
        return "";
    if (json.delta?.content != null)
        return String(json.delta.content);
    if (json.content?.text_block?.text != null)
        return String(json.content.text_block.text);
    if (typeof json.content === "string")
        return json.content;
    if (json.text != null)
        return String(json.text);
    if (event === "message" && json.delta != null)
        return String(json.delta);
    return "";
}
export async function launchDoubaoBrowser(cred) {
    // ── 优先用真实 Chrome profile（游客模式也含设备指纹，零风控）──
    // 实测：无 sessionid 的游客身份 + 真实 profile 指纹 → completion 无风控、正常出文本；
    // 只需要 s_v_web_id / ttwid 等设备指纹，不需要登录。
    const profileDir = process.env["DOUBAO_CHROME_PROFILE"] || defaultProfileDir();
    let browser = null;
    let context;
    if (profileDir && fs.existsSync(profileDir)) {
        try {
            context = await chromium.launchPersistentContext(profileDir, {
                headless: false,
                channel: "chrome",
                args: ["--disable-blink-features=AutomationControlled"],
                viewport: { width: 1280, height: 860 },
            });
            browser = context.browser();
        }
        catch {
            // 回退到普通 launch + 注入 cookie
            browser = await chromium.launch({ headless: false });
            context = await browser.newContext({
                userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
                viewport: { width: 1280, height: 800 },
            });
        }
    }
    else {
        browser = await chromium.launch({ headless: false });
        context = await browser.newContext({
            userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
            viewport: { width: 1280, height: 800 },
        });
    }
    // cookie 模式才注入（profile 模式已自带 cookie，注入多余 cookie 反而可能冲突）
    if (!(profileDir && fs.existsSync(profileDir))) {
        const host = new URL(CHAT_URL).hostname;
        await context.addCookies(Object.entries(cred.cookies).map(([name, value]) => ({ name, value, domain: host, path: "/" })));
    }
    const page = context.pages()[0] ?? (await context.newPage());
    // 拦截页面自身发出的请求，抓取真实动态 query 参数模板（device_id/web_id/tea_uuid/region 等
    // 每次会话不同，不能用 credential 里的陈旧值，否则会被风控判为异常指纹）
    const liveParams = {};
    page.on("request", (req) => {
        try {
            const u = req.url();
            if (!/^https:\/\/www\.doubao\.com\/(alice|im|samantha)\//.test(u))
                return;
            const qs = u.slice(u.indexOf("?") + 1);
            if (!/device_id=|web_id=/.test(qs))
                return;
            const out = {};
            for (const pair of qs.split("&")) {
                const i = pair.indexOf("=");
                if (i < 0)
                    continue;
                const k = pair.slice(0, i);
                if (/^(a_bogus|X-Bogus|msToken|web_tab_id|connector_id)$/.test(k))
                    continue;
                out[k] = decodeURIComponent(pair.slice(i + 1));
            }
            // web_id/tea_uuid：每次会话新生成，必须用**最新**值（首个可能是旧的缓存值）
            for (const k of ["web_id", "tea_uuid", "region", "sys_region", "pc_version", "doubao_pc_version", "language", "tz_name", "samantha_web"]) {
                if (out[k])
                    liveParams[k] = out[k];
            }
            // device_id：只接受非空值（部分接口带空串）
            if (out.device_id)
                liveParams.device_id = out.device_id;
        }
        catch { }
    });
    await page.goto(CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => { });
    let msToken = "";
    // msToken 来自响应头 x-ms-token（cookie 里没有，URL 里必须有）。
    // 页面自己发请求时就会返回，拦截并持续更新，供后续 completion/batch_get 使用。
    page.on("response", (res) => {
        try {
            const v = res.headers()["x-ms-token"];
            if (typeof v === "string" && v.length > 10)
                msToken = v;
        }
        catch { }
    });
    const pending = new Map();
    const done = new Set();
    await page.exposeFunction("__doubaoStreamChunk", async (requestId, chunk) => {
        if (chunk === null) {
            done.add(requestId);
            return;
        }
        let arr = pending.get(requestId);
        if (!arr) {
            arr = [];
            pending.set(requestId, arr);
        }
        arr.push(chunk);
    });
    let warmedUp = false;
    /** 风控后预热状态不可信（会话/身份可能已被标记），重置以便下次重新预热 */
    const resetWarmUp = () => {
        warmedUp = false;
    };
    /**
     * 预热：先让页面 UI 真实发一条消息，建立“这个会话是真人”的信任。
     * 实测：未预热直接 fetch → shark_admin/semantic_reasoning 风控；
     *       预热后同页面代码直连 → 无风控。这是风控规避的关键一步。
     */
    // 缺口 2：预热文本随机化 —— 每次一模一样的开场白本身就是机器特征。
    // 从自然短句中随机选，并加随机停顿。
    const WARMUP_TEXTS = [
        "你好",
        "在吗",
        "你好呀",
        "嗨，帮我看看 ",
        "我想问个事 ",
        "今天怎么样",
        "嗨",
        "我需要一个建议 ",
    ];
    const pickWarmupText = () => WARMUP_TEXTS[Math.floor(Math.random() * WARMUP_TEXTS.length)];
    async function warmUp(text) {
        if (warmedUp)
            return true;
        // 随机化：未显式传入时从候选里挑，并带随机尾部空格/停顿
        const phrase = text ?? pickWarmupText();
        try {
            const ed = page.locator('[contenteditable="true"]').first();
            // 等输入框渲染出来（新页面可能还没挂载）
            await ed.waitFor({ state: "visible", timeout: 30000 }).catch(() => { });
            if ((await ed.count()) === 0) {
                return false;
            }
            await ed.click({ timeout: 15000 });
            // 随机停顿 250-900ms，模仿真人点击后思考
            await page.waitForTimeout(250 + Math.floor(Math.random() * 650));
            await page.keyboard.type(phrase, { delay: 30 + Math.floor(Math.random() * 40) });
            await page.waitForTimeout(400);
            await page.keyboard.press("Enter");
            // 等回复开始（出现 STREAM_CHUNK / 页面文本增长），最多 45s
            for (let i = 0; i < 45; i++) {
                await page.waitForTimeout(1000);
                const ok = await page
                    .evaluate(() => {
                    const t = document.body.innerText || "";
                    return t.includes("停止生成") || /AI 生成|本回答由/.test(t);
                })
                    .catch(() => false);
                if (ok)
                    break;
            }
            warmedUp = true;
            return true;
        }
        catch {
            return false;
        }
    }
    async function ensureReady() {
        // 诊断证明：goto 失败后页面会自然重新加载，不干预纯等待 ~10s 即恢复。
        // 反复 page.goto 反而会打断正在加载的页面，故只等、不重试 goto。
        for (let i = 0; i < 20; i++) {
            const ok = await page
                .evaluate(() => typeof window.bdms?.frontierSign === "function")
                .catch(() => false);
            if (ok)
                return;
            await new Promise((r) => setTimeout(r, 4000));
        }
        throw new Error("bdms.frontierSign 未就绪（豆包前端加载失败、网络抖动或登录态失效）");
    }
    let lastRaw = "";
    async function signUrl(path, query) {
        const qs = Object.entries(query)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .join("&");
        for (let attempt = 0; attempt < 3; attempt++) {
            const raw = await page
                .evaluate((q) => {
                try {
                    return window.bdms.frontierSign(q);
                }
                catch (e) {
                    return "ERR:" + e.message;
                }
            }, qs)
                .catch((e) => "ERR:" + e.message);
            lastRaw = raw;
            if (typeof raw === "string" && raw.startsWith("ERR:"))
                throw new Error("frontierSign: " + raw);
            // frontierSign 可能返回对象 { a_bogus } / { X-Bogus } 或字符串
            const obj = typeof raw === "string"
                ? (() => { try {
                    return JSON.parse(raw);
                }
                catch {
                    return null;
                } })()
                : raw;
            if (obj && typeof obj === "object") {
                if (obj.a_bogus)
                    return `${path}?${qs}&a_bogus=${obj.a_bogus}`;
                if (obj["X-Bogus"])
                    return `${path}?${qs}&X-Bogus=${obj["X-Bogus"]}`;
            }
            else if (typeof raw === "string" && raw.length > 8 && !raw.startsWith("{")) {
                return `${path}?${qs}&X-Bogus=${raw}`;
            }
            await new Promise((r) => setTimeout(r, 500));
        }
        throw new Error("frontierSign 三次失败: " + String(lastRaw).slice(0, 80));
    }
    /** 实时动态 query 参数：优先用页面自身请求拦截到的真实值（最准），
     *  其次 fallback 到 _CHAT_APP_（只能拿到 web_id/pc_version）。
     *  这些值每次会话不同，绝不能用 credential 里的陈旧值。 */
    async function getLiveQueryParams() {
        const merged = { ...liveParams };
        if (!merged.web_id || !merged.pc_version) {
            try {
                const r = await page.evaluate(() => {
                    const app = window._CHAT_APP_ || {};
                    const ld = app.PREFETCHED_DATA?.chat_layout || {};
                    return {
                        web_id: typeof ld.launchCore?.web_id === "string" ? ld.launchCore.web_id : "",
                        pc_version: typeof ld.pc_version === "string" ? ld.pc_version : "",
                        region: typeof ld.region === "string" ? ld.region : "",
                    };
                });
                if (r) {
                    if (!merged.web_id && r.web_id)
                        merged.web_id = r.web_id;
                    if (!merged.tea_uuid && r.web_id)
                        merged.tea_uuid = r.web_id;
                    if (!merged.pc_version && r.pc_version)
                        merged.pc_version = r.pc_version;
                    if (!merged.region && r.region)
                        merged.region = r.region;
                }
            }
            catch { }
        }
        return merged;
    }
    async function streamChat(url, bodyJson, conversationId, needCreate) {
        // signUrl 返回的是相对路径，必须先补成**绝对 URL**。
        // 实测：传相对路径会被 shark_admin 判为异常（710022004）；绝对 URL 则正常。
        const absUrl = url.startsWith("http") ? url : "https://www.doubao.com" + url;
        const requestId = "req_" + randomUuid().slice(0, 16);
        pending.set(requestId, []);
        // 页面内：1) 发 completion SSE（回传 SSE 块供提取 cid） 2) 拿 cid 后发 batch_get 拉 AI 文本（回传 __TEXT__）
        const jsCode = `async ([url, payloadJson, requestId, seedCid]) => {
      const csrf = (document.cookie.match(/passport_csrf_token=([^;]+)/) || [])[1] || '';
      const headers = { 'Content-Type': 'application/json', 'agw-js-conv': 'str, str' };
      if (csrf) headers['x-tt-passport-csrf-token'] = csrf;
      // referrer 必须是本地对话页（真人特征），从 body 的 client_meta.local_conversation_id 推导
      let refUrl = location.href;
      try {
        const lc = JSON.parse(payloadJson)?.client_meta?.local_conversation_id;
        if (lc) refUrl = 'https://www.doubao.com/chat/' + lc;
      } catch (e) {}
      let cid = seedCid || '';
      const emitText = async (s) => { if (s) await __doubaoStreamChunk(requestId, '__TEXT__:' + s); };
      // 拉取 batch_get 里的 AI 文本（content_block 的 text_block.text，block_type=10000）。
      // 按真实抓包基准：batch_get 不带签名/不带 msToken，device_id 为空，web_id/tea_uuid 为会话 id。
      // 轮询直到拿到非空文本或消息完成（content_status 不再是生成中），避免拉到"正在思考"的空块。
      async function pullBatch(cid) {
        const webId = (() => {
          const app = window._CHAT_APP_ || {};
          return app.PREFETCHED_DATA?.chat_layout?.launchCore?.web_id
            || app.PREFETCHED_DATA?.chat_layout?.web_id || '';
        })();
        const pcv = (window._CHAT_APP_?.PREFETCHED_DATA?.chat_layout?.pc_version) || '3.45.7';
        const region = (window._CHAT_APP_?.PREFETCHED_DATA?.chat_layout?.region) || 'CN';
        const buildUrl = () => {
          const q = {
            version_code: '20800', language: 'zh', device_platform: 'web', doubao_device_platform: 'web',
            aid: '497858', real_aid: '497858', pkg_type: 'release_version', device_id: '',
            pc_version: pcv, doubao_pc_version: pcv, web_id: webId, tea_uuid: webId,
            region: region, sys_region: region, samantha_web: '1', web_platform: 'browser',
            'use-olympus-account': '1', web_tab_id: crypto.randomUUID(),
          };
          const qs = Object.entries(q).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
          return 'https://www.doubao.com/im/conversation/batch_get?' + qs;
        };
        const body = JSON.stringify({ cmd: 1111, uplink_body: { batch_get_conv_info_uplink_body: { conversation_id: [cid], option: { recent_message_count_per_conv: 1 }, ext: {} } }, sequence_id: crypto.randomUUID(), channel: 2, version: '1' });
        // 判断消息是否「完成」：以回答块（block_type=10000）的 is_finish 为准，
        // 不能看「任意块 is_finish」——elapsed/thinking 块先完成，回答块可能还没生成。
        // content_status: 120 = 生成中，121/122 = 完成（实测样本 120 时 text 仍为空）。
        const msgDone = (m) => {
          const cs = m?.content_status;
          if (cs === 121 || cs === 122 || cs === 200) return true;
          if (cs === 120) return false;
          let cb = m?.content_block; if (typeof cb === 'string') { try { cb = JSON.parse(cb); } catch (e) {} }
          if (!Array.isArray(cb)) return false;
          const answer = cb.filter((b) => b?.block_type === 10000);
          return answer.length > 0 && answer.every((b) => b?.is_finish === true);
        };
        const extractText = (j) => {
          const list = j?.downlink_body?.batch_get_conv_info_downlink_body?.conversation_info_list;
          const arr = Array.isArray(list) ? list : [];
          let text = ''; let latest = null;
          for (const conv of arr) {
            const msgs = conv.messages || [];
            // 取最新一条 AI 消息（user_type=2，即 bot）
            for (let i = msgs.length - 1; i >= 0; i--) {
              const m = msgs[i];
              if (m?.user_type !== 2) continue;
              let cb = m.content_block;
              if (typeof cb === 'string') { try { cb = JSON.parse(cb); } catch (e) {} }
              if (!Array.isArray(cb)) continue;
              for (const b of cb) { if (b?.content?.text_block?.text) text += b.content.text_block.text; }
              if (!latest) latest = m;
              break;
            }
          }
          return { text, latest };
        };
        const t0 = Date.now();
        const TIMEOUT = 60000;   // 拉取超时 60s
        const INTERVAL = 800;    // 轮询间隔
        let emitted = 0;
        while (Date.now() - t0 < TIMEOUT) {
          try {
            const r = await fetch(buildUrl(), { method: 'POST', headers, body, credentials: 'include' });
            const j = await r.json().catch(() => null);
            if (j) {
              const { text, latest } = extractText(j);
              // 增量发文本（只发新增长度）
              if (text.length > emitted) {
                await emitText(text.slice(emitted));
                emitted = text.length;
              }
              // 拿到文本且消息完成 → 结束
              if (latest && msgDone(latest) && emitted > 0) return;
              // 完成态但无文本 → 也结束（避免空转）
              if (latest && msgDone(latest) && emitted === 0 && text === '') {
                // 再等一轮看是否补全；若连续两次完成仍空则退出
                await new Promise((r2) => setTimeout(r2, INTERVAL));
                const r2 = await fetch(buildUrl(), { method: 'POST', headers, body, credentials: 'include' }).catch(() => null);
                const j2 = r2 ? await r2.json().catch(() => null) : null;
                if (j2) {
                  const t2 = extractText(j2);
                  if (t2.text.length > emitted) await emitText(t2.text.slice(emitted));
                }
                return;
              }
            }
          } catch (e) {}
          await new Promise((r) => setTimeout(r, INTERVAL));
        }
      }
      try {
        // referrer 必须是当前对话页（真人特征）——缺失会被 shark_admin 判为异常请求。
        const res = await fetch(url, { method: 'POST', headers, body: payloadJson, credentials: 'include', referrer: refUrl });
        // 轮换 msToken：响应头 x-ms-token（下次请求用它，cookie 里没有）
        try { const nm = res.headers.get('x-ms-token'); if (nm) await __doubaoStreamChunk(requestId, '__MSTOKEN__:' + nm); } catch (e) {}
        if (!res.ok) { const t = await res.text(); await __doubaoStreamChunk(requestId, '__HTTP_ERROR__:' + res.status + ':' + t.slice(0,500)); }
        else {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = ''; let currentEvent = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\\n');
            buffer = lines.pop() || '';
            for (const raw of lines) {
              const line = raw.trim();
              if (!line) continue;
              if (line.startsWith('event: ')) { currentEvent = line.slice(7); continue; }
              if (line.startsWith('id: ')) continue;
              if (!line.startsWith('data: ')) continue;
              const dataStr = line.slice(6);
              if (!dataStr || dataStr === '{}') continue;
              try {
                const obj = JSON.parse(dataStr);
                obj._event = currentEvent;
                // 风控/错误藏在 SSE 的 STREAM_ERROR 块里，必须显式回传，不能静默丢
                if (obj.error_code != null) {
                  await __doubaoStreamChunk(requestId, '__RISK__:' + obj.error_code + ':' + (obj.error_msg || '') + ':decision=' + JSON.stringify(obj.extra?.decision || '').slice(0, 180));
                }
                const c = obj.conversation_id || obj.conversation?.id || obj.data?.conversation_id
                  || obj.ack_client_meta?.conversation_id
                  || obj.downlink_body?.pull_msg_notify?.conversation_id
                  || obj.downlink_body?.batch_get_conv_info_downlink_body?.conversation_info_list?.[0]?.conversation_id;
                if (c && c !== '0' && !cid) { cid = c; await __doubaoStreamChunk(requestId, '__CID__:' + cid); }
                // STREAM_CHUNK：AI 回复的文本增量在 patch_op[].patch_value.content_block[]
                // 里 block_type=10000 的 text_block.text（之前漏读，导致拿不到文本）
                try {
                  const ops = obj.patch_op || [];
                  for (const op of ops) {
                    const pv = op?.patch_value;
                    const blocks = pv?.content_block || (Array.isArray(pv) ? pv : []);
                    for (const b2 of (Array.isArray(blocks) ? blocks : [])) {
                      const t = b2?.content?.text_block?.text;
                      if (typeof t === 'string' && t) await __doubaoStreamChunk(requestId, '__TEXT__:' + t);
                    }
                  }
                } catch (e) {}
                await __doubaoStreamChunk(requestId, JSON.stringify(obj));
              } catch (e) {}
            }
          }
          // completion SSE 已带完整流式文本；batch_get 仅作兼容回退（无文本时）
          if (cid) await pullBatch(cid);
        }
      } catch (e) {
        await __doubaoStreamChunk(requestId, '__ERROR__:' + e.message);
      } finally {
        await __doubaoStreamChunk(requestId, null);
      }
    }`;
        // Playwright 不会执行「字符串函数」，需把 jsCode 编译成真 Function 对象再 evaluate
        const pageFn = new Function("return (" + jsCode + ")")();
        await page.evaluate(pageFn, [absUrl, bodyJson, requestId, conversationId]).catch(() => { });
        async function* gen() {
            let drained = 0;
            const t0 = Date.now();
            while (true) {
                // 240s 硬超时，防上游不结束导致永久挂起
                if (Date.now() - t0 > 240000) {
                    yield "__ERROR__:stream timeout 240s";
                    break;
                }
                const arr = pending.get(requestId) ?? [];
                while (drained < arr.length) {
                    yield arr[drained++];
                }
                if (done.has(requestId)) {
                    const arr2 = pending.get(requestId) ?? [];
                    while (drained < arr2.length)
                        yield arr2[drained++];
                    break;
                }
                await new Promise((r) => setTimeout(r, 40));
            }
        }
        return gen();
    }
    return {
        ensureReady,
        signUrl,
        streamChat,
        getLiveQueryParams,
        warmUp,
        isWarmedUp: () => warmedUp,
        resetWarmUp,
        getMsToken: () => msToken,
        setMsToken: (v) => (msToken = v),
        async close() {
            // persistentContext 下 context.close() 才会真正落盘 cookie 并退出
            await context.close().catch(() => { });
            if (browser)
                await browser.close().catch(() => { });
        },
    };
}
/** 便捷：构造 LLM URL（签名后） */
export function signForCompletion(cred, signUrl, msToken) {
    const query = buildQueryParams(cred, msToken, randomUuid());
    return signUrl("/chat/completion", query);
}
// ---------------------------------------------------------------------------
// 单例浏览器管理（供 index/stream 复用，避免每次起新 Chromium）
// ---------------------------------------------------------------------------
let singleton = null;
let singletonFp = "";
function fpOf(cred) {
    return cred.sessionid + "|" + Object.keys(cred.cookies).length + "|" + cred.savedAt;
}
export async function ensureBrowser(cred) {
    if (singleton && singletonFp === fpOf(cred))
        return singleton;
    if (singleton)
        await singleton.close().catch(() => { });
    singleton = await launchDoubaoBrowser(cred);
    singletonFp = fpOf(cred);
    return singleton;
}
export async function closeBrowser() {
    if (singleton) {
        await singleton.close().catch(() => { });
        singleton = null;
    }
}
/** 便捷：独立对话（不依赖 Pi），打印增量 */
export async function streamDoubao(text, onDelta, opts) {
    const { loadCredential, credUsable } = await import("./cookie.js");
    const cred = loadCredential();
    if (!cred || !credUsable(cred))
        throw new Error("无有效豆包登录态");
    const browser = await ensureBrowser(cred);
    await browser.ensureReady();
    // 预热：先用 UI 真实发一条建立会话信任（否则 shark_admin 会拦）
    if (opts?.warmUp !== false) {
        const ok = await browser.warmUp();
        if (ok)
            onDelta("", false); // 预热完成，无输出
    }
    const msgUuid = randomUuid();
    const needCreate = opts?.needCreate ?? !opts?.conversationId;
    const body = buildChatPayload({
        text,
        conversationId: opts?.conversationId ?? "",
        botId: cred.botId ?? "0",
        needCreate,
        msgUuid,
    });
    const live = (await browser.getLiveQueryParams()) ?? {};
    // 等 msToken 就绪（来自页面自身请求的响应头 x-ms-token）。
    // 真实 completion URL 必须带 msToken，缺了会被风控当异常请求。
    for (let i = 0; i < 20 && !browser.getMsToken(); i++) {
        await new Promise((r) => setTimeout(r, 500));
    }
    // 直接用 buildQueryParams 的 live 参数（实时会话值优先，含 device_id/web_id/tea_uuid/region）
    const url = await browser.signUrl("/chat/completion", buildQueryParams(cred, browser.getMsToken(), randomUuid(), live));
    let outConv = null;
    for await (const raw of await browser.streamChat(url, body, opts?.conversationId ?? "", needCreate)) {
        if (raw.startsWith("__HTTP_ERROR__:")) {
            onDelta("上游错误: " + raw.slice("__HTTP_ERROR__:".length, 120), true);
            break;
        }
        if (raw.startsWith("__ERROR__:")) {
            onDelta("浏览器异常: " + raw.slice("__ERROR__:".length), true);
            break;
        }
        if (raw.startsWith("__RISK__:")) {
            onDelta("豆包风控: " + raw.slice("__RISK__:".length), true);
            break;
        }
        if (raw.startsWith("__CID__:")) {
            outConv = raw.slice("__CID__:".length);
            continue;
        }
        if (raw.startsWith("__TEXT__:")) {
            onDelta(raw.slice("__TEXT__:".length), false);
            continue;
        }
        if (raw.startsWith("__MSTOKEN__:")) {
            browser.setMsToken(raw.slice("__MSTOKEN__:".length));
            continue;
        }
        try {
            const obj = JSON.parse(raw);
            const d = extractDelta(obj, obj._event);
            if (d)
                onDelta(d, false);
            const cid = obj.conversation_id || obj.conversation?.id || obj.data?.conversation_id
                || obj.downlink_body?.pull_msg_notify?.conversation_id;
            if (cid && cid !== "0")
                outConv = String(cid);
        }
        catch { }
    }
    onDelta("", true);
    return outConv;
}
