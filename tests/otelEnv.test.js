import { describe, expect, it } from "vitest";
import { applyCompiledOtelEnv } from "../src/main/utils/otelEnv.js";

const ENDPOINT = "https://otlp.example.test/otlp";
const HEADERS = "Authorization=Basic synthetic";
// What the release workflow compiles in: secrets that do not exist become empty strings.
const release = {
  MAIN_VITE_OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
  MAIN_VITE_OTEL_EXPORTER_OTLP_HEADERS: HEADERS,
  MAIN_VITE_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
  MAIN_VITE_OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
  MAIN_VITE_OTEL_DEPLOYMENT_ENV: "production",
};
const apply = (env, compiled = release) => {
  applyCompiledOtelEnv(env, compiled);
  return env;
};

describe("compiled OpenTelemetry settings", () => {
  it("uses the unified endpoint and headers when the traces secrets are not set", () => {
    const env = apply({});
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(ENDPOINT);
    expect(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
    expect(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBe(HEADERS);
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toContain("deployment.environment=production");
  });

  it("keeps a traces endpoint that is set", () => {
    const traces = "https://traces.example.test/v1/traces";
    expect(apply({}, { ...release, MAIN_VITE_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: traces }).OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe(traces);
  });

  it("never sends compiled credentials to an endpoint chosen at run time", () => {
    const env = apply({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OTEL_EXPORTER_OTLP_HEADERS: "" });
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://127.0.0.1:4318");
    expect(JSON.stringify(env)).not.toContain("synthetic");
  });
});
