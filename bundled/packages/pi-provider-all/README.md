# pi-provider-all

五个 pi provider 扩展的合并包：**WorkBuddy（CN + Global）、Kimi、DeepSeek、Qwen、Doubao**。

一个 package，五个独立扩展入口（`pi.extensions` 数组）——pi 逐个加载，某个 provider 出错不影响其余四个。命令、provider ID、凭据目录与拆分版完全一致，合并前后数据互通，无需迁移。

## Provider 一览

| Provider | ID | 登录方式 | 主要命令 |
|---|---|---|---|
| WorkBuddy CN / Global | `workbuddy` / `workbuddy-global` | 桌面端自动发现 / OAuth 扫码 | `/workbuddy`（面板，Alt+W）、`/workbuddy.status` 等 |
| Kimi | `kimi` | 桌面端凭证发现 | `/kimi`、`/kimi.login`、`/kimi.catalog` 等 |
| DeepSeek | `deepseek` | Chrome profile 复制 + 提取 token | `/deepseek.login`、`/deepseek.status` 等 |
| Qwen | `qwen` | Playwright 浏览器扫码 | `/qwen.login`、`/qwen.reload` 等 |
| Doubao | `doubao` | Playwright 扫码 + 浏览器签名 | `/doubao.login`、`/doubao.reload` 等 |

各 provider 的详细说明见 `providers/<name>/README.md`。

## 安装

在 pi 的 packages 里指向本目录（或 GitHub 仓库）即可，五个 provider 一起注册。

## 目录结构

```
providers/<name>/   各 provider 独立源码、登录脚本、文档、测试
shared/pi-auth.ts   与 pi auth.json 双向同步（五家共用一份）
scripts/build.mjs   esbuild 逐入口打包（运行时不依赖 dist）
```

## 开发

```bash
npm install            # playwright 会跳过浏览器下载（复用已装浏览器）
npm run typecheck      # tsc --noEmit（覆盖全部五个 provider）
npm run build          # 产出 dist/<provider>.js
```

注意：`captures/` 类抓包目录有意未纳入本包（含 token/cookie 等敏感数据），仍留在各原目录。
