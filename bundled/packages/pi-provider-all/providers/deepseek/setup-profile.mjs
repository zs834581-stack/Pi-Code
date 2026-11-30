/**
 * setup-profile.mjs — 从本机 Chrome 复制 profile 供 Playwright 专用
 *
 * 用法：node setup-profile.mjs [chromeProfileName]
 * 需先关闭 Chrome（否则 Cookies 被锁）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const CHROME_ROOT = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');
const TARGET = path.join(process.env.LOCALAPPDATA || '', 'pi-provider-deepseek', 'chrome-profile');
const wanted = process.argv[2] || '';

function pickSource() {
  if (wanted) {
    const p = path.join(CHROME_ROOT, wanted);
    if (!fs.existsSync(p)) throw new Error(`profile 不存在: ${p}`);
    return { dir: p, label: wanted };
  }
  const cands = fs
    .readdirSync(CHROME_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^(Default|Profile \d+)$/.test(d.name))
    .map((d) => {
      const h = path.join(CHROME_ROOT, d.name, 'History');
      return { name: d.name, size: fs.existsSync(h) ? fs.statSync(h).size : 0 };
    })
    .sort((a, b) => b.size - a.size);
  if (!cands.length) throw new Error('找不到 Chrome profile');
  const c = cands[0];
  return { dir: path.join(CHROME_ROOT, c.name), label: `${c.name} (History ${(c.size / 1048576).toFixed(1)}MB)` };
}

console.log('═'.repeat(66));
console.log(' 准备 DeepSeek 专用 Chrome profile');
console.log('═'.repeat(66));

let running = 0;
try {
  running = (execSync('tasklist /FI "IMAGENAME eq chrome.exe" /NH', { encoding: 'utf8' }).match(/chrome\.exe/gi) || []).length;
} catch {}

if (running > 0) {
  console.log(`\n⚠ ${running} 个 chrome.exe 在运行，Cookies 可能复制失败。建议先关闭 Chrome。\n`);
}

const src = pickSource();
console.log(`源: ${src.label}`);
console.log(`   ${src.dir}`);
console.log(`目标: ${TARGET}\n`);

if (fs.existsSync(TARGET)) fs.rmSync(TARGET, { recursive: true, force: true });
fs.mkdirSync(path.join(TARGET, 'Default', 'Network'), { recursive: true });

const ok = [];
const skip = [];
function cp(rel) {
  const from = path.join(src.dir, rel);
  const to = path.join(TARGET, 'Default', rel);
  try {
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true, force: true });
    ok.push(rel);
  } catch (e) {
    skip.push(`${rel} (${e.code || e.message})`);
  }
}

cp('Network/Cookies');
cp('Preferences');
cp('Local Storage');
cp('Session Storage');

try {
  fs.cpSync(path.join(CHROME_ROOT, 'Local State'), path.join(TARGET, 'Local State'), { force: true });
  ok.push('Local State');
} catch (e) {
  skip.push(`Local State (${e.code || e.message})`);
}

console.log('已复制:', ok.join(', ') || '(无)');
if (skip.length) console.log('⚠ 跳过:', skip.join(', '));

const hasCookies = fs.existsSync(path.join(TARGET, 'Default', 'Network', 'Cookies'));
console.log('\nCookies 就绪:', hasCookies ? '✓' : '✗（请关闭 Chrome 后重跑）');
console.log('profile:', TARGET);
console.log('\n下一步: node login.mjs');
