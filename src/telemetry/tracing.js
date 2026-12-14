/**
* Minimal OpenTelemetry NodeSDK bootstrap for Electron main process.
* - Driven entirely by standard OTEL_* env variables.
* - No custom env normalization, no manual verification spans.
* - Keep OTLP transport and authentication in main.
*/
const isTwitchHost = (value) => {
  if (typeof value !== 'string') return false;
  const hostname = value.toLowerCase().replace(/\.?(?::\d+)?$/, '');
  return hostname === 'twitch.tv' || hostname.endsWith('.twitch.tv');
};

function createHttpInstrumentationConfig(collectorHosts, callbackPort = 17653) {
  return {
    // All requests on the dedicated OAuth listener are private, including ones
    // with an invalid path or Host header. Do not read the URL at all.
    ignoreIncomingRequestHook: (request) => request.socket.localPort === callbackPort,
    ignoreOutgoingRequestHook: (request) => {
      try {
        const host = request?.headers?.host || request?.hostname || '';
        const hostname = request?.hostname || request?.host || host;
        // Never start a span for Twitch auth, Helix, or the EventSub upgrade
        // (including reconnect URLs carrying an opaque query string).
        if (isTwitchHost(hostname) || isTwitchHost(host) || isTwitchHost(request?.headers?.Host)) return true;
        // Ignore OTLP exporter requests to prevent instrumentation loops.
        if (host.includes('otlp-gateway')) return true;
        if (host.includes('grafana.net')) return true;
        if (collectorHosts.has(hostname) || collectorHosts.has(hostname.replace(/:\d+$/, ''))) return true;
      } catch {}
      return false;
    },
  };
}

