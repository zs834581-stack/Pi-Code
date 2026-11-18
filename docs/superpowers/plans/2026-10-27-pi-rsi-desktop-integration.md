# pi-rsi Desktop Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Embed the existing pi-rsi extension into pi-agent-desktop so ordinary project sessions expose the RSI commands and tools without installing pi-rsi separately.

**Architecture:** Vendor pi-rsi's TypeScript source under `lib/pi-rsi/`, wrap it in `lib/rsi-extension.ts`, and register that wrapper only in the ordinary project-session extension factory list in `lib/rpc-manager.ts`. Use the desktop's bundled Node and pi CLI for replay, with `PI_RSI_PI_BIN` and `pi` as fallbacks.

**Tech Stack:** Next.js 16, TypeScript, pi extension SDK, `typebox`, Node's built-in test runner with `--experimental-strip-types`, jiti for importing `.ts` from `.mjs` tests.

**Commit policy:** Do not commit. The user has not authorized a commit. Leave all changes in the working tree.

---

## File Structure

**Create:**

- `lib/pi-rsi/**` — vendored copy of `packages/pi-rsi/src/**` (28 files), unchanged.
- `lib/pi-rsi/UPSTREAM.md` — source path, commit, copy date, dirty-tree note, and SHA-256 list.
- `lib/rsi-extension.ts` — desktop wrapper, data-directory resolver, replay-command resolver.
- `lib/rsi-extension.test.mjs` — wrapper and resolver tests.

**Modify:**

- `package.json` — add `typebox` runtime dependency.
- `package-lock.json` — lockfile update from `npm install`.
- `lib/rpc-manager.ts` — import wrapper and add it to the ordinary project-session factory list.
- `README.md` — English RSI usage section.
- `README.zh-CN.md` — Chinese RSI usage section.

**Do not modify:**

- `src-tauri/**`, Tauri config, NSIS config, updater config.
- `lib/pi-rsi/**` behavior after copying.
- Chat, chat-only, or subagent extension paths.

---

## Task 1: Vendor pi-rsi Source

**Files:**

- Create: `lib/pi-rsi/**`
- Create: `lib/pi-rsi/UPSTREAM.md`

- [x] **Step 1: Copy the upstream source tree**

Run in PowerShell:

```powershell
$source = "C:\Users\小白\Downloads\pi-1.4.0-source.tar\pi-1.4.0-source\pi-1.4.0\packages\pi-rsi\src"
$dest = "D:\pi-agent-desktop-rsi\lib\pi-rsi"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -Path (Join-Path $source "*") -Destination $dest -Recurse -Force
```

Expected: the destination contains 28 files, including `extension.ts`, `config.ts`, `store.ts`, `types.ts`, and the `improve/` directory. Do not copy `test/`.

- [x] **Step 2: Verify file count and SHA-256 equality**

Run:

```powershell
function Get-RelativeHashList([string]$root) {
  Get-ChildItem -LiteralPath $root -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($root.Length).TrimStart('\')
    "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLower())  $rel"
  } | Sort-Object
}

$source = "C:\Users\小白\Downloads\pi-1.4.0-source.tar\pi-1.4.0-source\pi-1.4.0\packages\pi-rsi\src"
$dest = "D:\pi-agent-desktop-rsi\lib\pi-rsi"
$sourceFiles = Get-ChildItem -LiteralPath $source -Recurse -File
$destFiles = Get-ChildItem -LiteralPath $dest -Recurse -File
"source=$($sourceFiles.Count) dest=$($destFiles.Count)"
$diff = Compare-Object (Get-RelativeHashList $source) (Get-RelativeHashList $dest)
if ($diff) { $diff; throw "vendored files differ from upstream" }
```

Expected: `source=28 dest=28` and no diff output.

- [x] **Step 3: Write `lib/pi-rsi/UPSTREAM.md`**

Create the file with this header, then append the hash list generated in Step 4:

```markdown
# pi-rsi upstream copy

- Source: `C:\Users\小白\Downloads\pi-1.4.0-source.tar\pi-1.4.0-source\pi-1.4.0\packages\pi-rsi\src`
- Commit: `0ec0feb713bf94f029062254cb21226c2274b7e2`
- Copied: 2026-10-27
- Files: 28
- Note: The source working tree had uncommitted pi-rsi Plan 3 changes. The hashes below describe the copied working tree, not commit 0ec0feb alone.

## SHA-256
```

