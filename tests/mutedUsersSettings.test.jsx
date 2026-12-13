import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MutedUsersSection } from '../src/renderer/src/components/Dialogs/Settings/Sections/MutedUsers';

const seed = (value) => localStorage.setItem('silencedUsers', typeof value === 'string' ? value : JSON.stringify(value));
const storedIds = () => JSON.parse(localStorage.getItem('silencedUsers')).data.map((user) => user.id);
const names = () => screen.queryAllByRole('listitem').map((row) => row.querySelector('.settingsItemTitle').textContent);
const rowOf = (username) => screen.getByText(username).closest('[role="listitem"]');

const MUTED = { data: [{ id: 3, username: 'zed' }, { id: 1, username: 'Alice' }, { id: 2, username: 'bob' }] };

let getUnsilenceUser;

beforeEach(() => {
  localStorage.clear();
  getUnsilenceUser = vi.fn();
  window.app = { kick: { getUnsilenceUser } };
});

afterEach(() => {
  cleanup();
  delete window.app;
});

describe('Muted Users settings', () => {
  it('lists muted users sorted case-insensitively by username', () => {
    seed(MUTED);
    render(<MutedUsersSection />);

    expect(names()).toEqual(['Alice', 'bob', 'zed']);
    expect(screen.queryByText('No muted users.')).toBeNull();
  });

  it('removes the row and the stored entry after a successful unmute, keeping mutes added meanwhile', async () => {
    seed(MUTED);
    let respond;
    getUnsilenceUser.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    render(<MutedUsersSection />);

    const button = within(rowOf('bob')).getByRole('button', { name: 'Unmute bob' });
    fireEvent.click(button);
    expect(getUnsilenceUser).toHaveBeenCalledExactlyOnceWith(2);
    expect(button.disabled).toBe(true);

    // The user dialog mutes someone else while the request is in flight.
    seed({ data: [...MUTED.data, { id: 4, username: 'carol' }] });
    await act(async () => respond({ status: 204, data: null }));

    expect(names()).toEqual(['Alice', 'carol', 'zed']);
    expect(storedIds().sort()).toEqual([1, 3, 4]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['a rejected request', () => Promise.reject(new Error('token=secret-session-value'))],
    ['a signed-out null response', () => Promise.resolve(null)],
    ['a non-2xx status', () => Promise.resolve({ status: 500, data: null })],
  ])('keeps the entry, shows a generic error and re-enables Unmute after %s', async (_, outcome) => {
    seed(MUTED);
    getUnsilenceUser.mockImplementation(outcome);
    render(<MutedUsersSection />);

    const button = within(rowOf('Alice')).getByRole('button', { name: 'Unmute Alice' });
    fireEvent.click(button);

    const alert = await screen.findByRole('alert');
    expect(within(rowOf('Alice')).getByRole('alert')).toBe(alert);
    expect(alert.textContent).not.toContain('secret');
    expect(names()).toEqual(['Alice', 'bob', 'zed']);
    expect(storedIds().sort()).toEqual([1, 2, 3]);
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it('clears the row error when a retry succeeds', async () => {
    seed(MUTED);
    getUnsilenceUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 200, data: {} });
    render(<MutedUsersSection />);

    fireEvent.click(screen.getByRole('button', { name: 'Unmute zed' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Unmute zed' }));

    await waitFor(() => expect(names()).toEqual(['Alice', 'bob']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a payload without a list', JSON.stringify({ data: 'nope' })],
    ['nothing stored', null],
  ])('shows the empty state for %s', (_, stored) => {
    if (stored !== null) seed(stored);
    render(<MutedUsersSection />);

    expect(screen.getByText('No muted users.')).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toEqual([]);
  });

  it('follows mutes made in another window through the storage event', () => {
    seed({ data: [{ id: 1, username: 'Alice' }] });
    render(<MutedUsersSection />);
    expect(names()).toEqual(['Alice']);

    seed({ data: [{ id: 1, username: 'Alice' }, { id: 5, username: 'aaron' }] });
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'silencedUsers' }));
    });

    expect(names()).toEqual(['aaron', 'Alice']);
  });
});
