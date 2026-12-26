/* Telemetry bootstrap (NodeSDK OTLP -> Grafana Cloud)
   Simplified: map electron-vite MAIN_VITE_* envs to OTEL_* before starting SDK.
*/
import dotenv from "dotenv";
dotenv.config();

// Map MAIN_VITE_* (electron-vite main-scoped) into standard OTEL_* before SDK starts
try {
  // Note: when using electron-vite, MAIN_VITE_* are build-time embedded via import.meta.env
  const env = process.env;
  const mapFromImportMeta = (src, dest, runtimeBase) => {
    if (env[dest] === undefined && runtimeBase === undefined && import.meta.env[src] !== undefined) {
      env[dest] = import.meta.env[src];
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
} catch {}

const { app, shell, BrowserWindow, ipcMain, net, screen, session, Tray, Menu, dialog, Notification, safeStorage } = require("electron");
// Before telemetry initialization reads the consent setting below.
if (app.isPackaged && process.platform === "win32") {
  applyInstallerPreferences(store, join(dirname(process.execPath), "install-preferences.json"));
}
import { KickRealtimeController } from "./services/kickRealtime.cjs";
import { createKickRealtimeTelemetry } from "./services/kickRealtimeTelemetry.cjs";
import { createRuntimeTelemetry } from "./services/runtimeTelemetry.cjs";
import { createTwitchTelemetry } from "./services/twitchTelemetry.cjs";
import { createRealtimeSessionProvider } from "./services/kickRealtimeSession.cjs";
import { telemetryHealth, createConsentExporter, configurationReason } from "./services/telemetryHealth.cjs";
import { composeResourceAttributes } from "./services/telemetryResource.cjs";
const appVersion = app.getVersion();
// Fresh per app process; correlates power, navigation, HTTP and renderer traces without account or host identity.
const appSessionId = require('node:crypto').randomUUID();
// Resource detection happens during SDK startup, not after it.
process.env.OTEL_RESOURCE_ATTRIBUTES = composeResourceAttributes({
  existing: process.env.OTEL_RESOURCE_ATTRIBUTES,
  serviceName: process.env.OTEL_SERVICE_NAME,
  version: appVersion,
  sessionId: appSessionId,
});

// Use the same normalized runtime configuration for the SDK and renderer relay.
const getOtelRelayConfig = () => {
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    (base ? `${base.replace(/\/$/, '')}/v1/traces` : '');
  if (!endpoint) throw new Error('missing_endpoint');
  const url = new URL(endpoint);
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('insecure_or_unsupported_endpoint');
  }
  const headersRaw = process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ??
    process.env.OTEL_EXPORTER_OTLP_HEADERS;
  const headers = {};
  for (const entry of (headersRaw || '').split(',')) {
    const index = entry.indexOf('=');
    if (index <= 0) continue;
    const key = entry.slice(0, index).trim();
    const value = decodeURIComponent(entry.slice(index + 1).trim());
    if (key && value) headers[key] = value;
  }
  const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
  if (headersRaw === undefined || (!loopback && !hasAuth)) {
    throw new Error('missing_auth_headers');
  }
  return { url, headers };
};

// Validate the effective destination before starting any exporter.
try {
  getOtelRelayConfig();
  require('../telemetry/tracing.js')({ telemetryHealth, createConsentExporter });
} catch (error) {
  const reason = configurationReason(error);
  telemetryHealth.configure('main', { configured: false, reason });
  telemetryHealth.configure('renderer', { configured: false, reason });
  console.warn('[Telemetry] Invalid OTLP configuration, skipping initialization:', error.message);
}

// Create a quick manual span to verify traces flow at startup
try {
  const { trace } = require('@opentelemetry/api');
  const tracer = trace.getTracer('kicktalk-main');
  const span = tracer.startSpan('main_startup_boot');
  span.setAttribute('process.type', 'electron-main');
  span.setAttribute('node.env', process.env.NODE_ENV || 'unknown');
  span.addEvent('main_startup_boot:begin');

  // End the span on next tick to ensure it gets exported even on fast startup
  process.nextTick(() => {
    try {
      span.addEvent('main_startup_boot:end');
      span.end();
    } catch {}
  });
} catch (e) {
  console.warn('[Telemetry]: Failed to create startup span:', e?.message || e);
}

import { dirname, join } from "path";
import { applyInstallerPreferences } from "./utils/installerPreferences";
import { electronApp, optimizer } from "@electron-toolkit/utils";
import { setAutoUpdateEnabled, update } from "./utils/update";
import Store from "electron-store";
import store from "../../utils/config";
import { registerMainIpcHandlers } from "./ipcHandlers";
import { isDevToolsEnabled } from "./utils/devToolsEnv";
import { installImageRequestGuard } from "./services/imageRequestGuard.cjs";


// Initialize telemetry early if enabled
let initTelemetry = null;
let shutdownTelemetry = null;
let isTelemetryEnabled = () => false; // Default fallback

// Function to check telemetry settings from main process
const checkTelemetrySettings = () => {
  // Check user settings
  try {
    // Use the same store approach as elsewhere in the codebase
    const settings = store.get('telemetry', { enabled: false });
    return settings.enabled === true;
  } catch (error) {
    console.warn('[Telemetry]: Could not access settings store:', error.message);
    return false;
  }
};

try {
  // Legacy telemetry disabled: NodeSDK bootstrap runs at file start
  // Override the telemetry enabled check with our main process version
  isTelemetryEnabled = checkTelemetrySettings;

  // Initialization still occurs only at startup; runtime consent gates exporters.
  telemetryHealth.setEnabledGetter(checkTelemetrySettings);
} catch (error) {
  console.warn('[Telemetry]: Telemetry module skipped:', error.message);
}

// Telemetry IPC relay: renderer sends OTLP JSON to main; HTTPS or loopback-only HTTP.
// Bypasses renderer CORS and keeps network in a more trusted boundary; main validates/sanitizes payloads and blocks direct renderer outbound requests.
const isDev = process.env.NODE_ENV === "development";
// DevTools open automatically only when explicitly opted in with MAIN_VITE_KT_DEVTOOLS=1 (shell or .env).
// F12 toggles DevTools in development for every window regardless; production never auto-opens them.
const devToolsEnabled = isDevToolsEnabled(
  isDev,
  import.meta.env.MAIN_VITE_KT_DEVTOOLS ?? process.env.MAIN_VITE_KT_DEVTOOLS,
);
const iconPath = process.platform === "win32"
  ? join(__dirname, "../../resources/icons/win/KickTalk_v1.ico")
  : join(__dirname, "../../resources/icons/KickTalk_v1.png");


// Telemetry debug configuration for main process
const getTelemetryDebug = () => {
  try {
    // Check consolidated VITE_ vars first (available to all processes), then fall back to old vars
    return import.meta.env.VITE_TELEMETRY_DEBUG === 'true' ||
           import.meta.env.MAIN_VITE_TELEMETRY_DEBUG === 'true';
  } catch {
    return false;
  }
};

const getTelemetryLevel = () => {
  try {
    // Check consolidated VITE_ vars first (available to all processes), then fall back to old vars
    const level = import.meta.env.VITE_TELEMETRY_LEVEL ||
                  import.meta.env.MAIN_VITE_TELEMETRY_LEVEL ||
                  'NORMAL';
    return level.toUpperCase();
  } catch {
    return 'NORMAL';
  }
};

const shouldLogDebug = () => {
  return getTelemetryDebug() || getTelemetryLevel() === 'VERBOSE';
};

// Load metrics with fallback
let metrics = null;
try {
  // Legacy metrics moved: prefer the new helper from src/telemetry/metrics.js
  const metricsModule = require("../telemetry/metrics.js");
  // Expose helper API expected by the main process
  metrics = {
    incrementOpenWindows: metricsModule.MetricsHelper?.incrementOpenWindows || (() => {}),
    decrementOpenWindows: metricsModule.MetricsHelper?.decrementOpenWindows || (() => {}),
    recordSendOutcome: metricsModule.MetricsHelper?.recordSendOutcome || (() => {}),
    // API metrics
    recordAPIRequest: metricsModule.MetricsHelper?.recordAPIRequest || (() => {}),
    recordMessageReceived: metricsModule.MetricsHelper?.recordMessageReceived || (() => {}),
    recordRendererSnapshot: metricsModule.MetricsHelper?.recordRendererSnapshot || (() => {}),
    recordConnectionError: metricsModule.MetricsHelper?.recordConnectionError || (() => {}),
    recordReconnection: metricsModule.MetricsHelper?.recordReconnection || (() => {}),
    recordChatroomSwitch: metricsModule.MetricsHelper?.recordChatroomSwitch || (() => {}),
    startUserSession: metricsModule.MetricsHelper?.startUserSession || (() => {}),
    endUserSession: metricsModule.MetricsHelper?.endUserSession || (() => {}),
    recordUserAction: metricsModule.MetricsHelper?.recordUserAction || (() => {}),
    recordFeatureUsage: metricsModule.MetricsHelper?.recordFeatureUsage || (() => {}),
    recordChatEngagement: metricsModule.MetricsHelper?.recordChatEngagement || (() => {}),
    recordConnectionQuality: metricsModule.MetricsHelper?.recordConnectionQuality || (() => {}),
    getUserAnalyticsData: metricsModule.MetricsHelper?.getUserAnalyticsData || (() => ({})),
    // 7TV metrics
    recordSevenTVConnectionHealth: metricsModule.MetricsHelper?.recordSevenTVConnectionHealth || (() => {}),
    recordSevenTVWebSocketCreated: metricsModule.MetricsHelper?.recordSevenTVWebSocketCreated || (() => {}),
    recordSevenTVEmoteUpdate: metricsModule.MetricsHelper?.recordSevenTVEmoteUpdate || (() => {}),
    recordSevenTVEmoteChanges: metricsModule.MetricsHelper?.recordSevenTVEmoteChanges || (() => {}),
    // Performance monitoring methods
    recordStartupDuration: metricsModule.MetricsHelper?.recordStartupDuration || (() => {}),
    recordMessageParsingDuration: metricsModule.MetricsHelper?.recordMessageParsingDuration || (() => {}),
    recordEmoteSearchDuration: metricsModule.MetricsHelper?.recordEmoteSearchDuration || (() => {}),
    recordWebSocketConnectionDuration: metricsModule.MetricsHelper?.recordWebSocketConnectionDuration || (() => {}),
    getSLOTarget: metricsModule.MetricsHelper?.getSLOTarget || (() => {}),
    getAllSLOTargets: metricsModule.MetricsHelper?.getAllSLOTargets || (() => {}),
    updatePerformanceBudget: metricsModule.MetricsHelper?.updatePerformanceBudget || (() => {}),
    // Error monitoring methods
    recordError: metricsModule.MetricsHelper?.recordError || (() => {}),
    recordErrorRecovery: metricsModule.MetricsHelper?.recordErrorRecovery || (() => {}),
    executeWithRetry: metricsModule.MetricsHelper?.executeWithRetry || (async (op) => await op()),
    executeNetworkRequestWithRetry: metricsModule.MetricsHelper?.executeNetworkRequestWithRetry || (async (op) => await op()),
    executeWebSocketWithRetry: metricsModule.MetricsHelper?.executeWebSocketWithRetry || (async (op) => await op()),
    executeSevenTVWithRetry: metricsModule.MetricsHelper?.executeSevenTVWithRetry || (async (op) => await op()),
    getCircuitBreaker: metricsModule.MetricsHelper?.getCircuitBreaker || (() => ({})),
    getErrorStatistics: metricsModule.MetricsHelper?.getErrorStatistics || (() => ({})),
  };
} catch (error) {
  console.warn('[Telemetry]: Failed to load metrics helper:', error.message);
  // Fallback no-op metrics (Phase 4 methods)
  metrics = {
    incrementOpenWindows: () => {},
    decrementOpenWindows: () => {},
    recordSendOutcome: () => {},
    // API metrics no-op
    recordAPIRequest: () => {},
    recordMessageReceived: () => {},
    recordRendererSnapshot: () => {},
    recordConnectionError: () => {},
    recordReconnection: () => {},
    recordChatroomSwitch: () => {},
    // 7TV metrics no-ops
    recordSevenTVConnectionHealth: () => {},
    recordSevenTVWebSocketCreated: () => {},
    recordSevenTVEmoteUpdate: () => {},
    recordSevenTVEmoteChanges: () => {},
    // Performance monitoring no-ops
    recordStartupDuration: () => {},
    recordMessageParsingDuration: () => {},
    recordEmoteSearchDuration: () => {},
    recordWebSocketConnectionDuration: () => {},
    getSLOTarget: () => ({}),
    getAllSLOTargets: () => ({}),
    updatePerformanceBudget: () => {},
    // Error monitoring no-ops
    recordError: () => ({}),
    recordErrorRecovery: () => {},
    executeWithRetry: async (op) => await op(),
    executeNetworkRequestWithRetry: async (op) => await op(),
    executeWebSocketWithRetry: async (op) => await op(),
    executeSevenTVWithRetry: async (op) => await op(),
    getCircuitBreaker: () => ({}),
    getErrorStatistics: () => ({}),
    // User analytics no-ops
    startUserSession: () => ({}),
    endUserSession: () => {},
    recordUserAction: () => {},
    recordFeatureUsage: () => {},
    recordChatEngagement: () => {},
    recordConnectionQuality: () => {},
    getUserAnalyticsData: () => ({}),
    getUserActionTypes: () => ({}),
    // Performance budget no-ops
    monitorUIInteraction: () => 'good',
    monitorComponentRender: () => 'good',
    monitorWebSocketLatency: () => 'good',
    monitorMemoryUsage: () => 'good',
    monitorCPUUsage: () => 'good',
    monitorBundleSize: () => 'good',
    getPerformanceData: () => ({}),
    // Memory management no-ops
    cleanupOldSessions: () => ({ cleaned: 0, remaining: {} }),
    forceCleanupSessions: () => ({}),
    getAnalyticsMemoryStats: () => ({ total_estimated_bytes: 0 })
  };
}

// mainIpc is assigned once the IPC handlers are registered. The realtime controller and sampler reach the window through it.
let mainIpc = null;

// Shared performance sampler: per-role CPU/memory, NVIDIA GPU source and native window state.
// It starts only while telemetry consent is on and stops on opt-out or quit (store:set and before-quit).
let performanceSampler = { sync() {}, stop() {} };
try {
  const { performanceSink } = require("../telemetry/metrics.js");
  const { setTelemetryConsentCheck } = require("../telemetry/consent.js");
  const { createPerformanceSampler } = require("../telemetry/performance-sampler.js");
  const { createNvidiaSmiSource } = require("../telemetry/gpu-source.js");
  setTelemetryConsentCheck(isTelemetryEnabled);
  performanceSampler = createPerformanceSampler({
    getAppMetrics: () => app.getAppMetrics(),
    gpuSource: createNvidiaSmiSource(),
    getWindow: () => mainIpc?.getMainWindow() ?? null,
    sink: performanceSink,
    isEnabled: isTelemetryEnabled,
  });
} catch (error) {
  console.warn('[Telemetry]: Performance sampler unavailable:', error.message);
}


const authStore = new Store({
  fileExtension: "env",
  schema: {
    SESSION_TOKEN: {
      type: "string",
    },
    KICK_SESSION: {
      type: "string",
    },
  },
});

// Twitch has its own store, separate from the Kick credentials above; tokens in it are only ever written encrypted.
const twitchStore = new Store({ name: "twitch" });
// safeStorage is unusable before the app is ready; until then it reports unavailable and the session stays in memory.
const readySafeStorage = {
  isEncryptionAvailable: () => app.isReady() && safeStorage.isEncryptionAvailable(),
  getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend?.(),
  encryptString: (value) => safeStorage.encryptString(value),
  decryptString: (value) => safeStorage.decryptString(value),
};

const kickRealtime = new KickRealtimeController({
  getSession: createRealtimeSessionProvider(authStore),
  emit: (event) => mainIpc?.sendToMainRenderer("kick:realtime:event", event),
  telemetry: createKickRealtimeTelemetry({ isEnabled: isTelemetryEnabled }),
});

// Main-owned operational events share consent, power context and the app process-session identity.
const runtimeTelemetry = createRuntimeTelemetry({
  getMainWindow: () => mainIpc?.getMainWindow() ?? null,
  isEnabled: isTelemetryEnabled,
  sessionId: appSessionId,
  onFailure: (source, type) => metrics.recordError(Object.assign(new Error(source), { name: type }), {
    component: source, operation: 'runtime_failure',
  }),
});

// Twitch failure diagnostics share consent, power context and the session identity with runtime telemetry.
const twitchTelemetry = createTwitchTelemetry({
  isEnabled: isTelemetryEnabled,
  sessionId: appSessionId,
  powerAttributes: runtimeTelemetry.powerAttributes,
  recordSendOutcome: metrics.recordSendOutcome,
});

ipcMain.setMaxListeners(100);

// Window state and the IPC handlers live in ipcHandlers.js. Electron objects and telemetry are injected here.
mainIpc = registerMainIpcHandlers({
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  ipcMain,
  net,
  screen,
  session,
  shell,
  store,
  authStore,
  safeStorage: readySafeStorage,
  twitchStore,
  kickRealtime,
  metrics,
  performanceSampler,
  runtimeTelemetry,
  twitchTelemetry,
  isTelemetryEnabled,
  shutdownTelemetry,
  shouldLogDebug,
  getOtelRelayConfig,
  setAutoUpdateEnabled,
  appVersion,
  appSessionId,
  isDev,
  devToolsEnabled,
  iconPath,
  mainDir: __dirname,
});

app.on("before-quit", () => {
  runtimeTelemetry.recordShutdown();
  kickRealtime.close();
  performanceSampler.stop();
  runtimeTelemetry.stop();
});

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  // Before any window: link previews load images from URLs in chat, which must not reach the local network.
  installImageRequestGuard({ session: session.defaultSession, devUrl: isDev ? process.env.ELECTRON_RENDERER_URL : undefined });
  performanceSampler.sync();
  // powerMonitor is unavailable before the ready event.
  runtimeTelemetry.start(require("electron").powerMonitor, app, process);
  // A resume can fire without any renderer `online` event; prompt one realtime
  // attempt. The controller rate-limits prompts and respects Retry-After floors.
  const powerMonitor = require("electron").powerMonitor;
  powerMonitor?.on?.("resume", () => kickRealtime.promptRecovery());
  // IPC relay handles renderer telemetry - no proxy needed

  mainIpc.createTray();

  // Set the icon for the app
  if (process.platform === "win32") {
    app.setAppUserModelId(process.execPath);
  }

  // Set app user model id for windows
  electronApp.setAppUserModelId("com.kicktalk.app");

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on("browser-window-created", (_, window) => {
    optimizer.watchWindowShortcuts(window);
    runtimeTelemetry.watchWindow(window);
  });

  // IPC test
  ipcMain.on("ping", () => console.log("pong"));

  mainIpc.createWindow();

  // Initialize auto-updater
  update(mainIpc.getMainWindow());

  app.on("activate", function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) mainIpc.createWindow();
  });

  // Set up local shortcuts instead of global ones
  mainIpc.setupLocalShortcuts();
});

