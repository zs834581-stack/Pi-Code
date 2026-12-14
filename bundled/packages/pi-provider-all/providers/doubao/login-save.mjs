/**
 * login-save.mjs — 用真实 Chrome profile 打开豆包，扫码登录后自动保存 sessionid
 *
 * 用法: node login-save.mjs
 *  - 弹出浏览器窗口（真实 profile，保留设备指纹）
 *  - 你在窗口里扫码登录
 *  - 脚本检测到登录成功后，把 cookie 写入 credential.json（含 sessionid）
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { credPath, credDir } from './dist/cookie.js';

const PROFILE = process.env.DOUBAO_CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA || '', 'pi-provider-doubao', 'chrome-profile');

if (!fs.existsSync(PROFILE)) {
  console.log('✗ profile 目录不存在:', PROFILE);
  process.exit(1);
}

console.log('═'.repeat(64));
console.log(' 豆包登录助手（真实 Chrome profile）');
console.log('═'.repeat(64));
console.log(' profile:', PROFILE);
console.log(' 请在弹出的窗口里登录豆包（扫码或密码）');
console.log('═'.repeat(64));

const ctx = await chromium.launchPersistentContext(PROFILE, {
  headless: false,
  channel: 'chrome',
  args: ['--disable-blink-features=AutomationControlled'],
  viewport: { width: 1280, height: 860 },
});

const p = ctx.pages()[0] || (await ctx.newPage());
await p.goto('https://www.doubao.com/chat/', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});

let loggedIn = false;
const t0 = Date.now();
const TIMEOUT = 5 * 60 * 1000;

while (Date.now() - t0 < TIMEOUT) {
  await p.waitForTimeout(3000);
  const st = await p.evaluate(() => {
    const t = document.body.innerText;
    const cl = window._CHAT_APP_?.PREFETCHED_DATA?.chat_layout || {};
    let acct = null;
    try { acct = cl.accountInfo || null; } catch {}
    const uid = acct?.data?.user_id || 0;
    return {
      needLogin: /扫码登录|立即登录|手机号登录/.test(t),
      uid,
      hasSign: typeof window.bdms?.frontierSign === 'function',
    };
  }).catch(() => ({ needLogin: true, uid: 0, hasSign: false }));

  if (st.uid && st.uid !== 0) { loggedIn = true; break; }
  if (!st.needLogin && st.hasSign && /我的|退出/.test(await p.evaluate(() => document.body.innerText).catch(() => ''))) {
    loggedIn = true; break;
  }
  process.stdout.write('.');
}

console.log('');
if (!loggedIn) {
  console.log('⚠ 未检测到登录（超时）。如果你已登录，仍会尝试保存当前 cookie。');
}

// 保存 cookie
const cks = await ctx.cookies('https://www.doubao.com');
const map = Object.fromEntries(cks.map((c) => [c.name, c.value]));
const hasSession = !!map.sessionid;
console.log('\ncookie 数:', cks.length, '| 含 sessionid:', hasSession ? '✓' : '✗');

const acct = await p.evaluate(() => {
  const cl = window._CHAT_APP_?.PREFETCHED_DATA?.chat_layout || {};
  return { web_id: cl.launchCore?.web_id, acct: cl.accountInfo ? JSON.stringify(cl.accountInfo).slice(0, 200) : null };
}).catch(() => ({}));
console.log('账号信息:', JSON.stringify(acct, null, 2));

if (hasSession) {
  fs.mkdirSync(credDir(), { recursive: true });
  let cred = {};
  try { cred = JSON.parse(fs.readFileSync(credPath(), 'utf8')); } catch {}
  cred.cookies = map;
  cred.sessionid = map.sessionid;
  cred.savedAt = new Date().toISOString();
  if (acct.web_id) {
    cred.deviceParams = { ...(cred.deviceParams || {}), web_id: String(acct.web_id) };
  }
  fs.writeFileSync(credPath(), JSON.stringify(cred, null, 2), 'utf8');
  console.log('\n✓ credential.json 已保存（含 sessionid）');
  console.log('  ', credPath());
} else {
  console.log('\n✗ 无 sessionid，未保存。请在窗口里完成登录。');
}

// 保持窗口 10 秒方便你确认，然后关闭（关闭会落盘 profile）
console.log('\n10 秒后关闭浏览器...');
await p.waitForTimeout(10000);
await ctx.close();
