// Bug7: leveldb 提取必须锚定 userToken key，不能抓任意 "value"
import { test } from 'node:test';
import assert from 'node:assert';
import { extractFromProfile, credentialPath } from '../src/credential.ts';
import fs from 'node:fs';
import path from 'node:path';

// 提取函数从 profile 目录读；用环境变量指向临时 fixture
const FIXTURE = path.join(process.env.LOCALAPPDATA || '', 'pi-provider-deepseek-test-fixture');
const FAKE_TOKEN = 'A'.repeat(64); // 64 字符假 token
const WRONG_VALUE = 'B'.repeat(64); // 另一个 key 的同长度值

function setupFixture(files) {
  try { fs.rmSync(FIXTURE, { recursive: true, force: true }); } catch {}
  for (const [name, content] of Object.entries(files)) {
    const dir = path.join(FIXTURE, 'Default', 'Local Storage', 'leveldb');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), content, 'latin1');
  }
}

// leveldb 真实布局：_https://host\x00\x01userToken\x01{"value":"..."}
const ENTRY = (key, value) =>
  '%_https://chat.deepseek.com\x00\x01' + key + '\x01{"value":"' + value + '","__version":"0"}\x00';

test('Bug7: 只取 userToken 的 value，不被其他 key 的同长度值覆盖', () => {
  // 其他 key 排在后面（旧实现"取最后一个"会抓错）
  setupFixture({
    '000001.ldb': ENTRY('userToken', FAKE_TOKEN) + ENTRY('_applogtest-test-key', WRONG_VALUE),
  });
  const prev = process.env.QWEN_CHROME_PROFILE;
  process.env.DEEPSEEK_CHROME_PROFILE = FIXTURE;
  const cred = extractFromProfile();
  if (prev === undefined) delete process.env.DEEPSEEK_CHROME_PROFILE;
  else process.env.DEEPSEEK_CHROME_PROFILE = prev;

  assert.ok(cred, '应提取到凭据');
  assert.strictEqual(cred.token, FAKE_TOKEN, '必须是 userToken 的值');
  assert.notStrictEqual(cred.token, WRONG_VALUE);
  try { fs.rmSync(FIXTURE, { recursive: true, force: true }); } catch {}
});

test('Bug4: saveCredential 用原子写（无 .tmp 残留，内容可解析）', async () => {
  const { saveCredential, credentialPath, loadCredential } = await import('../src/credential.ts');
  // 备份原凭据
  let backup = null;
  try { backup = fs.readFileSync(credentialPath(), 'utf8'); } catch {}
  saveCredential({ token: 'T'.repeat(64), deviceId: 'dev-1', savedAt: new Date().toISOString(), source: 'test' });
  const dir = path.dirname(credentialPath());
  const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.includes('.tmp.')) : [];
  assert.strictEqual(leftovers.length, 0, '不应残留临时文件');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(credentialPath()).mode & 0o777;
    assert.strictEqual(mode, 0o600, 'Unix 下凭据应为 0600 权限');
  }
  assert.strictEqual(loadCredential().token, 'T'.repeat(64));
  // 恢复
  if (backup) fs.writeFileSync(credentialPath(), backup);
  else { try { fs.unlinkSync(credentialPath()); } catch {} }
});

test('Bug5: 多文件时按 mtime 倒序，最新文件的 token 优先', async () => {
  const { extractFromProfile } = await import('../src/credential.ts');
  const dir = path.join(FIXTURE, 'Default', 'Local Storage', 'leveldb');
  try { fs.rmSync(FIXTURE, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(dir, { recursive: true });
  const OLD = 'C'.repeat(64), NEW = 'D'.repeat(64);
  const oldFile = path.join(dir, '000001.ldb');
  const newFile = path.join(dir, '000002.ldb');
  fs.writeFileSync(oldFile, ENTRY('userToken', OLD), 'latin1');
  fs.writeFileSync(newFile, ENTRY('userToken', NEW), 'latin1');
  // 让 old 的 mtime 明显更早
  const past = Date.now() / 1000 - 3600;
  fs.utimesSync(oldFile, past, past);

  const prev = process.env.DEEPSEEK_CHROME_PROFILE;
  process.env.DEEPSEEK_CHROME_PROFILE = FIXTURE;
  const cred = extractFromProfile();
  if (prev === undefined) delete process.env.DEEPSEEK_CHROME_PROFILE;
  else process.env.DEEPSEEK_CHROME_PROFILE = prev;

  assert.ok(cred);
  assert.strictEqual(cred.token, NEW, '应取 mtime 最新文件的 token');
  try { fs.rmSync(FIXTURE, { recursive: true, force: true }); } catch {}
});
