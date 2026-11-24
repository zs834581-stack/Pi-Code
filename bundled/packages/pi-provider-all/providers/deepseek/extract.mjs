/** extract.mjs — 从 Chrome profile 提取 DeepSeek token 到 credential.json */
import { extractFromProfile, saveCredential, credentialPath } from './dist/credential.js';
const c = extractFromProfile();
if (!c) {
  console.log('✗ 提取失败。请确认：');
  console.log('  1) 已运行 node setup-profile.mjs');
  console.log('  2) 已运行 node login.mjs 并登录成功');
  process.exit(1);
}
saveCredential(c);
console.log('✓ 已提取并保存');
console.log('  token:', c.token.slice(0, 14) + '...', `(${c.token.length} 字符)`);
console.log('  deviceId:', c.deviceId || '(无)');
console.log('  保存到:', credentialPath());
