import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';
import {
  evenNeighbourSizes,
  MAIN_PANE_KEY,
  minPaneSizePercent,
  nextPaneSizes,
  paneKey,
  swapPaneKeys,
} from '../src/renderer/src/utils/splitPaneLayout';

const sum = (sizes) => sizes.reduce((a, b) => a + b, 0);

describe('pane sizes', () => {
  const dragged = { keys: [MAIN_PANE_KEY, paneKey(2)], sizes: [80, 20] };

  it('keeps the main share when a split is added and shrinks the other splits proportionally', () => {
    const sizes = nextPaneSizes(dragged, [MAIN_PANE_KEY, paneKey(2), paneKey(3)]);
    expect(sizes).toEqual([80, 10, 10]);

    const three = { keys: [MAIN_PANE_KEY, paneKey(2), paneKey(3)], sizes: [50, 35, 15] };
    const four = nextPaneSizes(three, [...three.keys, paneKey(4)]);
    expect(four[0]).toBe(50);
    expect(four[1] / four[2]).toBeCloseTo(35 / 15);
    expect(sum(four)).toBeCloseTo(100);
  });

  it('gives a removed pane to its neighbours and leaves the others alone', () => {
    const layout = { keys: [MAIN_PANE_KEY, paneKey(2), paneKey(3), paneKey(4)], sizes: [40, 30, 20, 10] };
    expect(nextPaneSizes(layout, [MAIN_PANE_KEY, paneKey(2), paneKey(4)])).toEqual([40, 40, 20]);
    expect(nextPaneSizes(layout, [MAIN_PANE_KEY, paneKey(2), paneKey(3)])).toEqual([40, 30, 30]);
    // Closing main promotes the first split: its slot is removed and main keeps the panel.
    expect(nextPaneSizes(layout, [MAIN_PANE_KEY, paneKey(3), paneKey(4)])).toEqual([55, 35, 10]);
    expect(nextPaneSizes(dragged, [MAIN_PANE_KEY])).toEqual([100]);
  });

  it('keeps the slot sizes when rooms trade places', () => {
    const swapped = swapPaneKeys(dragged, paneKey(2), paneKey(1));
    expect(nextPaneSizes(swapped, [MAIN_PANE_KEY, paneKey(1)])).toEqual([80, 20]);

    const three = { keys: [MAIN_PANE_KEY, paneKey(2), paneKey(3)], sizes: [50, 35, 15] };
    const traded = swapPaneKeys(three, paneKey(2), paneKey(3));
    expect(nextPaneSizes(traded, [MAIN_PANE_KEY, paneKey(3), paneKey(2)])).toEqual([50, 35, 15]);
  });

  it('evens out only the two panes beside a double-clicked divider', () => {
    expect(evenNeighbourSizes([80, 20], 0)).toEqual([50, 50]);
    expect(evenNeighbourSizes([40, 45, 15], 1)).toEqual([40, 30, 30]);
  });

  it('opens the first split at the default share', () => {
    expect(nextPaneSizes(null, [MAIN_PANE_KEY, paneKey(2)])).toEqual([60, 40]);
    expect(nextPaneSizes({ keys: [MAIN_PANE_KEY], sizes: [100] }, [MAIN_PANE_KEY, paneKey(2)])).toEqual([60, 40]);
  });

  it('floors panes at 200 px and never asks for more than an equal share', () => {
    // 1200 px, 4 panes, 3 handles of 4 px: 200 px of 1188 px.
    expect(minPaneSizePercent(1200, 4, 4)).toBeCloseTo((200 * 100) / 1188);
    // A 480 px window grows the group to its minimum width, where every pane is exactly 200 px.
    expect(minPaneSizePercent(4 * 200 + 3 * 4, 4, 4)).toBe(25);
    expect(minPaneSizePercent(0, 4, 4)).toBe(0);
    expect(minPaneSizePercent(1200, 1, 4)).toBe(0);
  });
});

describe('split pane store', () => {
  let useChatStore;
  let storage;

  const rooms = [1, 2, 3, 4, 5].map((id) => ({ id, username: `channel-${id}` }));
  const message = (id) => ({ id: `m-${id}`, type: 'message', content: 'hi', sender: { id: 9, username: 'viewer' } });
  const unread = (chatroomId) => useChatStore.getState().getUnreadMessageCount(chatroomId);

  const loadStore = async (saved = {}) => {
    storage = new Map(Object.entries({ chatrooms: JSON.stringify(rooms), chatrooms_version: '2', ...saved }));
    vi.stubGlobal('localStorage', {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    });
    ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  };

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('window', {
      location: { pathname: '/fixture.html' },
      app: { store: { get: vi.fn(async () => ({})) }, logs: { add: vi.fn() }, telemetry: { recordError: vi.fn() } },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('treats messages in a visible split room as read until the split closes', async () => {
    await loadStore();
    const store = useChatStore.getState();
    store.setCurrentChatroom(1);
    store.addToSplitPane(2);

    store.addMessage(2, message(1));
    store.addMessage(3, message(2));
    expect(unread(2)).toBe(0);
    expect(unread(3)).toBe(1);

    store.removeFromSplitPane(2);
    store.addMessage(2, message(3));
    expect(unread(2)).toBe(1);
  });

  it('does not open the main room in a split', async () => {
    await loadStore();
    const store = useChatStore.getState();
    store.setCurrentChatroom(1);
    store.addToSplitPane(1);
    store.addToSplitPane(2);
    expect(useChatStore.getState().splitPaneChatrooms).toEqual([2]);
  });

  it('swaps a room into the split slot of the room it replaces', async () => {
    await loadStore();
    const store = useChatStore.getState();
    store.setCurrentChatroom(1);
    store.addToSplitPane(2);
    store.addToSplitPane(3);
    store.replaceInSplitPane(2, 1);
    expect(useChatStore.getState().splitPaneChatrooms).toEqual([1, 3]);

    // A replacement already in another split trades slots instead of showing twice; a gone one frees the slot.
    store.replaceInSplitPane(1, 3);
    expect(useChatStore.getState().splitPaneChatrooms).toEqual([3, 1]);
    store.replaceInSplitPane(3, 99);
    expect(useChatStore.getState().splitPaneChatrooms).toEqual([1]);
  });

  it('saves any number of splits and restores only rooms that still exist', async () => {
    await loadStore();
    const store = useChatStore.getState();
    for (const id of [4, 2, 3, 5]) store.addToSplitPane(id);
    expect(JSON.parse(storage.get('splitPaneChatrooms'))).toEqual([4, 2, 3, 5]);

    vi.resetModules();
    await loadStore({ splitPaneChatrooms: JSON.stringify([4, 42, 4, 2, 3, 5]) });
    expect(useChatStore.getState().splitPaneChatrooms).toEqual([4, 2, 3, 5]);

    vi.resetModules();
    await loadStore({ splitPaneChatrooms: '{not json' });
    expect(useChatStore.getState().splitPaneChatrooms).toEqual([]);
  });
});
