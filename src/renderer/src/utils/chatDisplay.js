// The Swiss log starts with both columns and the local meter, without changing other themes.
export const chatTimestampFormat = (settings) => settings?.customTheme?.current === "swiss"
  ? settings.customTheme.swissTimestampFormat ?? "hh:mm:ss"
  : settings?.general?.timestampFormat;

// Live once any platform is live; offline only once every platform is known to be offline; otherwise unknown.
export const combinedLive = (...states) =>
  states.includes(true) ? true : states.length > 0 && states.every((state) => state === false) ? false : undefined;

export const chatPerformanceEnabled = (settings) => settings?.customTheme?.current === "swiss"
  ? settings.customTheme.swissShowChatPerformance ?? true
  : settings?.chatrooms?.showChatPerformance ?? false;
