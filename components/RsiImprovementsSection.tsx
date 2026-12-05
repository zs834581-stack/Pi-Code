"use client";

import { useCallback, useEffect, useState } from "react";
import { rsiFetch as fetch } from "@/lib/rsi-client-data";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "./SettingsUi";

interface AppliedInfo {
	appliedAt: string;
	rolledBackAt?: string;
	skillPath: string;
	appliedHash: string;
}

interface DiffLine {
	op: " " | "+" | "-";
	text: string;
}

interface TaskRow {
	id: string;
	check: string;
	baselinePasses: number;
	candidatePasses: number;
	win: boolean;
	regression: boolean;
	failureReasons: string[];
}

interface SummaryLite {
	tasks: number;
	runs: number;
	baselinePassRate: number;
	candidatePassRate: number;
	wins: number;
	regressions: number;
	complete: boolean;
	missingRuns: number;
}

interface ListItem {
	id: string;
	status: string;
	skill: string;
	skillPath: string;
	createdAt: string;
	gate: { promote: boolean; reason: string };
	summary: SummaryLite;
	applied: { appliedAt: string; rolledBackAt?: string } | null;
}

interface LedgerEvidence {
	score: number;
	deltaS: number;
	deltaC: number;
	reason: string;
	contrast?: string;
	components: string[];
	round: number;
}

interface ReportDetail {
	id: string;
	createdAt: string;
	status: string;
	/** How many scored cases were graded by `checks`; absent on binary-only rounds. */
	partialCases?: number;
	skill: string;
	skillPath: string;
	runs: number;
	tasks: number;
	estimatedCalls: number;
	actualCalls: number;
	durationMs: number;
	forced: boolean;
	/** Null when the round predates report.json; `ledger` then carries the evidence. */
	summary: SummaryLite | null;
	ledgerOnly?: boolean;
	ledger?: LedgerEvidence;
	tasksDetail: TaskRow[];
	sealedSummary?: SummaryLite;
	sealedDetail?: TaskRow[];
	identity?: { evalSetHash: string; gateConfigHash: string; judgeModel?: string; runtime: string; createdAt: string };
	control?: { runs: number; mean: number; stddev: number };
	guardrail?: {
		ok: boolean;
		reason?: string;
		surface?: { ok: boolean; declared: string; outsideChanges: number };
		novelty?: { skipped: boolean; score: number; similarTo?: string; threshold: number; compared: number };
	};
	parentId?: string;
	baselineHash?: string;
	gate: { promote: boolean; reason: string };
	errors: string[];
	baseline: string;
	candidate: string;
	diff: DiffLine[];
	applied: AppliedInfo | null;
}

const STATUS_LABEL: Record<string, string> = {
	applied: "rsi.impStatusApplied",
	"applied-unrecorded": "rsi.impStatusAppliedUnrecorded",
	rejected: "rsi.impStatusRejected",
	error: "rsi.impStatusError",
	"dry-run": "rsi.impStatusDryRun",
	"proposal-only": "rsi.impStatusProposalOnly",
};

/** Same pattern as the rest of the RSI panel: the newest five, the rest on demand. */
const DEFAULT_VISIBLE = 5;

function formatDate(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	return d.toLocaleString();
}

