import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MutedUsersSection } from '../src/renderer/src/components/Dialogs/Settings/Sections/MutedUsers';

const seed = (value) => localStorage.setItem('silencedUsers', typeof value === 'string' ? value : JSON.stringify(value));
const storedIds = () => JSON.parse(localStorage.getItem('silencedUsers')).data.map((user) => user.id);
const region = (name) => within(screen.getByRole('region', { name }));
const kick = () => region('Kick');
const twitch = () => region('Twitch');
const names = (section) => section.queryAllByRole('listitem').map((row) => row.querySelector('.settingsItemTitle').textContent);
const rowOf = (section, username) => section.getByText(username).closest('[role="listitem"]');
const show = () => act(async () => void render(<MutedUsersSection />));

const MUTED = { data: [{ id: 3, username: 'zed' }, { id: 1, username: 'Alice' }, { id: 2, username: 'bob' }] };
const snapshot = (revision, users, accountId = '7') => ({ revision, accountId, users });
const TWITCH_MUTED = snapshot(1, [{ id: '30', username: 'Zoe' }, { id: '10', username: 'amy' }, { id: '20', username: 'Bo' }]);

let getUnsilenceUser;
let muted;
let unmute;
let push;

beforeEach(() => {
  localStorage.clear();
  getUnsilenceUser = vi.fn();
  muted = vi.fn(() => Promise.resolve(snapshot(1, [])));
  unmute = vi.fn();
  const listeners = new Set();
  push = (next) => act(() => listeners.forEach((listener) => listener(next)));
  window.app = {
    kick: { getUnsilenceUser },
    twitch: {
      muted,
      unmute,
      onMutedChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});

afterEach(() => {
  cleanup();
  delete window.app;
});

describe('Muted Users settings', () => {
  it('lists muted users sorted case-insensitively by username', async () => {
    seed(MUTED);
    await show();

    expect(names(kick())).toEqual(['Alice', 'bob', 'zed']);
    expect(kick().queryByText('No muted users.')).toBeNull();
  });

  it('removes the row and the stored entry after a successful unmute, keeping mutes added meanwhile', async () => {
    seed(MUTED);
    let respond;
    getUnsilenceUser.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    await show();

    const button = within(rowOf(kick(), 'bob')).getByRole('button', { name: 'Unmute bob' });
    fireEvent.click(button);
    expect(getUnsilenceUser).toHaveBeenCalledExactlyOnceWith(2);
    expect(button.disabled).toBe(true);

    // The user dialog mutes someone else while the request is in flight.
    seed({ data: [...MUTED.data, { id: 4, username: 'carol' }] });
    await act(async () => respond({ status: 204, data: null }));

    expect(names(kick())).toEqual(['Alice', 'carol', 'zed']);
    expect(storedIds().sort()).toEqual([1, 3, 4]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(unmute).not.toHaveBeenCalled();
  });

  it.each([
    ['a rejected request', () => Promise.reject(new Error('token=secret-session-value'))],
    ['a signed-out null response', () => Promise.resolve(null)],
    ['a non-2xx status', () => Promise.resolve({ status: 500, data: null })],
  ])('keeps the entry, shows a generic error and re-enables Unmute after %s', async (_, outcome) => {
    seed(MUTED);
    getUnsilenceUser.mockImplementation(outcome);
    await show();

    const button = within(rowOf(kick(), 'Alice')).getByRole('button', { name: 'Unmute Alice' });
    fireEvent.click(button);

    const alert = await screen.findByRole('alert');
    expect(within(rowOf(kick(), 'Alice')).getByRole('alert')).toBe(alert);
    expect(alert.textContent).not.toContain('secret');
    expect(names(kick())).toEqual(['Alice', 'bob', 'zed']);
    expect(storedIds().sort()).toEqual([1, 2, 3]);
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it('clears the row error when a retry succeeds', async () => {
    seed(MUTED);
    getUnsilenceUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 200, data: {} });
    await show();

    fireEvent.click(screen.getByRole('button', { name: 'Unmute zed' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Unmute zed' }));

    await waitFor(() => expect(names(kick())).toEqual(['Alice', 'bob']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a payload without a list', JSON.stringify({ data: 'nope' })],
    ['nothing stored', null],
  ])('shows the empty state for %s', async (_, stored) => {
    if (stored !== null) seed(stored);
    await show();

    expect(kick().getByText('No muted users.')).toBeTruthy();
    expect(kick().queryAllByRole('listitem')).toEqual([]);
  });

  it('follows mutes made in another window through the storage event', async () => {
    seed({ data: [{ id: 1, username: 'Alice' }] });
    await show();
    expect(names(kick())).toEqual(['Alice']);

    seed({ data: [{ id: 1, username: 'Alice' }, { id: 5, username: 'aaron' }] });
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'silencedUsers' }));
    });

    expect(names(kick())).toEqual(['aaron', 'Alice']);
  });
});

describe('Muted Users settings: Twitch', () => {
  it('lists the signed-in account\'s mutes sorted by name, apart from Kick', async () => {
    seed(MUTED);
    muted.mockResolvedValue(TWITCH_MUTED);
    await show();

    expect(names(twitch())).toEqual(['amy', 'Bo', 'Zoe']);
    expect(names(kick())).toEqual(['Alice', 'bob', 'zed']);
    expect(within(screen.getByRole('list', { name: 'Muted Twitch users' })).getAllByRole('listitem')).toHaveLength(3);
  });

  it('tells a signed-out user to sign in instead of listing anyone', async () => {
    muted.mockResolvedValue(snapshot(1, [], null));
    await show();

    expect(twitch().getByText('Sign in to Twitch to manage muted users.')).toBeTruthy();
    expect(twitch().queryAllByRole('listitem')).toEqual([]);
  });

  it('says so when the list cannot be loaded, leaving Kick usable', async () => {
    seed(MUTED);
    muted.mockRejectedValue(new Error('twitch_failed'));
    await show();

    expect(twitch().getByText('Twitch muted users are unavailable.')).toBeTruthy();
    expect(names(kick())).toEqual(['Alice', 'bob', 'zed']);
  });

  it('unmutes through the account that listed the mute and leaves Kick untouched', async () => {
    seed(MUTED);
    muted.mockResolvedValue(TWITCH_MUTED);
    let respond;
    unmute.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    await show();

    const button = within(rowOf(twitch(), 'Bo')).getByRole('button', { name: 'Unmute Bo' });
    fireEvent.click(button);
    expect(unmute).toHaveBeenCalledExactlyOnceWith('7', '20');
    expect(button.disabled).toBe(true);

    await act(async () => respond({ ok: true }));
    expect(names(twitch())).toEqual(['amy', 'Zoe']);
    expect(names(kick())).toEqual(['Alice', 'bob', 'zed']);
    expect(getUnsilenceUser).not.toHaveBeenCalled();
    expect(storedIds().sort()).toEqual([1, 2, 3]);
  });

  it.each([
    ['a rejected request', () => Promise.reject(new Error('token=secret-session-value'))],
    ['a refused unmute', () => Promise.resolve({ ok: false, reason: 'timeout' })],
  ])('keeps the row, shows a generic error and re-enables Unmute after %s', async (_, outcome) => {
    muted.mockResolvedValue(TWITCH_MUTED);
    unmute.mockImplementationOnce(outcome).mockResolvedValueOnce({ ok: true });
    await show();

    const button = within(rowOf(twitch(), 'amy')).getByRole('button', { name: 'Unmute amy' });
    fireEvent.click(button);

    const alert = await screen.findByRole('alert');
    expect(within(rowOf(twitch(), 'amy')).getByRole('alert')).toBe(alert);
    expect(alert.textContent).not.toContain('secret');
    expect(names(twitch())).toEqual(['amy', 'Bo', 'Zoe']);
    await waitFor(() => expect(button.disabled).toBe(false));

    fireEvent.click(button);
    await waitFor(() => expect(names(twitch())).toEqual(['Bo', 'Zoe']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('follows list changes pushed to the open window, including a switch to another account', async () => {
    muted.mockResolvedValue(TWITCH_MUTED);
    await show();

    await push(snapshot(2, [...TWITCH_MUTED.users, { id: '40', username: 'Al' }]));
    expect(names(twitch())).toEqual(['Al', 'amy', 'Bo', 'Zoe']);

    await push(snapshot(3, [{ id: '99', username: 'newcomer' }], '8'));
    expect(names(twitch())).toEqual(['newcomer']);
    fireEvent.click(screen.getByRole('button', { name: 'Unmute newcomer' }));
    expect(unmute).toHaveBeenCalledExactlyOnceWith('8', '99');

    await push(snapshot(4, [], null));
    expect(twitch().getByText('Sign in to Twitch to manage muted users.')).toBeTruthy();
  });

  it('does not bring back an unmuted user from an older list', async () => {
    let resolveInitial;
    muted.mockReturnValue(new Promise((resolve) => { resolveInitial = resolve; }));
    await show();

    // The push is newer than the initial read, which then arrives late and still holds the user.
    await push(snapshot(5, [{ id: '10', username: 'amy' }]));
    await act(async () => resolveInitial(TWITCH_MUTED));
    expect(names(twitch())).toEqual(['amy']);

    unmute.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Unmute amy' }));
    await waitFor(() => expect(names(twitch())).toEqual([]));
    await push(snapshot(4, [{ id: '10', username: 'amy' }]));
    expect(names(twitch())).toEqual([]);
    expect(twitch().getByText('No muted users.')).toBeTruthy();
  });
});
