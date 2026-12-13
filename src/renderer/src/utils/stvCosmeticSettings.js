// A user's 7TV style (`{ badge, paint }`, anything else it carries is kept) as the `sevenTV.paints` and `sevenTV.badges`
// settings allow it. Both are on unless set to `false`. Returns `userStyle` itself when nothing is stripped, so memos keyed
// on it keep their identity.
export function applyStvCosmeticSettings(userStyle, sevenTV) {
  if (!userStyle) return userStyle;

  const dropPaint = sevenTV?.paints === false && userStyle.paint != null;
  const dropBadge = sevenTV?.badges === false && userStyle.badge != null;
  if (!dropPaint && !dropBadge) return userStyle;

  const style = { ...userStyle };
  if (dropPaint) delete style.paint;
  if (dropBadge) delete style.badge;
  return style;
}
