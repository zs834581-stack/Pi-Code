// 端到端：用插件真实代码 streamDoubao，验证 completion→batch_get→AI 文本
import { streamDoubao } from './dist/browser.js';
let out = '';
let errors = [];
console.log('=== 发问："你好，简单介绍下你自己" ===');
const conv = await streamDoubao('你好，简单介绍下你自己', (delta, done) => {
  if (done && delta) { errors.push(delta); }
  else if (delta) { out += delta; process.stdout.write(delta); }
}, { needCreate: true });
console.log('\n\n=== 结果 ===');
console.log('conversation_id:', conv);
console.log('AI 文本长度:', out.length);
console.log('AI 文本:', JSON.stringify(out.slice(0, 300)));
if (errors.length) console.log('诊断消息:', errors.join(' | ').slice(0, 400));
process.exit(out.length > 5 ? 0 : 2);
