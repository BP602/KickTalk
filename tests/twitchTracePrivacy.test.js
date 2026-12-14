import { once } from "node:events";
import { createRequire } from "node:module";
import { SpanKind } from "@opentelemetry/api";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { AlwaysOnSampler, InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { createHttpInstrumentationConfig } = require("../src/telemetry/tracing.js");
const { createConsentExporter } = require("../src/main/services/telemetryHealth.cjs");
const collectorHosts = new Set(["collector.example.test"]);

it("ignores incoming traffic based on the dedicated callback socket, not the request URL or Host", () => {
  const { ignoreIncomingRequestHook } = createHttpInstrumentationConfig(collectorHosts);
  expect(
    ignoreIncomingRequestHook({
      socket: { localPort: 17653 },
      url: "/invalid?code=fixture-code&state=fixture-state",
      headers: { host: "wrong.example.test" },
    }),
  ).toBe(true);
  expect(
    ignoreIncomingRequestHook({
      socket: { localPort: 8765 },
      url: "/twitch/callback",
      headers: { host: "localhost:17653" },
    }),
  ).toBe(false);
});

it.each([
  { hostname: "otlp-gateway.example.test" },
  { headers: { host: "otlp-prod.grafana.net" } },
  { host: "collector.example.test:4318" },
])("preserves the OTLP exclusion for %j", (options) => {
  const { ignoreOutgoingRequestHook } = createHttpInstrumentationConfig(collectorHosts);
  expect(ignoreOutgoingRequestHook(options)).toBe(true);
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function send(request, ...options) {
  return new Promise((resolve, reject) => {
    const req = request(...options, (res) => {
      res.once("error", reject);
      res.once("end", resolve);
      res.resume();
    });
    req.once("error", reject);
    req.end();
  });
}

it("exports no OAuth, Helix or EventSub spans with consent on, and no spans with consent off", async () => {
  const { createServer, request: uninstrumentedRequest } = require("node:http");
  const callback = createServer((req, res) => {
    res.statusCode = req.url.startsWith("/twitch/callback?") ? 204 : 404;
    res.end();
  });
  const ordinary = createServer((_req, res) => res.end());
  let enabled = true;
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [
      new SimpleSpanProcessor({
        exporter: createConsentExporter(exporter, { isEnabled: () => enabled }),
      }),
    ],
  });
  let instrumentation;
  try {
    const callbackPort = await listen(callback);
    const ordinaryPort = await listen(ordinary);
    instrumentation = new HttpInstrumentation(createHttpInstrumentationConfig(collectorHosts, callbackPort));
    instrumentation.setTracerProvider(provider);
    const { request } = require("node:http");
    // Resolve every synthetic hostname to the fixture. No external DNS or service calls.
    const local = { agent: false, family: 4, lookup: (_host, _options, done) => done(null, "127.0.0.1", 4) };
    const returnFromBrowser = (path, headers) =>
      send(uninstrumentedRequest, {
        ...local,
        hostname: "127.0.0.1",
        port: callbackPort,
        path,
        headers,
      });
    await returnFromBrowser("/twitch/callback?code=fixture-code&state=fixture-state");
    await returnFromBrowser("/invalid?code=fixture-code&state=fixture-state", { host: "wrong.example.test" });
    await send(request, `http://id.twitch.tv:${callbackPort}/oauth2/validate`, {
      ...local,
      headers: { authorization: "Bearer fixture-token" },
    });
    await send(request, new URL(`http://api.twitch.tv:${callbackPort}/helix/chat/messages?broadcaster_id=1234`), local);
    for (const [host, path] of [
      ["eventsub.wss.twitch.tv", "/ws"],
      ["EVENTSUB.WSS.TWITCH.TV.", "/ws?reconnect=fixture-ticket"],
    ]) {
      await send(request, { ...local, host, port: callbackPort, path });
    }
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toEqual([]);

    const sendOrdinary = () => send(request, { ...local, hostname: "not-twitch.tv", port: ordinaryPort });
    await sendOrdinary();
    await provider.forceFlush();
    expect(
      exporter
        .getFinishedSpans()
        .map(({ kind }) => kind)
        .sort(),
    ).toEqual([SpanKind.SERVER, SpanKind.CLIENT]);

    exporter.reset();
    enabled = false;
    await sendOrdinary();
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toEqual([]);
  } finally {
    instrumentation?.disable();
    await Promise.all([
      provider.shutdown(),
      new Promise((resolve) => callback.close(resolve)),
      new Promise((resolve) => ordinary.close(resolve)),
    ]);
  }
});
