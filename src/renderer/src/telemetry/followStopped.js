const distanceRange = (px) => (px < 250 ? "100_249" : px < 500 ? "250_499" : px < 1000 ? "500_999" : "1000_up");

// Only fixed categories leave the renderer. Main checks consent and limits repeats.
export const reportFollowStopped = (cause, distance, list) =>
  window.app?.telemetry?.recordFollowStopped?.({ cause, distance: distanceRange(distance), list });
