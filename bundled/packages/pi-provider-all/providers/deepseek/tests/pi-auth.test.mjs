// 与 Pi auth.json 的双向同步
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { authJsonPath, isLinkedInPi, unlinkFromPi } from '../../../shared/pi-auth.ts';

// 隔离到临时目录，避免污染真实 ~/.pi/agent/auth.json
const TMP = path.join(os.tmpdir(), 'pi-auth-test-' + process.pid);
process.env.PI_AGENT_DIR = TMP;

function writeAuth(obj) {
  const p = authJsonPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}
function readAuth() {
  try { return JSON.parse(fs.readFileSync(authJsonPath(), 'utf8')); } catch { return {}; }
}

test('isLinkedInPi: auth.json 有条目 → true；删除后 → false', () => {
  writeAuth({ __test_provider__: { access: 'a', refresh: 'r', expires: 1, domain: 'x', uid: 'u', type: 'oauth' } });
  assert.strictEqual(isLinkedInPi('__test_provider__'), true);
  unlinkFromPi('__test_provider__');
  assert.strictEqual(isLinkedInPi('__test_provider__'), false);
});

test('unlinkFromPi: 只删本 provider，保留其他', () => {
  writeAuth({
    keep_me: { access: 'a' },
    drop_me: { access: 'b' },
  });
  assert.strictEqual(unlinkFromPi('drop_me'), true);
  const a = readAuth();
  assert.strictEqual(a.keep_me !== undefined, true, '其他 provider 必须保留');
  assert.strictEqual(a.drop_me, undefined);
  unlinkFromPi('keep_me');
});

test('unlinkFromPi: 条目不存在时返回 false，不报错', () => {
  writeAuth({});
  assert.strictEqual(unlinkFromPi('not_there'), false);
});

test('auth.json 不存在时 isLinkedInPi 返回 false 且不抛错', () => {
  try { fs.unlinkSync(authJsonPath()); } catch {}
  assert.strictEqual(isLinkedInPi('anything'), false);
});
