/**
 * setup-profile.mjs — 从本机 Chrome 复制一份 profile 供 Playwright 专用
 *
 * 为什么需要：Chrome 默认 user-data-dir 不允许开调试端口，
 * 必须复制到独立目录（豆包插件同款做法）。
 *
 * 用法：node setup-profile.mjs [chromeProfileDir]
 *   默认复制 "Profile 1"（若不存在则 Default）
 */
import fs from 'node:fs';
import path from 'node:path';

const CHROME_ROOT = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');
const TARGET = path.join(process.env.LOCALAPPDATA || '', 'pi-provider-qwen', 'chrome-profile');

const wanted = process.argv[2] || '';

function pickSourceProfile() {
  if (wanted) {
    const p = path.join(CHROME_ROOT, wanted);
    if (fs.existsSync(p)) return { dir: p, name: wanted };
    throw new Error(`指定的 profile 不存在: ${p}`);
  }
  // 优先选有历史记录的最常用 profile
  const candidates = fs
    .readdirSync(CHROME_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^(Default|Profile \d+)$/.test(d.name))
    .map((d) => {
      const hist = path.join(CHROME_ROOT, d.name, 'History');
      const size = fs.existsSync(hist) ? fs.statSync(hist).size : 0;
      return { name: d.name, size };
    })
    .sort((a, b) => b.size - a.size);
  if (!candidates.length) throw new Error('未找到可用的 Chrome profile');
  return { dir: path.join(CHROME_ROOT, candidates[0].name), name: `${candidates[0].name} (History ${(candidates[0].size / 1024 / 1024).toFixed(1)}MB)` };
}

console.log('═'.repeat(70));
console.log(' 准备千问专用 Chrome profile');
console.log('═'.repeat(70));

// 检查 Chrome 是否在运行（会锁文件）
const { execSync } = await import('node:child_process');
let chromeRunning = 0;
try {
  const out = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /NH', { encoding: 'utf8' });
  chromeRunning = (out.match(/chrome\.exe/gi) || []).length;
} catch {}

if (chromeRunning > 0) {
  console.log(`\n⚠ 检测到 ${chromeRunning} 个 chrome.exe 进程在运行。`);
  console.log('  复制 Cookies 可能失败。建议先关闭 Chrome 再运行本脚本。');
  console.log('  （继续尝试，若 Cookies 复制失败会提示）\n');
}

const src = pickSourceProfile();
console.log(`源 profile: ${src.name}`);
console.log(`   路径: ${src.dir}`);
console.log(`目标: ${TARGET}\n`);

if (fs.existsSync(TARGET)) fs.rmSync(TARGET, { recursive: true, force: true });
fs.mkdirSync(path.join(TARGET, 'Default', 'Network'), { recursive: true });

const copied = [];
const skipped = [];

function copyOne(relFrom, relTo) {
  const from = path.join(src.dir, relFrom);
  const to = path.join(TARGET, 'Default', relTo || relFrom);
  try {
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true, force: true });
    copied.push(relFrom);
  } catch (e) {
    skipped.push(`${relFrom} (${e.code || e.message})`);
  }
}

// 关键：Cookies + Preferences + Local Storage（千问登录态在 Local Storage）
copyOne('Network/Cookies');
copyOne('Preferences');
copyOne('Local Storage');
copyOne('Session Storage');

// Local State 在 Chrome 根目录（不在 profile 内）
try {
  fs.cpSync(path.join(CHROME_ROOT, 'Local State'), path.join(TARGET, 'Local State'), { force: true });
  copied.push('Local State');
} catch (e) {
  skipped.push(`Local State (${e.code || e.message})`);
}

console.log('已复制:', copied.length ? copied.join(', ') : '(无)');
if (skipped.length) {
  console.log('⚠ 跳过:', skipped.join(', '));
  console.log('  → 若 Cookies 跳过，请关闭 Chrome 后重跑本脚本');
}

const hasCookies = fs.existsSync(path.join(TARGET, 'Default', 'Network', 'Cookies'));
console.log('\nCookies 就绪:', hasCookies ? '✓' : '✗');
console.log('profile 路径:', TARGET);
console.log('\n下一步: node probe.mjs');
