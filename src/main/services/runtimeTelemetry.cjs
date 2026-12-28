'use strict';

const { performance } = require('node:perf_hooks');
const { trace } = require('@opentelemetry/api');
const { PROBLEM_SYMPTOMS } = require('./problemReport.cjs');

// A resume this recent still explains a page load or failed request; an older one does not.
const RESUME_WINDOW_MS = 60_000;
const ERROR_TYPES = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError']);
const FAILURE_SOURCES = new Set([
  'main_exception', 'main_rejection', 'renderer_exception', 'renderer_rejection', 'react_render',
  'renderer_telemetry', 'preload_exception', 'preload_rejection', 'preload_initialize', 'preload_settings',
]);
const AUTH_OUTCOMES = new Set(['anonymous', 'incomplete', 'valid', 'missing_identity', 'denied', 'unavailable']);
const FAILURE_TYPES = new Set(['http_error', 'timeout', 'request_failed']);
const TRANSPORT_STATES = new Set(['retry_scheduled', 'stopped', 'recovered']);
const TRANSPORT_REASONS = new Set(['invalid_payload', 'no_rooms', 'manual_close']);
const EXIT_REASONS = new Set(['clean-exit', 'abnormal-exit', 'killed', 'crashed', 'oom', 'launch-failed', 'integrity-failure', 'memory-eviction']);
const ASSET_ROLES = new Set(['stream_thumbnail', 'channel_banner', 'tab_avatar', 'emote_channel_icon', 'user_profile']);
const COSMETIC_ROLES = new Set(['emote', 'badge', 'paint']);
const COSMETIC_VARIANTS = new Set(['still', 'original']);
const COSMETIC_REASONS = new Set(['http_4xx', 'http_5xx', 'network', 'decode', 'unknown']);
const ASSET_HOSTS = new Set(['kick_stream', 'kick_images', 'kick_files', 'kick', 'kicktalk_cdn', 'twitch_cdn', 'seventv_cdn', 'other']);
const ASSET_FALLBACKS = new Set(['alternate_loaded', 'alternate_pending', 'placeholder', 'hidden']);
const STV_ROUTE_RESULTS = new Set(['missing_identifier', 'unmatched_set']);
const STV_SET_KINDS = new Set(['personal', 'non_personal', 'unspecified', 'unknown']);
const FOLLOW_CAUSES = new Set(['paused', 'short_of_end']);
const FOLLOW_DISTANCES = new Set(['100_249', '250_499', '500_999', '1000_up']);
const FOLLOW_LISTS = new Set(['kick', 'twitch', 'combined']);
// Per kind of report and launch; the same report is sent again after a minute at the earliest.
const REPORT_LIMIT = 10;
const REPORT_REPEAT_MS = 60_000;

const errorType = (name) => ERROR_TYPES.has(name) ? name : 'Error';
const exitReason = (reason) => EXIT_REASONS.has(reason) ? reason : 'unknown';
const httpStatus = (status) => Number.isInteger(status) && status >= 100 && status <= 599;
const nonNegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const TWITCH_ROOM_ID = /^twitch:[1-9]\d{0,19}$/;
const parsePublicRoomId = (id) => {
  // Twitch rooms are `twitch:<broadcasterId>` strings; Kick rooms are positive integers.
  if (typeof id === 'string' && TWITCH_ROOM_ID.test(id)) return id;
  const room = typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id) ? Number(id) : id;
  return Number.isSafeInteger(room) && room > 0 ? room : undefined;
};
const processRole = (details) => {
  if (details?.type === 'GPU') return 'gpu';
  if (details?.type !== 'Utility') return 'other';
  if (details.serviceName === 'network.mojom.NetworkService') return 'network';
  if (details.serviceName === 'audio.mojom.AudioService') return 'audio';
  return 'utility';
};

