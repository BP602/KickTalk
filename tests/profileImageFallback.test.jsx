import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';
import './support/storeIsolation';
import './support/componentStubs';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import EmoteDialogs from '../src/renderer/src/components/Chat/Input/EmoteDialogs';
import User from '../src/renderer/src/components/Dialogs/User';

// Keep unrelated startup services and heavy children out of these rendering tests.
vi.mock('../src/renderer/src/components/Chat/hooks/useAllStvEmotes', () => ({ useAllStvEmotes: () => [] }));
vi.mock('../src/renderer/src/components/Cosmetics/EmoteImage', () => ({ default: () => null }));
vi.mock('../src/renderer/src/components/Messages/Message', () => ({ default: () => null }));

const channelIcon = 'https://cdn.kick.com/profile.webp?token=fixture';
const dead = 'https://not-kick.com/profile-old.webp?token=fixture';
const defaultProfilePicture = 'https://kick.com/img/default-profile-pictures/default2.jpeg';
const reportAssetFailure = vi.fn();

beforeEach(() => {
  localStorage.clear();
  reportAssetFailure.mockClear();
  vi.stubGlobal('telemetry', { reportAssetFailure });
  // jsdom has no IntersectionObserver; the emote sections only use it to lazy-load more rows.
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  delete window.app;
  vi.unstubAllGlobals();
});

it('falls back to the default user icon in the emote picker when a channel icon URL fails', () => {
  const room = {
    id: 1,
    slug: 'fixture-room',
    displayName: 'Fixture Room',
    streamerData: { id: 1, slug: 'fixture-room', user: { username: 'fixture', profile_pic: channelIcon } },
    userChatroomInfo: {},
    channel7TVEmotes: [],
    emotes: [
      {
        name: 'channel_set',
        user: { username: 'fixture', profile_pic: channelIcon },
        emotes: [{ id: 'fixture-emote', name: 'FixtureEmote' }],
      },
    ],
  };
  act(() => useChatStore.setState({ chatrooms: [room] }));

  render(<EmoteDialogs chatroomId={1} handleEmoteClick={() => {}} userChatroomInfo={{}} />);
  fireEvent.click(document.querySelector('.kickEmoteButton'));

  const icon = screen.getByAltText('Fixture Room');
  expect(icon.getAttribute('src')).toBe(channelIcon);
  fireEvent.error(icon);

  expect(screen.queryByAltText('Fixture Room')).toBeNull();
  expect(screen.getByLabelText('Channel Emotes')).toBeTruthy();
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'emote_channel_icon', host: 'kick', fallback: 'placeholder', chatroomId: 1 }],
  ]);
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
  expect(reportAssetFailure).not.toHaveBeenCalled();
  fireEvent.error(document.querySelector(`.dialogHeaderUserImage img[src="${dead}"]`));

  const image = document.querySelector('.dialogHeaderUserImage img');
  expect(image.getAttribute('src')).toBe(defaultProfilePicture);
  fireEvent.error(image);
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'user_profile', host: 'other', fallback: 'placeholder', chatroomId: 1 }],
  ]);
});
