// Build an installable Android APK shell for Pi Remote Relay.
// Usage: ANDROID_HOME=<sdk> JAVA_HOME=<jdk17> node scripts/build-apk.mjs [--release]
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const mobile = resolve(here, "..");
const root = resolve(mobile, "..");
const tmp = join(mobile, ".shell-tmp");
const www = join(mobile, "www");
const android = join(mobile, "android");
const release = process.argv.includes("--release");

function run(command, args, cwd = mobile) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error(`${command} failed with ${result.status}`);
}

// 1. Build the phone shell from the main project into a temp dir (it also
//    writes its own root index.html, which we intentionally do not copy).
run(process.execPath, [join(root, "scripts", "build-relay-shell.mjs"), "--out", tmp], root);
rmSync(join(www, "__shell"), { recursive: true, force: true });
cpSync(join(tmp, "__shell"), join(www, "__shell"), { recursive: true });
cpSync(join(tmp, "tunnel-sw.js"), join(www, "tunnel-sw.js"));
rmSync(tmp, { recursive: true, force: true });

// 2. Bundle the pairing launcher (Camera + jsQR) for the WebView.
await build({
  entryPoints: [join(www, "app.ts")],
  outfile: join(www, "app.js"),
  bundle: true,
  format: "iife",
  target: ["chrome120"],
  minify: true,
  logLevel: "warning",
});

// 3. Launcher icon from the project's existing 512px icon.
mkdirSync(join(mobile, "assets"), { recursive: true });
cpSync(join(root, "public", "icons", "icon-512.png"), join(mobile, "assets", "icon.png"));
cpSync(join(root, "public", "icons", "icon-512.png"), join(mobile, "assets", "splash.png"));

// 4. Create/sync the native Android project.
if (!existsSync(join(android, "build.gradle"))) {
  run("npx", ["cap", "add", "android"]);
}
run("npx", ["cap", "sync", "android"]);
run("npx", ["capacitor-assets", "generate", "--android"]);

// Capacitor 8 no longer auto-adds CAMERA; the QR pairing screen needs it.
const manifest = join(android, "app", "src", "main", "AndroidManifest.xml");
const xml = readFileSync(manifest, "utf8");
if (!xml.includes('android.permission.CAMERA')) {
  const patched = xml.replace(
    '<uses-permission android:name="android.permission.INTERNET" />',
    '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.CAMERA" />\n    <uses-feature android:name="android.hardware.camera" android:required="false" />',
  );
  if (patched === xml) throw new Error("Could not add CAMERA permission to AndroidManifest.xml");
  writeFileSync(manifest, patched);
}

// 5. Gradle assemble.
const gradlew = join(android, process.platform === "win32" ? "gradlew.bat" : "gradlew");
run(gradlew, [release ? "assembleRelease" : "assembleDebug"], android);

const apk = join(android, "app", "build", "outputs", "apk", release ? "release" : "debug",
  release ? "app-release-unsigned.apk" : "app-debug.apk");
if (!existsSync(apk)) throw new Error(`APK not found at ${apk}`);
console.log(`\nAPK ready: ${apk}`);