function pct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function shortHash(hash: string): string {
	if (hash.length <= 12) return hash;
	return `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

// R11 — client-safe shapes of GET /api/rsi/lineage.
interface LineageNodeView {
	id: string;
	parentId?: string;
	version?: number;
	createdAt: string;
	status: string;
	gatePromote: boolean;
	candidateHash?: string;
}
interface LineageTreeView {
	node: LineageNodeView;
	depth: number;
	isChampion: boolean;
	children: LineageTreeView[];
}
interface LineageView {
	nodes: LineageNodeView[];
	tree: LineageTreeView[];
	championId?: string;
	currentVersion: number;
}

function LineageRow({ node, onOpen }: { node: LineageTreeView; onOpen: (id: string) => void }) {
	const { t } = useI18n();
	return (
		<li className="settings-rsi-lineage-row" style={{ paddingLeft: `${node.depth * 16}px` }}>
			{node.depth > 0 && <span className="settings-rsi-lineage-branch">└</span>}
			<span className={`settings-rsi-lineage-version ${node.isChampion ? "settings-rsi-lineage-champion" : ""}`}>
				{node.node.version === undefined ? "—" : `v${node.node.version}`}
			</span>
			{node.isChampion && <span className="settings-rsi-lineage-champion-tag">{t("rsi.lineageChampion")}</span>}
			<code className="settings-rsi-id" title={node.node.id}>{shortHash(node.node.id)}</code>
			<span className={`settings-rsi-badge settings-rsi-badge-${node.node.status}`}>
				{t(STATUS_LABEL[node.node.status] ?? "rsi.impStatusUnknown")}
			</span>
			<ConfigButton variant="ghost" size="small" onClick={() => onOpen(node.node.id)}>
				{t("rsi.lineageViewReport")}
			</ConfigButton>
		</li>
	);
}

/** Depth-first order, so a collapsed tree still shows the newest rows first. */
function flattenLineage(tree: readonly LineageTreeView[]): LineageTreeView[] {
	const rows: LineageTreeView[] = [];
	const visit = (nodes: readonly LineageTreeView[]) => {
		for (const node of nodes) {
			rows.push(node);
			visit(node.children);
		}
	};
	visit(tree);
	return rows;
}

export function RsiImprovementsSection({ cwd }: { cwd?: string | null }) {
	const { t } = useI18n();
	const [items, setItems] = useState<ListItem[]>([]);
	const [listError, setListError] = useState("");
	const [loading, setLoading] = useState(true);
	const [openId, setOpenId] = useState<string | null>(null);
	const [detail, setDetail] = useState<ReportDetail | null>(null);
	const [detailError, setDetailError] = useState("");
	const [rollingBack, setRollingBack] = useState(false);
	const [notice, setNotice] = useState("");
	const [lineage, setLineage] = useState<LineageView | null>(null);
	const [lineageError, setLineageError] = useState("");
	const [itemsExpanded, setItemsExpanded] = useState(false);
	const [lineageExpanded, setLineageExpanded] = useState(false);

	const loadLineage = useCallback(async () => {
		try {
			const res = await fetch("/api/rsi/lineage", { cache: "no-store" });
			if (!res.ok) throw new Error(await res.json().then((b) => b.error ?? res.statusText).catch(() => res.statusText));
			setLineage((await res.json()) as LineageView);
			setLineageError("");
		} catch (error) {
			setLineageError(error instanceof Error ? error.message : String(error));
		}
	}, []);

	const loadList = useCallback(async () => {
		setLoading(true);
		setListError("");
		try {
			const res = await fetch("/api/rsi/improvements", { cache: "no-store" });
			if (!res.ok) {
				setListError(await res.json().then((b) => b.error ?? res.statusText).catch(() => res.statusText));
				return;
			}
			const body = (await res.json()) as { items: ListItem[] };
			setItems(body.items);
		} catch (error) {
			setListError(error instanceof Error ? error.message : String(error));
		} finally {
			setLoading(false);
		}
	}, []);

	const openDetail = useCallback(
		async (id: string) => {
			if (openId === id) {
				setOpenId(null);
				setDetail(null);
				return;
			}
			setOpenId(id);
			setDetail(null);
			setDetailError("");
			try {
				const res = await fetch(`/api/rsi/improvements?id=${encodeURIComponent(id)}`, { cache: "no-store" });
				if (!res.ok) {
					setDetailError(await res.json().then((b) => b.error ?? res.statusText).catch(() => res.statusText));
					return;
				}
				setDetail((await res.json()) as ReportDetail);
			} catch (error) {
				setDetailError(error instanceof Error ? error.message : String(error));
			}
		},
		[openId],
	);

	const doRollback = useCallback(
		async (id: string) => {
			if (!cwd) return;
			setRollingBack(true);
			setNotice("");
			try {
				const res = await fetch("/api/rsi", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "rollback", cwd, id }),
				});
				if (!res.ok) {
					setNotice(await res.json().then((b) => b.error ?? res.statusText).catch(() => res.statusText));
					return;
				}
				setNotice(t("rsi.impRolledBack", { id }));
				setOpenId(null);
				setDetail(null);
				await loadList();
				// R11 — a rollback moves the champion back; refresh the tree.
				void loadLineage();
			} catch (error) {
				setNotice(error instanceof Error ? error.message : String(error));
			} finally {
				setRollingBack(false);
			}
		},
		[cwd, loadList, loadLineage, t],
	);

	useEffect(() => {
		void loadList();
		void loadLineage();
	}, [loadList, loadLineage]);

	// Both lists keep the newest five rows and hide the rest until asked for.
	const lineageRows = lineage === null ? [] : flattenLineage(lineage.tree);
	const visibleLineage = lineageExpanded ? lineageRows : lineageRows.slice(0, DEFAULT_VISIBLE);
	const visibleItems = itemsExpanded ? items : items.slice(0, DEFAULT_VISIBLE);

	return (
		<section className="settings-general-section">
			<h3 className="settings-general-heading">{t("rsi.improvementsTitle")}</h3>
			<p className="settings-rsi-hint">{t("rsi.improvementsHint")}</p>
			<div className="settings-rsi-block settings-rsi-lineage">
				<h4 className="settings-rsi-subheading">{t("rsi.lineageTitle")}</h4>
				<p className="settings-rsi-muted">{t("rsi.lineageHint")}</p>
				{lineage !== null && (
					<p className="settings-rsi-muted">
						{t("rsi.lineageCurrentVersion", { version: String(lineage.currentVersion) })}
						{lineage.championId !== undefined && ` · ${t("rsi.lineageChampion")}: ${shortHash(lineage.championId)}`}
					</p>
				)}
				{lineageError !== "" && <p role="alert" className="settings-general-error">{lineageError}</p>}
				{lineage !== null && lineage.tree.length === 0 && (
					<p className="settings-rsi-muted">{t("rsi.lineageEmpty")}</p>
				)}
				{lineage !== null && lineage.tree.length > 0 && (
					<>
						<ul className="settings-rsi-lineage-tree">
							{visibleLineage.map((row) => (
								<LineageRow key={row.node.id} node={row} onOpen={(id) => void openDetail(id)} />
							))}
						</ul>
						{lineageRows.length > DEFAULT_VISIBLE && (
							<div className="settings-rsi-actions">
								<ConfigButton variant="ghost" size="small" onClick={() => setLineageExpanded((value) => !value)}>
									{lineageExpanded
										? t("rsi.showLess")
										: t("rsi.showMore", { count: String(lineageRows.length - DEFAULT_VISIBLE) })}
								</ConfigButton>
							</div>
						)}
					</>
				)}
			</div>
			<div className="settings-rsi-actions">
				<ConfigButton variant="secondary" size="small" disabled={loading} onClick={() => { void loadList(); void loadLineage(); }}>
					{t("rsi.refresh")}
				</ConfigButton>
			</div>
			{listError !== "" && <p role="status" className="settings-rsi-notice settings-rsi-error">{listError}</p>}
			{notice !== "" && <p role="status" className="settings-rsi-notice">{notice}</p>}
			{loading && items.length === 0 && <p className="settings-rsi-muted">{t("rsi.loading")}</p>}
			{!loading && items.length === 0 && listError === "" && (
				<p className="settings-rsi-muted">{t("rsi.improvementsEmpty")}</p>
			)}
			<ul className="settings-rsi-improve-list">
				{visibleItems.map((item) => {
					const expanded = openId === item.id;
					return (
						<li key={item.id} className="settings-rsi-improve-item">
							<div className="settings-rsi-improve-row">
								<span className={`settings-rsi-badge settings-rsi-badge-${item.status}`}>
									{t(STATUS_LABEL[item.status] ?? "rsi.impStatusUnknown")}
								</span>
								<span className="settings-rsi-improve-skill">{item.skill}</span>
								<span className="settings-rsi-muted">{item.id}</span>
								<span className="settings-rsi-muted">{formatDate(item.createdAt)}</span>
								<span className={`settings-rsi-gate ${item.gate.promote ? "is-pass" : "is-reject"}`}>
									{item.gate.promote ? t("rsi.impGatePass") : t("rsi.impGateReject")}: {item.gate.reason}
								</span>
								<ConfigButton
									variant="secondary"
									size="small"
									disabled={loading}
									onClick={() => void openDetail(item.id)}
								>
									{expanded ? t("rsi.impCollapse") : t("rsi.impView")}
								</ConfigButton>
							</div>
							{expanded && (
								<div className="settings-rsi-improve-detail">
									{detailError !== "" && <p className="settings-rsi-error">{detailError}</p>}
									{detail === null && detailError === "" && <p className="settings-rsi-muted">{t("rsi.loading")}</p>}
									{detail !== null && (
										<>
										{detail.summary === null ? (
											<div className="settings-rsi-block">
												<h4>{t("rsi.impNoReport")}</h4>
												<p className="settings-rsi-muted">{t("rsi.impNoReportHint")}</p>
												<div className="settings-rsi-grid">
													<span>{t("rsi.impLedgerRound")}</span>
													<span>{detail.ledger?.round ?? "—"}</span>
													<span>{t("rsi.impLedgerScore")}</span>
													<span>{detail.ledger === undefined ? "—" : detail.ledger.score.toFixed(3)}</span>
													<span>{t("rsi.impLedgerDelta")}</span>
													<span>
														{detail.ledger === undefined
															? "—"
															: `${detail.ledger.deltaS.toFixed(3)} / ${detail.ledger.deltaC}`}
													</span>
													<span>{t("rsi.impReason")}</span>
													<span>{detail.gate.reason}</span>
													{detail.ledger?.contrast !== undefined && (
														<>
															<span>{t("rsi.impLedgerContrast")}</span>
															<span>{detail.ledger.contrast}</span>
														</>
													)}
												</div>
											</div>
										) : (
										<div className="settings-rsi-grid">
											<span>{t("rsi.impBaselineRate")}</span>
											<span>{pct(detail.summary.baselinePassRate)}</span>
											<span>{t("rsi.impCandidateRate")}</span>
											<span>{pct(detail.summary.candidatePassRate)}</span>
											<span>{t("rsi.impWins")}</span>
											<span>{detail.summary.wins}</span>
											<span>{t("rsi.impRegressions")}</span>
											<span>{detail.summary.regressions}</span>
											{(detail.partialCases ?? 0) > 0 && (
												<>
													<span>{t("rsi.impPartialCases")}</span>
													<span>{detail.partialCases}</span>
												</>
											)}
											<span>{t("rsi.impRuns")}</span>
											<span>{detail.runs}</span>
											<span>{t("rsi.impTasks")}</span>
											<span>{detail.tasks}</span>
											<span>{t("rsi.impCalls")}</span>
											<span>
												{detail.actualCalls} / {detail.estimatedCalls}
											</span>
											<span>{t("rsi.impDuration")}</span>
											<span>{(detail.durationMs / 1000).toFixed(1)}s</span>
											<span>{t("rsi.impForced")}</span>
											<span>{detail.forced ? t("rsi.yes") : t("rsi.no")}</span>
											<span>{t("rsi.impComplete")}</span>
											<span>{detail.summary.complete ? t("rsi.yes") : t("rsi.no")}</span>
										</div>
										)}

											{detail.sealedSummary !== undefined && (
												<div className="settings-rsi-block">
													<h4>{t("rsi.impSealedSummary")}</h4>
													<p className="settings-rsi-muted">{t("rsi.impSealedHint")}</p>
													<div className="settings-rsi-grid">
														<span>{t("rsi.impBaselineRate")}</span>
														<span>{pct(detail.sealedSummary.baselinePassRate)}</span>
														<span>{t("rsi.impCandidateRate")}</span>
														<span>{pct(detail.sealedSummary.candidatePassRate)}</span>
														<span>{t("rsi.impWins")}</span>
														<span>{detail.sealedSummary.wins}</span>
														<span>{t("rsi.impRegressions")}</span>
														<span>{detail.sealedSummary.regressions}</span>
														<span>{t("rsi.impTasks")}</span>
														<span>{detail.sealedSummary.tasks}</span>
													</div>
												</div>
											)}

											{detail.control !== undefined && detail.control.runs > 0 && (
												<div className="settings-rsi-block">
													<h4>{t("rsi.impControl")}</h4>
													<p className="settings-rsi-muted">{t("rsi.impControlHint")}</p>
													<div className="settings-rsi-grid">
														<span>{t("rsi.impControlRuns")}</span>
														<span>{detail.control.runs}</span>
														<span>{t("rsi.impControlMean")}</span>
														<span>{pct(detail.control.mean)}</span>
														<span>{t("rsi.impControlStddev")}</span>
														<span>{pct(detail.control.stddev)}</span>
														<span>{t("rsi.impControlThreshold")}</span>
														<span>{pct(2 * detail.control.stddev)}</span>
													</div>
												</div>
											)}

											{detail.identity !== undefined && (
												<div className="settings-rsi-block">
													<h4>{t("rsi.impIdentity")}</h4>
													<p className="settings-rsi-muted">{t("rsi.impIdentityHint")}</p>
													<div className="settings-rsi-grid">
														<span>{t("rsi.impIdentityEvalSet")}</span>
														<span title={detail.identity.evalSetHash}>{shortHash(detail.identity.evalSetHash)}</span>
														<span>{t("rsi.impIdentityGate")}</span>
														<span title={detail.identity.gateConfigHash}>{shortHash(detail.identity.gateConfigHash)}</span>
														<span>{t("rsi.impIdentityRuntime")}</span>
														<span>{detail.identity.runtime}</span>
														<span>{t("rsi.impIdentityJudge")}</span>
														<span>{detail.identity.judgeModel ?? t("rsi.impIdentityJudgeDefault")}</span>
													</div>
												</div>
											)}

											{detail.guardrail !== undefined && (
												<div className="settings-rsi-block">
													<h4>
														{t("rsi.guardrailTitle")}
														<span className={`settings-rsi-guardrail-badge ${detail.guardrail.ok ? "settings-rsi-guardrail-pass" : "settings-rsi-guardrail-block"}`}>
															{t(detail.guardrail.ok ? "rsi.guardrailPassed" : "rsi.guardrailBlocked")}
														</span>
													</h4>
													<div className="settings-rsi-grid">
														<span>{t("rsi.guardrailSurface")}</span>
														<span>
															{detail.guardrail.surface === undefined
																? "—"
																: detail.guardrail.surface.declared === "unrestricted"
																	? t("rsi.guardrailSurfaceUnrestricted")
																	: t(detail.guardrail.surface.ok ? "rsi.guardrailSurfaceOk" : "rsi.guardrailSurfaceViolation", { n: String(detail.guardrail.surface.outsideChanges) })}
														</span>
														<span>{t("rsi.guardrailNovelty")}</span>
														<span>
															{detail.guardrail.novelty === undefined
																? "—"
																: detail.guardrail.novelty.skipped
																	? t("rsi.guardrailNoveltyDuplicate", {
																			id: detail.guardrail.novelty.similarTo ?? "?",
																			score: detail.guardrail.novelty.score.toFixed(2),
																			threshold: String(detail.guardrail.novelty.threshold),
																		})
																	: t("rsi.guardrailNoveltyClear", {
																			n: String(detail.guardrail.novelty.compared),
																			score: detail.guardrail.novelty.score.toFixed(2),
																		})}
														</span>
													</div>
													{detail.guardrail.reason !== undefined && (
														<p className="settings-rsi-muted">{t("rsi.guardrailReason")}: {detail.guardrail.reason}</p>
													)}
												</div>
											)}

											{detail.parentId !== undefined && (
												<div className="settings-rsi-block">
													<h4>{t("rsi.lineageParent")}</h4>
													<div className="settings-rsi-grid">
														<span>{t("rsi.impParentId")}</span>
														<span title={detail.parentId}>{shortHash(detail.parentId)}</span>
														{detail.baselineHash !== undefined && (
															<>
																<span>{t("rsi.impBaselineHash")}</span>
																<span title={detail.baselineHash}>{shortHash(detail.baselineHash)}</span>
															</>
														)}
													</div>
												</div>
											)}

											{detail.errors.length > 0 && (
												<div className="settings-rsi-block">
													<h4>{t("rsi.impErrors")}</h4>
													<ul className="settings-rsi-error-list">
														{detail.errors.map((error, index) => (
															<li key={index}>{error}</li>
														))}
													</ul>
												</div>
											)}

											<div className="settings-rsi-block">
												<h4>{t("rsi.impTasksDetail")}</h4>
												<table className="settings-rsi-table">
													<thead>
														<tr>
															<th>{t("rsi.impTaskId")}</th>
															<th>{t("rsi.impCheck")}</th>
															<th>{t("rsi.impBaseline")}</th>
															<th>{t("rsi.impCandidate")}</th>
															<th>{t("rsi.impWin")}</th>
															<th>{t("rsi.impRegression")}</th>
														</tr>
													</thead>
													<tbody>
														{detail.tasksDetail.map((task) => (
															<tr key={task.id}>
																<td title={task.failureReasons.join("\n")}>{task.id}</td>
																<td>{task.check}</td>
																<td>{task.baselinePasses}</td>
																<td>{task.candidatePasses}</td>
																<td className={task.win ? "is-pass" : ""}>{task.win ? t("rsi.yes") : t("rsi.no")}</td>
																<td className={task.regression ? "is-reject" : ""}>
																	{task.regression ? t("rsi.yes") : t("rsi.no")}
																</td>
															</tr>
														))}
													</tbody>
												</table>
											</div>

											<div className="settings-rsi-block">
												<h4>{t("rsi.impDiff")}</h4>
												{detail.diff.length === 0 ? (
													<p className="settings-rsi-muted">{t("rsi.impDiffTooLarge")}</p>
												) : (
													<pre className="settings-rsi-diff">
														{detail.diff.map((line, index) => (
															<span key={index} className={`settings-rsi-diff-${line.op === "+" ? "add" : line.op === "-" ? "del" : "ctx"}`}>
																{`${line.op} ${line.text}`}
															</span>
														))}
													</pre>
												)}
											</div>

											<div className="settings-rsi-block">
												<h4>{t("rsi.impApplyInfo")}</h4>
												{detail.applied === null ? (
													<p className="settings-rsi-muted">{t("rsi.impNotApplied")}</p>
												) : (
													<div className="settings-rsi-apply-info">
														<span>{t("rsi.impAppliedAt")}: {formatDate(detail.applied.appliedAt)}</span>
														<span className="settings-rsi-muted">{detail.applied.skillPath}</span>
														{detail.applied.rolledBackAt === undefined ? (
															<ConfigButton
																variant="danger"
																size="small"
																disabled={rollingBack || !cwd}
																title={cwd ? undefined : t("rsi.requiresProject")}
																onClick={() => void doRollback(detail.id)}
															>
																{rollingBack ? t("rsi.impRollingBack") : t("rsi.impRollback")}
															</ConfigButton>
														) : (
															<span className="settings-rsi-muted">
																{t("rsi.impRolledBackAt")}: {formatDate(detail.applied.rolledBackAt)}
															</span>
														)}
													</div>
												)}
											</div>
										</>
									)}
								</div>
							)}
						</li>
					);
				})}
			</ul>
			{items.length > DEFAULT_VISIBLE && (
				<div className="settings-rsi-actions">
					<ConfigButton variant="ghost" size="small" onClick={() => setItemsExpanded((value) => !value)}>
						{itemsExpanded ? t("rsi.showLess") : t("rsi.showMore", { count: String(items.length - DEFAULT_VISIBLE) })}
					</ConfigButton>
				</div>
			)}
		</section>
	);
}