- [x] **Step 4: Append the SHA-256 list**

Run:

```powershell
$dest = "D:\pi-agent-desktop-rsi\lib\pi-rsi"
$upstream = Join-Path $dest "UPSTREAM.md"
$hashLines = Get-ChildItem -LiteralPath $dest -Recurse -File |
  Where-Object { $_.Name -ne "UPSTREAM.md" } |
  ForEach-Object {
    $rel = $_.FullName.Substring($dest.Length).TrimStart('\')
    "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLower())  $rel"
  } |
  Sort-Object
[IO.File]::AppendAllLines($upstream, [string[]]$hashLines, [Text.UTF8Encoding]::new($false))
(Get-Content -LiteralPath $upstream).Count
```

Expected: the file has 9 header/content lines plus 28 hash lines; the final count is 37.

- [x] **Step 5: Confirm the copy is unchanged**

Run:

```powershell
git -C D:\pi-agent-desktop-rsi status --short -- lib/pi-rsi
```

Expected: `?? lib/pi-rsi/` only. No tracked file is modified.

---

## Task 2: Add the `typebox` Dependency

**Files:**

- Modify: `package.json`
- Modify: `package-lock.json`

- [x] **Step 1: Install the dependency**

Run in `D:\pi-agent-desktop-rsi`:

```powershell
npm install "typebox@1.3.27" --save-exact
```

Expected: `package.json` gains `"typebox": "1.3.27"` under `dependencies`; `package-lock.json` gains the package at `1.3.27`. Exact pinning keeps the root copy aligned with the SDK's transitive `typebox@1.3.27` and avoids a second TypeBox version resolving at the root.

- [x] **Step 2: Verify the installed version and lock entries**

Run:

```powershell
node -p "require('./node_modules/typebox/package.json').version"
Select-String -LiteralPath package.json -Pattern '"typebox"'
Select-String -LiteralPath package-lock.json -Pattern '"node_modules/typebox"'
```

Expected: the version prints `1.3.27`, and both searches return a match.

- [x] **Step 3: Do not run the full test suite yet**

The wrapper does not exist. Continue to Task 3.

---

## Task 3: Write the Failing Wrapper Test

**Files:**

- Create: `lib/rsi-extension.test.mjs`

- [x] **Step 1: Write the test file**

Create `lib/rsi-extension.test.mjs` with exactly this content:

```js
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createPiWebRsiExtension,
  resolvePiRsiDataDir,
  resolvePiRsiReplayCommand,
} = await jiti.import("./rsi-extension.ts");

const COMMANDS = [
  "rsi-remember",
  "rsi-credit",
  "rsi-extract",
  "rsi-consolidate",
  "rsi-status",
  "rsi-improve",
];

function fakePi() {
  const commands = [];
  const tools = [];
  return {
    commands,
    tools,
    on() {},
    registerCommand(name) {
      commands.push(name);
    },
    registerTool(tool) {
      tools.push(tool.name);
    },
  };
}

test("resolves PI_RSI_DIR before the agent directory", () => {
  const custom = join(tmpdir(), "rsi-custom");
  assert.equal(
    resolvePiRsiDataDir({
      env: { PI_RSI_DIR: custom },
      agentDir: join(tmpdir(), "agent"),
    }),
    custom,
  );
});

test("leaves PI_RSI_PI_BIN to pi-rsi", () => {
  assert.equal(
    resolvePiRsiReplayCommand({
      env: { PI_RSI_PI_BIN: "custom-pi" },
      cwd: tmpdir(),
    }),
    undefined,
  );
});

test("uses the bundled CLI through the current Node executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-cli-"));
  const cli = join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  await mkdir(join(cli, ".."), { recursive: true });
  await writeFile(cli, "");
  try {
    assert.deepEqual(
      resolvePiRsiReplayCommand({
        env: {},
        cwd: root,
        execPath: "node.exe",
      }),
      { piBin: "node.exe", argsPrefix: [cli] },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registers the RSI commands and tool", () => {
  const extension = createPiWebRsiExtension({
    env: {},
    agentDir: join(tmpdir(), "agent"),
    cwd: join(tmpdir(), "missing-cwd"),
  });
  const pi = fakePi();
  extension.factory(pi);
  assert.equal(extension.name, "rsi");
  assert.equal(extension.builtin, true);
  assert.equal(extension.replaceable, true);
  assert.deepEqual([...pi.commands].sort(), [...COMMANDS].sort());
  assert.deepEqual(pi.tools, ["rsi_remember"]);
});

test("contains a throwing vendored extension", () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  try {
    const extension = createPiWebRsiExtension({
      env: {},
      agentDir: join(tmpdir(), "agent"),
      cwd: join(tmpdir(), "missing-cwd"),
      rsiFactory: () => {
        throw new Error("boom");
      },
    });
    assert.doesNotThrow(() => extension.factory(fakePi()));
    assert.equal(errors.length, 1);
  } finally {
    console.error = original;
  }
});
```

