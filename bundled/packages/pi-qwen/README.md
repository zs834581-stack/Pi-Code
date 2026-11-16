# pi-provider-qwen

> Pi 的千问（Qwen / 通义千问）provider —— 通过**真实 Chrome profile 驱动网页版**，
> 让 Pi 能像人一样在页面上提问并读取回复。

## 为什么必须用浏览器

千问网页版的聊天端点 `chat2.qianwen.com/api/v2/chat` 需要 **`bx-ua` 签名**
（阿里 baxia SDK 生成，含 DOM 指纹 + 行为数据）。实测：

| 尝试 | 结果 |
|---|---|
| 直接 `fetch` | `403 {"code":"EX015","msg":"签名错误"}` |
| `fetch` + 手动 `baxiaCommon.getUA()` | `403 EX015` |
| `XMLHttpRequest` | `403 EX015` |

⇒ 只能让页面自己发请求，我们从 DOM 读取渲染后的文本。

## 工作原理

```
1. Playwright 启动你的真实 Chrome profile（登录态 + 设备指纹都在）
2. 等 baxia SDK 就绪（baxiaCommon.getUA() 能返回完整签名）
3. 在输入框里键入问题 → 点「发送消息」
4. 页面自己完成签名与请求
5. 从 DOM 读取 AI 回复正文：
     .markdown-pc-special-class
       └ .qk-markdown
           ├ .qk-md-paragraph   ← 正文（拼接）
           ├ hr.qk-md-hr        ← 遇此停止（后面是推荐追问）
           └ .qk-md-paragraph
6. 转成 Pi 的 text_delta 事件
```

## 安装

```bash
# 在 Pi 的 settings.json 里加本地路径
# %USERPROFILE%\.pi\agent\settings.json
{
  "packages": [
    "D:/AI代理插件/pi-provider-Qwen"
  ]
}
```

**必须完全退出 Pi 进程再重启**（`/reload` 不会重新扫描 packages）。

## 首次配置（重要）

```bash
cd D:/AI代理插件/pi-provider-Qwen

# 1) 从你的 Chrome 复制一份 profile（Chrome 需先关闭）
node setup-profile.mjs

# 2) 打开浏览器，扫码登录千问（登录态存入 profile）
node login.mjs

# 3) 验证
npm run build
node verify.mjs
```

profile 位置：`%LOCALAPPDATA%\pi-provider-qwen\chrome-profile`
可用环境变量 `QWEN_CHROME_PROFILE` 覆盖。

## 使用

Pi 里 `/model` 选 **千问（网页版）**（`qwen/qwen-web`）即可对话。

| 命令 | 说明 |
|---|---|
| `/qwen.status` | profile / 登录态 / 浏览器就绪情况 |
| `/qwen.chat <问题>` | 独立验证：直接问一句 |
| `/qwen.reload` | 重置浏览器实例 |

## 会话同步

Pi 会话与千问网页会话**自动对齐**：

| Pi 侧 | 千问侧 |
|---|---|
| 同一会话内连续提问（历史增长） | 留在同一千问对话，上下文延续 |
| 新建会话（历史归零/骤减） | 点「新对话」，开新千问会话 |

原理：Pi 不暴露会话 ID，故用「历史消息条数」作为代理信号——
Pi 每次请求带完整历史，续聊时单调增长，新建时骤减。
状态存于 ，重启后仍延续。

用  可查看当前的 Pi/千问会话对应关系。

## 已知限制

- **首次响应较慢**（约 15-20 秒）：需加载页面 + 等 baxia 就绪 + AI 生成
- **依赖页面结构**：千问前端改版会破坏 DOM 选择器，需更新 `.qk-markdown` 等类名
- **需保持浏览器窗口**：这是签名机制决定的，无法 headless
- **同一时刻只能跑一个实例**（浏览器单例）

## 结构

```
src/
  index.ts     Pi 扩展入口（registerProvider + 命令 + oauth 登录入口）
  stream.ts    streamSimple：驱动页面提问 → 转 text_delta 事件
  browser.ts   Playwright：启动 profile / 等 baxia / 输入发送 / 读 DOM 回复
  profile.ts   profile 路径解析
setup-profile.mjs  从 Chrome 复制 profile
login.mjs          打开浏览器登录
probe.mjs          侦察脚本（抓端点/签名，调试用）
```

## License

MIT
