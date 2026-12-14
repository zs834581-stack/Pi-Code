import { chromium } from 'playwright';
import { loadCredential, credUsable } from './dist/cookie.js';
const cred = loadCredential();
if (!cred || !credUsable(cred)) { console.log('✗ credential 文件问题'); process.exit(1); }
console.log('sessionid 有:', !!cred.cookies.sessionid, '| 总 cookie:', Object.keys(cred.cookies).length);
const b = await chromium.launch({ headless: false });
const ctx = await b.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', viewport: { width: 1280, height: 800 } });
await ctx.addCookies(Object.entries(cred.cookies).map(([name, value]) => ({ name, value, domain: 'www.doubao.com', path: '/' })));
const page = await ctx.newPage();
await page.goto('https://www.doubao.com/chat/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto:', e.message));
await page.waitForTimeout(12000);
const state = await page.evaluate(() => ({
  url: location.href,
  sign: typeof window.bdms?.frontierSign === 'function',
  bodyHasChat: /新对话|发消息|对话/.test(document.body.innerText),
  bodySample: document.body.innerText.slice(0, 100).replace(/\s+/g, ' '),
}));
console.log('URL:', state.url);
console.log('frontierSign:', state.sign);
console.log('像登录态(有对话区):', state.bodyHasChat);
console.log('页面样例:', state.bodySample);
// 检查当前 cookie 是否被服务端刷新（拿最新存回）
const fresh = await ctx.cookies('https://www.doubao.com');
const freshMap = Object.fromEntries(fresh.map((c) => [c.name, c.value]));
if (freshMap.sessionid) {
  const fs = await import('node:fs');
  const p = process.env.LOCALAPPDATA + '/pi-provider-doubao/credential.json';
  const c = JSON.parse(fs.readFileSync(p, 'utf8'));
  c.cookies = freshMap;
  c.msToken = freshMap.msToken || c.msToken;
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
  console.log('✓ 已刷新 cookie（含 msToken）存回 credential');
}
await b.close();