- [x] **Step 2: Run the test and confirm it fails**

Run:

```powershell
node --experimental-strip-types --test lib/rsi-extension.test.mjs
```

Expected: failure because `./rsi-extension.ts` does not exist yet. The exact message is a module-resolution error from jiti.

---

## Task 4: Implement the Desktop Wrapper

**Files:**

- Create: `lib/rsi-extension.ts`

- [x] **Step 1: Write the wrapper**

Create `lib/rsi-extension.ts` with exactly this content:

```ts
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import rsiExtension, { type RsiOptions } from "./pi-rsi/extension.ts";
import { createReplayRunner } from "./pi-rsi/improve/replay.ts";

const PI_CLI_RELATIVE_PATH = join(
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);

export interface PiRsiResolverOptions {
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  cwd?: string;
  execPath?: string;
  fileExists?: (path: string) => boolean;
}

export function resolvePiRsiDataDir(
  options: PiRsiResolverOptions = {},
): string {
  const env = options.env ?? process.env;
  const configured = env.PI_RSI_DIR?.trim();
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  let agentDir = options.agentDir;
  if (agentDir === undefined) {
    try {
      agentDir = getAgentDir();
    } catch {
      agentDir = join(homedir(), ".pi", "agent");
    }
  }
  return join(agentDir, "rsi");
}

export function resolvePiRsiReplayCommand(
  options: PiRsiResolverOptions = {},
): { piBin: string; argsPrefix: string[] } | undefined {
  const env = options.env ?? process.env;
  if (env.PI_RSI_PI_BIN?.trim()) return undefined;
  const exists = options.fileExists ?? existsSync;
  const cwd = options.cwd ?? process.cwd();
  const execPath = options.execPath ?? process.execPath;
  const candidates = [
    join(cwd, "node_modules", PI_CLI_RELATIVE_PATH),
    join(dirname(execPath), "..", "server", "node_modules", PI_CLI_RELATIVE_PATH),
  ];
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return { piBin: execPath, argsPrefix: [candidate] };
    }
  }
  return undefined;
}

export interface PiWebRsiExtensionOptions extends PiRsiResolverOptions {
  rsiFactory?: (pi: ExtensionAPI, options?: RsiOptions) => void;
}

export function createPiWebRsiExtension(
  options: PiWebRsiExtensionOptions = {},
): InlineExtension {
  const dataDir = resolvePiRsiDataDir(options);
  const replay = resolvePiRsiReplayCommand(options);
  const rsiFactory = options.rsiFactory ?? rsiExtension;
  const factory: ExtensionFactory = (pi) => {
    try {
      const rsiOptions: RsiOptions = { dir: dataDir };
      if (replay !== undefined) {
        rsiOptions.improveDeps = {
          runner: createReplayRunner({
            piBin: replay.piBin,
            argsPrefix: replay.argsPrefix,
          }),
        };
      }
      rsiFactory(pi, rsiOptions);
    } catch (error) {
      console.error("[pi-web] RSI extension failed to load:", error);
    }
  };
  return { name: "rsi", factory, replaceable: true, builtin: true };
}
```

- [x] **Step 2: Run the focused test**

Run:

```powershell
node --experimental-strip-types --test lib/rsi-extension.test.mjs
```

Expected: 5 tests pass, 0 fail.

- [x] **Step 3: Parse-check the wrapper**

Run:

```powershell
node --experimental-strip-types --check lib/rsi-extension.ts
```

Expected: exit code 0 and no syntax error.

- [x] **Step 4: Type-check the wrapper**

Run:

```powershell
npx tsc --noEmit
```

