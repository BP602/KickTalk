import { afterEach, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import User from '../src/renderer/src/components/Dialogs/User';

vi.mock('../src/renderer/src/components/Messages/Message', () => ({ default: () => null }));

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
