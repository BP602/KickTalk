// The Swiss log starts with both columns and the local meter, without changing other themes.
export const chatTimestampFormat = (settings) => settings?.customTheme?.current === "swiss"
  ? settings.customTheme.swissTimestampFormat ?? "hh:mm:ss"
  : settings?.general?.timestampFormat;

export const chatPerformanceEnabled = (settings) => settings?.customTheme?.current === "swiss"
  ? settings.customTheme.swissShowChatPerformance ?? true
  : settings?.chatrooms?.showChatPerformance ?? false;
