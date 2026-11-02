// Single telemetry consent gate for performance collectors and observable callbacks.
// Main installs the check once at startup; it reads the same electron-store setting that the SDK bootstrap uses.
let consentCheck = () => false;

const setTelemetryConsentCheck = (check) => {
  consentCheck = typeof check === 'function' ? check : () => false;
};

const isTelemetryConsented = () => {
  try {
    return consentCheck() === true;
  } catch {
    return false;
  }
};

module.exports = { setTelemetryConsentCheck, isTelemetryConsented };
