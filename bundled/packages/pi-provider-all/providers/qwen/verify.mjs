/** 快速验证：直接通过浏览器问千问一句 */
import { createQwenStream } from './dist/stream.js';
const q = process.argv.slice(2).join(' ') || '用一句话说明什么是HTTP协议';
console.log('提问:', q);
const s = createQwenStream();
const st = s({ api:'openai-completions', provider:'qwen', id:'qwen-web' },
  { messages: [{ role:'user', content:[{type:'text', text:q}] }] }, {});
const t0 = Date.now();
let text='', err='';
for await (const ev of st) {
  if (ev.type==='text_end') text = ev.text || text;
  if (ev.type==='error') err = ev.error?.errorMessage || '';
}
console.log('耗时:', ((Date.now()-t0)/1000).toFixed(1),'s');
if (text) console.log('回复:', text);
if (err) console.log('错误:', err);
process.exit(text.length>0?0:2);
