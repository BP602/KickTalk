const TRACER_POLL_MS = 100;
const TRACER_POLL_LIMIT_MS = 10_000;
const RELOAD_HINT_KEY = 'kt_page_reload_hint';
const DEV_SERVER_EVENTS = {
  'vite:ws:disconnect': 'renderer.dev_server.disconnect',
  'vite:ws:connect': 'renderer.dev_server.connect',
  'vite:beforeFullReload': 'renderer.dev_server.full_reload',
};

// Fixed lifecycle categories only: never copy HMR payloads, URLs, room names or account data.
// The caller drives sync() from main-owned telemetry consent; a surviving SDK is not consent.
export function startPageLifecycleTelemetry({
  win = window, nav = win.navigator, perf = win.performance, doc = win.document, hot,
} = {}) {
  const observedAt = Date.now();
  const network = () => (typeof nav?.onLine === 'boolean' ? { 'network.online': nav.onLine } : {});
  const loadAttributes = {
    'page.navigation_type': perf?.getEntriesByType?.('navigation')?.[0]?.type ?? 'unknown',
    'page.dev_server': Boolean(hot),
    'page.visibility': doc?.visibilityState ?? 'unknown',
    ...network(),
  };
  let enabled = false;
  let loadEmitted = false;
  let timer = null;
  const pending = [];
  let previousHint;
  try { previousHint = win.sessionStorage?.getItem(RELOAD_HINT_KEY); } catch { /* Storage can be unavailable. */ }

  const emit = (name, attributes, at = Date.now()) => {
    if (!enabled) return false;
    try {
      const tracer = win.__KT_TRACER__ || win.__KT_TRACE_API__?.trace?.getTracer?.('kicktalk-renderer');
      if (typeof tracer?.startSpan !== 'function') return false;
      // Use observed wall-clock time, not performance.timeOrigin as a guessed reload timestamp.
      // An event span is instantaneous even when SDK startup delayed exporting it.
      tracer.startSpan(name, { attributes, startTime: at }).end(at);
      return true;
    } catch {
      return false;
    }
  };

  const record = (name) => {
    if (!enabled) return;
    const event = { name, attributes: network(), at: Date.now() };
    if (!emit(event.name, event.attributes, event.at) && !loadEmitted) {
      // Only retain a small startup window, and discard it immediately on opt-out.
      if (pending.length === 16) pending.shift();
      pending.push(event);
    }
  };

  const emitLoad = () => {
    let hint;
    try {
      hint = JSON.parse(previousHint || 'null');
    } catch { /* Storage can be unavailable. */ }
    const hintAttributes = hint && ['vite:ws:disconnect', 'vite:beforeFullReload'].includes(hint.event)
      && Number.isFinite(hint.at) && hint.at <= observedAt
      ? { 'page.previous_dev_event': hint.event, 'page.previous_dev_event_age_ms': observedAt - hint.at } : {};
    if (!emit('renderer.page.load', { ...loadAttributes, ...hintAttributes }, observedAt)) return false;
    loadEmitted = true;
    for (const event of pending.splice(0)) emit(event.name, event.attributes, event.at);
    try {
      if (win.sessionStorage?.getItem(RELOAD_HINT_KEY) === previousHint) win.sessionStorage?.removeItem(RELOAD_HINT_KEY);
    } catch { /* Storage can be unavailable. */ }
    return true;
  };

  const onOnline = () => record('renderer.network.online');
  const onOffline = () => record('renderer.network.offline');
  const hotHandlers = Object.entries(DEV_SERVER_EVENTS).map(([event, span]) => [event, () => {
    if (!enabled) return;
    if (event !== 'vite:ws:connect') {
      // Reload may tear down IPC before the old page can export. The next page reports this
      // hint once, with its age; it is evidence of a preceding event, not proof of causation.
      try { win.sessionStorage?.setItem(RELOAD_HINT_KEY, JSON.stringify({ event, at: Date.now() })); } catch { /* Storage can be unavailable. */ }
    }
    record(span);
  }]);

  const stop = () => {
    enabled = false;
    clearInterval(timer);
    timer = null;
    pending.length = 0;
    win.removeEventListener?.('online', onOnline);
    win.removeEventListener?.('offline', onOffline);
    for (const [event, handler] of hotHandlers) hot?.off?.(event, handler);
  };

  return {
    sync(consented) {
      if (!consented) {
        stop();
        try { win.sessionStorage?.removeItem(RELOAD_HINT_KEY); } catch { /* Storage can be unavailable. */ }
        return;
      }
      if (enabled) return;
      enabled = true;
      win.addEventListener?.('online', onOnline);
      win.addEventListener?.('offline', onOffline);
      for (const [event, handler] of hotHandlers) hot?.on?.(event, handler);
      if (loadEmitted || emitLoad()) return;
      const startedAt = Date.now();
      timer = setInterval(() => {
        if (emitLoad() || Date.now() - startedAt >= TRACER_POLL_LIMIT_MS) {
          clearInterval(timer);
          timer = null;
        }
      }, TRACER_POLL_MS);
    },
    stop,
  };
}