// Runs `send` within the limits above. Only a report that was exported counts.
const createReportLimit = (clock) => {
  const sentAt = new Map();
  let sent = 0;
  return (key, send) => {
    if (sent >= REPORT_LIMIT) return false;
    const at = clock();
    const previous = sentAt.get(key);
    if (previous !== undefined && at - previous < REPORT_REPEAT_MS) return false;
    if (!send()) return false;
    sentAt.set(key, at);
    sent++;
    return true;
  };
};

// Main-owned operational events: native lifecycle, runtime boundaries, auth validation and
// shared transport recovery. Untrusted error messages, stacks, URLs and payloads never become attributes.
function createRuntimeTelemetry(options = {}) {
  const tracer = options.tracer || trace.getTracer('kicktalk.runtime');
  const isEnabled = options.isEnabled || (() => true);
  const getMainWindow = options.getMainWindow || (() => null);
  const now = options.now || Date.now;
  const elapsedNow = options.elapsedNow || (() => performance.now());
  let suspended = false;
  let lastSuspendAt = null;
  let lastResumeAt = null;
  let lastLoadAt = null;
  let powerMonitor = null;
  let lastAuthOutcome = null;
  const limitAssetFailures = createReportLimit(elapsedNow);
  // Chat shows far more of these; they must not use up the limit of the other images.
  const limitCosmeticFailures = createReportLimit(elapsedNow);
  const limitStvRouteAnomalies = createReportLimit(elapsedNow);
  const limitFollowStops = createReportLimit(elapsedNow);
  const listeners = [];
  const listen = (target, name, handler) => {
    target.on(name, handler);
    listeners.push(() => target.removeListener(name, handler));
  };

  // `enabled` lets a synchronous caller that already checked consent avoid a second store read.
  const emit = (name, attributes, failed = false, enabled) => {
    // State tracking never depends on consent; export does.
    const consented = enabled === undefined ? isEnabled() : enabled;
    if (!consented) return null;
    try {
      const span = tracer.startSpan(name, { attributes: {
        ...attributes, ...(options.sessionId ? { 'app.session.id': options.sessionId } : {}),
      } });
      if (failed) span.setStatus({ code: 2, message: name }); // ERROR
      span.end();
      return span;
    } catch {
      // A diagnostic failure must not change transport, crash or window behavior.
      return null;
    }
  };

  const powerAttributes = () => {
    const at = now();
    const state = suspended ? 'suspended'
      : lastResumeAt !== null && at - lastResumeAt <= RESUME_WINDOW_MS ? 'resumed' : 'awake';
    const attributes = { 'power.state': state };
    if (lastSuspendAt !== null) attributes['power.ms_since_suspend'] = at - lastSuspendAt;
    if (lastResumeAt !== null) attributes['power.ms_since_resume'] = at - lastResumeAt;
    return attributes;
  };

  // The OS can announce suspend a few milliseconds after the page already reloaded; recording
  // the load age on the power span keeps the correlation whichever event arrives first.
  const loadAge = () => (lastLoadAt === null ? {} : { 'app.window.ms_since_load': now() - lastLoadAt });

  const isMainWebContents = (webContents) => {
    try {
      const main = getMainWindow();
      return Boolean(main) && !main.isDestroyed?.() && main.webContents === webContents;
    } catch {
      return false;
    }
  };

  const onSuspend = () => {
    suspended = true;
    lastSuspendAt = now();
    emit('app.power.suspend', loadAge());
  };

  const onResume = () => {
    const at = now();
    const suspendedMs = lastSuspendAt === null ? undefined : at - lastSuspendAt;
    suspended = false;
    lastResumeAt = at;
    emit('app.power.resume', { ...(suspendedMs === undefined ? {} : { 'power.suspended_ms': suspendedMs }), ...loadAge() });
  };

  const recordFailure = (event, enabled) => {
    if (!FAILURE_SOURCES.has(event?.source)) return false;
    const type = errorType(event.errorType);
    // A dev-server renderer reports Vite hot updates: failures soon after one are usually stale-module artifacts.
    const hmr = nonNegativeInteger(event.hmrUpdates) && event.hmrUpdates > 0 && nonNegativeInteger(event.hmrMsSinceUpdate)
      ? { 'dev.hmr.updates': event.hmrUpdates, 'dev.hmr.ms_since_update': event.hmrMsSinceUpdate } : {};
    const attributes = { ...powerAttributes(), 'runtime.source': event.source, 'error.type': type, ...hmr };
    const consented = enabled === undefined ? isEnabled() : enabled;
    emit('app.runtime.failure', attributes, true, consented);
    // Keeps the existing error-count/SLO metrics fed with the same fixed, bounded categories.
    if (consented) {
      try { options.onFailure?.(event.source, type); } catch { /* A diagnostic failure must not change behavior. */ }
    }
    return true;
  };

  const recordAuth = (event, enabled) => {
    if (!AUTH_OUTCOMES.has(event?.outcome)) return false;
    const attributes = {
      ...powerAttributes(), 'auth.outcome': event.outcome,
      ...(lastAuthOutcome === null ? {} : { 'auth.previous_outcome': lastAuthOutcome }),
      ...(event.outcome === 'valid' && lastAuthOutcome !== null && !['anonymous', 'valid'].includes(lastAuthOutcome)
        ? { 'auth.recovered': true } : {}),
    };
    lastAuthOutcome = event.outcome;
    if (FAILURE_TYPES.has(event.failureType)) attributes['error.type'] = event.failureType;
    if (httpStatus(event.status)) attributes['http.response.status_code'] = event.status;
    const consented = enabled === undefined ? isEnabled() : enabled;
    emit('app.auth.validation', attributes, !['anonymous', 'valid'].includes(event.outcome), consented);
    return true;
  };

  const recordTransport = (event, enabled) => {
    if (event?.transport !== '7tv' || !TRANSPORT_STATES.has(event?.state)) return false;
    const attributes = {
      ...powerAttributes(), 'transport.name': event.transport, 'transport.state': event.state,
    };
    if (Number.isSafeInteger(event.attempt) && event.attempt >= 0) attributes['transport.retry_attempt'] = event.attempt;
    if (Number.isFinite(event.delayMs) && event.delayMs >= 0) attributes['transport.retry_delay_ms'] = event.delayMs;
    if (Number.isSafeInteger(event.code)) attributes['transport.close_code'] = event.code;
    if (TRANSPORT_REASONS.has(event.reason)) attributes['transport.reason'] = event.reason;
    const consented = enabled === undefined ? isEnabled() : enabled;
    emit('transport.recovery', attributes, event.reason === 'invalid_payload', consented);
    return true;
  };

  const recordStvRouteAnomaly = ({ result, setKind, matchCount, action }, enabled) => {
    const consented = enabled === undefined ? isEnabled() : enabled;
    if (!consented || !STV_ROUTE_RESULTS.has(result) || !STV_SET_KINDS.has(setKind) ||
        matchCount !== 0 || action !== 'dispatch_as_personal') return false;
    return limitStvRouteAnomalies(`${result}:${setKind}`, () => emit('seventv.route_anomaly', {
      'event.type': 'emote_set.update', 'seventv.set_kind': setKind,
      'route.result': result, 'route.match_count': matchCount, 'route.action': action,
    }, false, consented));
  };

  // A chat list stopped following new messages although the reader did not scroll.
  const recordFollowStopped = ({ cause, distance, list }, enabled) => {
    const consented = enabled === undefined ? isEnabled() : enabled;
    if (!consented || !FOLLOW_CAUSES.has(cause) || !FOLLOW_DISTANCES.has(distance) || !FOLLOW_LISTS.has(list)) return false;
    return limitFollowStops(`${cause}:${list}`, () => emit('chat.follow.stopped', {
      'follow.cause': cause, 'follow.distance_px': distance, 'chat.list': list,
    }, true, consented));
  };

  const recordCosmeticFailure = ({ role, host, variant, reason }, consented) => {
    if (!ASSET_HOSTS.has(host) || !COSMETIC_VARIANTS.has(variant) || !COSMETIC_REASONS.has(reason)) return false;
    // Waking up fails every image in view while the network returns.
    if (powerAttributes()['power.state'] !== 'awake') return false;
    return limitCosmeticFailures(`${role}:${host}:${variant}:${reason}`, () => emit('asset.load_failed', {
      'asset.role': role, 'asset.host': host, 'asset.variant': variant, 'asset.reason': reason,
    }, true, consented));
  };

  const recordAssetFailure = (payload) => {
    const consented = isEnabled();
    if (!consented || !payload || Array.isArray(payload)) return false;
    const { role, host, fallback, chatroomId } = payload;
    if (COSMETIC_ROLES.has(role)) return recordCosmeticFailure(payload, consented);
    if (!ASSET_ROLES.has(role) || !ASSET_HOSTS.has(host) || !ASSET_FALLBACKS.has(fallback)) return false;
    const room = parsePublicRoomId(chatroomId);
    if (chatroomId !== undefined && room === undefined) return false;

    // An img error reports neither the cause nor the HTTP status.
    return limitAssetFailures(`${role}:${host}:${room ?? ''}`, () => emit('asset.load_failed', {
      'asset.role': role, 'asset.host': host, 'asset.fallback': fallback,
      ...(room === undefined ? {} : { 'chatroom.id': room }),
    }, true, consented));
  };

  // One span per user-requested problem report; returns its trace ID only when it will be exported.
  const recordProblemReport = ({ symptom, realtime, pipeline, twitch } = {}) => {
    if (!PROBLEM_SYMPTOMS.has(symptom)) return null;
    const attributes = { ...powerAttributes(), 'problem.symptom': symptom };
    const counts = [
      ['realtime.rooms', realtime?.rooms], ['realtime.ready_rooms', realtime?.ready],
      ['realtime.reconnecting_rooms', realtime?.reconnecting], ['realtime.failed_rooms', realtime?.failed],
      ['realtime.ms_since_chat_message', realtime?.msSinceLastChatMessage],
      ['chat_pipeline.rooms', pipeline?.rooms], ['chat_pipeline.stalled_rooms', pipeline?.stalled],
    ];
    for (const [key, value] of counts) if (Number.isSafeInteger(value) && value >= 0) attributes[key] = value;
    if (typeof realtime?.gatewayConnected === 'boolean') attributes['realtime.gateway_connected'] = realtime.gatewayConnected;
    // Twitch health is counts and state only; account, channel names and auth error text never become attributes.
    const twitchCounts = [
      ['twitch.rooms', twitch?.rooms], ['twitch.ready_rooms', twitch?.ready],
      ['twitch.reconnecting_rooms', twitch?.reconnecting], ['twitch.failed_rooms', twitch?.failed],
      ['twitch.shards', twitch?.shards], ['twitch.ms_since_notification', twitch?.msSinceLastNotification],
    ];
    for (const [key, value] of twitchCounts) if (Number.isSafeInteger(value) && value >= 0) attributes[key] = value;
    if (typeof twitch?.signedIn === 'boolean') attributes['twitch.signed_in'] = twitch.signedIn;
    const context = emit('app.problem_report', attributes)?.spanContext();
    const traceId = context?.traceId;
    return context && (context.traceFlags & 1) && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId) ? traceId : null;
  };

  return {
    // Shared with Twitch diagnostics so suspend/resume is tracked once.
    powerAttributes,
    recordFailure,
    recordAuth,
    recordTransport,
    recordStvRouteAnomaly,
    recordFollowStopped,
    recordAssetFailure,
    recordProblemReport,
    recordShutdown() { emit('app.lifecycle.quit', powerAttributes()); },

    start(monitor, application, runtimeProcess) {
      if (powerMonitor) return;
      powerMonitor = monitor;
      listen(powerMonitor, 'suspend', onSuspend);
      listen(powerMonitor, 'resume', onResume);
      for (const event of ['lock-screen', 'unlock-screen', 'shutdown']) {
        listen(powerMonitor, event, () => emit(`app.power.${event.replaceAll('-', '_')}`, powerAttributes()));
      }
      listen(application, 'child-process-gone', (_event, details) => {
        emit('app.process.gone', {
          ...powerAttributes(), 'process.role': processRole(details), 'process.reason': exitReason(details?.reason),
          ...(Number.isSafeInteger(details?.exitCode) ? { 'process.exit_code': details.exitCode } : {}),
        }, details?.reason !== 'clean-exit');
      });
      // Monitoring does not install an uncaughtException/unhandledRejection handler or keep a fatal process alive.
      listen(runtimeProcess, 'uncaughtExceptionMonitor', (error, origin) => recordFailure({
        source: origin === 'unhandledRejection' ? 'main_rejection' : 'main_exception', errorType: error?.name,
      }));
    },

    stop() {
      for (const cleanup of listeners.splice(0)) cleanup();
      powerMonitor = null;
    },

    watchWindow(window) {
      const contents = window?.webContents;
      if (!contents) return;
      let unresponsiveAt = null;
      const start = listeners.length;
      for (const event of ['show', 'hide', 'minimize', 'restore']) {
        listen(window, event, () => {
          if (isMainWebContents(contents)) emit('app.window.visibility', { ...powerAttributes(), 'app.window.event': event });
        });
      }
      listen(window, 'unresponsive', () => {
        if (!isMainWebContents(contents) || unresponsiveAt !== null) return;
        unresponsiveAt = now();
        emit('app.window.unresponsive', powerAttributes(), true);
      });
      listen(window, 'responsive', () => {
        if (!isMainWebContents(contents) || unresponsiveAt === null) return;
        const duration = now() - unresponsiveAt;
        unresponsiveAt = null;
        emit('app.window.responsive', { ...powerAttributes(), 'app.window.unresponsive_ms': duration });
      });
      listen(contents, 'did-finish-load', () => {
        if (isMainWebContents(contents)) emit('app.window.loaded', { ...powerAttributes(), ...loadAge() });
      });
      listen(contents, 'preload-error', (_event, _preloadPath, error) => {
        if (isMainWebContents(contents)) recordFailure({ source: 'preload_exception', errorType: error?.name });
      });
      listen(contents, 'did-start-loading', () => {
        if (!isMainWebContents(contents)) return;
        const attributes = powerAttributes();
        lastLoadAt = now();
        emit('app.window.load', attributes);
      });
      listen(contents, 'did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
        if (!isMainFrame || !isMainWebContents(contents)) return;
        emit('app.window.load_failed', {
          ...powerAttributes(),
          ...(Number.isSafeInteger(errorCode) ? { 'error.code': errorCode } : {}),
          'error.description': typeof errorDescription === 'string' && /^(?:net::)?ERR_[A-Z0-9_]+$/.test(errorDescription)
            ? errorDescription : 'load_failed',
        }, true);
      });
      listen(contents, 'render-process-gone', (_event, details) => {
        if (!isMainWebContents(contents)) return;
        unresponsiveAt = null;
        emit('app.window.renderer_gone', {
          ...powerAttributes(), 'renderer.reason': exitReason(details?.reason),
          ...(Number.isSafeInteger(details?.exitCode) ? { 'renderer.exit_code': details.exitCode } : {}),
        }, true);
      });
      // A closed window must not keep its (destroyed) object and handlers alive for the app lifetime.
      let own = [];
      listen(window, 'closed', () => {
        for (const cleanup of own) {
          cleanup();
          const index = listeners.indexOf(cleanup);
          if (index !== -1) listeners.splice(index, 1);
        }
        own = [];
      });
      own = listeners.slice(start);
    },
  };
}

module.exports = { createRuntimeTelemetry };
