import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const packagePath = join(rootDir, "src-tauri", "pi-agent-desktop-package.json");
const configPath = join(rootDir, "src-tauri", "tauri.conf.json");

const desktopPackage = JSON.parse(await readFile(packagePath, "utf8"));
const version = desktopPackage.version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) {
  throw new Error(`pi-agent-desktop-package.json version is not a semver string: ${JSON.stringify(version)}`);
}

const original = await readFile(configPath, "utf8");
const next = original.replace(/"version"\s*:\s*"[^"]*"/, `"version": "${version}"`);
if (next === original) {
  throw new Error('could not find a "version" field in tauri.conf.json');
}
await writeFile(configPath, next);
console.log(`Set tauri.conf.json version to ${version}`);
