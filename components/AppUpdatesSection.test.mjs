import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const jiti = createJiti(import.meta.url);
const read = (file) => readFile(join(root, file), "utf8");

const SOURCE_BRANCH_URL = "https://github.com/zs834581-stack/pi-agent-desktop-rsi/tree/v0.8.2";

test("branding points at this RSI fork and its v0.8.2 source branch", async () => {
  const {
    APP_REPOSITORY,
    APP_REPOSITORY_URL,
    APP_SOURCE_BRANCH,
    APP_SOURCE_BRANCH_URL,
    APP_UPDATER_ENDPOINT,
    APP_VERSION_DISPLAY,
  } = await jiti.import("../lib/branding.ts");

  assert.equal(APP_REPOSITORY, "zs834581-stack/pi-agent-desktop-rsi");
  assert.equal(APP_VERSION_DISPLAY, "0.8.2");
  assert.equal(APP_SOURCE_BRANCH, "v0.8.2");
  assert.equal(APP_SOURCE_BRANCH_URL, SOURCE_BRANCH_URL);
  assert.equal(
    APP_UPDATER_ENDPOINT,
    `${APP_REPOSITORY_URL}/releases/latest/download/latest.json`,
  );
});

test("the Tauri updater endpoint matches branding, not the upstream desktop repo", async () => {
  const { APP_UPDATER_ENDPOINT } = await jiti.import("../lib/branding.ts");
  const config = JSON.parse(await read("src-tauri/tauri.conf.json"));
  assert.deepEqual(config.plugins.updater.endpoints, [APP_UPDATER_ENDPOINT]);
  assert.doesNotMatch(JSON.stringify(config.plugins.updater), /abcwyc\/pi-agent-desktop/);
});

test("the update check queries this fork's releases", async () => {
  const { APP_UPDATE_PROJECTS, getLatestAppRelease } = await jiti.import("../lib/app-updates.ts");
  const { APP_REPOSITORY } = await jiti.import("../lib/branding.ts");
  assert.equal(APP_UPDATE_PROJECTS[0].repository, APP_REPOSITORY);

  let requested = "";
  const release = await getLatestAppRelease(APP_UPDATE_PROJECTS[0], {
    fetcher: async (url) => {
      requested = url;
      return new Response(JSON.stringify({}), { status: 404 });
    },
  });
  assert.match(requested, /repos\/zs834581-stack\/pi-agent-desktop-rsi\/releases\/latest$/);
  assert.equal(release.releaseStatus, "unpublished");
  assert.equal(release.repositoryUrl, "https://github.com/zs834581-stack/pi-agent-desktop-rsi");
});

test("the settings card links the source branch and never shows 'no releases'", async () => {
  const source = await read("components/AppUpdatesSection.tsx");
  assert.match(source, /APP_SOURCE_BRANCH_URL/);
  assert.match(source, /appSettings\.sourceRepository/);
  assert.match(source, /appSettings\.openSourceRepository/);
  assert.match(source, /APP_VERSION_DISPLAY/);
  assert.doesNotMatch(source, /appSettings\.noReleases/);
  assert.doesNotMatch(source, /abcwyc\/pi-agent-desktop/);
});

test("all three locales define the source-repository messages", async () => {
  const { getLocalePlugin } = await jiti.import("../lib/i18n/registry.ts");
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const messages = getLocalePlugin(locale).messages;
    assert.equal(typeof messages["appSettings.sourceRepository"], "string");
    assert.equal(typeof messages["appSettings.openSourceRepository"], "string");
  }
});
