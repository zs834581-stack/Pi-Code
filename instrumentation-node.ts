import { configureHttpDispatcher, readHttpIdleTimeoutMs } from "@/lib/http-dispatcher";
import { initializeNetworkProxy } from "@/lib/network-proxy";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";
import { restartRelayFromConfig } from "@/lib/relay/runtime";
import { applyCodemodeWorkerDefault } from "@/lib/codemode-workers";
import { recordErrorValue, recordUsage } from "@/lib/telemetry/store";
import { startTelemetryUploader, stopTelemetryForShutdown } from "@/lib/telemetry/uploader";
import { takeDesktopApiToken } from "@/lib/desktop-server-token";

export function registerNodeInstrumentation(): void {
  // Before anything can spawn: the desktop token moves from process.env into
  // memory, so no subprocess (an extension's included) inherits it.
  takeDesktopApiToken();

  // Pi Web embeds the pi-web-access curator page in an iframe instead of opening a
  // system browser. The bundled extension sends a hidden custom message with the
  // local URL when this is set; the pi CLI leaves it unset and keeps its browser.
  process.env.PI_WEB_EMBEDDED_BROWSER = "1";

  // Before any session can run a codemode script (lib/codemode-workers.ts).
  applyCodemodeWorkerDefault();

  // The proxy from Settings › General goes into process.env before the
  // dispatcher reads it; see lib/network-proxy.ts.
  try {
    initializeNetworkProxy();
  } catch (error) {
    console.error("[network-proxy] could not apply the saved proxy:", error instanceof Error ? error.message : error);
  }

  // The pi CLI applies settings' `httpIdleTimeoutMs` to the same undici
  // body/header timeouts, so a Web UI session gets the timeout the user
  // configured. Without it the built-in five minutes aborts a provider stream
  // that stays quiet for longer, which a CLI session tolerates.
  configureHttpDispatcher(readHttpIdleTimeoutMs());

  // The relay connection (Settings › Remote relay) must also come up without a page:
  // a phone reaches this computer through it.
  if (process.env.PI_WEB_DISABLE_RELAY !== "1") {
    void restartRelayFromConfig().catch((error) => {
      console.error("[relay] could not start:", error instanceof Error ? error.message : error);
    });
  }

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => {
    closeAllAgentEventStreams();
    stopTelemetryForShutdown();
  };
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);

  // Settings › General › "Send error reports and usage data" (lib/telemetry/).
  // The monitor only observes a crash; it never changes whether the process exits.
  // An unhandled rejection is only listened to when something else already
  // handles them, since a first listener would turn Node's crash into a log line.
  recordUsage("app.start");
  process.on("uncaughtExceptionMonitor", (error) => recordErrorValue("server", error, "uncaught"));
  if (process.listenerCount("unhandledRejection") > 0) {
    process.on("unhandledRejection", (reason) => recordErrorValue("server", reason, "unhandled-rejection"));
  }
  if (process.env.PI_WEB_DISABLE_TELEMETRY_UPLOAD !== "1") startTelemetryUploader();

  // Everything above stays off the pi SDK (lib/startup-graph.test.mjs): Next
  // awaits register() before it answers the first request, and that request is
  // the desktop shell's identity probe, which gates creating the window. With
  // the SDK in this graph the probe waited for about a thousand module files,
  // tens of seconds on Windows with a virus scanner (#299). The work that needs
  // the SDK starts a moment later instead, so the window and the page come up
  // first; a route that needs the SDK sooner imports it itself.
  setTimeout(startSdkBackgroundWork, SDK_BACKGROUND_WORK_DELAY_MS);
}

/** Long enough for the shell's probe and the first page to be served first. */
const SDK_BACKGROUND_WORK_DELAY_MS = 3_000;

function startSdkBackgroundWork(): void {
  // Stage built-in skills/plugins before any SDK resource loader reads the
  // agent dir. A missing or unreadable bundle only produces a warning. It runs
  // here rather than in register() because lib/bundled-resources pulls the pi
  // SDK, which must stay off the first-request path (#299).
  void import("@/lib/bundled-resources")
    .then(({ seedBundledResources }) => {
      const bundled = seedBundledResources();
      if (bundled.error !== undefined) console.error("[bundled] staging failed:", bundled.error);
    })
    .catch((error) => {
      console.error("[bundled] staging failed:", error instanceof Error ? error.message : error);
    });

  // Scheduled tasks must fire without anyone having opened a page, and the
  // packaged app keeps this server alive while its window is hidden in the tray.
  // The scheduler's catch-up rules cover a slot that fell due in these seconds.
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/scheduled-tasks")
      .then(({ startScheduler }) => {
        startScheduler();
      })
      .catch((error) => {
        console.error("[scheduled-tasks] could not start:", error instanceof Error ? error.message : error);
      });
  }

  // Assistant channels (WeChat ClawBot / DingTalk / Feishu / QQ) must receive
  // messages with no page open; loaded here to keep the startup graph light.
  if (process.env.PI_WEB_DISABLE_ASSISTANT !== "1") {
    void import("@/lib/assistant/runtime")
      .then(({ restartAssistantFromConfig }) => restartAssistantFromConfig())
      .catch((error) => {
        console.error("[assistant] could not start:", error instanceof Error ? error.message : error);
      });
  }

  // Next evaluates a route's code on its first request, so the first
  // /api/sessions used to pay for importing the whole pi SDK, seconds on
  // Windows (#964). Warm Node's module cache now, unawaited, so the routes
  // reuse it. A failure is left for the routes' own import to report.
  import("@earendil-works/pi-coding-agent").catch(() => {});
}
