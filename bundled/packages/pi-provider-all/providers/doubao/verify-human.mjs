#!/usr/bin/env node
/**
 * verify-human.mjs — 人工过风控验证助手
 *
 * 用途：账号被 shark_admin 要求人机验证时，用这个脚本：
 *   1. 打开有头 Chromium（已注入你的登录 cookie）
 *   2. 你在窗口里手动发一条消息，按提示完成验证码/人机校验
 *   3. 脚本监听「LLM 回复是否成功到达」，成功即自动保存最新 cookie 到 credential.json
 *
 * 用法：
 *   node verify-human.mjs            # 默认 5 分钟窗口
 *   node verify-human.mjs 600        # 自定义秒数
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import { loadCredential, credUsable, credPath } from './dist/cookie.js';

const WAIT_SEC = Number(process.argv[2] || 300);
const cred = loadCredential();
if (!cred || !credUsable(cred)) {
  console.log('✗ 无有效 credential，请先 /doubao.login 或跑 check_login.mjs');
  process.exit(1);
}

console.log('═'.repeat(70));
console.log(' 豆包人工验证助手');
console.log('═'.repeat(70));
console.log(' 1. 浏览器将打开豆包对话页');
console.log(' 2. 请在窗口里【手动发一条消息】，例如：你好');
console.log(' 3. 若弹验证码/滑块/人机校验，请手动完成');
console.log(` 4. 脚本会监听回复是否成功，最多等 ${WAIT_SEC} 秒`);
console.log('═'.repeat(70));

const browser = await chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled'] });
const ctx = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  viewport: { width: 1280, height: 860 },
  locale: 'zh-CN',
});
await ctx.addCookies(
  Object.entries(cred.cookies).map(([name, value]) => ({ name, value, domain: 'www.doubao.com', path: '/' }))
);

const page = await ctx.newPage();

// —— 监听：completion 的状态码 / 风控 / 成功 ——
const events = [];
let verdict = null; // 'ok' | 'risk' | null

page.on('response', async (res) => {
  const u = res.url();
  if (!/\/chat\/completion/.test(u)) return;
  let body = '';
  try { body = (await res.text()).slice(0, 2000); } catch {}
  if (/710022004|710022002|semantic_reasoning|shark_admin/.test(body)) {
    verdict = verdict || 'risk';
    const m = body.match(/error_code":(\d+)/);
    events.push(`[风控] completion 返回 ${m ? m[1] : '?'}（仍在风控中）`);
    console.log(`  ⚠ 风控仍在（${m ? m[1] : '?'}），请完成页面上的验证后重发`);
  } else if (/SSE_REPLY_END|end_type/.test(body) && !/error_code/.test(body)) {
    verdict = 'ok';
    events.push('[成功] completion 正常结束');
    console.log('  ✅ 检测到正常回复流结束 —— 风控已通过！');
  }
});
page.on('response', async (res) => {
  const u = res.url();
  if (!/\/im\/conversation\/batch_get/.test(u)) return;
  try {
    const t = await res.text();
    if (t.includes('"block_type":10000')) {
      const m = t.match(/"text":"([^"]{2,})"/);
      if (m) console.log('  💬 已收到 AI 回复片段:', JSON.stringify(m[1].slice(0, 60)));
    }
  } catch {}
});

await page.goto('https://www.doubao.com/chat/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});

const t0 = Date.now();
let lastSave = 0;
while (Date.now() - t0 < WAIT_SEC * 1000) {
  await new Promise((r) => setTimeout(r, 2000));
  // 定期保存 cookie（防止用户中途关窗丢失刷新后的 token）
  if (Date.now() - lastSave > 15000) {
    lastSave = Date.now();
    try {
      const fresh = await ctx.cookies('https://www.doubao.com');
      const map = Object.fromEntries(fresh.map((c) => [c.name, c.value]));
      if (map.sessionid) {
        const c = JSON.parse(fs.readFileSync(credPath(), 'utf8'));
        c.cookies = map;
        if (map.msToken) c.msToken = map.msToken;
        fs.writeFileSync(credPath(), JSON.stringify(c, null, 2));
      }
    } catch {}
  }
  if (verdict === 'ok') break;
}

// 最终保存
try {
  const fresh = await ctx.cookies('https://www.doubao.com');
  const map = Object.fromEntries(fresh.map((c) => [c.name, c.value]));
  if (map.sessionid) {
    const c = JSON.parse(fs.readFileSync(credPath(), 'utf8'));
    c.cookies = map;
    if (map.msToken) c.msToken = map.msToken;
    c.savedAt = new Date().toISOString();
    fs.writeFileSync(credPath(), JSON.stringify(c, null, 2));
    console.log(`\n✓ cookie 已保存（${Object.keys(map).length} 个），含 msToken: ${!!map.msToken}`);
  }
} catch (e) {
  console.log('保存 cookie 失败:', e.message);
}

console.log('\n' + '─'.repeat(70));
console.log(' 事件记录:');
if (events.length === 0) console.log('  （无 completion 请求被捕获 —— 你可能还没在窗口里发消息）');
else events.forEach((e) => console.log('  - ' + e));
console.log('─'.repeat(70));

if (verdict === 'ok') {
  console.log(' 🎉 风控已通过。下一步运行:  node verify_e2e.mjs');
} else if (verdict === 'risk') {
  console.log(' ⚠ 仍在风控。可：① 在页面完成验证码后重发；② 隔几小时再试；③ 换账号');
} else {
  console.log(' ℹ 未捕获到 LLM 请求。请确认你在窗口里点发送了消息。');
}

await browser.close();
process.exit(verdict === 'ok' ? 0 : 2);
