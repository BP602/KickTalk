// Swiss and Console start with the full-seconds log; other themes keep the general setting.
export const chatTimestampFormat = (settings) => {
  const theme = settings?.customTheme;
  if (theme?.current === "swiss") return theme.swissTimestampFormat ?? "hh:mm:ss";
  if (theme?.current === "console") return theme.consoleTimestampFormat ?? "hh:mm:ss";
  return settings?.general?.timestampFormat;
};

// Live once any platform is live; offline only once every platform is known to be offline; otherwise unknown.
export const combinedLive = (...states) =>
  states.includes(true) ? true : states.length > 0 && states.every((state) => state === false) ? false : undefined;

export const chatPerformanceEnabled = (settings) => settings?.customTheme?.current === "swiss"
  ? settings.customTheme.swissShowChatPerformance ?? true
  : settings?.chatrooms?.showChatPerformance ?? false;
