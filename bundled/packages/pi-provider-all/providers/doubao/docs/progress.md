# Progress — pi-provider-doubao

> 最新结论见 `docs/conclusion.md`（2026-11-15）。本文件保留阶段记录。

## 阶段一（2026-11-14）：链路探索
- ✓ Playwright Chromium 注入 cookie → `window.bdms.frontierSign` 可用
- ✓ 浏览器内 fetch → HTTP 200 text/event-stream
- ✓ 抓包拿到真实 LLM 请求体（`/chat/completion`）
- ✓ 按抓包修 `buildChatPayload`/`buildQueryParams`
- ⚠ 当时误判：`710020202` / `710022004` 被归因为「参数 / 账号限流 / 风控墙」

## 阶段二（2026-11-15）：定位总根因并修复
- 🔑 **发现**：`page.evaluate("() => {...}")` 传字符串函数**不执行**（返回 `undefined`）。
  用 `test_eval.mjs` 实证：字符串→`undefined`，真函数→`true`。
- ✓ 修 `ensureReady` / `signUrl` / `getLiveQueryParams` / `streamChat` 全用真函数
  （`streamChat` 的 jsCode 用 `new Function` 编译成真函数再 evaluate）
- ✓ `signUrl` 兼容 `frontierSign` 返回**对象** `{X-Bogus}`（实测确认）
- ✓ 实时读 `_CHAT_APP_.PREFETCHED_DATA.chat_layout` 拿动态 `device_id`/`pc_version`
- ✓ 修 `samantha_w` / `region(JP)` / `reasoning_effort=0`

## 阶段三（2026-11-15）：数据流结构摸清（文本链路未打通）
- 🔑 **发现**：豆包是「触发 + 长连接拉取」架构，AI 文本**不在 completion SSE 里**
- ✓ `completion` 返回 `DOWNLINK_CMD(cmd=50080, pull_msg_notify)`
- ✓ 前端据此发 `im/conversation/batch_get`，回复应在
  `conversation_info_list[].messages[].content_block[]` 的 `block_type=10000.text_block.text`
- ✓ 以真实 body+query 重放拿到 `HTTP 200` + `batch_get` 响应
- ❌ **更正**：该响应里**没有本次对话的 AI 回复文本**。当时把
  `first_page_participant_list[1].description`（bot 简介）误判为回复。真实 AI 消息
  `text=""` / `content_status=120`（未完成）。详见 conclusion.md 开头。
- ✓ `batch_get` 拉取逻辑落进 `streamChat`，文本经 `__TEXT__:` 回传 `stream.ts`
  （但用真实响应跑该提取逻辑输出长度为 0，且只拉一次、无轮询）

## 阶段四：残留风控（非代码缺陷）
- `710022004` / `shark_admin` / `semantic_reasoning` / `type=verify`
- A/B 对照证明与请求特征 + 账号风控状态相关，高频重试自我强化
- 应对：冷却 + 单次验证（见 conclusion.md）；或补浏览器轮换池 / 验证码处理

## 阶段五（01:20）：可观测性 + off-by-one 修复
- ✓ SSE `STREAM_ERROR` 的 `error_code` 不再静默丢弃 → `__RISK__` 明确报出
- ✓ 6 个 `__XXX__:` 前缀 `slice` 全 off-by-one（少切冒号）→ 统一 `slice(prefix.length)`
  （cid 被污染会破坏会话复用、自我强化风控）
- ✓ `verify_e2e.mjs` 收集并打印 `done=true` 诊断消息
- ✓ 前缀切分单元验证 6/6 通过；冷却后单次验证仍报 `710022004`，确认为账号风控窗口

## 阶段六：复核推翻「已打通」结论 + 修复文本链路
- 核验 `captures/batchget_full.json`：全文件 4 处中文长字符串，无一是 AI 回复；
  `pullBatch` 提取结果长度 0。结论降级为「请求链路通，文本链路未通」。
- ✓ 发现 `samantha_w=samantha_we` 是抓包 URL 被 `slice(0,300)` 截断的假象 → 回退 `samantha_web=1`
- ✓ 发现真实 `batch_get` **不带签名/msToken**、`device_id` 为空、`web_id`/`tea_uuid` 为会话 id → 重写 query
- ✓ `pullBatch` 改为轮询（800ms×60s）+ 增量推送
- ✓ `msgDone` 改为只看 `block_type=10000` 回答块（原「任意块 is_finish」会把 120 误判完成）
- ✓ 新增离线单测 `tests/pullbatch.test.mjs`，`npm test` 5/5 通过

## 阶段七（2026-11-15）：真实 jsCode 链路模拟验证
- ✓ 从 `dist/browser.js` 抽出**真正会跑的 jsCode**（7496 字，非复刻），
  用 mock window/document/crypto/fetch 跑通 `completion → cid → 轮询 pullBatch → __TEXT__`
  → 输出完整文本；风控路径正确回 `__RISK__`
- ✓ 新增 `tests/pipeline.test.mjs`（3 条）；`npm test` 共 **8/8 通过**
- 意义：证明代码逻辑正确；但真实环境可用性仍待风控放行后验证

## 阶段八（2026-11-15 01:40）：实时参数拦截 + 决定性实测
- 🔑 发现页面加载时自动发大量带完整参数的请求 → 改为 `page.on('request')` 拦截真实模板
  （比 `_CHAT_APP_` 准：那里只有 web_id，没有 device_id/tea_uuid/region）
- ✓ `buildQueryParams(cred, msToken, tabId, live)` 支持 live 覆盖；`stream.ts` 复用同一函数
- ✓ 验证结果：实际发出的 query 与真实请求**逐字段一致**
- ❌ **仍 710022004**：且用「真实 body」与「生成 body」两次发送均被拦
- 结论：参数/body/签名已无差异，风控是**账号级持续状态**（需人机验证）

## 阶段九（2026-11-15 01:55）：补齐 msToken + 最终定位
- 🔑 `msToken` **不在 cookie 里**，而在响应头 `x-ms-token`（拦截到 18 个）
- ✓ `page.on('response')` 持续更新 msToken；页面内 fetch 回传 `__MSTOKEN__`
- ✓ 实测：msToken 104 字符，写入 query
- ❌ 参数/签名/msToken/body 全与真实一致，**仍 710022004**
- 结论：账号级 `type=verify`（需人机验证），非代码可修
- ✓ 新增 `verify-human.mjs`（人工过验证 + 自动存 cookie 助手）

## 当前状态
- 静态：`tsc` ✓、`npm test` 8/8 ✓
- 请求：已与真实浏览器逐字段一致（含 msToken）
- **新建对话仍被拦**：账号级风控；`batch_get` 拉历史文本可正常工作
- 出路：① 网页版手动完成验证；② 换账号；③ 火山方舟 API
