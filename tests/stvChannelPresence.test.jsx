import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STV_EVENT_API,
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
    FakeSocket.all.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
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

  it('reports nobody for a channel it does not track', () => {
    const { result } = renderHook(() => useStvChannelPresence(undefined));
    expect(FakeSocket.all).toHaveLength(0);
    expect(result.current).toEqual([]);
  });
});
