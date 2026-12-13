// Pane sizes for the chat page: the main panel followed by the split panes, as percentages of the
// panel group. A layout is { keys, sizes }: keys[0] is MAIN_PANE_KEY and the rest are paneKey(roomId).

export const MAIN_PANE_KEY = "main";
export const paneKey = (chatroomId) => `split-${chatroomId}`;

// Narrowest a pane may get before the pane area scrolls sideways instead.
export const MIN_PANE_WIDTH_PX = 200;

// Main panel share when the first split opens without a previous layout.
const DEFAULT_MAIN_SHARE = 60;

const defaultSizes = (count) =>
  count === 1 ? [100] : [DEFAULT_MAIN_SHARE, ...Array(count - 1).fill((100 - DEFAULT_MAIN_SHARE) / (count - 1))];

// Sizes for `keys`, carried over from `previous`:
// - a removed pane's space goes to its nearest surviving neighbours, half each when there are two;
// - the main panel keeps its share when panes are added, and the existing splits shrink
//   proportionally to make room for the new ones, each new pane taking an equal share.
export const nextPaneSizes = (previous, keys) => {
  if (keys.length === 1) return [100];
  if (!previous || previous.keys.length !== previous.sizes.length || previous.keys[0] !== MAIN_PANE_KEY) {
    return defaultSizes(keys.length);
  }

  const wanted = new Set(keys);
  const sizes = [...previous.sizes];
  const survives = previous.keys.map((key) => wanted.has(key));

  previous.keys.forEach((_, index) => {
    if (survives[index]) return;
    let left = index - 1;
    while (left >= 0 && !survives[left]) left--;
    let right = index + 1;
    while (right < sizes.length && !survives[right]) right++;
    const neighbours = [left, right].filter((n) => n >= 0 && n < sizes.length);
    neighbours.forEach((n) => {
      sizes[n] += sizes[index] / neighbours.length;
    });
    sizes[index] = 0;
  });

  const kept = new Map();
  previous.keys.forEach((key, index) => {
    if (survives[index]) kept.set(key, sizes[index]);
  });

  const added = keys.filter((key) => !kept.has(key)).length;
  if (added === 0) return keys.map((key) => kept.get(key));

  const keptSplits = kept.size - 1;
  const mainShare = keptSplits === 0 ? DEFAULT_MAIN_SHARE : kept.get(MAIN_PANE_KEY);
  const region = 100 - mainShare;
  const scale = keptSplits / (keptSplits + added);
  const newShare = region / (keptSplits + added);

  return keys.map((key) => {
    if (key === MAIN_PANE_KEY) return mainShare;
    return kept.has(key) ? kept.get(key) * scale : newShare;
  });
};

// Rooms that trade places keep the slots and sizes: a room moving into a pane takes that pane's size.
// `b` need not be in the layout, e.g. the main room moving into a split.
export const swapPaneKeys = (layout, a, b) =>
  layout
    ? { ...layout, keys: layout.keys.map((key) => (key === a ? b : key === b ? a : key)) }
    : layout;

// Sizes after double-clicking the divider at `handleIndex`: the two panes beside it share their
// combined size evenly and the others keep theirs.
export const evenNeighbourSizes = (sizes, handleIndex) => {
  const next = [...sizes];
  const half = (sizes[handleIndex] + sizes[handleIndex + 1]) / 2;
  next[handleIndex] = half;
  next[handleIndex + 1] = half;
  return next;
};

// Minimum pane size in percent so no pane gets narrower than MIN_PANE_WIDTH_PX in a group of
// `groupWidth` px holding `count` panes separated by `handleWidth` px resize handles.
export const minPaneSizePercent = (groupWidth, count, handleWidth) => {
  if (count < 2 || !groupWidth) return 0;
  const panelArea = groupWidth - (count - 1) * handleWidth;
  return Math.min(100 / count, (MIN_PANE_WIDTH_PX * 100) / panelArea);
};

const LAYOUT_STORAGE_KEY = "splitPaneLayout";

// { mainChatroomId, keys, sizes } saved by the chat page, or null.
export const readSavedLayout = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY));
    if (!Array.isArray(saved?.keys) || !Array.isArray(saved?.sizes) || saved.keys.length !== saved.sizes.length) {
      return null;
    }
    return saved;
  } catch {
    return null;
  }
};

export const saveLayout = (mainChatroomId, layout) => {
  localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ mainChatroomId, ...layout }));
};