Expected: exit code 0. If TypeScript reports a missing `typebox` type, confirm Task 2 installed `typebox` into `node_modules`.

---

## Task 5: Register RSI in Ordinary Project Sessions

**Files:**

- Modify: `lib/rpc-manager.ts`

- [x] **Step 1: Import the wrapper**

Add this import next to the existing built-in extension imports:

```ts
import { createPiWebRsiExtension } from "./rsi-extension";
```

- [x] **Step 2: Add the wrapper to the ordinary project-session factory list**

In the normal project branch, after `...(builtins?.extensions ?? [])`, add:

```ts
createPiWebRsiExtension(),
```

The resulting list starts with:

```ts
extensionFactories: [
  ...(builtins?.extensions ?? []),
  createPiWebRsiExtension(),
  createReadOnlyMcpPolicyExtension(),
  createArtifactGuideExtension(),
  createProjectCommandBashExtension({ cwd: sessionCwd, settings: settingsManager }),
  createSubagentExtension(...),
]
```

Do not add the wrapper to `chatWorkspace`, `chatOnly`, or `subagentResources`.

- [x] **Step 3: Confirm there are exactly two references**

Run:

```powershell
Select-String -Path lib\rpc-manager.ts -Pattern "createPiWebRsiExtension" |
  Select-Object LineNumber, Line
```

Expected: two lines — the import and the single factory call.

- [x] **Step 4: Type-check**

Run:

```powershell
npx tsc --noEmit
```

Expected: exit code 0.

---

## Task 6: Document RSI in Both READMEs

**Files:**

- Modify: `README.md`
- Modify: `README.zh-CN.md`

- [x] **Step 1: Add the English section**

Insert after the `### Use Existing Pi Data` section and before `## Update Checks And Upgrades`:

