import "./assets/styles/main.scss";
import "./assets/styles/components/CarbonChat.scss";

import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { recordRuntimeFailure } from "./telemetry/runtimeFailures";

// Load telemetry only after the preload script has finished initializing
const loadTelemetry = () => import("./telemetry/webTracing").catch((error) => {
  recordRuntimeFailure('renderer_telemetry', error);
});

// Attach when the preload bridge is available and ready; avoid eager fallback
const attachWhenPreloadReady = () => {
  const api = window.preload;
  if (api?.isReady?.()) {
    loadTelemetry();
    return true;
  }
  if (api?.onReady) {
    api.onReady(() => {
      loadTelemetry();
    });
    return true;
  }
  return false;
};

if (!attachWhenPreloadReady()) {
  // Poll briefly until the bridge is injected
  const start = Date.now();
  const timer = setInterval(() => {
    if (attachWhenPreloadReady()) {
      clearInterval(timer);
    } else if (Date.now() - start > 5000) {
      // As a last resort after 5s, still defer import to avoid racing settings
      clearInterval(timer);
      loadTelemetry();
    }
  }, 25);
}

// Global error handlers for automatic telemetry reporting
window.addEventListener('error', (event) => {
  recordRuntimeFailure('renderer_exception', event.error);
});

window.addEventListener('unhandledrejection', (event) => {
  recordRuntimeFailure('renderer_rejection', event.reason);
});

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
