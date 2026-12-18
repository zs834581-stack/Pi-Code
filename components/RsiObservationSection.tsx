"use client";

import { useCallback, useEffect, useState } from "react";
import { rsiFetch as fetch } from "@/lib/rsi-client-data";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "./SettingsUi";

interface ObservedRow {
	id: string;
	kind: string;
	trigger: string;
	weight: number;
	injected: number;
	adopted: number;
	succeeded: number;
	failed: number;
	conversion: number;
	successRate: number | null;
	ageDays: number | null;
}

interface DecayBucket {
	bucket: "week" | "month" | "older";
	count: number;
	avgWeight: number;
}

interface ObservationReport {
	totals: {
		active: number;
		injected: number;
		adopted: number;
		succeeded: number;
		failed: number;
		conversion: number;
		successRate: number | null;
	};
	rows: ObservedRow[];
	decay: DecayBucket[];
	zombies: ObservedRow[];
	best: ObservedRow[];
	worst: ObservedRow[];
	thresholds: { minInjected: number; zombieAfter: number };
}

const DECAY_LABEL: Record<DecayBucket["bucket"], string> = {
	week: "rsi.observeDecayWeek",
	month: "rsi.observeDecayMonth",
	older: "rsi.observeDecayOlder",
};

/** Long observation tables show three rows until the reader asks for more. */
const DEFAULT_VISIBLE = 3;

function pct(value: number | null): string {
	if (value === null) return "—";
	return `${(value * 100).toFixed(0)}%`;
}

/**
 * Read-only perception of the experience store: is injection converting, which
 * memories are decaying, and which ones were recalled but never used. The
 * numbers come from `GET /api/rsi/observe`, which wraps the same pure function
 * the unit tests exercise.
 */
