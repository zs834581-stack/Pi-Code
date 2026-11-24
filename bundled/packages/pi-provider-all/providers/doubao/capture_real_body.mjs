import { chromium } from 'playwright';
import { loadCredential, credUsable } from './dist/cookie.js';
import { writeFileSync } from 'node:fs';
const cred = loadCredential();
if (!cred || !credUsable(cred)) { console.log('✗ 无 credential'); process.exit(1); }
console.log('★ 请在新弹出的浏览器里【正常发一条消息】。抓 3.45.7 版 completion 请求体。');
const b = await chromium.launch({ headless: false });
const ctx = await b.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', viewport: { width: 1280, height: 800 } });
await ctx.addCookies(Object.entries(cred.cookies).map(([n, v]) => ({ name: n, value: v, domain: 'www.doubao.com', path: '/' })));
const page = await ctx.newPage();
const reqs = [];
page.on('request', (req) => {
  if (req.method() === 'POST' && /\/chat\/completion/i.test(req.url())) {
    reqs.push({ url: req.url().slice(0, 300), body: req.postData() || '' });
    console.log('📤 抓到 completion 请求体 (' + req.postData().length + ' 字)');
  }
});
await page.goto('https://www.doubao.com/chat/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
const t0 = Date.now();
while (Date.now() - t0 < 120000) {
  await new Promise((r) => setTimeout(r, 1000));
  if (reqs.length >= 1) { console.log('已抓到，保存'); break; }
}
if (reqs.length) {
  writeFileSync('captures/llm_345.json', JSON.stringify(reqs, null, 2));
  const b0 = JSON.parse(reqs[0].body);
  console.log('pc_version:', b0.pc_version, '| option.need_deep_think:', b0.option?.need_deep_think, typeof b0.option?.need_deep_think);
  console.log('option.model_config:', JSON.stringify(b0.option?.model_config));
  console.log('aggregate_params:', JSON.stringify(b0.option?.aggregate_params));
  console.log('已存 captures/llm_345.json');
} else {
  console.log('✗ 120s 没抓到（可能没在窗口发消息）');
}
await b.close();
