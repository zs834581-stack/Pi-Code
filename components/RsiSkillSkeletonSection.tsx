"use client";

import { useCallback, useEffect, useState } from "react";
import { rsiFetch as fetch } from "@/lib/rsi-client-data";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "./AppSelect";
import { ConfigButton, ConfigField, ConfigSwitch } from "./SettingsUi";

interface SkillSummary {
	name: string;
	path: string;
	description: string;
	hasBlock: boolean;
}

interface PreviewResult {
	name: string;
	path: string;
	description: string;
	content: string;
	created: boolean;
	experiences: { id: string; kind: string; trigger: string; tags: string[] }[];
}

const KIND_OPTIONS = [
	{ value: "", label: "rsi.skillFilterAll" },
	{ value: "procedure", label: "procedure" },
	{ value: "failure", label: "failure" },
	{ value: "fact", label: "fact" },
];

async function readError(response: Response): Promise<string> {
	try {
		const body = (await response.json()) as { error?: unknown };
		if (typeof body.error === "string" && body.error.length > 0) return body.error;
	} catch {
		// fall through
	}
	return `HTTP ${response.status}`;
}

/**
 * A3: experience → skill. Renders a `SKILL.md` skeleton whose managed block
 * holds the distilled experiences, so the improve pipeline has a target to
 * edit and a human keeps the surrounding prose.
 */
