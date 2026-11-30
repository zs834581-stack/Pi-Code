/**
 * Local product branding.
 *
 * Keep this separate from the upstream package/repository names so syncing a
 * newer agegr/pi-web release cannot silently change the user-facing brand.
 */
export const PRODUCT_NAME = "Pi Agent" as const;

import desktopPackage from "../src-tauri/pi-agent-desktop-package.json";

/** Name and version of this packaged desktop distribution. */
export const APP_DISTRIBUTION_NAME = "pi-agent-desktop" as const;

/**
 * This RSI fork owns its own release channel. Pointing the update check or the
 * Tauri updater at the upstream desktop repo would install a build without
 * RSI, so lib/branding.ts, lib/app-updates.ts and src-tauri/tauri.conf.json
 * must agree on this repository. See PORT-REPORT.md.
 */
export const APP_REPOSITORY = "zs834581-stack/pi-agent-desktop-rsi" as const;
export const APP_REPOSITORY_URL = `https://github.com/${APP_REPOSITORY}` as const;
export const APP_RELEASES_URL = `${APP_REPOSITORY_URL}/releases` as const;
export const APP_UPDATER_ENDPOINT = `${APP_RELEASES_URL}/latest/download/latest.json` as const;
export const APP_VERSION = desktopPackage.version;
export const APP_VERSION_DISPLAY = APP_VERSION.endsWith(".0")
  ? APP_VERSION.slice(0, -2)
  : APP_VERSION;

/** Release branch this build was cut from; the settings card links here. */
export const APP_SOURCE_BRANCH = `v${APP_VERSION_DISPLAY}`;
export const APP_SOURCE_BRANCH_URL = `${APP_REPOSITORY_URL}/tree/${APP_SOURCE_BRANCH}`;
