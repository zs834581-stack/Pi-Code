/**
 * probe.mjs — B 方案侦察：抓千问网页版的真实 API 端点与鉴权形式
 *
 * 用法：node probe.mjs
 *  - 打开真实 Chrome profile（你需在窗口里登录千问）
 *  - 登录后发一条消息
 *  - 脚本记录：聊天端点、鉴权头、请求体、SSE 格式
 *
 * 输出保存到 captures/probe-<时间>.json
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const CHROME_PROFILE =
  process.env.QWEN_CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA || '', 'pi-provider-qwen', 'chrome-profile');
const FALLBACK_PROFILE = path.join(
  process.env.LOCALAPPDATA || '',
  'Google', 'Chrome', 'User Data'
);

// 优先用已复制的专用 profile；没有则用 Chrome 主 profile 的复制品
function resolveProfile() {
  if (fs.existsSync(CHROME_PROFILE)) return CHROME_PROFILE;
  return CHROME_PROFILE;
}

const profile = resolveProfile();
console.log('═'.repeat(70));
console.log(' 千问网页版侦察');
console.log('═'.repeat(70));
console.log(' profile:', profile);
console.log(' 若目录不存在，请先运行 setup-profile.mjs');
console.log('═'.repeat(70));

if (!fs.existsSync(profile)) {
  console.log('✗ profile 不存在，先跑 setup-profile.mjs');
  process.exit(1);
}

const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  channel: 'chrome',
  args: ['--disable-blink-features=AutomationControlled'],
  viewport: { width: 1280, height: 860 },
});

const page = ctx.pages()[0] ?? (await ctx.newPage());

const apiCalls = [];
const streamCalls = [];

page.on('request', (req) => {
  const u = req.url();
  if (!/qianwen\.com|qwen\.ai/.test(u)) return;
  if (/\.(js|css|png|jpg|jpeg|svg|woff2?|ico|gif|webp)(\?|$)/.test(u)) return;
  if (/aplus|fourier|monitor|log|report|survey|track/.test(u)) return; // 埋点忽略
  const h = req.headers();
  apiCalls.push({
    method: req.method(),
    url: u,
    contentType: h['content-type'] || '',
    auth: h['authorization'] ? 'Bearer(存在)' : '无',
    xsrf: h['x-xsrf-token'] ? '存在' : '无',
    platform: h['x-platform'] || '',
    logintype: h['x-logintype'] || '',
    deviceid: h['x-deviceid'] ? '存在' : '无',
    body: (req.postData() || '').slice(0, 800),
  });
});

page.on('response', async (res) => {
  const u = res.url();
  if (!/qianwen\.com/.test(u)) return;
  const ct = res.headers()['content-type'] || '';
  const isStream =
    /event-stream|stream|chunked/.test(ct) ||
    /complet|chat|conversation|message|dialog/i.test(u);
  if (!isStream) return;
  let body = '';
  try { body = (await res.text()).slice(0, 3000); } catch {}
  streamCalls.push({
    status: res.status(),
    url: u,
    contentType: ct,
    preview: body.slice(0, 1200),
  });
});

console.log('\n打开 www.qianwen.com ...');
await page
  .goto('https://www.qianwen.com/', { waitUntil: 'domcontentloaded', timeout: 90000 })
  .catch((e) => console.log('goto:', e.message.slice(0, 100)));

await page.waitForTimeout(8000);

const state = await page.evaluate(() => ({
  url: location.href,
  需要登录: /登录|扫码|立即登录|Sign in/i.test(document.body.innerText.slice(0, 800)),
  有输入框: !!document.querySelector('textarea, [contenteditable="true"]'),
  片段: document.body.innerText.replace(/\s+/g, ' ').slice(0, 220),
}));
console.log('页面状态:', JSON.stringify(state, null, 2));

// 检查 Local Storage 里的登录态
const lsKeys = await page.evaluate(() => {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || '';
      out.push({ key: k, len: v.length });
    }
  } catch {}
  return out;
});
console.log('\nLocal Storage keys:', JSON.stringify(lsKeys, null, 2));

console.log('\n★ 请在窗口里登录（如果还没登录），然后发一条消息');
console.log('  等待 90 秒收集网络请求...\n');

for (let i = 0; i < 18; i++) {
  await page.waitForTimeout(5000);
  // 尝试自动输入发送（若已登录）
  if (i === 2) {
    try {
      const ed = page.locator('textarea, [contenteditable="true"]').first();
      if ((await ed.count()) > 0) {
        await ed.click({ timeout: 5000 });
        await page.waitForTimeout(400);
        await page.keyboard.type('你好，请回复"收到"', { delay: 50 });
        await page.waitForTimeout(500);
        await page.keyboard.press('Enter');
        console.log('  已尝试自动发送');
      }
    } catch (e) {
      console.log('  自动发送失败:', e.message.slice(0, 60));
    }
  }
  if (streamCalls.length > 0 && apiCalls.length > 2) break;
}

// 导出
fs.mkdirSync('captures', { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outFile = path.join('captures', `probe-${stamp}.json`);
fs.writeFileSync(
  outFile,
  JSON.stringify({ when: new Date().toISOString(), profile, state, lsKeys, apiCalls, streamCalls }, null, 2)
);

console.log('\n' + '═'.repeat(70));
console.log(` 捕获 API 请求 ${apiCalls.length} 个，流式响应 ${streamCalls.length} 个`);
console.log(` 已保存: ${outFile}`);

console.log('\n=== 聊天/流式相关端点 ===');
const chatLike = apiCalls.filter((c) => /complet|chat|conversation|message|dialog|unet/i.test(c.url));
if (!chatLike.length) console.log('  (无)');
chatLike.slice(0, 10).forEach((c) => {
  console.log(`  ${c.method} ${c.url}`);
  console.log(`     auth=${c.auth} xsrf=${c.xsrf} platform=${c.platform} logintype=${c.logintype}`);
  if (c.body) console.log(`     body=${c.body.slice(0, 200)}`);
});

console.log('\n=== 流式响应预览 ===');
streamCalls.slice(0, 5).forEach((s) => {
  console.log(`  ${s.status} ${s.url} [${s.contentType}]`);
  console.log(`     ${s.preview.slice(0, 250)}`);
});

await ctx.close();
