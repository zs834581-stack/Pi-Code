"use client";

import { useCallback, useEffect, useState } from "react";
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

interface ReportDetail {
	id: string;
	createdAt: string;
	status: string;
	skill: string;
	skillPath: string;
	runs: number;
	tasks: number;
	estimatedCalls: number;
	actualCalls: number;
	durationMs: number;
	forced: boolean;
	summary: SummaryLite;
	tasksDetail: TaskRow[];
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
	"dry-run": "rsi.impStatusDryRun",
	"proposal-only": "rsi.impStatusProposalOnly",
};

function formatDate(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	return d.toLocaleString();
}

function pct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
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
			} catch (error) {
				setNotice(error instanceof Error ? error.message : String(error));
			} finally {
				setRollingBack(false);
			}
		},
		[cwd, loadList, t],
	);

	useEffect(() => {
		void loadList();
	}, [loadList]);

	return (
		<section className="settings-general-section">
			<h3 className="settings-general-heading">{t("rsi.improvementsTitle")}</h3>
			<p className="settings-rsi-hint">{t("rsi.improvementsHint")}</p>
			<div className="settings-rsi-actions">
				<ConfigButton variant="secondary" size="small" disabled={loading} onClick={() => void loadList()}>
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
				{items.map((item) => {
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
											<div className="settings-rsi-grid">
												<span>{t("rsi.impBaselineRate")}</span>
												<span>{pct(detail.summary.baselinePassRate)}</span>
												<span>{t("rsi.impCandidateRate")}</span>
												<span>{pct(detail.summary.candidatePassRate)}</span>
												<span>{t("rsi.impWins")}</span>
												<span>{detail.summary.wins}</span>
												<span>{t("rsi.impRegressions")}</span>
												<span>{detail.summary.regressions}</span>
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
		</section>
	);
}
