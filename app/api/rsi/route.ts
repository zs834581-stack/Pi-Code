import { join } from "node:path";
import { NextResponse } from "next/server";
import type { ImprovementReport } from "@/lib/pi-rsi/improve/types";
import { isCwdAllowed } from "@/lib/file-access";
import { rsiArchive, rsiDelete, rsiList, rsiRunConsolidate, rsiStatus, rsiUpdate, type RsiListFilter } from "@/lib/rsi-api";
import { effectiveRsiSettings, rsiConfigPath } from "@/lib/rsi-config";
import { readRsiJob, startRsiJob } from "@/lib/rsi-jobs";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { openRsiCompletion } from "@/lib/rsi-runtime";
import { runImproveForProject } from "@/lib/rsi-improve-service";
import { readPendingReport, retryPendingExperiences, writePendingReport } from "@/lib/rsi-maintenance";
import type { ExperienceKind } from "@/lib/pi-rsi/types";
import { listPending } from "@/lib/pi-rsi/store";
import { rollbackImprovement } from "@/lib/pi-rsi/improve/promote";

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
      case "archive": {
        if (typeof body.id !== "string" || body.id.length === 0) return errorResponse("Missing id");
        const archived = await rsiArchive(dir, body.id);
        if (archived === undefined) return errorResponse(`No experience ${body.id}`, 404);
        return NextResponse.json({ archived: archived.id });
      }
      case "consolidate": {
        const settings = effectiveRsiSettings(dir);
        const completion = await openRsiCompletion(settings.config.model);
        const result = await rsiRunConsolidate(dir, {
          config: settings.config,
          ...(body.dryRun === true ? { dryRun: true } : {}),
          ...(completion === undefined ? {} : { complete: completion.complete }),
          runRetire: true,
          runVerify: true,
        });
        return NextResponse.json(result);
      }
      case "retryPending": {
        const settings = effectiveRsiSettings(dir);
        const completion = await openRsiCompletion(settings.config.model);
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
        const skill = typeof body.skill === "string" && body.skill.trim().length > 0 ? body.skill.trim() : undefined;
        const runImprove = async () => {
          const outcome = await runImproveForProject({
            dir,
            cwd,
            ...(skill === undefined ? {} : { skill }),
            proposalOnly: body.proposalOnly === true,
            dryRun: body.dryRun === true,
            force: body.force === true,
            ...(typeof body.runs === "number" ? { runs: body.runs } : {}),
            ...(typeof body.parentImprovementId === "string" && body.parentImprovementId.length > 0
              ? { parentImprovementId: body.parentImprovementId }
              : {}),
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
