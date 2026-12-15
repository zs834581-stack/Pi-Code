import { readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { NextResponse } from "next/server";
import type { ImprovementReport } from "@/lib/pi-rsi/improve/types";
import { isCwdAllowed } from "@/lib/file-access";
import { rsiArchive, rsiDelete, rsiList, rsiRunConsolidate, rsiStatus, rsiUpdate, type RsiListFilter } from "@/lib/rsi-api";
import { effectiveRsiSettings, effectiveSkillCwd, readRsiFileConfig, rsiConfigPath, skillsRootFor } from "@/lib/rsi-config";
import { readRsiJob, startRsiJob } from "@/lib/rsi-jobs";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { openRsiCompletion } from "@/lib/rsi-runtime";
import { runImproveForProject } from "@/lib/rsi-improve-service";
import { readPendingReport, retryPendingExperiences, writePendingReport } from "@/lib/rsi-maintenance";
import type { ExperienceKind } from "@/lib/pi-rsi/types";
import { listPending } from "@/lib/pi-rsi/store";
import { rollbackImprovement, validateImprovementId } from "@/lib/pi-rsi/improve/promote";
import { rollbackHarnessRun } from "@/lib/rsi-harness-improve";

export const dynamic = "force-dynamic";

const KINDS: readonly ExperienceKind[] = ["procedure", "failure", "fact"];
/** Default harness rounds use `harness-*`; legacy single-skill rounds use `imp_*`. */
const HARNESS_ID = /^harness-[0-9]{12}-[0-9a-z]{4,8}$/;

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

interface AppliedCandidate {
  id: string;
  kind: "harness" | "legacy";
  /** Files this promotion wrote, as recorded at apply time. */
  paths: string[];
}

interface AppliedShape {
  kind: "harness" | "legacy";
  /** Paths recorded at promotion time; empty for older string-only records. */
  paths: string[];
  /** Project the round ran in, recorded by the harness path. */
  cwd?: string;
}

/** The shape of applied.json tells which restore routine can undo it. */
function appliedKindOf(record: Record<string, unknown>): AppliedShape["kind"] | undefined {
  // The harness path marks a rollback with `rolledBack`; the vendored path only
  // writes `rolledBackAt`. Both mean there is nothing left to undo.
  if (record.rolledBack === true || typeof record.rolledBackAt === "string") return undefined;
  if (typeof record.skillPath === "string" && record.skillPath.length > 0) return "legacy";
  return Array.isArray(record.components) && record.components.length > 0 ? "harness" : undefined;
}

function appliedPaths(record: Record<string, unknown>): string[] {
  if (!Array.isArray(record.components)) return [];
  const paths: string[] = [];
  for (const entry of record.components) {
    if (typeof entry !== "object" || entry === null) continue;
    const path = (entry as { path?: unknown }).path;
    if (typeof path === "string" && path.length > 0) paths.push(path);
  }
  return paths;
}

function pathInside(parent: string, child: string): boolean {
  const rel = relative(normPath(parent), normPath(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function normPath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return normPath(left) === normPath(right);
}

/**
 * Whether two promotions wrote the same file.
 *
 * An empty list means the record does not say which files it touched (old
 * string-only records). That is "unknown", and unknown must read as a conflict:
 * the alternative is restoring stale bytes over a newer promotion.
 */
function sharesPath(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return true;
  return left.some((path) => right.some((other) => samePath(path, other)));
}

async function appliedShape(dir: string, id: string): Promise<AppliedShape | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, "improvements", id, "applied.json"), "utf8"));
    if (!isRecord(parsed)) return undefined;
    const kind = appliedKindOf(parsed);
    if (kind === undefined) return undefined;
    const paths = appliedPaths(parsed);
    const cwd = typeof parsed.cwd === "string" && parsed.cwd.length > 0 ? parsed.cwd : undefined;
    // A legacy record names one skill and no `components`; its path is the file
    // the rollback would overwrite, so it has to count for the overlap test.
    if (paths.length === 0 && typeof parsed.skillPath === "string" && parsed.skillPath.length > 0) {
      return { kind, paths: [parsed.skillPath], ...(cwd === undefined ? {} : { cwd }) };
    }
    return { kind, paths, ...(cwd === undefined ? {} : { cwd }) };
  } catch {
    return undefined;
  }
}

/** Files the harness writes under the RSI data dir, shared by every project. */
function isRsiHarnessFile(path: string, rsiDir: string): boolean {
  return samePath(path, join(rsiDir, "recall-prompt.md")) || samePath(path, join(rsiDir, "tool-policy.json"));
}

/**
 * Whether a harness applied record belongs to this project.
 *
 * Real rounds record the project they ran in (`cwd`), which is exact even when
 * components live outside it: `recall-prompt` / `tool-policy` live in the RSI
 * data dir and a global-scope skill lives in the user skills root. Requiring
 * every path inside `cwd` alone excluded those shared components, so the
 * default rollback could not see a real harness promotion at all. Older
 * records without `cwd` fall back to path membership across the project, the
 * skills root and the shared RSI files.
 */
function harnessBelongsTo(
  recordCwd: string | undefined,
  paths: readonly string[],
  cwd: string,
  rsiDir: string,
  skillRoot: string,
): boolean {
  if (recordCwd !== undefined && recordCwd.length > 0) return samePath(recordCwd, cwd);
  if (paths.length === 0) return false;
  return paths.every((path) => pathInside(cwd, path) || pathInside(skillRoot, path) || isRsiHarnessFile(path, rsiDir));
}

/**
 * Live promotions that belong to one project folder, newest first.
 *
 * Harness records are scoped by the component paths they wrote, a legacy record
 * by the skill it replaced: rolling back from project B must never restore
 * project A's backup into B's files.
 */
