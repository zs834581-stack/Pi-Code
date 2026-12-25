/** Shared in-process bus carrying pi-web-access local curator URLs to the session wrapper. */

export const CURATOR_PANEL_BUS_KEY = Symbol.for("pi-web:curator-panel-bus");
export const CURATOR_PANEL_BUS_EVENT = "change";
/** Live SSE event type delivered to this session's chat page (not persisted in the transcript). */
export const CURATOR_PANEL_EVENT_TYPE = "pi_web_curator_url";

export interface CuratorPanelBusDetail {
  sessionId: string;
  url: string | null;
}

/** Only the pi-web-access local curator server may be embedded in the chat. */
export function isLocalCuratorUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      && parsed.protocol === "http:"
      && /^\/\?session=[^&\s]+$/.test(`${parsed.pathname}${parsed.search}`);
  } catch {
    return false;
  }
}

/** Lazily create the cross-module (webpack + extension loader) process-local bus. */
export function getCuratorPanelBus(): EventTarget {
  const globals = globalThis as Record<symbol, unknown>;
  const existing = globals[CURATOR_PANEL_BUS_KEY];
  if (existing instanceof EventTarget) return existing;
  const bus = new EventTarget();
  globals[CURATOR_PANEL_BUS_KEY] = bus;
  return bus;
}

/** Emit an open (url) or close (null) update for one session's embedded curator panel. */
export function emitCuratorPanelChange(sessionId: string, url: string | null): void {
  if (!sessionId) return;
  getCuratorPanelBus().dispatchEvent(
    new CustomEvent(CURATOR_PANEL_BUS_EVENT, {
      detail: { sessionId, url: url && isLocalCuratorUrl(url) ? url : null } satisfies CuratorPanelBusDetail,
    }),
  );
}

export function parseCuratorPanelBusDetail(event: Event): CuratorPanelBusDetail | null {
  const detail = (event as CustomEvent<Partial<CuratorPanelBusDetail>>).detail;
  if (!detail || typeof detail.sessionId !== "string" || !detail.sessionId) return null;
  const url = typeof detail.url === "string" && isLocalCuratorUrl(detail.url) ? detail.url : null;
  return { sessionId: detail.sessionId, url };
}
