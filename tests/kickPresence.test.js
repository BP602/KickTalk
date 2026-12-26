import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createKickPresenceScheduler, isMessageOnScreen } from '../src/renderer/src/utils/kickPresence.js';

// `onScreen` holds the room ids where the user's message is still in front of viewers.
const createScheduler = (onScreen = new Set()) => {
  const requestPresence = vi.fn(async () => ({ status: 200 }));
  const scheduler = createKickPresenceScheduler({
    requestPresence, getIdentity: () => IDENTITY, isOnScreen: (roomId) => onScreen.has(roomId),
  });
  return { requestPresence, scheduler };
};
const rooms = (...ids) => ids.map((id) => ({ channelUserId: id, roomId: id }));
const MINUTE = 60_000;

describe('isMessageOnScreen', () => {
  const NOW = Date.parse('2026-01-01T12:00:00Z');
  const chat = (sender, minutesAgo = 0, extra) => ({
    type: 'message', sender: { id: sender }, created_at: new Date(NOW - minutesAgo * MINUTE).toISOString(), ...extra,
  });
  const others = (count) => Array.from({ length: count }, () => chat(99));

  it('drops a message ten minutes old in a fast chat, keeps one fifteen minutes old in a quiet room', () => {
    expect(isMessageOnScreen([chat(8, 10), ...others(400)], '8', NOW)).toBe(false);
    expect(isMessageOnScreen([...others(400), chat(8, 15), ...others(4)], '8', NOW)).toBe(true);
  });

  it('counts chat rows only, up to the edge of a screenful', () => {
    const notices = Array.from({ length: 50 }, () => ({ type: 'moderation' }));
    expect(isMessageOnScreen([chat(8), ...others(29), ...notices], 8, NOW)).toBe(true);
    expect(isMessageOnScreen([chat(8), ...others(30)], 8, NOW)).toBe(false);
  });

  it('ignores deleted and failed messages, stale rooms, and rooms without chat', () => {
    expect(isMessageOnScreen([chat(8, 0, { deleted: true }), chat(8, 0, { state: 'failed' })], '8', NOW)).toBe(false);
    expect(isMessageOnScreen([chat(8, 1), chat(8, 0, { deleted: true })], '8', NOW)).toBe(true);
    expect(isMessageOnScreen([chat(8, 61)], '8', NOW)).toBe(false);
    expect(isMessageOnScreen([], '8', NOW)).toBe(false);
    expect(isMessageOnScreen(undefined, '8', NOW)).toBe(false);
  });
});

let IDENTITY;
beforeEach(() => {
  vi.useFakeTimers();
  IDENTITY = { stvId: 'stv-8', kickAccountId: '8' };
});

const calls = (requestPresence) => requestPresence.mock.calls.map(([, channel]) => channel);

