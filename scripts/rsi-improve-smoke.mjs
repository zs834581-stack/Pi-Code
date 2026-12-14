#!/usr/bin/env node
/**
 * RSI improve smoke test.
 *
 * Runs the real improve pipeline in proposal-only mode: skill resolution, eval
 * loading, experience selection, managed block rendering, and report writing.
 * Proposal-only never calls a model or the pi CLI, so this is safe in CI and on
 * a machine without auth. Exit code 1 means the pipeline regressed.
 *
 * Usage: node scripts/rsi-improve-smoke.mjs [--keep]
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { DEFAULT_IMPROVE_CONFIG } = await jiti.import("../lib/pi-rsi/improve/config.ts");
const { runImprovement } = await jiti.import("../lib/pi-rsi/improve/run.ts");
const { appendExperience, createExperience, experienceFilePath } = await jiti.import("../lib/pi-rsi/store.ts");

const keep = process.argv.includes("--keep");
const NOW = new Date("2026-01-01T00:00:00.000Z");
const SKILL = [
  "---",
  "name: smoke-skill",
  "description: RSI improve smoke fixture",
  "---",
  "",
  "This skill exists only for the improve smoke test.",
  "",
].join("\n");

async function main() {
  const root = await mkdtemp(join(tmpdir(), "rsi-improve-smoke-"));
  try {
    const project = join(root, "project");
    const rsiDir = join(root, "rsi");
    const skillDir = join(project, ".pi", "skills");
    const skillPath = join(skillDir, "smoke-skill.md");
    await mkdir(skillDir, { recursive: true });
    await mkdir(join(rsiDir, "evals"), { recursive: true });
    await writeFile(skillPath, SKILL, "utf8");
    await writeFile(
      join(rsiDir, "evals", "smoke.jsonl"),
      `${JSON.stringify({
        id: "cache",
        prompt: "clear the build cache on windows before rebuilding",
        check: { type: "regex", pattern: "cache" },
      })}\n`,
      "utf8",
    );

    const experience = createExperience(
      {
        kind: "procedure",
        tags: ["build", "cache"],
        trigger: "clear the build cache on windows before rebuilding",
        action: "remove the cache directory, then rebuild from a clean tree",
        evidence: "the smoke fixture proves selection reaches the proposal",
        bounds: "windows build workspaces only",
        originCwd: project,
      },
      NOW,
    );
    await appendExperience(experienceFilePath(rsiDir), experience);

    const outcome = await runImprovement({
      cwd: project,
      rsiDir,
      config: { ...DEFAULT_IMPROVE_CONFIG, maxExperiences: 5 },
      deps: {
        runner: {
          async run() {
            throw new Error("proposal-only must not replay");
          },
        },
        judge: {
          async judge() {
            throw new Error("proposal-only must not judge");
          },
        },
        now: () => NOW,
      },
      proposalOnly: true,
      skill: "smoke-skill",
      modelAvailable: false,
    });

    if (!outcome.ok) throw new Error(`improve failed: ${outcome.message}`);
    if (outcome.status !== "proposal-only") {
      throw new Error(`expected proposal-only, got ${outcome.status}`);
    }
    if (outcome.improvementId === undefined || outcome.report === undefined) {
      throw new Error("improve did not return an improvement id and report");
    }

    const unchanged = await readFile(skillPath, "utf8");
    if (unchanged !== SKILL) throw new Error("proposal-only changed the skill file");
    const candidatePath = join(rsiDir, "improvements", outcome.improvementId, "candidate.md");
    if (!existsSync(candidatePath)) throw new Error(`candidate not written: ${candidatePath}`);
    const candidate = await readFile(candidatePath, "utf8");
    if (!candidate.includes("<!-- rsi:begin -->") || !candidate.includes("clear the build cache")) {
      throw new Error("candidate is missing the managed block or the selected experience");
    }

    console.log(JSON.stringify({
      ok: true,
      status: outcome.status,
      improvementId: outcome.improvementId,
      tasks: outcome.report.tasks,
      candidateHash: outcome.report.candidateHash,
      skillUnchanged: true,
      root: keep ? root : undefined,
    }, null, 2));
  } finally {
    if (!keep) await rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`RSI improve smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