async function appliedRecordsFor(dir: string, cwd: string, skillRoot: string): Promise<Array<AppliedCandidate & { at: number }>> {
  let names: string[];
  try {
    names = await readdir(join(dir, "improvements"));
  } catch {
    return [];
  }
  const records: Array<AppliedCandidate & { at: number }> = [];
  for (const name of names) {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(dir, "improvements", name, "applied.json"), "utf8"));
      if (!isRecord(parsed)) continue;
      const kind = appliedKindOf(parsed);
      if (kind === undefined) continue;
      let paths: string[];
      if (kind === "harness") {
        paths = appliedPaths(parsed);
        if (paths.length === 0) continue;
        const recordCwd = typeof parsed.cwd === "string" && parsed.cwd.length > 0 ? parsed.cwd : undefined;
        if (!harnessBelongsTo(recordCwd, paths, cwd, dir, skillRoot)) continue;
      } else {
        if (typeof parsed.skillPath !== "string" || !pathInside(skillRoot, parsed.skillPath)) continue;
        paths = [parsed.skillPath];
      }
      const stamp = typeof parsed.at === "string"
        ? parsed.at
        : typeof parsed.appliedAt === "string" ? parsed.appliedAt : "";
      const at = Date.parse(stamp);
      records.push({ id: name, kind, paths, at: Number.isFinite(at) ? at : 0 });
    } catch {
      // A half-written record is not a rollback candidate.
    }
  }
  records.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  return records;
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
        const cwd = effectiveSkillCwd(body.cwd, readRsiFileConfig(dir));
        if (!(await isCwdAllowed(cwd))) return errorResponse("cwd is not an allowed project folder", 403);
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
            ...(typeof body.recursionDepth === "number" ? { recursionDepth: body.recursionDepth } : {}),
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
            ...(outcome.harnessReport === undefined ? {} : { harnessReport: outcome.harnessReport }),
          };
        };
        if (body.background === true) {
          return NextResponse.json({ job: startRsiJob(cwd, runImprove) }, { status: 202 });
        }
        return NextResponse.json(await runImprove());
      }
      case "rollback": {
        if (typeof body.cwd !== "string" || body.cwd.length === 0) return errorResponse("Missing cwd");
        const cwd = effectiveSkillCwd(body.cwd, readRsiFileConfig(dir));
        if (!(await isCwdAllowed(cwd))) return errorResponse("cwd is not an allowed project folder", 403);
        let explicitId: string | undefined;
        if (typeof body.id === "string" && body.id.length > 0) {
          if (HARNESS_ID.test(body.id)) {
            explicitId = body.id;
          } else {
            try {
              explicitId = validateImprovementId(body.id);
            } catch {
              return errorResponse("invalid improvement id");
            }
          }
        }
        let candidateId: string | undefined;
        let candidateKind: AppliedShape["kind"] | undefined;
        let candidatePaths: string[] = [];
        let explicitShape: AppliedShape | undefined;
        const skillRoot = skillsRootFor(body.cwd, readRsiFileConfig(dir));
        const applied = await appliedRecordsFor(dir, cwd, skillRoot);
        if (explicitId === undefined) {
          const latest = applied[0];
          candidateId = latest?.id;
          candidateKind = latest?.kind;
        } else {
          // Rolling back an older run while a newer one still holds *the same
          // files* restores stale backups over the newer version: lineage would
          // keep naming the newer run as champion while the files carry the older
          // one, and both regression watchers then read a hash mismatch and stop
          // checking. Two promotions that wrote disjoint components are
          // independent, though — the harness surface has several — so the
          // conflict is a path overlap, not "some newer round exists".
          const shape = await appliedShape(dir, explicitId);
          explicitShape = shape;
          candidateId = explicitId;
          candidateKind = shape?.kind;
          candidatePaths = shape?.paths ?? [];
          const index = applied.findIndex((record) => record.id === explicitId);
          const newer = index < 0 ? [] : applied.slice(0, index);
          const conflict = newer.find((record) => sharesPath(record.paths, candidatePaths));
          if (conflict !== undefined) {
            return errorResponse(`a newer promotion is in effect for the same files (${conflict.id}); roll that back first`, 409);
          }
        }
        if (candidateId === undefined) return errorResponse("no applied improvement to roll back");
        if (candidateKind === undefined) {
          return errorResponse(`no applied record or already rolled back: ${candidateId}`, 400);
        }
        if (candidateKind === "harness") {
          if (
            explicitId !== undefined &&
            !harnessBelongsTo(explicitShape?.cwd, candidatePaths, cwd, dir, skillRoot)
          ) {
            return errorResponse("this promotion belongs to another project folder", 409);
          }
          const result = await rollbackHarnessRun({
            rsiDir: dir,
            improvementId: candidateId,
            // The resolved cwd, not the raw body value: `effectiveSkillCwd` may
            // have redirected it (global skill scope), and the component surface
            // is resolved from this path — the raw one can point at a project
            // whose files were never promoted.
            cwd,
            // The same skills root the promotion resolved: under global scope the
            // skill lives in the user skills dir, so resolving the surface without
            // it skipped the skill arm and restored only the prompt.
            skillsRoot: skillRoot,
            harness: effectiveRsiSettings(dir).harness,
          });
          // A missing backup or an unwritable component is a conflict, not a
          // server crash: surface the reason to the panel.
          if (!result.ok) return errorResponse(result.reason, 409);
          return NextResponse.json({ ok: true, id: candidateId, kind: "harness", reason: result.reason });
        }
        const result = await rollbackImprovement({
          rsiDir: dir,
          skillRoot,
          id: candidateId,
          now: new Date(),
        });
        return NextResponse.json({
          ok: true,
          id: result.record.id,
          kind: "legacy",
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