describe('kick presence scheduler', () => {
  it('reports often only until the message scrolls away, and often again after the next send', async () => {
    const onScreen = new Set([1]);
    const { requestPresence, scheduler } = createScheduler(onScreen);
    const count = (id) => calls(requestPresence).filter((channel) => channel === id).length;
    scheduler.setIdentity(IDENTITY);
    scheduler.sync(rooms(2, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls(requestPresence)).toEqual(['1']);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([count('1'), count('2')]).toEqual([3, 1]);

    onScreen.delete(1);
    await vi.advanceTimersByTimeAsync(13 * MINUTE);
    expect(count('1')).toBe(3);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect([count('1'), count('2')]).toEqual([4, 2]);

    onScreen.add(1);
    scheduler.noteActivity(1, '8');
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(count('1')).toBeGreaterThanOrEqual(6);
  });

  it('stays under the total cap however many rooms qualify, reaches every room, and still serves a send at once', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => i + 1);
    const { requestPresence, scheduler } = createScheduler(new Set(ids));
    scheduler.setIdentity(IDENTITY);
    scheduler.sync(rooms(...ids));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    const firstHour = requestPresence.mock.calls.length;
    expect(firstHour).toBeLessThanOrEqual(60 + 240);
    expect(new Set(calls(requestPresence)).size).toBe(60);

    const counts = ids.map((id) => calls(requestPresence).filter((channel) => channel === String(id)).length);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);

    const longestAgo = calls(requestPresence).at(-40);
    scheduler.noteActivity(longestAgo, '8');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls(requestPresence).at(-1)).toBe(longestAgo);

    const before = requestPresence.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(requestPresence.mock.calls.length - before).toBeLessThanOrEqual(240);
  });

  it('spaces reports a second apart, including a newly opened room', async () => {
    const { requestPresence, scheduler } = createScheduler();
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([{ channelUserId: 1, roomId: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.sync([
      { channelUserId: 1, roomId: 1 },
      { channelUserId: 2, roomId: 2 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls(requestPresence)).toEqual(['1']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls(requestPresence)).toEqual(['1', '2']);
  });

  it('prioritizes a send and coalesces bursts to one per minute', async () => {
    const { requestPresence, scheduler } = createScheduler();
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([
      { channelUserId: 1, roomId: 1 },
      { channelUserId: 2, roomId: 2 },
      { channelUserId: 3, roomId: 3 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.noteActivity(3, '8');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls(requestPresence)).toEqual(['1', '2', '3']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls(requestPresence)).toEqual(['1', '2', '3']);
    scheduler.noteActivity(3, '8');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls(requestPresence)).toEqual(['1', '2', '3', '3']);
  });

  it('uses a global Retry-After and falls back to a minute when absent', async () => {
    const { requestPresence, scheduler } = createScheduler();
    requestPresence.mockResolvedValueOnce({ status: 429, retryAfter: '30' });
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([
      { channelUserId: 1, roomId: 1 },
      { channelUserId: 2, roomId: 2 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls(requestPresence)).toEqual(['1']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls(requestPresence)).toEqual(['1', '2']);
    requestPresence.mockResolvedValueOnce({ status: 429 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls(requestPresence)).toEqual(['1', '2', '1']);
  });

  it('leaves an in-flight room alone and does not await a hung request', async () => {
    const { requestPresence, scheduler } = createScheduler();
    requestPresence.mockImplementationOnce(() => new Promise(() => {}));
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([{ channelUserId: 1, roomId: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.noteActivity(1, '8');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(requestPresence).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestPresence).toHaveBeenCalledTimes(1);
    // The abort settles the flight; the pending activity re-fires after the 60s attempt floor.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requestPresence).toHaveBeenCalledTimes(2);
  });

  it('respects a live auth change or absence before dispatch', async () => {
    let current = null;
    const requestPresence = vi.fn(async () => ({ status: 200 }));
    const scheduler = createKickPresenceScheduler({ requestPresence, getIdentity: () => current, isOnScreen: () => true });
    scheduler.sync([{ channelUserId: 1, roomId: 1 }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestPresence).not.toHaveBeenCalled();
    current = IDENTITY;
    scheduler.setIdentity(IDENTITY);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls(requestPresence)).toEqual(['1']);
    current = { stvId: 'stv-9', kickAccountId: '9' };
    scheduler.setIdentity({ stvId: 'stv-8', kickAccountId: '8' });
    // An on-screen room comes due again after two minutes; the dispatch must re-read
    // the live identity and report as stv-9, not the stale stv-8.
    await vi.advanceTimersByTimeAsync(120_000);
    // The due dispatch re-reads the live identity and re-arms for the new account.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls(requestPresence)).toEqual(['1', '1']);
    expect(requestPresence.mock.calls.at(-1)[0]).toBe('stv-9');
  });

  it('probes an outage with one room a minute, then resumes the rest', async () => {
    const { requestPresence, scheduler } = createScheduler();
    requestPresence.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 503 });
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([1, 2, 3, 4].map((channelUserId) => ({ channelUserId, roomId: channelUserId })));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(requestPresence).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requestPresence).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(new Set(calls(requestPresence))).toEqual(new Set(['1', '2', '3', '4']));
  });

  it('does not retry a refused channel early or hold up the others', async () => {
    const { requestPresence, scheduler } = createScheduler();
    requestPresence.mockResolvedValueOnce({ status: 404 });
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([{ channelUserId: 1, roomId: 1 }, { channelUserId: 2, roomId: 2 }]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls(requestPresence)).toEqual(['1', '2']);
  });

  it('reports a new account right away and drops the old account\'s pending request', async () => {
    const { requestPresence, scheduler } = createScheduler();
    requestPresence.mockImplementationOnce(() => new Promise(() => {}));
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([{ channelUserId: 1, roomId: 1 }]);
    await vi.advanceTimersByTimeAsync(2_000);
    IDENTITY = { stvId: 'stv-9', kickAccountId: '9' };
    scheduler.setIdentity(IDENTITY);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requestPresence.mock.calls[0][2].aborted).toBe(true);
    expect(requestPresence.mock.calls.map(([stvId, channel]) => [stvId, channel])).toEqual([['stv-8', '1'], ['stv-9', '1']]);
  });

  it('ignores stale-window sends', async () => {
    const { requestPresence, scheduler } = createScheduler();
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([{ channelUserId: 1, roomId: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.noteActivity(1, '7');
    scheduler.noteActivity(1, '8');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls(requestPresence)).toEqual(['1']);
  });

  it('pauses and resumes without queued stale work', async () => {
    const { requestPresence, scheduler } = createScheduler();
    scheduler.setIdentity(IDENTITY);
    scheduler.sync([
      { channelUserId: 1, roomId: 1 },
      { channelUserId: 2, roomId: 2 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.setIdentity(null);
    scheduler.noteActivity(1, '8');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls(requestPresence)).toEqual(['1', '2']);
    scheduler.setIdentity(IDENTITY);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls(requestPresence)).toEqual(['1', '2']);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls(requestPresence)).toEqual(['1', '2', '1', '2']);
  });
});
