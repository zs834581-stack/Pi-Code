# RSI 能力移植报告 — v0.8.2 (D:\pi-agent-desktop-rsi_V2)

## 目标
将完整 RSI 能力（R1–R13）从 `pi-agent-desktop-rsi` fork（`origin/main` = 上游 U0.7.7 基线，`main` = `928baa9`，含 R8–R13）移植到上游 **v0.8.2** 源码，新项目保存在 `D:\pi-agent-desktop-rsi_V2`。

## 移植方法（与 V1 相同的已验证策略）
- fork 的 RSI 全量 diff = `git diff origin/main main` = **145 文件**（base 0.7.7 → RSI main）。
- 目标 v0.8.2 比 0.7.7 又有演进，直接打补丁会冲突。对 **v0.8.2 == 0.7.7** 的文件用 `git apply` 干净应用；对 **18 个分叉文件**用 `git merge-file`（base=0.7.7 / ours=v0.8.2 / theirs=fork）做三方合并。
- 分叉文件（18）：`AGENTS.md`、`app/native-theme.css`、`components/MessageView.tsx`、`components/SessionSidebar.tsx`、`components/SettingsPanel.tsx`、`components/scheduled/ScheduledView.tsx`、`e2e/README.md`、`eslint.config.mjs`、`lib/api-types.ts`、`lib/i18n/locale-plugins.ts`、i18n 三语言包、`lib/rpc-manager.ts`、`lib/scheduled-tasks/runner.test.mjs`、`lib/scheduled-tasks/runner.ts`、`package.json`、`package-lock.json`（lock 单独重建）。
  - 注：相比 v0.8.1，v0.8.2 多分叉了 `eslint.config.mjs`、`lib/scheduled-tasks/runner.ts`、`lib/scheduled-tasks/runner.test.mjs`（上游把定时任务 runner 与 lint 配置改了）。

## 冲突解决（4 个，保留双方改动）
- `AGENTS.md`：v0.8.2 的 artifacts/session-title 路由条目 + RSI 的 `rsi/**` 条目；v0.8.2 的 artifacts/remote-relay 文档条目 + RSI 的 `rsi.md` 条目，全部保留。
- `components/SessionSidebar.tsx`：`solidifying` 状态与 `estHeight` 计算均保留；useCallback deps 合并 `archive` + `solidifySession`。
- `package.json`：`test` 取 v0.8.2 完整列表（含 relay/relay-shell/public）+ RSI 的 `lint`（`rsi:sync:check` + `lint:rsi`）；`test:e2e` 取 v0.8.2 全列表并追加 `rsi.mjs`；新增 `test:e2e:rsi`/`lint:rsi`；依赖版本取 v0.8.2（`pi-*` `^1.4.0`）；保留 RSI 的 `typebox`(dependencies) 与 `@biomejs/biome`(devDependencies)。
- `lib/scheduled-tasks/runner.test.mjs`：v0.8.2 的 time-limit 测试与 RSI 的 intent 测试（各 5 个）均为完整用例，脚本化合并，各自闭合。

## 依赖与 lock
- 重建 `package-lock.json`（`npm install --package-lock-only --registry https://registry.npmjs.org`），使其包含 RSI 直接依赖（typebox、`@biomejs/biome`），`npm ci` 可严格通过。
- 验证环境补装 v0.8.2 新增的上游依赖 `qrcode-generator@2.0.4`（V1 的 node_modules 不含），`npm install` 同步 41 个包使依赖树对齐 v0.8.2。

## 验证结果（离线，借用 V1 的 node_modules 后对齐 v0.8.2）
| 检查 | 结果 |
|---|---|
| `scripts/sync-pi-rsi.mjs --check` | ✅ 28 files / 6 patches 一致 |
| `tsc --noEmit` | ✅ 0 错误 |
| RSI 单测（lib/rsi* + scheduled-tasks + app/api/rsi + i18n usage/registry + sync） | ✅ 294 pass / 0 fail / 3 cancelled |
| i18n usage + registry | ✅ 5/5 pass |
| `biome check --error-on-warnings lib/pi-rsi` | ✅ 0 问题 |

3 个 cancelled 全在 `lib/rsi-replay.test.mjs`（子进程/CLI 重放测试），错误为 `cancelledByParent: Promise resolution is still pending but the event loop has already resolved`——**源 fork（928baa9）跑同一文件结果完全相同（6 pass / 3 cancelled）**，属沙箱环境性取消，非移植引入。

## 已知限制
1. **`package-lock.json` 已重建**：基于 npmjs.org 解析，CI 的 `npm ci` 可正常安装 RSI 依赖。
2. **更新通道已切到本 fork（已修复）**：`lib/branding.ts`、`lib/app-updates.ts` 与 `src-tauri/tauri.conf.json` 统一指向 `zs834581-stack/pi-agent-desktop-rsi`，点「更新」不会再装回不含 RSI 的上游版本。设置页「版本与更新」新增源码分支入口 `.../tree/v0.8.2`；该仓库暂无 Release 时回退显示当前版本，不再显示「暂无发布」。
3. 本机 `node_modules` 已对齐 v0.8.2，与 `package.json`/`package-lock.json` 一致。

## 提交状态
- 本地 `git init` 后提交 v0.8.2 base，再提交 RSI 移植（96 文件改动，node_modules 已被 .gitignore 排除）。
- 未推送（本次指令仅要求"保存到 D:\pi-agent-desktop-rsi_V2"）。如需推送到 GitHub 新建 `v0.8.2` 分支，告知即可。
