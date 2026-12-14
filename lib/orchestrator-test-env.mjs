/**
 * 编排持久化的测试隔离：把落盘目录指到临时目录。
 * 任何调用 startMission 的测试文件都要先 import 这个模块，
 * 否则会把测试 mission 写进用户真实的 ~/.pi/agent/orchestrator。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pi-web-orch-test-"));
process.env.PI_WEB_ORCHESTRATOR_DIR = dir;

process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响测试结论。
  }
});
