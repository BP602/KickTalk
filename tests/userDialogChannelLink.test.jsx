import { afterEach, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import User from '../src/renderer/src/components/Dialogs/User';

vi.mock('../src/renderer/src/components/Messages/Message', () => ({
  default: ({ message }) => <div className="messageStub">{message?.content}</div>,
}));
vi.mock('../src/renderer/src/components/Dialogs/TwitchUserCard', () => ({
  default: ({ card }) => (
    <div className="twitchCardStub" data-session={card.sessionId}>
      {card.sender.username}:{card.logs.map((row) => row.content).join('|')}
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete window.app;
  vi.unstubAllGlobals();
});

// Kick channel URLs use the slug: kick.com/api/v2/channels/sino-tf returns 200 and /sino_tf 404 (read-only probe,
// 2026-12-12). Username/slug pairs come from captured payloads in scripts/event-collection/.
it.each([
  ['uses the slug from the payload', { id: 7, username: 'sino_tf', slug: 'sino-tf' }, 'https://kick.com/sino-tf'],
  ['derives the slug when the payload has none', { id: 8, username: 'MF_G00N' }, 'https://kick.com/mf-g00n'],
])('Open channel %s', async (_, sender, url) => {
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
  };
  const open = vi.fn();
  vi.stubGlobal('open', open);

  render(<User />);
  await act(async () => {
    await deliverDialogData({ sender, fetchedUser: { ...sender }, chatroomId: 1, subscriberBadges: [] });
  });
  fireEvent.click(screen.getByRole('button', { name: 'Open channel' }));

  expect(open.mock.calls).toEqual([[url, '_blank', 'noopener,noreferrer']]);
});

function renderKickCard(accountId = '9') {
  let onData;
  let onReady;
  const kick = { getSilenceUser: vi.fn(), getUnsilenceUser: vi.fn() };
  vi.stubGlobal('preload', {
    onReady: (callback) => {
      onReady = callback;
      return () => { onReady = undefined; };
    },
  });
  window.app = {
    auth: { getKickAccountId: () => accountId },
    kick,
    logs: { get: async () => [], onUpdate: () => () => {} },
    userDialog: {
      onData: (callback) => {
        onData = callback;
        return () => {};
      },
      pin: async () => {},
    },
  };
  render(<User />);
  return {
    kick,
    identify: (id) => act(() => {
      accountId = id;
      onReady();
    }),
    open: (sender) => act(async () => onData({ sender, fetchedUser: sender, chatroomId: 1 })),
  };
}

it('uses Kick account mute and unmute from the sender card, preserving state until confirmation', async () => {
  const { kick, open } = renderKickCard();
  const mute = Promise.withResolvers();
  kick.getSilenceUser.mockReturnValue(mute.promise);
  kick.getUnsilenceUser.mockResolvedValueOnce({ status: 500, data: 'private transport payload' })
    .mockResolvedValueOnce({ status: 204 });
  await open({ id: 42, username: 'fixture_guest' });

  fireEvent.click(screen.getByRole('button', { name: 'Mute', exact: true }));
  expect(screen.getByRole('button', { name: 'Muting…' }).disabled).toBe(true);
  expect(kick.getSilenceUser).toHaveBeenCalledExactlyOnceWith(42);
  expect(localStorage.getItem('silencedUsers')).toBeNull();
  await act(async () => mute.resolve({ status: 204 }));
  expect(JSON.parse(localStorage.getItem('silencedUsers'))).toEqual({
    data: [{ id: 42, username: 'fixture_guest' }],
  });

  const unmute = () => fireEvent.click(screen.getByRole('button', { name: 'Unmute', exact: true }));
  await act(async () => unmute());
  expect(screen.getByRole('alert').textContent).toBe("Couldn't unmute this user. Try again.");
  expect(screen.getByRole('button', { name: 'Unmute', exact: true }).disabled).toBe(false);

  await act(async () => unmute());
  expect(screen.getByRole('button', { name: 'Mute', exact: true }).disabled).toBe(false);
  expect(JSON.parse(localStorage.getItem('silencedUsers'))).toEqual({ data: [] });
});

it('tracks another window’s mute and enables it only after confirming a non-self account', async () => {
  const { kick, identify, open } = renderKickCard(null);
  const guest = { id: 42, username: 'fixture_guest' };
  await open(guest);
  expect(screen.getByRole('button', { name: 'Mute', exact: true }).disabled).toBe(true);

  identify('9');
  expect(screen.getByRole('button', { name: 'Mute', exact: true }).disabled).toBe(false);
  act(() => {
    localStorage.setItem('silencedUsers', JSON.stringify({ data: [guest] }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'silencedUsers' }));
  });
  expect(screen.getByRole('button', { name: 'Unmute', exact: true }).disabled).toBe(false);

  await open({ id: 9, username: 'fixture_self' });
  expect(screen.getByRole('button', { name: 'Mute', exact: true }).disabled).toBe(true);
  expect(kick.getSilenceUser).not.toHaveBeenCalled();
  expect(kick.getUnsilenceUser).not.toHaveBeenCalled();
});

function renderWarmUser({ logsGet } = {}) {
  let onData;
  let onReset;
  const rendered = vi.fn();
  const offTwitchUpdate = vi.fn();
  const onTwitchUpdate = vi.fn();
  window.app = {
    userDialog: {
      onData: (callback) => {
        onData = callback;
        return () => {};
      },
      onReset: (callback) => {
        onReset = callback;
        return () => {};
      },
      onUpdate: (callback) => {
        onTwitchUpdate(callback);
        return offTwitchUpdate;
      },
      rendered,
      pin: async () => {},
      close: vi.fn(),
    },
    logs: {
      get: logsGet || vi.fn(async () => []),
      onUpdate: () => () => {},
    },
    auth: { getKickAccountId: () => null },
    kick: { getUserChatroomInfo: vi.fn(async () => ({ data: null })) },
  };
  render(<User />);
  return {
    rendered,
    sendData: (data) => act(async () => {
      onData(data);
      await Promise.resolve();
    }),
    reset: () => act(() => onReset()),
    onTwitchUpdate,
    offTwitchUpdate,
  };
}

it('refetches personal emotes after a reset instead of serving the window cache', async () => {
  const getSets = vi.fn(async () => [{ emotes: [{ id: 'e1', name: 'oldEmote' }] }]);
  let onData;
  let onReset;
  window.app = {
    auth: { getKickAccountId: () => null },
    kick: { getUserChatroomInfo: vi.fn(async () => ({ data: null })) },
    stv: { getUserPersonalEmoteSets: getSets },
    logs: { get: async () => [], onUpdate: () => () => {} },
    userDialog: {
      onData: (callback) => { onData = callback; return () => {}; },
      onReset: (callback) => { onReset = callback; return () => {}; },
      rendered: vi.fn(),
      pin: async () => {},
    },
  };
  render(<User />);
  const alice = { id: 1, username: 'alice', identity: { color: '#111111' } };
  await act(async () => {
    await onData({ sender: alice, fetchedUser: { ...alice }, chatroomId: 1, cords: [0, 0], renderToken: 1 });
  });
  expect(getSets).toHaveBeenCalledTimes(1);
  expect(document.querySelector('.userDialogEmotesList')).not.toBeNull();

  act(() => onReset());
  getSets.mockResolvedValueOnce([{ emotes: [{ id: 'e2', name: 'newEmote' }] }]);
  await act(async () => {
    await onData({ sender: alice, fetchedUser: { ...alice }, chatroomId: 1, cords: [0, 0], renderToken: 2 });
  });
  expect(getSets).toHaveBeenCalledTimes(2);
});

it('clears a Kick card on reset, ignores its stale logs and reports each new user as rendered', async () => {
  const pendingLogs = new Map();
  const logsGet = vi.fn(({ userId }) => new Promise((resolve) => pendingLogs.set(userId, resolve)));
  const card = renderWarmUser({ logsGet });
  const alice = { id: 1, username: 'alice', identity: { color: '#111111' } };
  const bob = { id: 2, username: 'bob', identity: { color: '#222222' } };

  await card.sendData({
    sender: alice, fetchedUser: { ...alice, profile_pic: 'https://img.invalid/alice.png' }, chatroomId: 1, cords: [0, 0], renderToken: 11,
  });
  expect(card.rendered).toHaveBeenLastCalledWith(11);
  expect(document.querySelector('.userDialogName')?.textContent).toBe('alice');
  const list = document.querySelector('.userDialogMessagesList');
  list.scrollTop = 80;

  card.reset();
  expect(document.querySelector('.userDialogName')).toBeNull();
  expect(document.querySelector('.messageStub')).toBeNull();
  expect(list.scrollTop).toBe(0);
  expect(card.rendered).toHaveBeenCalledTimes(1);

  await card.sendData({
    sender: bob, fetchedUser: { ...bob, profile_pic: 'https://img.invalid/bob.png' }, chatroomId: 1, cords: [0, 0], renderToken: 12,
  });
  expect(card.rendered).toHaveBeenLastCalledWith(12);
  expect(document.querySelector('.userDialogName')?.textContent).toBe('bob');
  await act(async () => pendingLogs.get(2)([{ id: 'b1', content: 'bob message' }]));
  expect(document.querySelector('.messageStub')?.textContent).toBe('bob message');

  // Alice's in-flight read resolves after Bob is shown and must not replace his messages.
  await act(async () => pendingLogs.get(1)([{ id: 'a1', content: 'alice message' }]));
  expect(document.querySelector('.messageStub')?.textContent).toBe('bob message');
  expect(document.querySelector('.userDialogName')?.textContent).toBe('bob');
  expect(card.rendered.mock.calls).toEqual([[11], [12]]);
});

it('drops a Twitch card and its update subscription on reset before the next user renders', async () => {
  const card = renderWarmUser();
  const alice = { id: 'twitch:1', username: 'alice', displayName: 'Alice', identity: {} };
  const bob = { id: 'twitch:2', username: 'bob', displayName: 'Bob', identity: {} };
  const row = (id, content, sender = alice) => ({
    id, content, sender, platform: 'twitch', chatroom_id: 'twitch:42', type: 'message',
  });

  await card.sendData({
    platform: 'twitch', sessionId: 's1', chatroomId: 'twitch:42', sender: alice, room: {},
    badges: [], badgeMap: {}, emoteSets: [], userStyle: null, logs: [row('a1', 'alice row')], renderToken: 21,
  });
  expect(card.rendered).toHaveBeenLastCalledWith(21);
  expect(document.querySelector('.twitchCardStub')?.textContent).toBe('alice:alice row');
  const oldUpdate = card.onTwitchUpdate.mock.calls[0][0];

  card.reset();
  expect(document.querySelector('.twitchCardStub')).toBeNull();
  expect(card.offTwitchUpdate).toHaveBeenCalledTimes(1);

  await card.sendData({
    platform: 'twitch', sessionId: 's2', chatroomId: 'twitch:42', sender: bob, room: {},
    badges: [], badgeMap: {}, emoteSets: [], userStyle: null, logs: [row('b1', 'bob row', bob)], renderToken: 22,
  });
  expect(card.rendered).toHaveBeenLastCalledWith(22);
  expect(document.querySelector('.twitchCardStub')?.textContent).toBe('bob:bob row');

  // A late update from Alice's session cannot touch Bob's card, and the current session still updates.
  await act(async () => oldUpdate({ sessionId: 's1', logs: [row('a2', 'late alice')] }));
  expect(document.querySelector('.twitchCardStub')?.textContent).toBe('bob:bob row');
  const currentUpdate = card.onTwitchUpdate.mock.calls.at(-1)[0];
  await act(async () => currentUpdate({ sessionId: 's2', logs: [row('b1', 'bob row', bob), row('b2', 'bob two', bob)] }));
  expect(document.querySelector('.twitchCardStub')?.textContent).toBe('bob:bob row|bob two');
  expect(card.rendered.mock.calls).toEqual([[21], [22]]);
});