export function RsiObservationSection() {
	const { t } = useI18n();
	const [report, setReport] = useState<ObservationReport | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [archiving, setArchiving] = useState<string | null>(null);
	const [zombiesExpanded, setZombiesExpanded] = useState(false);
	const [bestExpanded, setBestExpanded] = useState(false);
	const [worstExpanded, setWorstExpanded] = useState(false);

	const load = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const res = await fetch("/api/rsi/observe", { cache: "no-store" });
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				setError(body.error ?? res.statusText);
				return;
			}
			setReport((await res.json()) as ObservationReport);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const archive = useCallback(
		async (id: string) => {
			setArchiving(id);
			setNotice("");
			setError("");
			try {
				const res = await fetch("/api/rsi", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "archive", id }),
				});
				if (!res.ok) {
					const body = (await res.json().catch(() => ({}))) as { error?: string };
					setError(body.error ?? res.statusText);
					return;
				}
				setNotice(t("rsi.observeArchived", { id: id.slice(0, 8) }));
				await load();
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setArchiving(null);
			}
		},
		[load, t],
	);

	const totals = report?.totals;
	const maxDecay = report?.decay.reduce((max, bucket) => Math.max(max, bucket.count), 0) ?? 0;
	const zombies = report?.zombies ?? [];
	const best = report?.best ?? [];
	const worst = report?.worst ?? [];
	const visibleZombies = zombiesExpanded ? zombies : zombies.slice(0, DEFAULT_VISIBLE);
	const visibleBest = bestExpanded ? best : best.slice(0, DEFAULT_VISIBLE);
	const visibleWorst = worstExpanded ? worst : worst.slice(0, DEFAULT_VISIBLE);

	return (
		<section className="settings-general-section">
			<h3 className="settings-general-heading">{t("rsi.observeTitle")}</h3>
			<p className="settings-rsi-hint">{t("rsi.observeHint")}</p>
			<div className="settings-rsi-actions">
				<ConfigButton variant="secondary" size="small" disabled={loading} onClick={() => void load()}>
					{t("rsi.refresh")}
				</ConfigButton>
			</div>
			{error !== "" && <p role="status" className="settings-rsi-notice settings-rsi-error">{error}</p>}
			{notice !== "" && <p role="status" className="settings-rsi-notice">{notice}</p>}
			{loading && report === null && <p className="settings-rsi-muted">{t("rsi.loading")}</p>}

			{report !== null && totals !== undefined && (
				<>
					<div className="settings-rsi-stats">
						<div className="settings-rsi-stat">
							<span className="settings-rsi-stat-value">{totals.active}</span>
							<span className="settings-rsi-stat-label">{t("rsi.observeActive")}</span>
						</div>
						<div className="settings-rsi-stat">
							<span className="settings-rsi-stat-value">{pct(totals.conversion)}</span>
							<span className="settings-rsi-stat-label">
								{t("rsi.observeConversion")} · {totals.adopted}/{totals.injected}
							</span>
						</div>
						<div className="settings-rsi-stat">
							<span className="settings-rsi-stat-value">{pct(totals.successRate)}</span>
							<span className="settings-rsi-stat-label">
								{t("rsi.observeSuccess")} · {totals.succeeded}/{totals.succeeded + totals.failed}
							</span>
						</div>
						<div className={`settings-rsi-stat${report.zombies.length > 0 ? " is-warn" : ""}`}>
							<span className="settings-rsi-stat-value">{report.zombies.length}</span>
							<span className="settings-rsi-stat-label">{t("rsi.observeZombies")}</span>
						</div>
					</div>

					{totals.active === 0 && <p className="settings-rsi-muted">{t("rsi.observeEmpty")}</p>}

					{report.decay.length > 0 && (
						<div className="settings-rsi-block">
							<h4>{t("rsi.observeDecayTitle")}</h4>
							<ul className="settings-rsi-decay">
								{report.decay.map((bucket) => (
									<li key={bucket.bucket}>
										<span className="settings-rsi-decay-label">{t(DECAY_LABEL[bucket.bucket])}</span>
										<span className="settings-rsi-bar" aria-hidden="true">
											<span
												className="settings-rsi-bar-fill"
												style={{ width: `${maxDecay === 0 ? 0 : Math.round((bucket.count / maxDecay) * 100)}%` }}
											/>
										</span>
										<span className="settings-rsi-muted">
											{bucket.count} · {t("rsi.observeAvgWeight", { weight: bucket.avgWeight.toFixed(2) })}
										</span>
									</li>
								))}
							</ul>
						</div>
					)}

					{report.zombies.length > 0 && (
						<div className="settings-rsi-block">
							<h4>{t("rsi.observeZombieTitle")}</h4>
							<p className="settings-rsi-hint">{t("rsi.observeZombieHint")}</p>
							<ul className="settings-rsi-improve-list">
								{visibleZombies.map((row) => (
									<li key={row.id} className="settings-rsi-improve-item">
										<div className="settings-rsi-improve-row">
											<span className="settings-rsi-badge">{row.kind}</span>
											<span className="settings-rsi-improve-skill" title={row.trigger}>
												{row.trigger}
											</span>
											<span className="settings-rsi-muted">
												{t("rsi.observeInjected", { count: row.injected })}
											</span>
											<span className="settings-rsi-muted">
												{row.ageDays === null ? "—" : t("rsi.observeAge", { days: row.ageDays })}
											</span>
											<ConfigButton
												variant="secondary"
												size="small"
												disabled={archiving !== null}
												onClick={() => void archive(row.id)}
											>
												{archiving === row.id ? t("rsi.observeArchiving") : t("rsi.observeArchive")}
											</ConfigButton>
										</div>
									</li>
								))}
							</ul>
							{zombies.length > DEFAULT_VISIBLE && (
								<ConfigButton
									variant="ghost"
									size="small"
									onClick={() => setZombiesExpanded((value) => !value)}
								>
									{zombiesExpanded
										? t("rsi.showLess")
										: t("rsi.showMore", { count: String(zombies.length - DEFAULT_VISIBLE) })}
								</ConfigButton>
							)}
						</div>
					)}

					{report.best.length > 0 && (
						<div className="settings-rsi-block">
							<h4>{t("rsi.observeBestTitle")}</h4>
							<table className="settings-rsi-table settings-rsi-table-metrics">
								<thead>
									<tr>
										<th>{t("rsi.observeColExperience")}</th>
										<th>{t("rsi.observeColInjected")}</th>
										<th>{t("rsi.observeColConversion")}</th>
										<th>{t("rsi.observeColSuccess")}</th>
										<th>{t("rsi.observeColWeight")}</th>
									</tr>
								</thead>
								<tbody>
									{visibleBest.map((row) => (
										<tr key={row.id}>
											<td title={row.trigger}>{row.trigger}</td>
											<td>{row.injected}</td>
											<td>{pct(row.conversion)}</td>
											<td>{pct(row.successRate)}</td>
											<td>{row.weight.toFixed(2)}</td>
										</tr>
									))}
								</tbody>
							</table>
							{best.length > DEFAULT_VISIBLE && (
								<ConfigButton
									variant="ghost"
									size="small"
									onClick={() => setBestExpanded((value) => !value)}
								>
									{bestExpanded
										? t("rsi.showLess")
										: t("rsi.showMore", { count: String(best.length - DEFAULT_VISIBLE) })}
								</ConfigButton>
							)}
						</div>
					)}

					{report.worst.length > 0 && report.worst[0].conversion < 1 && (
						<div className="settings-rsi-block">
							<h4>{t("rsi.observeWorstTitle")}</h4>
							<table className="settings-rsi-table settings-rsi-table-metrics">
								<thead>
									<tr>
										<th>{t("rsi.observeColExperience")}</th>
										<th>{t("rsi.observeColInjected")}</th>
										<th>{t("rsi.observeColConversion")}</th>
										<th>{t("rsi.observeColSuccess")}</th>
										<th>{t("rsi.observeColWeight")}</th>
									</tr>
								</thead>
								<tbody>
									{visibleWorst.map((row) => (
										<tr key={row.id}>
											<td title={row.trigger}>{row.trigger}</td>
											<td>{row.injected}</td>
											<td>{pct(row.conversion)}</td>
											<td>{pct(row.successRate)}</td>
											<td>{row.weight.toFixed(2)}</td>
										</tr>
									))}
								</tbody>
							</table>
							{worst.length > DEFAULT_VISIBLE && (
								<ConfigButton
									variant="ghost"
									size="small"
									onClick={() => setWorstExpanded((value) => !value)}
								>
									{worstExpanded
										? t("rsi.showLess")
										: t("rsi.showMore", { count: String(worst.length - DEFAULT_VISIBLE) })}
								</ConfigButton>
							)}
						</div>
					)}
				</>
			)}
		</section>
	);
}
