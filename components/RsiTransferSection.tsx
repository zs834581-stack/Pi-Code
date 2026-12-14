"use client";

import { useCallback, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { downloadUrlAsFile } from "@/lib/desktop-native";
import { exportFileName } from "@/lib/rsi-transfer-name";
import { ConfigButton } from "./SettingsUi";

interface TransferSummary {
	added: number;
	duplicate: number;
	skippedInvalid: number;
	renamed: Array<{ from: string; to: string }>;
}

interface TransferPreview extends TransferSummary {
	fileName: string;
	text: string;
	before: number;
}

async function readError(response: Response): Promise<string> {
	try {
		const body = (await response.json()) as { error?: unknown };
		if (typeof body.error === "string" && body.error.length > 0) return body.error;
	} catch {
		// fall through to the status line
	}
	return `HTTP ${response.status}`;
}

/**
 * Carry the experience store to another machine and back.
 *
 * Export downloads JSONL (one object per line, so two files diff cleanly). Import
 * always previews first: the counts come from the same dry run the API performs, so
 * what the panel promises is what the confirm actually writes. Merging is the
 * default because it cannot lose a local lesson; replacing snapshots the store to
 * `archive/` first.
 */
export function RsiTransferSection({ onImported }: { onImported?: () => void }) {
	const { t } = useI18n();
	const fileRef = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState<"" | "export" | "preview" | "apply">("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [preview, setPreview] = useState<TransferPreview | null>(null);

	const exportStore = useCallback(async () => {
		setBusy("export");
		setError("");
		setNotice("");
		try {
			const response = await fetch("/api/rsi/export", { cache: "no-store" });
			if (!response.ok) throw new Error(await readError(response));
			const bundle = (await response.json()) as { experiences: unknown[] };
			// Cancelling the save dialog is not an error and must not claim a write.
			const saved = await downloadUrlAsFile("/api/rsi/export?format=jsonl", exportFileName());
			if (!saved) return;
			setNotice(t("rsi.transferExported", { count: bundle.experiences.length }));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy("");
		}
	}, [t]);

	const previewFile = useCallback(
		async (file: File | undefined) => {
			if (file === undefined) return;
			setBusy("preview");
			setError("");
			setNotice("");
			setPreview(null);
			try {
				const text = await file.text();
				const response = await fetch("/api/rsi/import", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text, mode: "merge", dryRun: true }),
				});
				if (!response.ok) throw new Error(await readError(response));
				const body = (await response.json()) as TransferSummary & { before: number };
				setPreview({
					added: body.added,
					duplicate: body.duplicate,
					skippedInvalid: body.skippedInvalid,
					renamed: body.renamed,
					before: body.before,
					fileName: file.name,
					text,
				});
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setBusy("");
			}
		},
		[],
	);

	const apply = useCallback(
		async (mode: "merge" | "replace") => {
			if (preview === null) return;
			setBusy("apply");
			setError("");
			setNotice("");
			try {
				const response = await fetch("/api/rsi/import", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text: preview.text, mode, dryRun: false }),
				});
				if (!response.ok) throw new Error(await readError(response));
				const body = (await response.json()) as TransferSummary & { after: number };
				setNotice(
					t("rsi.transferImported", {
						added: body.added,
						duplicate: body.duplicate,
						skippedInvalid: body.skippedInvalid,
						total: body.after,
					}),
				);
				setPreview(null);
				onImported?.();
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setBusy("");
			}
		},
		[onImported, preview, t],
	);

	return (
		<div className="settings-rsi-transfer">
			<div className="settings-rsi-actions">
				<ConfigButton variant="secondary" size="small" disabled={busy !== ""} onClick={() => void exportStore()}>
					{busy === "export" ? t("rsi.transferExporting") : t("rsi.transferExport")}
				</ConfigButton>
				<ConfigButton variant="secondary" size="small" disabled={busy !== ""} onClick={() => fileRef.current?.click()}>
					{busy === "preview" ? t("rsi.transferReading") : t("rsi.transferImport")}
				</ConfigButton>
				<input
					ref={fileRef}
					type="file"
					hidden
					accept=".jsonl,.json,application/json,application/x-ndjson"
					onChange={(event) => {
						const file = event.target.files?.[0];
						// Reset first so picking the same file twice still fires a change event.
						event.target.value = "";
						void previewFile(file);
					}}
				/>
			</div>
			<p className="settings-rsi-hint">{t("rsi.transferHint")}</p>

			{error !== "" && <p role="alert" className="settings-general-error">{error}</p>}
			{notice !== "" && <p role="status" className="settings-rsi-notice">{notice}</p>}

			{preview !== null && (
				<div className="settings-rsi-block">
					<h4>{t("rsi.transferPreviewTitle", { file: preview.fileName })}</h4>
					<p className="settings-rsi-hint">
						{t("rsi.transferPreview", {
							added: preview.added,
							duplicate: preview.duplicate,
							skippedInvalid: preview.skippedInvalid,
							renamed: preview.renamed.length,
							before: preview.before,
						})}
					</p>
					{preview.renamed.length > 0 && (
						<ul className="settings-rsi-list">
							{preview.renamed.map((entry) => (
								<li key={entry.from + entry.to} className="settings-rsi-muted">
									<code className="settings-rsi-id">{entry.from}</code> → <code className="settings-rsi-id">{entry.to}</code>
								</li>
							))}
						</ul>
					)}
					<div className="settings-rsi-actions">
						<ConfigButton
							variant="primary"
							size="small"
							disabled={busy !== "" || preview.added === 0}
							onClick={() => void apply("merge")}
						>
							{busy === "apply" ? t("rsi.transferImporting") : t("rsi.transferMerge")}
						</ConfigButton>
						<ConfigButton
							variant="secondary"
							size="small"
							disabled={busy !== ""}
							onClick={() => void apply("replace")}
						>
							{t("rsi.transferReplace")}
						</ConfigButton>
						<ConfigButton variant="ghost" size="small" disabled={busy !== ""} onClick={() => setPreview(null)}>
							{t("i18n.cancel")}
						</ConfigButton>
					</div>
					<p className="settings-rsi-muted">{t("rsi.transferReplaceHint", { count: preview.before })}</p>
				</div>
			)}
		</div>
	);
}
