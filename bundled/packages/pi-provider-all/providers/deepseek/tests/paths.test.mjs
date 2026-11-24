// 平台路径统一：状态目录不再硬编码 LOCALAPPDATA
import { test } from 'node:test';
import assert from 'node:assert';
import { stateDir, chromeProfileDir, APP_DIR_NAME } from '../src/paths.ts';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

test('stateDir 落在平台正确的用户状态目录，且以应用名结尾', () => {
  const d = stateDir();
  assert.ok(d.endsWith(APP_DIR_NAME), '应以应用名结尾');
  if (os.platform() === 'win32') {
    assert.ok(d.includes(process.env.LOCALAPPDATA || ''), 'Windows 下应基于 LOCALAPPDATA');
  } else if (os.platform() === 'darwin') {
    assert.ok(d.includes('Library'), 'macOS 下应基于 ~/Library');
  } else {
    assert.ok(d.includes('.local') || d.includes('XDG_STATE_HOME') || process.env.XDG_STATE_HOME, 'Linux 下应基于 XDG 状态目录');
  }
});

test('chromeProfileDir 是 stateDir 下的子目录', () => {
  if (process.env.DEEPSEEK_CHROME_PROFILE) return; // env 覆盖时不适用
  assert.strictEqual(chromeProfileDir(), path.join(stateDir(), 'chrome-profile'));
});

test('原子写：写后无临时文件残留且 JSON 可解析', async () => {
  const { writeJsonAtomic } = await import('../src/paths.ts');
  const dir = path.join(stateDir(), '__atomic_test__');
  const file = path.join(dir, 'state.json');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  writeJsonAtomic(file, { hello: 'world', n: 42 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { hello: 'world', n: 42 });
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp.'));
  assert.strictEqual(leftovers.length, 0, '不应残留临时文件');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});
