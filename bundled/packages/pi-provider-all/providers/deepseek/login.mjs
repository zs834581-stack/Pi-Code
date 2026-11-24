/**
 * login.mjs — 打开 DeepSeek 登录窗口（真实 Chrome profile），并侦察端点
 *
 * 登录态写入 profile；同时抓取聊天 API 与 PoW 机制，供实现参考。
 */
let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('✗ 缺少 playwright。请先运行：npm install playwright');
  console.error('  （playwright 为可选依赖，仅登录脚本需要）');
  process.exit(1);
}
import fs from 'node:fs';
import path from 'node:path';

const PROFILE =
  process.env.DEEPSEEK_CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA || '', 'pi-provider-deepseek', 'chrome-profile');

if (!fs.existsSync(PROFILE)) {
  console.log('✗ profile 不存在，请先运行: node setup-profile.mjs');
  process.exit(1);
}

console.log('═'.repeat(66));
console.log(' DeepSeek 登录 + 侦察');
console.log('═'.repeat(66));
console.log(' profile:', PROFILE);
console.log(' 请在窗口中登录 DeepSeek（手机号/邮箱/Google 均可）');
console.log('═'.repeat(66));

const ctx = await chromium.launchPersistentContext(PROFILE, {
  headless: false,
  channel: 'chrome',
  args: ['--disable-blink-features=AutomationControlled'],
  viewport: { width: 1320, height: 900 },
});

const page = ctx.pages()[0] ?? (await ctx.newPage());

// ---- 侦察：记录所有 deepseek API 请求 ----
const apiCalls = [];
const sseCalls = [];
page.on('request', (req) => {
  const u = req.url();
  if (!/deepseek\.com/.test(u)) return;
  if (/\.(js|css|png|jpg|jpeg|svg|woff2?|ico|gif|webp|wasm)(\?|$)/.test(u)) return;
  if (/monitor|log|track|report|sentry|hm\.baidu|slardar/.test(u)) return;
  const h = req.headers();
  apiCalls.push({
    method: req.method(),
    url: u,
    auth: h['authorization'] ? 'Bearer(存在)' : '无',
    ct: (h['content-type'] || '').slice(0, 40),
    body: (req.postData() || '').slice(0, 600),
  });
});

page.on('response', async (res) => {
  const u = res.url();
  if (!/deepseek\.com\/(api|chat)/.test(u)) return;
  const ct = res.headers()['content-type'] || '';
  if (!/event-stream|stream|json/.test(ct)) return;
  if (/settings|banner/.test(u)) return;
  let body = '';
  try {
    body = (await res.text()).slice(0, 2000);
  } catch {}
  if (body) sseCalls.push({ status: res.status(), url: u, ct, preview: body.slice(0, 1200) });
});

await page.goto('https://chat.deepseek.com/', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});

console.log('\n等待登录（最多 5 分钟）...');
let logged = false;
const t0 = Date.now();
while (Date.now() - t0 < 5 * 60 * 1000) {
  await page.waitForTimeout(3000);
  const st = await page
    .evaluate(() => {
      const t = document.body.innerText;
      return {
        url: location.href,
        needLogin: /sign_in|\/sign_in/.test(location.href) || /忘记密码|立即注册/.test(t),
        hasInput: !!document.querySelector('textarea, [contenteditable="true"]'),
      };
    })
    .catch(() => ({ url: '', needLogin: true, hasInput: false }));

  if (st.hasInput && !st.needLogin) {
    logged = true;
    console.log('\n✓ 检测到已登录（输入框出现，且不在 sign_in）');
    break;
  }
  process.stdout.write('.');
}
console.log('');

if (!logged) console.log('⚠ 未自动检测到登录。若已完成登录，请等待。');

// 若已登录，尝试发一条消息以抓取聊天端点
if (logged) {
  console.log('\n尝试发送一条消息以抓取聊天端点...');
  try {
    const ed = page.locator('textarea, [contenteditable="true"]').first();
    await ed.click({ timeout: 10000 });
    await page.waitForTimeout(500);
    await page.keyboard.type('你好，请回复：收到', { delay: 50 });
    await page.waitForTimeout(800);
    await page.keyboard.press('Enter');
    console.log('已发送，等待 40 秒...');
    await page.waitForTimeout(40000);
  } catch (e) {
    console.log('发送失败:', e.message.slice(0, 80));
  }
}

// 保存侦察结果
fs.mkdirSync('captures', { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const out = path.join('captures', `deepseek-${stamp}.json`);
fs.writeFileSync(out, JSON.stringify({ when: new Date().toISOString(), profile: PROFILE, logged, apiCalls, sseCalls }, null, 2));

console.log('\n' + '═'.repeat(66));
console.log(` 已记录 API ${apiCalls.length} 个，响应 ${sseCalls.length} 个`);
console.log(` 保存: ${out}`);

console.log('\n=== 聊天相关端点 ===');
const chat = apiCalls.filter((c) => /completion|chat\/|pow|challenge|signature/i.test(c.url));
if (!chat.length) console.log('  (无聊天请求；可能未登录或未发送)');
chat.slice(0, 10).forEach((c) => {
  console.log(`  ${c.method} ${c.url}`);
  console.log(`     auth=${c.auth} ct=${c.ct}`);
  if (c.body) console.log(`     body=${c.body.slice(0, 200)}`);
});

console.log('\n=== 流式响应 ===');
sseCalls.slice(0, 5).forEach((s) => {
  console.log(`  ${s.status} ${s.url.split('?')[0]} [${s.ct}]`);
  console.log(`     ${s.preview.replace(/\n/g, ' | ').slice(0, 300)}`);
});

console.log('\n20 秒后关闭...');
await page.waitForTimeout(20000);
await ctx.close();
console.log('✓ 已关闭，登录态已保存到 profile');
