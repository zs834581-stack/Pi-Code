/** verify.mjs — 快速验证 DeepSeek 通道 */
import { createClient } from './dist/client.js';
const q = process.argv.slice(2).join(' ') || '用一句话说明什么是HTTP协议';
console.log('提问:', q);
const t0 = Date.now();
try {
  const c = createClient();
  const r = await c.ask(q, { onDelta: d => process.stdout.write(d) });
  console.log('\n\n耗时:', ((Date.now()-t0)/1000).toFixed(1), 's');
  console.log('session:', r.sessionId);
  console.log('长度:', r.text.length);
  process.exit(r.text.length > 3 ? 0 : 2);
} catch (e) {
  console.log('\n✗', e.message.slice(0, 300));
  process.exit(1);
}