// Explicit binding keeps the copied runtime bootstrap and bundled main on the
// same authoritative health state; this file owns no second singleton.
module.exports = function initializeTracing({ telemetryHealth, createConsentExporter }) {
try {
  require('dotenv').config();
} catch {}

let telemetryStore;
const isExportEnabled = () => {
  try { return telemetryStore?.get('telemetry', { enabled: false })?.enabled === true; }
  catch { return false; }
};
telemetryHealth.setEnabledGetter(isExportEnabled);

// Check if telemetry is enabled in user settings
let telemetryEnabled = false;
try {
  const StoreMod = require('electron-store');
  const ElectronStore = StoreMod && StoreMod.default ? StoreMod.default : StoreMod;
  telemetryStore = new ElectronStore();
  const telemetrySettings = telemetryStore.get('telemetry', { enabled: false });
  telemetryEnabled = telemetrySettings.enabled === true;
  
  if (!telemetryEnabled) {
    console.log('[Telemetry] Telemetry disabled by user settings, skipping initialization');
    return null;
  }
} catch (error) {
  console.warn('[Telemetry] Could not check user settings:', error.message);
  return null;
}

// Only proceed with telemetry setup if enabled
if (telemetryEnabled) {
  // Best-effort resolver to handle AppImage and asar layouts
  // Tries normal require first, then falls back to app.asar.unpacked/node_modules
  function safeRequire(modName) {
  try {
    return require(modName);
  } catch (e1) {
    try {
      const path = require('path');
      const base = (process.resourcesPath || '').toString();
      if (base) {
        const candidate = path.join(base, 'app.asar.unpacked', 'node_modules', modName);
        return require(candidate);
      }
    } catch {}
    throw e1;
  }
}

  // Defer and guard all OpenTelemetry requires. In packaged builds (AppImage),
  // certain packaging layouts and asar can cause resolution issues. We avoid crashing the app
  // if any telemetry dependency is unavailable by bailing out gracefully.
  let NodeSDK,
    diag,
    DiagConsoleLogger,
    DiagLogLevel,
    OTLPTraceExporter,
    HttpInstrumentation,
    PeriodicExportingMetricReader,
    AggregationTemporality,
    InstrumentType,
    OTLPMetricExporter;
  let __otelReady = true;
  try {
    ({ NodeSDK } = safeRequire('@opentelemetry/sdk-node'));
    ({ diag, DiagConsoleLogger, DiagLogLevel } = safeRequire('@opentelemetry/api'));
    ({ OTLPTraceExporter } = safeRequire('@opentelemetry/exporter-trace-otlp-http'));
    ({ OTLPMetricExporter } = safeRequire('@opentelemetry/exporter-metrics-otlp-http'));
    ({ HttpInstrumentation } = safeRequire('@opentelemetry/instrumentation-http'));
    ({ PeriodicExportingMetricReader, AggregationTemporality, InstrumentType } = safeRequire('@opentelemetry/sdk-metrics'));
  } catch (requireErr) {
    console.error('[Telemetry] OpenTelemetry modules are not available, disabling telemetry:', requireErr?.message || requireErr);
    __otelReady = false;
  }

  const { isTelemetryConsented } = require('./consent');
  const { createConsentGatedMetricReader } = require('./metric-reader');
  return (() => {
   try {
    if (!__otelReady) {
    telemetryHealth.configure('main', { configured: false, reason: 'configuration_invalid' });
    return null;
  }
   if (process.env.OTEL_DIAG_LOG_LEVEL) {
     const level = DiagLogLevel[process.env.OTEL_DIAG_LOG_LEVEL.toUpperCase()] ?? DiagLogLevel.INFO;
     diag.setLogger(new DiagConsoleLogger(), level);
   }

   // NodeSDK's environment-driven metric readers honor none/otlp, protocol and
   // OTEL_METRIC_EXPORT_INTERVAL. Validate OTLP metrics just like the trace relay.
   if ((process.env.OTEL_METRICS_EXPORTER || '').split(',').map((value) => value.trim()).includes('otlp')) {
     const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
     const endpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ??
       (base ? `${base.replace(/\/$/, '')}/v1/metrics` : '');
     if (!endpoint) throw new Error('missing_metrics_endpoint');
     const url = new URL(endpoint);
     const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
     if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
       throw new Error('insecure_or_unsupported_metrics_endpoint');
     }
     const headers = process.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS ??
       process.env.OTEL_EXPORTER_OTLP_HEADERS;
     const hasAuth = (headers || '').split(',').some((entry) => {
       const index = entry.indexOf('=');
       return index > 0 && entry.slice(0, index).trim().toLowerCase() === 'authorization' &&
         entry.slice(index + 1).trim().length > 0;
     });
     if (headers === undefined || (!loopback && !hasAuth)) throw new Error('missing_metrics_auth_headers');
   }



  // Using manual HTTP instrumentation (auto-instrumentations removed for packaged builds)
  const collectorHosts = new Set([
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
  ].filter(Boolean).map((endpoint) => new URL(endpoint).hostname.replace(/^\[|\]$/g, '')));
  const instrumentations = [new HttpInstrumentation(createHttpInstrumentationConfig(collectorHosts))];
  console.log('[Telemetry] Using manual HTTP instrumentation');
    const classifyTraceResult = (result) => {
      if (result.code === 0) return 'none';
      if (Number.isInteger(result.error?.code) && result.error.code >= 400 ||
          result.error?.message === 'Export failed with retryable status') return 'receiver_rejected';
      if (['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH'].includes(result.error?.code) ||
          /timeout/i.test(result.error?.message || '')) return 'receiver_unavailable';
      return 'export_error';
    };

    // Metrics are opt-in: only an explicit OTEL_METRICS_EXPORTER=otlp exports them; packaged builds do not set it.
    // When on, they leave the process only while telemetry consent is on, checked at the exporter. The explicit
    // reader list (empty when off) stops NodeSDK from adding its own ungated env reader (see metric-reader.js).
    const otlpMetrics = (process.env.OTEL_METRICS_EXPORTER || '').split(',').map((value) => value.trim()).includes('otlp');
    const metricReaders = otlpMetrics ? [createConsentGatedMetricReader({
      PeriodicExportingMetricReader,
      AggregationTemporality,
      InstrumentType,
      exporter: new OTLPMetricExporter(),
      isConsented: isTelemetryConsented,
      exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 60000,
      exportTimeoutMillis: Number(process.env.OTEL_METRIC_EXPORT_TIMEOUT) || 30000,
    })] : [];

    // Resource attributes come from OTEL_RESOURCE_ATTRIBUTES, the OS type/version and a random instance ID. The host and
    // process detectors are left out: they add the computer name, machine ID, OS user name and home-folder paths.
    const { envDetector, osDetector, serviceInstanceIdDetector } = safeRequire('@opentelemetry/resources');
    // Exception events carry stack traces with install paths under the user's home folder; it is replaced by "~".
    // The ended span is shadowed for export, not modified.
    const home = require('os').homedir();
    const withoutHome = (span) => {
      if (!home || !span.events.some((event) => event.name === 'exception')) return span;
      const events = span.events.map((event) => event.name !== 'exception' ? event : {
        ...event,
        attributes: Object.fromEntries(Object.entries(event.attributes ?? {})
          .map(([key, value]) => [key, typeof value === 'string' ? value.split(home).join('~') : value])),
      });
      return Object.create(span, { events: { value: events, enumerable: true } });
    };
    const traceExporter = new OTLPTraceExporter();
    const sdk = new NodeSDK({
      traceExporter: createConsentExporter({
        export: (spans, done) => traceExporter.export(spans.map(withoutHome), done),
        forceFlush: () => traceExporter.forceFlush(),
        shutdown: () => traceExporter.shutdown(),
      }, {
        isEnabled: () => telemetryHealth.isEnabled(),
        onResult: result => telemetryHealth.recordResult('main', classifyTraceResult(result))
      }),
      metricReaders,
      resourceDetectors: [envDetector, osDetector, serviceInstanceIdDetector],
      instrumentations,
    });

     sdk.start();
     telemetryHealth.configure('main', { configured: true });

     const shutdown = async () => {
       try { await sdk.shutdown(); } catch {}
     };
     process.on('SIGTERM', shutdown);
     process.on('SIGINT', shutdown);
     process.on('exit', shutdown);

     return sdk;
   } catch (e) {
     telemetryHealth.configure('main', { configured: false, reason: 'configuration_invalid' });
     console.error('[OTEL]: NodeSDK bootstrap failed:', e?.stack || e?.message || e);
     return null;
   }
  })();
}
};

module.exports.createHttpInstrumentationConfig = createHttpInstrumentationConfig;