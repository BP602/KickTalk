// Fills in the OpenTelemetry variables from the values compiled into the app (`import.meta.env`). A value set at run time
// wins. Has to run before the SDK is loaded.
export function applyCompiledOtelEnv(env, compiled) {
  // Note: when using electron-vite, MAIN_VITE_* are build-time embedded via import.meta.env
  const mapFromImportMeta = (src, dest, runtimeBase) => {
    // An empty value is a build secret that was not set. It must not hide the unified setting.
    if (env[dest] === undefined && runtimeBase === undefined && compiled[src]) {
      env[dest] = compiled[src];
    }
  };
  // A runtime unified override also supersedes compiled per-signal defaults.
  const runtimeEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const runtimeHeaders = env.OTEL_EXPORTER_OTLP_HEADERS;
  for (const signal of ['TRACES', 'METRICS']) {
    mapFromImportMeta(`MAIN_VITE_OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`, `OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`, runtimeEndpoint);
    mapFromImportMeta(`MAIN_VITE_OTEL_EXPORTER_OTLP_${signal}_HEADERS`, `OTEL_EXPORTER_OTLP_${signal}_HEADERS`, runtimeHeaders);
  }
  mapFromImportMeta("MAIN_VITE_OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT");
  mapFromImportMeta("MAIN_VITE_OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_HEADERS");
  // SDK HTTP exporters merge unified and signal headers, even when a signal
  // override is explicitly empty. Materialize the effective headers per signal
  // so loopback exports cannot inherit compiled Cloud credentials.
  if (env.OTEL_EXPORTER_OTLP_HEADERS !== undefined) {
    for (const signal of ['TRACES', 'METRICS', 'LOGS']) {
      const key = `OTEL_EXPORTER_OTLP_${signal}_HEADERS`;
      if (env[key] === undefined) env[key] = env.OTEL_EXPORTER_OTLP_HEADERS;
    }
    env.OTEL_EXPORTER_OTLP_HEADERS = '';
  }
  mapFromImportMeta("MAIN_VITE_OTEL_DIAG_LOG_LEVEL", "OTEL_DIAG_LOG_LEVEL");
  mapFromImportMeta("MAIN_VITE_OTEL_DEPLOYMENT_ENV", "OTEL_DEPLOYMENT_ENV");
  // Optional: allow MAIN_VITE_OTEL_SERVICE_NAME to override service.name
  mapFromImportMeta("MAIN_VITE_OTEL_SERVICE_NAME", "OTEL_SERVICE_NAME");

  // If you want to push deployment env into resource attributes, set OTEL_RESOURCE_ATTRIBUTES accordingly.
  if (!env.OTEL_RESOURCE_ATTRIBUTES) {
    const attrs = [];
    if (env.OTEL_SERVICE_NAME) attrs.push(`service.name=${env.OTEL_SERVICE_NAME}`);
    if (env.OTEL_DEPLOYMENT_ENV) attrs.push(`deployment.environment=${env.OTEL_DEPLOYMENT_ENV}`);
    if (attrs.length) env.OTEL_RESOURCE_ATTRIBUTES = attrs.join(",");
  }
}
