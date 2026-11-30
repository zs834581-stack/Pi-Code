/**
 * 编排闭环的提交动作：只做 `git add -A && git commit`，绝不 push、不 amend。
 * 非 git 仓库或没有改动时返回 skipped，而不是报错——不阻塞 mission 收尾。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export interface CommitResult {
  sha?: string;
  error?: string;
  skipped?: boolean;
}

/** Windows 保留设备名（nul/con/prn/aux/com1…）：git 无法把它们加入索引。 */
const RESERVED_NAME = /^(nul|con|prn|aux|com[1-9]|lpt[1-9])(\..*)?$/i;

function isReservedPath(path: string): boolean {
  const base = path.split(/[\\/]/).pop() ?? path;
  return RESERVED_NAME.test(base);
}

function statusPaths(porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

export async function commitAll(cwd: string, message: string): Promise<CommitResult> {
  try {
    let inside = "";
    try {
      inside = (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
    } catch {
      return { skipped: true, error: "当前目录不是 git 仓库" };
    }
    if (inside !== "true") return { skipped: true, error: "当前目录不是 git 仓库" };

    const status = await git(cwd, ["status", "--porcelain"]);
    if (!status.trim()) return { skipped: true, error: "没有可提交的改动" };

    const paths = statusPaths(status);
    const invalid = paths.filter(isReservedPath);
    if (invalid.length > 0) {
      // 一个无法入索引的文件不该让整次提交失败：显式排除后重试。
      const excludes = invalid.map((path) => `:(exclude)${path}`);
      try {
        await git(cwd, ["add", "-A", "--", ".", ...excludes]);
      } catch {
        for (const path of paths.filter((item) => !isReservedPath(item))) {
          try { await git(cwd, ["add", "--", path]); } catch { /* 跳过无法添加的路径 */ }
        }
      }
    } else {
      // 限定在 cwd 内：cwd 是仓库子目录时，`git add -A` 会提交整个仓库的改动。
      await git(cwd, ["add", "-A", "--", "."]);
    }

    const staged = await git(cwd, ["diff", "--cached", "--name-only"]);
    if (!staged.trim()) {
      return { skipped: true, error: "没有可提交的改动（已跳过无效路径）" };
    }

    await git(cwd, ["commit", "-m", message]);
    const sha = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    return { sha };
  } catch (error) {
    const detail = error as { stderr?: string; message?: string };
    return { error: (detail.stderr || detail.message || String(error)).trim() };
  }
}
