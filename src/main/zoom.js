// Zoom limits and arithmetic for the main window. Pure so the math runs without Electron.
export const MIN_ZOOM_FACTOR = 0.8;
export const MAX_ZOOM_FACTOR = 1.5;
export const ZOOM_STEP = 0.1;
export const DEFAULT_ZOOM_FACTOR = 1;

// Clamps to the supported range and rounds to one decimal so repeated steps never drift.
// Returns null for anything that is not a finite number.
export const normalizeZoomFactor = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const clamped = Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, value));
  return Math.round(clamped * 10) / 10;
};

// Next zoom level one step in the given direction ("in" or "out") from the current factor.
export const stepZoomFactor = (current, direction) => {
  const base = normalizeZoomFactor(current) ?? DEFAULT_ZOOM_FACTOR;
  return normalizeZoomFactor(base + (direction === "in" ? ZOOM_STEP : -ZOOM_STEP));
};

// Electron reports either "=" or "+" for the zoom-in key, depending on Shift and keyboard layout.
export const getZoomShortcutAction = ({ key, control, meta }) => {
  if (!control && !meta) return null;
  switch (key) {
    case "=":
    case "+": return "in";
    case "-": return "out";
    case "0": return "reset";
    default: return null;
  }
};
