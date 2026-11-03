// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Node's experimental localStorage shadows jsdom's and is unusable here, so the store gets an in-memory one.
vi.hoisted(() => {
  const values = new Map();
  const storage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  }
});
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import EmoteDialogs from '../src/renderer/src/components/Chat/Input/EmoteDialogs';
import User from '../src/renderer/src/components/Dialogs/User';

// Keep unrelated startup services and heavy children out of these rendering tests.
vi.mock('../utils/fetchQueue', () => ({ default: vi.fn() }));
vi.mock('../utils/services/connectionManager', () => ({ default: vi.fn() }));
vi.mock('../src/renderer/src/providers/CosmeticsProvider', () => ({ default: vi.fn() }));
vi.mock('../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn() }));
vi.mock('../src/renderer/src/components/Chat/hooks/useAllStvEmotes', () => ({ useAllStvEmotes: () => [] }));
vi.mock('../src/renderer/src/components/Cosmetics/EmoteImage', () => ({ default: () => null }));
vi.mock('../src/renderer/src/components/Messages/Message', () => ({ default: () => null }));
vi.mock('../src/renderer/src/components/Cosmetics/Badges', () => ({
  KickBadges: () => null,
  KickTalkBadges: () => null,
  StvBadges: () => null,
}));

const dead = 'https://fixture.invalid/profile-old.webp';
const defaultProfilePicture = 'https://kick.com/img/default-profile-pictures/default2.jpeg';

beforeEach(() => {
  localStorage.clear();
  // jsdom has no IntersectionObserver; the emote sections only use it to lazy-load more rows.
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  delete window.app;
});

it('falls back to the default user icon in the emote picker when a channel icon URL fails', () => {
  const room = {
    id: 1,
    slug: 'fixture-room',
    displayName: 'Fixture Room',
    streamerData: { id: 1, slug: 'fixture-room', user: { username: 'fixture', profile_pic: dead } },
    userChatroomInfo: {},
    channel7TVEmotes: [],
    emotes: [
      {
        name: 'channel_set',
        user: { username: 'fixture', profile_pic: dead },
        emotes: [{ id: 'fixture-emote', name: 'FixtureEmote' }],
      },
    ],
  };
  act(() => useChatStore.setState({ chatrooms: [room] }));

  render(<EmoteDialogs chatroomId={1} handleEmoteClick={() => {}} userChatroomInfo={{}} />);
  fireEvent.click(document.querySelector('.kickEmoteButton'));

  const icon = screen.getByAltText('Fixture Room');
  expect(icon.getAttribute('src')).toBe(dead);
  fireEvent.error(icon);

  expect(screen.queryByAltText('Fixture Room')).toBeNull();
  expect(screen.getByLabelText('Channel Emotes')).toBeTruthy();
});

it('falls back to the default profile picture in the user dialog when the profile picture URL fails', async () => {
  let deliverDialogData;
  window.app = {
    store: { get: async () => ({}) },
    logs: { get: async () => [], onUpdate: () => () => {} },
    userDialog: {
      onData: (callback) => {
        deliverDialogData = callback;
        return () => {};
      },
      pin: async () => {},
    },
    kick: { getUserChatroomInfo: async () => ({ data: { profile_pic: dead } }) },
  };

  render(<User />);
  await act(async () => {
    await deliverDialogData({
      sender: { id: 7, username: 'fixture-viewer' },
      chatroomId: 1,
      pinned: false,
      userStyle: null,
      cords: null,
      subscriberBadges: [],
      userChatroomInfo: {},
    });
  });

  await waitFor(() => expect(document.querySelector(`.dialogHeaderUserImage img[src="${dead}"]`)).not.toBeNull());
  fireEvent.error(document.querySelector(`.dialogHeaderUserImage img[src="${dead}"]`));

  const image = document.querySelector('.dialogHeaderUserImage img');
  expect(image.getAttribute('src')).toBe(defaultProfilePicture);
});