export function RsiSkillSkeletonSection({ cwd }: { cwd?: string | null }) {
	const { t } = useI18n();
	const [skills, setSkills] = useState<SkillSummary[]>([]);
	const [skillsError, setSkillsError] = useState("");
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [tag, setTag] = useState("");
	const [kind, setKind] = useState("");
	const [limit, setLimit] = useState("20");
	const [overwrite, setOverwrite] = useState(false);
	const [preview, setPreview] = useState<PreviewResult | null>(null);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState<"" | "preview" | "generate" | "list">("");
	const [configFile, setConfigFile] = useState<Record<string, unknown> | null>(null);
	const [skillCwd, setSkillCwd] = useState("");
	const [globalScope, setGlobalScope] = useState(false);
	// The folder actually in use. Separate from the input so typing does not
	// refetch the skill list on every keystroke; only load/save update it.
	const [activeCwd, setActiveCwd] = useState(cwd ?? "");
	const [cwdBusy, setCwdBusy] = useState(false);

	// The skill folder is persisted in rsi-config.json so it survives switching
	// the active session/project. Empty means "use the current project".
	useEffect(() => {
		void (async () => {
			try {
				const res = await fetch("/api/rsi/config", { cache: "no-store" });
				if (!res.ok) return;
				const body = (await res.json()) as { file?: Record<string, unknown> };
				setConfigFile(body.file ?? {});
				const saved = body.file?.skillCwd;
				if (typeof saved === "string") {
					setSkillCwd(saved);
					if (saved.trim().length > 0) setActiveCwd(saved.trim());
				}
				setGlobalScope(body.file?.skillScope === "global");
			} catch {
				// A config read failure just leaves the field at its default.
			}
		})();
	}, []);

	const effectiveCwd = activeCwd;

	const loadSkills = useCallback(async (override?: string) => {
		const target = override ?? effectiveCwd;
		if (!target) {
			setSkills([]);
			return;
		}
		setBusy("list");
		setSkillsError("");
		try {
			const res = await fetch(`/api/rsi/skill?cwd=${encodeURIComponent(target)}`, { cache: "no-store" });
			if (!res.ok) {
				setSkillsError(await readError(res));
				return;
			}
			const body = (await res.json()) as { skills: SkillSummary[] };
			setSkills(body.skills);
		} catch (err) {
			setSkillsError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy("");
		}
	}, [effectiveCwd]);

	useEffect(() => {
		void loadSkills();
	}, [loadSkills]);

	const saveSkillCwd = useCallback(async () => {
		if (configFile === null) return;
		setCwdBusy(true);
		setError("");
		setNotice("");
		try {
			const res = await fetch("/api/rsi/config", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...configFile,
					skillCwd: skillCwd.trim() || undefined,
					skillScope: globalScope ? "global" : "project",
				}),
			});
			if (!res.ok) {
				setError(await readError(res));
				return;
			}
			const body = (await res.json()) as { file?: Record<string, unknown> };
			const nextCwd = skillCwd.trim() || cwd || "";
			setConfigFile(body.file ?? configFile);
			setActiveCwd(nextCwd);
			setNotice(t("rsi.skillCwdSaved"));
			await loadSkills(nextCwd);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setCwdBusy(false);
		}
	}, [configFile, cwd, globalScope, loadSkills, skillCwd, t]);

	const submit = useCallback(
		async (previewOnly: boolean) => {
			if (!effectiveCwd) return;
			setBusy(previewOnly ? "preview" : "generate");
			setNotice("");
			setError("");
			try {
				const res = await fetch("/api/rsi/skill", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						cwd: effectiveCwd,
						name,
						description,
						tag,
						kind,
						limit: Number.parseInt(limit, 10) || undefined,
						overwrite,
						preview: previewOnly,
					}),
				});
				if (!res.ok) {
					const message = await readError(res);
					setError(res.status === 409 ? t("rsi.skillExists") : t("rsi.skillGenError", { error: message }));
					return;
				}
				const result = (await res.json()) as PreviewResult;
				setPreview(result);
				if (!previewOnly) {
					setNotice(t("rsi.skillGenerated", { path: result.path }));
					await loadSkills();
				}
			} catch (err) {
				setError(t("rsi.skillGenError", { error: err instanceof Error ? err.message : String(err) }));
			} finally {
				setBusy("");
			}
		},
		[effectiveCwd, description, kind, limit, loadSkills, name, overwrite, t, tag],
	);

	const disabled = !effectiveCwd || name.trim().length === 0 || busy !== "";

	return (
		<section className="settings-general-section">
			<h3 className="settings-general-heading">{t("rsi.skillTitle")}</h3>
			<p className="settings-rsi-hint">{t("rsi.skillDescription")}</p>

			<div className="settings-rsi-form">
				<ConfigField label={t("rsi.skillName")}>
					<input
						className="settings-rsi-input"
						value={name}
						placeholder="my-skill"
						onChange={(event) => setName(event.target.value)}
					/>
				</ConfigField>
				<ConfigField label={t("rsi.skillSummary")}>
					<input
						className="settings-rsi-input"
						value={description}
						onChange={(event) => setDescription(event.target.value)}
					/>
				</ConfigField>
				<ConfigField label={t("rsi.skillTag")}>
					<input
						className="settings-rsi-input"
						value={tag}
						onChange={(event) => setTag(event.target.value)}
					/>
				</ConfigField>
				<ConfigField label={t("rsi.skillKind")}>
					<AppSelect
						aria-label={t("rsi.skillKind")}
						value={kind}
						onValueChange={setKind}
						options={KIND_OPTIONS.map((option) => ({ value: option.value, label: t(option.label) }))}
					/>
				</ConfigField>
				<ConfigField label={t("rsi.skillLimit")}>
					<input
						className="settings-rsi-input"
						inputMode="numeric"
						value={limit}
						onChange={(event) => setLimit(event.target.value)}
					/>
				</ConfigField>
			</div>

			<div className="settings-rsi-inline-switch">
				<span className="settings-rsi-switch">
					<ConfigSwitch checked={globalScope} onChange={setGlobalScope} label={t("rsi.skillScopeGlobal")} />
					<span className="settings-rsi-switch-label">{t("rsi.skillScopeGlobal")}</span>
				</span>
			</div>
			<p className="settings-rsi-muted">{t("rsi.skillScopeHint")}</p>
			<div className="settings-rsi-form">
				<ConfigField label={t("rsi.skillCwdLabel")}>
					<input
						className="settings-rsi-input"
						value={skillCwd}
						disabled={globalScope}
						placeholder={t("rsi.skillCwdPlaceholder")}
						onChange={(event) => setSkillCwd(event.target.value)}
					/>
				</ConfigField>
			</div>
			<div className="settings-rsi-actions">
				<ConfigButton
					variant="secondary"
					size="small"
					disabled={cwdBusy || configFile === null}
					onClick={() => void saveSkillCwd()}
				>
					{cwdBusy ? t("rsi.skillGenerating") : t("rsi.skillCwdSave")}
				</ConfigButton>
			</div>
			<p className="settings-rsi-muted">{t("rsi.skillNameHint")}</p>
			<p className="settings-rsi-muted">{t("rsi.skillCwdHint")}</p>

			<div className="settings-rsi-inline-switch">
				<span className="settings-rsi-switch">
					<ConfigSwitch checked={overwrite} onChange={setOverwrite} label={t("rsi.skillOverwrite")} />
					<span className="settings-rsi-switch-label">{t("rsi.skillOverwrite")}</span>
				</span>
			</div>

			<div className="settings-rsi-actions">
				<ConfigButton
					variant="secondary"
					size="small"
					disabled={disabled}
					onClick={() => void submit(true)}
				>
					{busy === "preview" ? t("rsi.skillGenerating") : t("rsi.skillPreview")}
				</ConfigButton>
				<ConfigButton variant="primary" size="small" disabled={disabled} onClick={() => void submit(false)}>
					{busy === "generate" ? t("rsi.skillGenerating") : t("rsi.skillGenerate")}
				</ConfigButton>
			</div>

			{!effectiveCwd && <p className="settings-rsi-muted">{t("rsi.requiresProject")}</p>}
			{error !== "" && (
				<p role="status" className="settings-rsi-notice settings-rsi-error">
					{error}
				</p>
			)}
			{notice !== "" && (
				<p role="status" className="settings-rsi-notice">
					{notice}
				</p>
			)}

			{preview !== null && (
				<div className="settings-rsi-preview">
					<div className="settings-rsi-improve-row">
						<code className="settings-rsi-id">{preview.name}</code>
						<span className="settings-rsi-muted">{preview.path}</span>
						<span className="settings-rsi-eval-type">{preview.experiences.length}</span>
					</div>
					<pre className="settings-rsi-code">{preview.content}</pre>
				</div>
			)}

			<h4 className="settings-general-heading">{t("rsi.skillListTitle")}</h4>
			{skillsError !== "" && (
				<p role="status" className="settings-rsi-notice settings-rsi-error">
					{skillsError}
				</p>
			)}
			{skills.length === 0 ? (
				<p className="settings-rsi-muted">{t("rsi.skillEmpty")}</p>
			) : (
				<ul className="settings-rsi-improve-list">
					{skills.map((skill) => (
						<li key={skill.path} className="settings-rsi-improve-item">
							<div className="settings-rsi-improve-row">
								<span className="settings-rsi-improve-skill">{skill.name}</span>
								<span className="settings-rsi-muted" title={skill.path}>
									{skill.path}
								</span>
								<span className={`settings-rsi-gate ${skill.hasBlock ? "is-pass" : "is-reject"}`}>
									{skill.hasBlock ? t("rsi.yes") : t("rsi.no")}
								</span>
							</div>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
