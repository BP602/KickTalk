// Swiss, Console and Liquid Glass pick their own default timestamp format; other themes use the general setting.
export const chatTimestampFormat = (settings) => {
  const customTheme = settings?.customTheme;
  switch (customTheme?.current) {
    case "swiss":
      return customTheme.swissTimestampFormat ?? "hh:mm:ss";
    case "console":
      return customTheme.consoleTimestampFormat ?? "hh:mm:ss";
    case "liquid-glass":
      return customTheme.liquidGlassTimestampFormat ?? "hh:mm";
    default:
      return settings?.general?.timestampFormat;
  }
};

// Live once any platform is live; offline only once every platform is known to be offline; otherwise unknown.
export const combinedLive = (...states) =>
  states.includes(true) ? true : states.length > 0 && states.every((state) => state === false) ? false : undefined;

export const chatPerformanceEnabled = (settings) => settings?.customTheme?.current === "swiss"
  ? settings.customTheme.swissShowChatPerformance ?? true
  : settings?.chatrooms?.showChatPerformance ?? false;