```markdown
## RSI Experience Memory

This build embeds pi-rsi as a built-in extension for project sessions. Chats and subagents do not load it.

- Experiences: `~/.pi/agent/rsi/experience.jsonl`; set `PI_RSI_DIR` to use another directory.
- Improvement reports and backups: `~/.pi/agent/rsi/improvements/` and `~/.pi/agent/rsi/backups/`; both move with `PI_RSI_DIR`.
- Commands: `/rsi-status`, `/rsi-remember`, `/rsi-credit`, `/rsi-extract`, `/rsi-consolidate`, `/rsi-improve`.
- Tool: `rsi_remember`.
- Eval tasks: `~/.pi/agent/rsi/evals/*.jsonl` (or `<PI_RSI_DIR>/evals`). The target skill must be under `.pi/skills/` in the project.
- Replay uses the bundled Node runtime and pi CLI. Set `PI_RSI_PI_BIN` to use another `pi` executable.
- Automatic extraction defaults to `signal`. Set `PI_RSI_AUTO_EXTRACT=off` to disable it.

Do not install a second copy of pi-rsi in the same project; duplicate command registration is unsupported.
```

- [x] **Step 2: Add the Chinese section**

Insert after the `### 使用现有 Pi 数据` section and before `## 版本检查与升级`:

```markdown
## RSI 经验记忆

本构建把 pi-rsi 作为内置扩展加载到项目会话；Chat 和子代理不会加载。

- 经验文件：`~/.pi/agent/rsi/experience.jsonl`，可用 `PI_RSI_DIR` 改目录。
- 改进报告和备份：`~/.pi/agent/rsi/improvements/` 与 `~/.pi/agent/rsi/backups/`，会随 `PI_RSI_DIR` 移动。
- 命令：`/rsi-status`、`/rsi-remember`、`/rsi-credit`、`/rsi-extract`、`/rsi-consolidate`、`/rsi-improve`。
- 工具：`rsi_remember`。
- 评测集：`~/.pi/agent/rsi/evals/*.jsonl`（或 `<PI_RSI_DIR>/evals`）；目标 skill 必须在项目的 `.pi/skills/` 下。
- 回放使用桌面端自带 Node 和 pi CLI；可用 `PI_RSI_PI_BIN` 指定其他 pi。
- 默认自动提取模式为 `signal`；设置 `PI_RSI_AUTO_EXTRACT=off` 可关闭。

不要在同一个项目中再安装一份 pi-rsi；重复注册命令不受支持。
```

- [x] **Step 3: Confirm both sections exist once**

Run:

```powershell
(Select-String -Path README.md -Pattern "^## RSI Experience Memory$").Count
(Select-String -Path README.zh-CN.md -Pattern "^## RSI 经验记忆$").Count
```

Expected: `1` and `1`.

---

## Task 7: Run Full Verification and the Development Smoke

**Files:**

- No source changes.
- Append results to this plan after completion.

- [x] **Step 1: Install from the lockfile**

Run in `D:\pi-agent-desktop-rsi`:

```powershell
npm ci
```

Expected: exit code 0. This validates that `package-lock.json` is consistent after adding `typebox`.

- [x] **Step 2: Run lint**

```powershell
npm run lint
```

Expected: exit code 0. If ESLint reports errors only from `lib/pi-rsi/**`, add `"lib/pi-rsi/**"` to the `ignores` list in `eslint.config.mjs` with the comment `// Vendored pi-rsi source; upstream lint is Biome.` and rerun lint. Do not edit the vendored source to satisfy desktop lint rules. If ESLint reports other errors, fix them normally.

- [x] **Step 3: Run TypeScript**

```powershell
npx tsc --noEmit
```

Expected: exit code 0.

- [x] **Step 4: Run the test suite**

```powershell
npm test
```

Expected: exit code 0, including `lib/rsi-extension.test.mjs` with 5 passing tests.

- [x] **Step 5: Run the development smoke**

Run this script from `D:\pi-agent-desktop-rsi`:

```powershell
$ErrorActionPreference = "Stop"
$root = "D:\pi-agent-desktop-rsi"
$port = 30142
$smoke = "D:\pi-rsi-smoke-" + [guid]::NewGuid().ToString("N")
$agent = Join-Path $smoke "agent"
$project = Join-Path $smoke "project"
$rsi = Join-Path $agent "rsi"
New-Item -ItemType Directory -Force -Path `
  (Join-Path $project ".pi\skills\demo"), `
  (Join-Path $rsi "evals") | Out-Null

@"
# Demo

<!-- rsi:begin -->
## Learned guidance

<!-- rsi:end -->
"@ | Set-Content -LiteralPath (Join-Path $project ".pi\skills\demo\SKILL.md") -Encoding utf8

'{"id":"hello","prompt":"Say hello","check":{"type":"regex","pattern":"hello","flags":"i"},"timeoutMs":1000}' |
  Set-Content -LiteralPath (Join-Path $rsi "evals\basic.jsonl") -Encoding utf8

'{"id":"exp_smoke","kind":"procedure","tags":["hello"],"trigger":"say hello","action":"say hello","evidence":"smoke","bounds":"offline","aliases":[],"createdAt":"2026-10-27T00:00:00.000Z","updatedAt":"2026-10-27T00:00:00.000Z","stats":{"injected":0,"adopted":0,"succeeded":0,"failed":0},"maxWeight":1,"weight":1}' |
  Set-Content -LiteralPath (Join-Path $rsi "experience.jsonl") -Encoding utf8

$realExperience = Join-Path $env:USERPROFILE ".pi\agent\rsi\experience.jsonl"
$realBefore = if (Test-Path -LiteralPath $realExperience) {
  (Get-FileHash -LiteralPath $realExperience -Algorithm SHA256).Hash
} else {
  "missing"
}

$oldAgent = $env:PI_CODING_AGENT_DIR
$oldRsi = $env:PI_RSI_DIR
$oldAuto = $env:PI_RSI_AUTO_EXTRACT
$env:PI_CODING_AGENT_DIR = $agent
$env:PI_RSI_DIR = $rsi
$env:PI_RSI_AUTO_EXTRACT = "off"

$server = Start-Process -FilePath "npm.cmd" `
  -ArgumentList "run", "web", "--", "--port", "$port", "--no-open" `
  -WorkingDirectory $root -PassThru -WindowStyle Hidden

try {
  $ready = $false
  for ($i = 0; $i -lt 120; $i++) {
    if (Test-NetConnection -ComputerName 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue) {
      $ready = $true
      break
    }
    Start-Sleep -Seconds 1
  }
  if (-not $ready) { throw "dev server did not start on port $port" }

  $base = "http://127.0.0.1:$port"
  $new = Invoke-RestMethod -Method Post -Uri "$base/api/agent/new" `
    -ContentType "application/json; charset=utf-8" `
    -Body (@{ cwd = $project; type = "ensure_session" } | ConvertTo-Json)
  $sid = $new.sessionId
  if (-not $sid) { throw "ensure_session did not return a sessionId" }

  $names = @()
  for ($i = 0; $i -lt 60; $i++) {
    $commands = Invoke-RestMethod -Method Post -Uri "$base/api/agent/$sid" `
      -ContentType "application/json; charset=utf-8" `
      -Body (@{ type = "get_commands" } | ConvertTo-Json)
    $names = @($commands.data.commands | ForEach-Object { $_.name })
    if ($names -contains "rsi-status") { break }
    Start-Sleep -Milliseconds 500
  }
  if ($names -notcontains "rsi-status") { throw "rsi-status not registered" }
  if ($names -notcontains "rsi-improve") { throw "rsi-improve not registered" }

  Invoke-RestMethod -Method Post -Uri "$base/api/agent/$sid" `
    -ContentType "application/json; charset=utf-8" `
    -Body (@{ type = "prompt"; message = "/rsi-improve demo --proposal-only" } | ConvertTo-Json) |
    Out-Null

  $report = $null
  $improvements = Join-Path $rsi "improvements"
  for ($i = 0; $i -lt 60; $i++) {
    $report = Get-ChildItem -LiteralPath $improvements -Recurse -Filter report.json -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($report) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $report) { throw "proposal report was not written under $improvements" }

  $realAfter = if (Test-Path -LiteralPath $realExperience) {
    (Get-FileHash -LiteralPath $realExperience -Algorithm SHA256).Hash
  } else {
    "missing"
  }
  if ($realBefore -ne $realAfter) { throw "real RSI data changed during smoke" }

  "SMOKE OK: $($report.FullName)"
  "COMMANDS: $($names -join ', ')"
} finally {
  if ($server) { taskkill /PID $server.Id /T /F | Out-Null }
  $env:PI_CODING_AGENT_DIR = $oldAgent
  $env:PI_RSI_DIR = $oldRsi
  $env:PI_RSI_AUTO_EXTRACT = $oldAuto
  Remove-Item -LiteralPath $smoke -Recurse -Force -ErrorAction SilentlyContinue
}
```

Expected output includes:

```text
SMOKE OK: ...\pi-rsi-smoke-...\agent\rsi\improvements\imp_.../report.json
COMMANDS: ..., rsi-status, ..., rsi-improve
```

Notes:

- `npm run web` uses Next dev, which may rewrite the managed block in `AGENTS.md`. After the smoke, run `git diff -- AGENTS.md` and restore only the generated block if it changed. Do not remove user-written instructions.
- If `ensure_session` fails because the temporary agent directory has no configured model, set `PI_CODING_AGENT_DIR` to the real agent directory for this smoke and keep `PI_RSI_DIR` pointed at the temporary RSI directory. Record the exact failure and fallback in the verification record.
- `--proposal-only` does not call a model and does not exercise real replay. The smoke proves command registration and report writing only.

- [x] **Step 6: Confirm the working tree scope**

Run:

```powershell
git -C D:\pi-agent-desktop-rsi status --short
git -C D:\pi-agent-desktop-rsi diff --stat
```

Expected: changes limited to `package.json`, `package-lock.json`, `lib/rpc-manager.ts`, `lib/rpc-manager.test.mjs`, `eslint.config.mjs`, `lib/pi-rsi/` (untracked), `lib/rsi-extension.ts` (untracked), `lib/rsi-extension.test.mjs` (untracked), the two READMEs, and `docs/superpowers/`. No `src-tauri` changes, no `.exe`, no commit.

- [x] **Step 7: Append the verification record**

The section below records the actual results:

## Verification Record

- Date: 2026-10-27
- `npm ci`: exit 0. npm 11 allow-scripts blocked installation scripts for `@google/genai`, `esbuild`, `node-pty`, `protobufjs`, and `unrs-resolver`; the repository `postinstall` ran.
- `npm run lint`: exit 0 after adding `lib/pi-rsi/**` to `eslint.config.mjs`; `check:branding` passed 2/2.
- `npx tsc --noEmit`: exit 0.
- `npm test`: not green. The run did not finish within 20 minutes and produced no final summary. `app/api/cwd/status/route.test.mjs` crashed with `EPERM: operation not permitted, symlink ...` on Windows; the runner continued with other files before timeout. Full output: `C:\Users\小白\.local\share\opencode\tool-output\tool_17d9c2013001AdM6Asq2ZUw4Uy`.
- Focused verification: `node --experimental-strip-types --test lib/rsi-extension.test.mjs lib/rpc-manager.test.mjs lib/rpc-manager-lifecycle.test.mjs lib/rpc-manager-shutdown.test.mjs lib/builtin-extensions.test.mjs` passed 84/84; `node --experimental-strip-types --check lib/rsi-extension.ts` and `node --check lib/rsi-extension.test.mjs` passed.
- Smoke command list: `mcp, rsi-remember, rsi-credit, rsi-extract, rsi-consolidate, rsi-status, rsi-improve`.
- Smoke report path: `D:\pi-rsi-smoke-0dac539fd0fe4ecd8299dcc1e4dae4e9\agent\rsi\improvements\imp_20261027141404_fcb16b7a\report.json`; status `proposal-only`, `tasks: 1`, `actualCalls: 0`, `gate.promote: false`.
- Real `~/.pi/agent/rsi/experience.jsonl` hash unchanged: yes; the smoke script compared the before/after SHA-256 and would exit non-zero on a change.
- `git status` summary: only `README.md`, `README.zh-CN.md`, `eslint.config.mjs`, `lib/rpc-manager.test.mjs`, `lib/rpc-manager.ts`, `package.json`, `package-lock.json`, `docs/superpowers/`, `lib/pi-rsi/`, `lib/rsi-extension.ts`, and `lib/rsi-extension.test.mjs`. No `src-tauri` change, no `AGENTS.md` diff, no `.exe`, no commit.
- Not verified: real model replay, judge, packaged CLI path, NSIS install/upgrade, Tauri window, non-Windows behavior, scheduled-task cost.

### Deviations And Corrections

- `typebox` is pinned to exact `1.3.27`; `^1.3.27` resolved to a duplicate `1.4.3`. `npm ls typebox --depth=1` now reports every copy as `1.3.27 deduped`.
- `eslint.config.mjs` ignores `lib/pi-rsi/**`; the vendored `improve/replay.ts` otherwise triggers `prefer-const`. The vendored code keeps its upstream style.
- `lib/pi-rsi/improve/replay.ts` has one type-only patch for `@types/node` 25: `const env = {} as NodeJS.ProcessEnv;`. Runtime behavior is unchanged; `UPSTREAM.md` records the patched SHA-256.
- `lib/rpc-manager.test.mjs` was updated to assert one RSI registration before the read-only MCP policy.
- The first smoke failed because pi-rsi reads eval tasks from `<rsiDir>/evals`, not the project's `.pi/rsi/evals`; the README, design, and plan were corrected to `<rsiDir>/evals`. The first HTTP attempt also returned 400 because the Chinese `$env:TEMP` path was not UTF-8 encoded; the smoke now uses `D:\pi-rsi-smoke-*`, sends `application/json; charset=utf-8`, and passes `--no-open`.
- The actual smoke retained its temporary directory for inspection instead of deleting it in `finally`, so the report and logs could be reviewed. The temporary directory is outside the repository.
- `package-lock.json` also records the local mirror URL for the existing `typebox` resolution; its integrity hash is unchanged.

The record above reflects actual command outcomes and paths. No command is marked passed unless it exited 0 and the expected output was observed.

---

## Task 8: Final Review Without Commit

**Files:**

- No source changes.

- [x] **Step 1: Review the diff**

Run:

```powershell
git -C D:\pi-agent-desktop-rsi diff -- package.json lib/rpc-manager.ts README.md README.zh-CN.md
git -C D:\pi-agent-desktop-rsi diff --no-index -- /dev/null lib/rsi-extension.ts
git -C D:\pi-agent-desktop-rsi diff --no-index -- /dev/null lib/rsi-extension.test.mjs
```

Expected: the only registration site is the ordinary project branch; the wrapper contains no network calls and no RSI UI changes. `git diff --no-index` exits 1 when the files differ; that is expected for these two review commands.

- [x] **Step 2: Confirm vendored source is untouched**

Run:

```powershell
git -C D:\pi-agent-desktop-rsi status --short -- lib/pi-rsi
```

Expected: `?? lib/pi-rsi/` only.

- [x] **Step 3: Stop**

Do not commit, do not build the desktop app, and do not create an installer. Report the verification record and the unverified items to the user.
