/**
 * login.mjs — 打开千问专用 Chrome profile 供你手动登录
 * 登录态会保存在该 profile，后续插件直接复用。
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const PROFILE =
  process.env.QWEN_CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA || '', 'pi-provider-qwen', 'chrome-profile');

if (!fs.existsSync(PROFILE)) {
  console.log('✗ profile 不存在，请先运行: node setup-profile.mjs');
  process.exit(1);
}

console.log('═'.repeat(68));
console.log(' 千问登录窗口');
console.log('═'.repeat(68));
console.log(' profile:', PROFILE);
console.log(' 请在窗口中用你的账号登录（扫码 / 手机号均可）');
console.log(' 登录成功后本脚本会自动检测并保存');
console.log('═'.repeat(68));

const ctx = await chromium.launchPersistentContext(PROFILE, {
  headless: false,
  channel: 'chrome',
  args: ['--disable-blink-features=AutomationControlled'],
  viewport: { width: 1320, height: 900 },
});

const page = ctx.pages()[0] ?? (await ctx.newPage());
await page
  .goto('https://www.qianwen.com/', { waitUntil: 'domcontentloaded', timeout: 90000 })
  .catch(() => {});

console.log('\n等待登录（最多 5 分钟）...');

let loggedIn = false;
const t0 = Date.now();
while (Date.now() - t0 < 5 * 60 * 1000) {
  await page.waitForTimeout(3000);
  const st = await page
    .evaluate(() => {
      const keys = [];
      try { for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i)); } catch {}
      const loginKeys = keys.filter((k) => /login|passport|sso|buc|user_info|token/i.test(k));
      const hasAvatar = !!document.querySelector('[class*="avatar"], [class*="Avatar"]');
      const text = document.body.innerText;
      const needLogin = /扫码登录|用千问 ?APP ?扫码/.test(text);
      return { loginKeys, hasAvatar, needLogin };
    })
    .catch(() => ({ loginKeys: [], hasAvatar: false, needLogin: true }));

  if (st.loginKeys.length > 0 && !st.needLogin) {
    loggedIn = true;
    console.log('\n✓ 检测到登录！登录相关 key:', st.loginKeys.join(', '));
    break;
  }
  process.stdout.write('.');
}

if (!loggedIn) {
  console.log('\n⚠ 未自动检测到登录。若你已完成登录，请按回车继续保存。');
  // 给用户 60 秒手动确认
  await page.waitForTimeout(60000);
}

// 保存状态摘要
const info = await page.evaluate(() => {
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      keys.push({ key: k, len: (localStorage.getItem(k) || '').length });
    }
  } catch {}
  return {
    url: location.href,
    keys: keys.filter((x) => /login|passport|sso|buc|user|token|guest/i.test(x.key)),
  };
});

console.log('\n=== Local Storage 登录相关 key ===');
info.keys.forEach((k) => console.log(`  ${k.key}  (${k.len} 字节)`));
console.log('\n当前 URL:', info.url);

// 保留 20 秒让你看到结果，然后关闭（关闭才会落盘 profile）
console.log('\n20 秒后自动关闭（关闭后登录态已保存到 profile）...');
await page.waitForTimeout(20000);
await ctx.close();
console.log('✓ 已关闭，登录态已写入 profile');
