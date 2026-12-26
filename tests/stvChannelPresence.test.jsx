import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STV_EVENT_API,
  getStvPresence,
  syncStvPresence,
  useStvChannelPresence,
  useStvPresenceTracking,
} from '../src/renderer/src/utils/stvChannelPresence';

// A stand-in for the 7TV EventAPI socket: records what the tracker sends and lets the test push server messages.
class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.createdAt = Date.now();
    FakeSocket.all.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  open() {
    act(() => this.onopen?.());
  }
  close() {
    this.closed = true;
  }
  receive(message) {
    act(() => this.onmessage({ data: typeof message === 'string' ? message : JSON.stringify(message) }));
  }
  drop() {
    act(() => this.onclose?.());
  }
}

const latest = () => FakeSocket.all.at(-1);
const socketFor = (id) => FakeSocket.all.findLast((socket) => socket.sent[0]?.d.condition.id === id);
const peak = (timestamps, windowMs) => {
  let most = 0;
  let start = 0;
  for (let end = 0; end < timestamps.length; end += 1) {
    while (timestamps[end] - timestamps[start] >= windowMs) start += 1;
    most = Math.max(most, end - start + 1);
  }
  return most;
};
const identify = (socket) => {
  socket.open();
  socket.receive(hello);
  return socket.sent[0]?.d.condition.id;
};
const openAll = () => {
  for (let index = 0; index < FakeSocket.all.length; index += 1) FakeSocket.all[index].open();
};
const cosmetic = (kind, data) => ({ op: 0, d: { type: 'cosmetic.create', body: { object: { kind, data } } } });
const hello = { op: 1, d: { heartbeat_interval: 45000, session_id: 's', subscription_limit: 500 } };
const entitlement = (kick, { type = 'entitlement.create', kind = 'BADGE', stvId = `stv-${kick?.id}`, style = {} } = {}) => ({
  op: 0,
  d: {
    type,
    body: {
      id: `ent-${stvId}-${kind}`,
      kind: 'ENTITLEMENT',
      object: {
        kind,
        user: {
          id: stvId,
          username: kick?.username ?? 'someone',
          style,
          connections: kick ? [{ platform: 'TWITCH', id: '1', username: 'twitch_name' }, { platform: 'KICK', ...kick }] : [],
        },
      },
    },
  },
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  cleanup();
  syncStvPresence([]);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('stvChannelPresence', () => {
  it('subscribes to each tracked channel’s entitlements on its own connection and lists each Kick user once', () => {
    syncStvPresence([57028734, '9']);
    expect(FakeSocket.all.map((socket) => socket.url)).toEqual([STV_EVENT_API, STV_EVENT_API]);
    FakeSocket.all.forEach((socket) => socket.receive(hello));
    expect(FakeSocket.all[0].sent).toEqual([
      { op: 35, d: { type: 'entitlement.*', condition: { platform: 'KICK', ctx: 'channel', id: '57028734' } } },
    ]);

    const { result } = renderHook(() => useStvChannelPresence(57028734));
    const other = renderHook(() => useStvChannelPresence('9'));
    const room = socketFor('57028734');
    room.receive(entitlement({ id: 11, username: 'lurker_one', display_name: 'Lurker_One' }));
    // A user has one entitlement per badge, paint and emote set.
    room.receive(entitlement({ id: 11, username: 'lurker_one', display_name: 'Lurker_One' }, { kind: 'PAINT' }));
    room.receive(entitlement({ id: 12, username: 'lurker_two' }));
    expect(result.current).toEqual([
      { kickId: '11', username: 'lurker_one', displayName: 'Lurker_One', paint: null, badge: null },
      { kickId: '12', username: 'lurker_two', displayName: 'lurker_two', paint: null, badge: null },
    ]);
    expect(other.result.current).toEqual([]);
  });

  it('keeps everyone seen while the channel stays tracked, however often the list is unmounted and read again', () => {
    syncStvPresence(['9']);
    latest().receive(hello);
    const first = renderHook(() => useStvChannelPresence('9'));
    latest().receive(entitlement({ id: 11, username: 'lurker_one' }));
    first.unmount();

    latest().receive(entitlement({ id: 12, username: 'lurker_two' }));
    const second = renderHook(() => useStvChannelPresence('9'));
    expect(second.result.current.map((user) => user.username)).toEqual(['lurker_one', 'lurker_two']);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('gives each user the paint and badge they selected, from the definitions sent on the same subscription', () => {
    syncStvPresence(['9']);
    const { result } = renderHook(() => useStvChannelPresence('9'));
    latest().receive(hello);
    const cosmetic = (kind, data) => ({ op: 0, d: { type: 'cosmetic.create', body: { object: { kind, data } } } });
    latest().receive(cosmetic('PAINT', {
      id: 'paint-1', name: 'Sunset', function: 'LINEAR_GRADIENT', angle: 90, repeat: false,
      stops: [{ at: 0, color: -16776961 }, { at: 1, color: 16711935 }],
      shadows: [{ x_offset: 0, y_offset: 0, radius: 2, color: 255 }],
    }));
    latest().receive(cosmetic('BADGE', {
      id: 'badge-1', tooltip: '7TV Subscriber', host: { url: '//cdn.7tv.app/badge/badge-1', files: [{ name: '1x.webp' }, { name: '3x.webp' }] },
    }));
    const style = { paint_id: 'paint-1', badge_id: 'badge-1' };
    latest().receive(entitlement({ id: 11, username: 'painted' }, { kind: 'PAINT', style }));
    // A selected paint whose definition has not arrived yet draws nothing.
    latest().receive(entitlement({ id: 12, username: 'early' }, { kind: 'PAINT', style: { paint_id: 'paint-2' } }));

    expect(result.current).toEqual([
      {
        kickId: '11', username: 'painted', displayName: 'painted',
        paint: expect.objectContaining({
          id: 'paint-1',
          backgroundImage: 'linear-gradient(90deg, rgba(255, 0, 0, 1) 0%, rgba(0, 255, 0, 1) 100%)',
          shadows: 'drop-shadow(rgba(0, 0, 0) 0px 0px 2px)',
        }),
        badge: { id: 'badge-1', title: '7TV Subscriber', url: 'https://cdn.7tv.app/badge/badge-1/3x.webp' },
      },
      { kickId: '12', username: 'early', displayName: 'early', paint: null, badge: null },
    ]);

    latest().receive(cosmetic('PAINT', { id: 'paint-2', color: -1 }));
    expect(result.current[1].paint).toEqual(expect.objectContaining({ id: 'paint-2' }));

    // Switching paint on 7TV shows up on their next presence.
    latest().receive(entitlement({ id: 11, username: 'painted' }, { kind: 'PAINT', style: { paint_id: 'paint-2' } }));
    expect(result.current.map((user) => [user.username, user.paint?.id ?? null, user.badge?.id ?? null])).toEqual([
      ['painted', 'paint-2', null],
      ['early', 'paint-2', null],
    ]);
  });

  it('ignores users without a Kick connection, other events and malformed frames', () => {
    syncStvPresence(['9']);
    const { result } = renderHook(() => useStvChannelPresence('9'));
    latest().receive(hello);
    latest().receive(entitlement(null));
    latest().receive(entitlement({ id: 13, username: 'gone' }, { type: 'entitlement.delete' }));
    latest().receive({ op: 0, d: { type: 'cosmetic.create', body: { object: { kind: 'BADGE' } } } });
    latest().receive({ op: 2, d: {} });
    latest().receive('not json');
    expect(result.current).toEqual([]);
  });

  it('reconnects after a drop and keeps the users already seen', () => {
    syncStvPresence(['9']);
    const { result } = renderHook(() => useStvChannelPresence('9'));
    latest().receive(hello);
    latest().receive(entitlement({ id: 11, username: 'lurker_one' }));
    latest().drop();
    expect(FakeSocket.all).toHaveLength(1);

    act(() => vi.advanceTimersByTime(5000));
    expect(FakeSocket.all).toHaveLength(2);
    latest().receive(hello);
    expect(latest().sent).toHaveLength(1);
    latest().receive(entitlement({ id: 12, username: 'lurker_two' }));
    expect(result.current.map((user) => user.kickId)).toEqual(['11', '12']);
  });

  it('follows the tracked channels: closing a removed one for good and starting a re-added one empty', () => {
    const { rerender, unmount } = renderHook(({ ids }) => useStvPresenceTracking(ids), { initialProps: { ids: ['9', '10'] } });
    const list = renderHook(() => useStvChannelPresence('9'));
    const [nine] = FakeSocket.all;
    nine.receive(hello);
    nine.receive(entitlement({ id: 11, username: 'lurker_one' }));
    expect(list.result.current).toHaveLength(1);

    rerender({ ids: ['10'] });
    expect(nine.closed).toBe(true);
    expect(list.result.current).toEqual([]);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.all).toHaveLength(2);

    rerender({ ids: ['10', '9'] });
    expect(FakeSocket.all).toHaveLength(3);
    expect(list.result.current).toEqual([]);

    const ten = FakeSocket.all[1];
    unmount();
    expect(ten.closed).toBe(true);
    expect(latest().closed).toBe(true);
  });

  it('admits five new connections at once and one more for each opened handshake', () => {
    const ids = Array.from({ length: 12 }, (_, index) => String(57028700 + index));
    syncStvPresence(ids);
    expect(FakeSocket.all).toHaveLength(5);
    expect(peak(FakeSocket.all.map((socket) => socket.createdAt), 1)).toBe(5);
    expect(vi.getTimerCount()).toBe(1);

    FakeSocket.all[0].open();
    expect(FakeSocket.all).toHaveLength(6);
    openAll();
    expect(FakeSocket.all).toHaveLength(12);
    expect(new Set(FakeSocket.all.map(identify))).toEqual(new Set(ids));
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.all).toHaveLength(12);
  });

  it('frees an initial start slot when a connecting socket closes before it opens', () => {
    syncStvPresence(['1', '2', '3', '4', '5', '6', '7']);
    expect(FakeSocket.all).toHaveLength(5);
    FakeSocket.all[0].drop();
    expect(FakeSocket.all).toHaveLength(6);
    const next = FakeSocket.all[5];
    expect(next.sent).toEqual([]);
    next.receive(hello);
    expect(next.sent[0]?.d.condition.id).toBe('6');

    openAll();
    expect(FakeSocket.all).toHaveLength(7);
    act(() => vi.advanceTimersByTime(4999));
    expect(FakeSocket.all).toHaveLength(7);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeSocket.all).toHaveLength(8);
    expect(identify(FakeSocket.all[7])).toBe('1');
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.all).toHaveLength(8);
  });

  it('frees a slot when a starting channel is removed and starts a re-added channel fresh without stale callbacks', () => {
    syncStvPresence(['1', '2', '3', '4', '5', '6', '7']);
    expect(FakeSocket.all).toHaveLength(5);
    // Removing a queued channel does not free a handshake slot.
    syncStvPresence(['1', '2', '3', '4', '5', '7']);
    expect(FakeSocket.all).toHaveLength(5);
    // Removing a starting channel frees one, so the next queued channel starts.
    syncStvPresence(['2', '3', '4', '5', '7']);
    expect(FakeSocket.all).toHaveLength(6);
    expect(FakeSocket.all[0].closed).toBe(true);
    FakeSocket.all[0].open();
    expect(FakeSocket.all).toHaveLength(6);

    // Re-adding both queues them behind the five connecting handshakes.
    syncStvPresence(['1', '2', '3', '4', '5', '6', '7']);
    expect(FakeSocket.all).toHaveLength(6);
    openAll();
    expect(FakeSocket.all).toHaveLength(8);
    expect(new Set(FakeSocket.all.slice(6).map(identify))).toEqual(new Set(['1', '6']));
    expect(getStvPresence('1')).toEqual([]);
    expect(getStvPresence('6')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases stalled handshakes after a short bounded deadline and clears the timer once opened', () => {
    const ids = Array.from({ length: 12 }, (_, index) => String(57028700 + index));
    syncStvPresence(ids);
    expect(FakeSocket.all).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(499));
    expect(FakeSocket.all).toHaveLength(5);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeSocket.all).toHaveLength(10);
    act(() => vi.advanceTimersByTime(500));
    expect(FakeSocket.all).toHaveLength(12);
    expect(peak(FakeSocket.all.map((socket) => socket.createdAt), 1)).toBe(5);

    openAll();
    expect(FakeSocket.all).toHaveLength(12);
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.all).toHaveLength(12);
  });

  it('spaces 50 simultaneous reconnects after a shared outage and keeps each channel’s users, paint and badge', () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(57028700 + index));
    syncStvPresence(ids);
    expect(FakeSocket.all).toHaveLength(5);
    openAll();
    expect(FakeSocket.all).toHaveLength(50);
    for (const socket of FakeSocket.all) {
      const id = identify(socket);
      if (id === ids[0]) {
        socket.receive(cosmetic('PAINT', { id: 'paint-1', color: -1 }));
        socket.receive(cosmetic('BADGE', {
          id: 'badge-1',
          tooltip: '7TV Subscriber',
          host: { url: '//cdn.7tv.app/badge/badge-1', files: [{ name: '3x.webp' }] },
        }));
        socket.receive(entitlement(
          { id: '11', username: 'painted' },
          { kind: 'PAINT', style: { paint_id: 'paint-1', badge_id: 'badge-1' } },
        ));
      } else {
        socket.receive(entitlement({ id, username: `user_${id}` }));
      }
    }
    expect(ids.every((id) => getStvPresence(id).length === 1)).toBe(true);

    const droppedAt = Date.now();
    FakeSocket.all.forEach((socket) => socket.drop());
    vi.advanceTimersByTime(4999);
    expect(FakeSocket.all).toHaveLength(50);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(51);
    vi.advanceTimersByTime(10_000);

    const replacements = FakeSocket.all.slice(50);
    const times = replacements.map((socket) => socket.createdAt);
    expect(times[0] - droppedAt).toBe(5000);
    expect(times.at(-1) - times[0]).toBeLessThanOrEqual(5000);
    expect(peak(times, 1000)).toBeLessThanOrEqual(10);
    expect(peak(times, 500)).toBeLessThanOrEqual(5);

    const replacementIds = replacements.map(identify);
    expect(new Set(replacementIds)).toEqual(new Set(ids));
    expect(replacementIds).toHaveLength(50);
    expect(ids.every((id) => getStvPresence(id).length === 1)).toBe(true);
    expect(getStvPresence(ids[0])[0]).toEqual(expect.objectContaining({
      username: 'painted',
      paint: expect.objectContaining({ id: 'paint-1' }),
      badge: expect.objectContaining({ id: 'badge-1' }),
    }));

    const target = ids[7];
    socketFor(target).receive(entitlement({ id: '777', username: 'fresh' }));
    expect(getStvPresence(target).map((user) => user.username)).toEqual([`user_${target}`, 'fresh']);
    expect(getStvPresence(ids[8])).toHaveLength(1);
  });

  it('keeps repeated simultaneous drops of 50 channels spread and preserves their users', () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(57028700 + index));
    syncStvPresence(ids);
    openAll();
    expect(FakeSocket.all).toHaveLength(50);
    let active = [...FakeSocket.all];
    for (const socket of active) {
      const id = identify(socket);
      socket.receive(entitlement({ id, username: `user_${id}` }));
    }

    for (let wave = 0; wave < 3; wave += 1) {
      const waveStart = Date.now();
      const before = FakeSocket.all.length;
      active.forEach((socket) => socket.drop());
      vi.advanceTimersByTime(10_000);

      const replacements = FakeSocket.all.slice(before);
      expect(replacements).toHaveLength(50);
      const times = replacements.map((socket) => socket.createdAt);
      expect(times[0] - waveStart).toBe(5000);
      expect(times.at(-1) - waveStart).toBeLessThanOrEqual(10_000);
      expect(peak(times, 1000)).toBeLessThanOrEqual(10);
      expect(peak(times, 500)).toBeLessThanOrEqual(5);
      expect(new Set(replacements.map(identify))).toEqual(new Set(ids));
      expect(ids.every((id) => getStvPresence(id)[0]?.username === `user_${id}`)).toBe(true);
      active = replacements;
    }
    expect(FakeSocket.all).toHaveLength(200);
  });

  it('cancels a removed channel’s queued retry without stalling the others', () => {
    syncStvPresence(['1', '2', '3']);
    const initial = [...FakeSocket.all];
    initial.forEach(identify);
    initial.forEach((socket) => socket.drop());

    syncStvPresence(['2', '3']);
    expect(initial[0].closed).toBe(true);
    vi.advanceTimersByTime(4999);
    expect(FakeSocket.all).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(4);
    expect(identify(FakeSocket.all[3])).toBe('2');
    vi.advanceTimersByTime(99);
    expect(FakeSocket.all).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(5);
    expect(identify(FakeSocket.all[4])).toBe('3');

    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(5);
    expect(getStvPresence('1')).toEqual([]);
  });

  it('cancels every pending retry when tracking stops', () => {
    syncStvPresence(['1', '2']);
    const initial = [...FakeSocket.all];
    initial.forEach(identify);
    initial.forEach((socket) => socket.drop());
    syncStvPresence([]);

    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(initial.every((socket) => socket.closed)).toBe(true);
    expect(getStvPresence('1')).toEqual([]);
    expect(getStvPresence('2')).toEqual([]);
  });

  it('drains overdue retries on a late tick after wall time advances independently', () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(57028700 + index));
    syncStvPresence(ids);
    openAll();
    expect(FakeSocket.all).toHaveLength(50);
    FakeSocket.all.forEach(identify);
    const droppedAt = Date.now();
    FakeSocket.all.forEach((socket) => socket.drop());

    vi.setSystemTime(droppedAt + 15_000);
    vi.advanceTimersByTime(5000);
    expect(Date.now()).toBe(droppedAt + 20_000);
    expect(FakeSocket.all).toHaveLength(100);
    const replacements = FakeSocket.all.slice(50);
    expect(replacements.every((socket) => socket.createdAt === droppedAt + 20_000)).toBe(true);
    expect(new Set(replacements.map(identify))).toEqual(new Set(ids));

    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(100);
  });

  it('caps retry stagger at 5s extra when more channels than slots close together', () => {
    const ids = Array.from({ length: 60 }, (_, index) => String(57028700 + index));
    syncStvPresence(ids);
    expect(FakeSocket.all).toHaveLength(5);
    openAll();
    expect(FakeSocket.all).toHaveLength(60);
    let active = [...FakeSocket.all];
    active.forEach(identify);

    for (let wave = 0; wave < 2; wave += 1) {
      const waveStart = Date.now();
      const before = FakeSocket.all.length;
      active.forEach((socket) => socket.drop());
      vi.advanceTimersByTime(10_000);

      const replacements = FakeSocket.all.slice(before);
      expect(replacements).toHaveLength(60);
      const times = replacements.map((socket) => socket.createdAt - waveStart);
      expect(Math.min(...times)).toBe(5000);
      expect(Math.max(...times)).toBeLessThanOrEqual(10_000);
      expect(new Set(replacements.map(identify))).toEqual(new Set(ids));
      active = replacements;
    }
    expect(FakeSocket.all).toHaveLength(180);
  });

  it('reports nobody for a channel it does not track', () => {
    const { result } = renderHook(() => useStvChannelPresence(undefined));
    expect(FakeSocket.all).toHaveLength(0);
    expect(result.current).toEqual([]);
  });
});
