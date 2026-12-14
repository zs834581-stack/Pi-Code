/**
 * verify-done.mjs — 人工完成数美验证后运行，解除本地验证态
 *
 * 用法：
 *   1) node login.mjs           # 打开浏览器，手动过 spatial_select 验证
 *   2) node extract.mjs         # 更新 token
 *   3) node verify-done.mjs     # ← 本脚本：解除本地拦截
 *
 * 之后 Pi 即可正常调用 DeepSeek。
 */
import { clearVerification, needsManualVerify, cooldownRemainingMs, loadRiskState } from './dist/risk.js';

console.log('=== 解除前 ===');
console.log('  验证态:', needsManualVerify() ? '需要人工验证' : '正常');
console.log('  冷却:', Math.ceil(cooldownRemainingMs() / 60000), '分钟');
const before = loadRiskState();
if (before.lastDetail) console.log('  上次错误:', before.lastDetail.slice(0, 100));

clearVerification();

console.log('\n=== 解除后 ===');
console.log('  验证态:', needsManualVerify() ? '✗ 仍被拦截' : '✓ 已清除');
console.log('  冷却:', Math.ceil(cooldownRemainingMs() / 60000), '分钟');
console.log('  恢复倍数: 1.5x（渐进恢复，避免刚解除就全速触发）');
console.log('\n✓ 可以正常使用了。建议先单次验证：node verify.mjs "你好"');
