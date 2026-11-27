"use client";

import { useState } from "react";
import type { RsiConfigResponse } from "@/lib/api-types";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton, ConfigField, ConfigSwitch } from "./SettingsUi";
import { LabeledSwitch } from "./RsiSettingsSection";
import {
	DEFAULT_AUTO_LEARN_RULES,
	mergedAutoLearnRules,
	type RsiAutoLearnRule,
} from "@/lib/rsi-autolearn-presets";

const RULE_LABEL_KEY: Record<string, string> = {
	"extract-on-task": "rsi.autoLearnExtract",
	"consolidate-on-task": "rsi.autoLearnConsolidate",
	"skill-on-session": "rsi.autoLearnGenerateSkill",
	"improve-on-session": "rsi.autoLearnImprove",
	"solidify-on-session": "rsi.autoLearnSolidify",
};

async function readError(response: Response): Promise<string> {
	try {
		const body = await response.json() as { error?: unknown };
		if (typeof body.error === "string" && body.error.length > 0) return body.error;
	} catch {
		// fall through
	}
	return `HTTP ${response.status}`;
}

export function RsiAutoLearnSection({ config, onSaved }: { config: RsiConfigResponse; onSaved: () => void }) {
	const { t } = useI18n();
	const [rules, setRules] = useState<RsiAutoLearnRule[]>(() => mergedAutoLearnRules(config.autoLearn));
	const [defaultCooldownMin, setDefaultCooldownMin] = useState(
		String(config.autoLearn.defaultCooldownMin ?? ""),
	);
	const [defaultMaxPerDay, setDefaultMaxPerDay] = useState(String(config.autoLearn.defaultMaxPerDay ?? ""));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	const updateRule = (id: string, patch: Partial<RsiAutoLearnRule>) => {
		setRules((current) => current.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
	};

	const save = async () => {
		setBusy(true);
		setError("");
		setNotice("");
		const payload = {
			// PUT replaces the whole file: keep guardrail/harness/etc. that this
			// panel does not own instead of silently erasing them on save.
			...config.file,
			config: config.config,
			improve: config.improve,
			maintenance: config.maintenance,
			autoLearn: {
				rules,
				...(defaultCooldownMin.trim().length > 0 ? { defaultCooldownMin: Number(defaultCooldownMin) } : {}),
				...(defaultMaxPerDay.trim().length > 0 ? { defaultMaxPerDay: Number(defaultMaxPerDay) } : {}),
			},
		};
		try {
			const response = await fetch("/api/rsi/config", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
			});
			if (!response.ok) throw new Error(await readError(response));
			setNotice(t("rsi.autoLearnSaved"));
			onSaved();
		} catch (saveError) {
			setError(saveError instanceof Error ? saveError.message : String(saveError));
		} finally {
			setBusy(false);
		}
	};

	const enabledCount = rules.filter((rule) => rule.enabled).length;

	return (
		<section className="settings-general-section">
			<h3 className="settings-general-heading">{t("rsi.autoLearnTitle")}</h3>
			<p className="settings-rsi-hint">{t("rsi.autoLearnHint")}</p>
			<ul className="settings-rsi-autolearn-list">
				{rules.map((rule) => (
					<li key={rule.id} className="settings-rsi-autolearn-row">
						<LabeledSwitch
							checked={rule.enabled}
							onChange={(value) => updateRule(rule.id, { enabled: value })}
							label={t(RULE_LABEL_KEY[rule.id] ?? "rsi.autoLearnRule")}
						/>
						{rule.enabled && (
							<div className="settings-rsi-autolearn-detail">
								<ConfigField label={t("rsi.autoLearnCooldown")}>
									<input
										className="settings-rsi-input settings-rsi-input-narrow"
										inputMode="numeric"
										value={String(rule.cooldownMin ?? "")}
										placeholder={String(config.autoLearn.defaultCooldownMin ?? 30)}
										onChange={(event) => {
											const raw = event.target.value.trim();
											updateRule(rule.id, { cooldownMin: raw.length > 0 ? Number(raw) : undefined });
										}}
									/>
								</ConfigField>
								<ConfigField label={t("rsi.autoLearnMaxPerDay")}>
									<input
										className="settings-rsi-input settings-rsi-input-narrow"
										inputMode="numeric"
										value={String(rule.maxPerDay ?? "")}
										onChange={(event) => {
											const raw = event.target.value.trim();
											updateRule(rule.id, { maxPerDay: raw.length > 0 ? Number(raw) : undefined });
										}}
									/>
								</ConfigField>
								{rule.action === "improve" && (
									<>
										<LabeledSwitch
											checked={rule.proposalOnly === true}
											onChange={(value) => updateRule(rule.id, { proposalOnly: value })}
											label={t("rsi.autoLearnProposalOnly")}
										/>
										<LabeledSwitch
											checked={rule.requireEvals !== false}
											onChange={(value) => updateRule(rule.id, { requireEvals: value })}
											label={t("rsi.autoLearnRequireEvals")}
										/>
										<ConfigField label={t("rsi.autoLearnSkill")}>
											<input
												className="settings-rsi-input"
												value={rule.rsiSkill ?? ""}
												placeholder={t("rsi.improveSkillHint")}
												onChange={(event) => updateRule(rule.id, { rsiSkill: event.target.value })}
											/>
										</ConfigField>
									</>
								)}
							</div>
						)}
					</li>
				))}
			</ul>

			<details className="settings-rsi-autolearn-globals">
				<summary>{t("rsi.autoLearnGlobals")}</summary>
				<div className="settings-rsi-form">
					<ConfigField label={t("rsi.autoLearnDefaultCooldown")}>
						<input
							className="settings-rsi-input settings-rsi-input-narrow"
							inputMode="numeric"
							value={defaultCooldownMin}
							placeholder="30"
							onChange={(event) => setDefaultCooldownMin(event.target.value)}
						/>
					</ConfigField>
					<ConfigField label={t("rsi.autoLearnDefaultMaxPerDay")}>
						<input
							className="settings-rsi-input settings-rsi-input-narrow"
							inputMode="numeric"
							value={defaultMaxPerDay}
							onChange={(event) => setDefaultMaxPerDay(event.target.value)}
						/>
					</ConfigField>
				</div>
			</details>

			{enabledCount === 0 && <p className="settings-rsi-muted">{t("rsi.autoLearnNone")}</p>}
			{error !== "" && (
				<p role="alert" className="settings-general-error">
					{t("rsi.errorPrefix")} {error}
				</p>
			)}
			{notice !== "" && <p role="status" className="settings-rsi-notice">{notice}</p>}
			<div className="settings-rsi-actions">
				<ConfigButton variant="primary" size="small" disabled={busy} onClick={() => void save()}>
					{busy ? t("rsi.autoLearnSaving") : t("rsi.autoLearnSave")}
				</ConfigButton>
			</div>
		</section>
	);
}
