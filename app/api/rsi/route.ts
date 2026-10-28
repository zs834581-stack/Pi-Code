import { join } from "node:path";
import { NextResponse } from "next/server";
import type { ImprovementReport } from "@/lib/pi-rsi/improve/types";
import { isCwdAllowed } from "@/lib/file-access";
import { createModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { completeRsiText, pickRsiModel, type RsiModel } from "@/lib/rsi-completion";
import { rsiDelete, rsiList, rsiRunConsolidate, rsiStatus, rsiUpdate, type RsiListFilter } from "@/lib/rsi-api";
import { effectiveRsiSettings, rsiConfigPath } from "@/lib/rsi-config";
import { readRsiJob, startRsiJob } from "@/lib/rsi-jobs";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { chooseReplayStrategy, createReplayRunnerFor } from "@/lib/rsi-replay";
import {
  readPendingReport,
  retryPendingExperiences,
  writePendingReport,
  type PendingReplayComplete,
} from "@/lib/rsi-maintenance";
import type { ExperienceKind } from "@/lib/pi-rsi/types";
import { listPending } from "@/lib/pi-rsi/store";
import { createJudge } from "@/lib/pi-rsi/improve/judge";
import { rollbackImprovement } from "@/lib/pi-rsi/improve/promote";
import { runImprovement } from "@/lib/pi-rsi/improve/run";

export const dynamic = "force-dynamic";

const KINDS: readonly ExperienceKind[] = ["procedure", "failure", "fact"];

function rsiDir(): string {
  return resolvePiRsiDataDir({ env: process.env });
}

function errorResponse(message: string, status = 400): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ModelCompletion {
  runtime: Awaited<ReturnType<typeof createModelRuntimeWithExtensions>>;
  model: RsiModel;
  complete: PendingReplayComplete;
}

async function openCompletion(spec?: string): Promise<ModelCompletion | undefined> {
  const runtime = await createModelRuntimeWithExtensions();
  const model = await pickRsiModel(runtime, spec);
  if (model === undefined) return undefined;
  return {
    runtime,
    model,
    complete: (request) => completeRsiText(runtime, model, request),
  };
}

function improveSummary(report: ImprovementReport) {
  return {
    id: report.id,
    status: report.status,
    skill: report.skill,
    skillPath: report.skillPath,
    gate: report.gate,
    runs: report.runs,
    tasks: report.tasks,
    actualCalls: report.actualCalls,
    estimatedCalls: report.estimatedCalls,
    summary: report.summary,
    errors: report.errors,
  };
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const jobId = url.searchParams.get("job");
  if (jobId !== null && jobId.length > 0) {
    const job = readRsiJob(jobId);
    if (job === undefined) return errorResponse(`No improvement job ${jobId}`, 404);
    return NextResponse.json({ job });
  }
  const dir = rsiDir();
  const query: RsiListFilter = {};
  const kind = url.searchParams.get("kind");
  if (kind !== null && kind.length > 0) {
    if (!KINDS.includes(kind as ExperienceKind)) return errorResponse(`invalid kind: ${kind}`);
    query.kind = kind as ExperienceKind;
  }
  const tag = url.searchParams.get("tag");
  if (tag !== null && tag.length > 0) query.tag = tag;
  const search = url.searchParams.get("query");
  if (search !== null && search.length > 0) query.query = search;
  if (url.searchParams.get("includeInactive") === "1") query.includeInactive = true;
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  if (Number.isInteger(limit) && limit > 0) query.limit = limit;

  try {
    const [status, experiences, pending, report] = await Promise.all([
      rsiStatus(dir),
      rsiList(dir, query),
      listPending(dir),
      readPendingReport(dir),
    ]);
    return NextResponse.json({
      path: rsiConfigPath(dir),
      status,
      experiences,
      pending: {
        count: pending.length,
        items: pending
          .map((entry) => ({
            reason: entry.item.reason,
            origin: entry.item.origin,
            cwd: entry.item.cwd,
            createdAt: entry.item.createdAt,
          }))
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
      },
      ...(report === undefined ? {} : { report }),
    });
  } catch (error) {
    return errorResponse(messageOf(error), 500);
  }
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid JSON body");
  }
  if (!isRecord(body)) return errorResponse("Expected a JSON object");
  const action = body.action;
  if (typeof action !== "string") return errorResponse("Missing action");
  const dir = rsiDir();

  try {
    switch (action) {
      case "update": {
        if (typeof body.id !== "string" || body.id.length === 0) return errorResponse("Missing id");
        if (!isRecord(body.patch)) return errorResponse("Missing patch");
        const updated = await rsiUpdate(dir, body.id, body.patch);
        if (updated === undefined) return errorResponse(`No experience ${body.id}`, 404);
        return NextResponse.json({ experience: updated });
      }
      case "delete": {
        if (typeof body.id !== "string" || body.id.length === 0) return errorResponse("Missing id");
        const deleted = await rsiDelete(dir, body.id);
        if (!deleted) return errorResponse(`No experience ${body.id}`, 404);
        return NextResponse.json({ deleted: true });
      }
      case "consolidate": {
        const settings = effectiveRsiSettings(dir);
        const completion = await openCompletion(settings.config.model);
        const result = await rsiRunConsolidate(dir, {
          config: settings.config,
          ...(body.dryRun === true ? { dryRun: true } : {}),
          ...(completion === undefined ? {} : { complete: completion.complete }),
        });
        return NextResponse.json(result);
      }
      case "retryPending": {
        const settings = effectiveRsiSettings(dir);
        const completion = await openCompletion(settings.config.model);
        const max = typeof body.max === "number" ? body.max : settings.maintenance.retryPendingMax;
        const result = await retryPendingExperiences(dir, {
          ...(completion === undefined ? {} : { complete: completion.complete }),
          config: settings.config,
          max,
        });
        const report = await writePendingReport(dir, result);
        return NextResponse.json({ result, report });
      }
      case "improve": {
        if (typeof body.cwd !== "string" || body.cwd.length === 0) return errorResponse("Missing cwd");
        if (!(await isCwdAllowed(body.cwd))) return errorResponse("cwd is not an allowed project folder", 403);
        const cwd = body.cwd;
        const runImprove = async () => {
          const settings = effectiveRsiSettings(dir);
          const skill = typeof body.skill === "string" && body.skill.trim().length > 0 ? body.skill.trim() : undefined;
          const proposalOnly = body.proposalOnly === true;
          const completion = proposalOnly ? undefined : await openCompletion(settings.improve.model ?? settings.config.model);
          const replay = chooseReplayStrategy({
            env: process.env,
            dataDir: dir,
            filePiBin: settings.file.improve?.piBin,
          });
          const runner = createReplayRunnerFor(replay);
          const judge = completion === undefined
            ? {
                async judge() {
                  return { pass: false, reason: "no judge model available", error: "network" as const };
                },
              }
            : createJudge(
                {
                  complete: (prompt, options) => completeRsiText(completion.runtime, completion.model, {
                    systemPrompt: "You grade agent eval output. Return only the requested JSON object.",
                    prompt,
                    maxTokens: 400,
                    temperature: 0,
                    signal: AbortSignal.timeout(options.timeoutMs),
                  }).then((text) => ({ text })),
                },
                {
                  ...(settings.improve.model === undefined ? {} : { model: settings.improve.model }),
                  timeoutMs: settings.improve.timeoutMs,
                },
              );
          const outcome = await runImprovement({
            cwd,
            rsiDir: dir,
            config: settings.improve,
            deps: { runner, judge, now: () => new Date() },
            ...(skill === undefined ? {} : { skill }),
            ...(process.env.PI_RSI_SKILL === undefined ? {} : { envSkill: process.env.PI_RSI_SKILL }),
            proposalOnly,
            dryRun: body.dryRun === true,
            force: body.force === true,
            ...(typeof body.runs === "number" ? { runs: body.runs } : {}),
            modelAvailable: completion !== undefined,
          });
          return {
            ok: outcome.ok,
            status: outcome.status,
            message: outcome.message,
            ...(outcome.improvementId === undefined ? {} : { improvementId: outcome.improvementId }),
            ...(outcome.report === undefined ? {} : { report: improveSummary(outcome.report) }),
          };
        };
        if (body.background === true) {
          return NextResponse.json({ job: startRsiJob(cwd, runImprove) }, { status: 202 });
        }
        return NextResponse.json(await runImprove());
      }
      case "rollback": {
        if (typeof body.cwd !== "string" || body.cwd.length === 0) return errorResponse("Missing cwd");
        if (!(await isCwdAllowed(body.cwd))) return errorResponse("cwd is not an allowed project folder", 403);
        const id = typeof body.id === "string" && body.id.length > 0 ? body.id : undefined;
        const result = await rollbackImprovement({
          rsiDir: dir,
          skillRoot: join(body.cwd, ".pi", "skills"),
          ...(id === undefined ? {} : { id }),
          now: new Date(),
        });
        return NextResponse.json({
          ok: true,
          id: result.record.id,
          skillPath: result.skillPath,
          restoredHash: result.restoredHash,
          rolledBackAt: result.record.rolledBackAt,
        });
      }
      default:
        return errorResponse(`Unknown action: ${action}`);
    }
  } catch (error) {
    return errorResponse(messageOf(error), 500);
  }
}
