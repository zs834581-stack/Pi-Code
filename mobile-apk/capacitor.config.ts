import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.pi.assistant",
  appName: "Pi Assistant",
  webDir: "www",
  android: {
    // The APK's https://localhost WebView connects to a plaintext ws:// relay on the same Wi-Fi.
    allowMixedContent: true,
  },
  server: {
    androidScheme: "https",
  },
};

export default config;
