import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STV_EVENT_API, useStvChannelPresence } from '../src/renderer/src/components/Dialogs/useStvChannelPresence';

// A stand-in for the 7TV EventAPI socket: records what the hook sends and lets the test push server messages.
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
    this.onclose?.();
  }
}

const latest = () => FakeSocket.all.at(-1);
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
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useStvChannelPresence', () => {
  it('subscribes to the channel’s entitlements after hello and lists each Kick user once', () => {
    const { result } = renderHook(() => useStvChannelPresence(57028734));
    expect(latest().url).toBe(STV_EVENT_API);
    expect(latest().sent).toEqual([]);

    latest().receive(hello);
    expect(latest().sent).toEqual([
      { op: 35, d: { type: 'entitlement.*', condition: { platform: 'KICK', ctx: 'channel', id: '57028734' } } },
    ]);

    latest().receive(entitlement({ id: 11, username: 'lurker_one', display_name: 'Lurker_One' }));
    // 7TV repeats a user's entitlements (badge, paint, emote set) on every presence.
    latest().receive(entitlement({ id: 11, username: 'lurker_one', display_name: 'Lurker_One' }, { kind: 'PAINT' }));
    latest().receive(entitlement({ id: 12, username: 'lurker_two' }));
    expect(result.current).toEqual([
      { kickId: '11', username: 'lurker_one', displayName: 'Lurker_One', paint: null, badge: null },
      { kickId: '12', username: 'lurker_two', displayName: 'lurker_two', paint: null, badge: null },
    ]);
  });

  it('gives each user the paint and badge they selected, from the definitions sent on the same subscription', () => {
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
    expect(result.current.map(user => user.kickId)).toEqual(['11', '12']);
  });

  it('starts over for another channel, and closes without reconnecting on unmount', () => {
    const { result, rerender, unmount } = renderHook(({ id }) => useStvChannelPresence(id), { initialProps: { id: '9' } });
    const first = latest();
    first.receive(hello);
    first.receive(entitlement({ id: 11, username: 'lurker_one' }));

    rerender({ id: '10' });
    expect(first.closed).toBe(true);
    expect(result.current).toEqual([]);
    latest().receive(hello);
    expect(latest().sent[0].d.condition.id).toBe('10');

    const second = latest();
    unmount();
    expect(second.closed).toBe(true);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('calls onSubscribed with the channel once 7TV confirms the subscription, again after a reconnect', () => {
    const onSubscribed = vi.fn();
    renderHook(() => useStvChannelPresence('9', onSubscribed));
    latest().receive(hello);
    expect(onSubscribed).not.toHaveBeenCalled();

    const ack = { op: 5, d: { command: 'SUBSCRIBE', data: { id: 1, type: 'entitlement.*' } } };
    latest().receive(ack);
    expect(onSubscribed).toHaveBeenCalledWith('9');

    latest().drop();
    act(() => vi.advanceTimersByTime(5000));
    latest().receive(hello);
    latest().receive({ op: 5, d: { command: 'UNSUBSCRIBE' } });
    expect(onSubscribed).toHaveBeenCalledTimes(1);
    latest().receive(ack);
    expect(onSubscribed).toHaveBeenCalledTimes(2);
  });

  it('opens nothing without a channel', () => {
    const { result } = renderHook(() => useStvChannelPresence(undefined));
    expect(FakeSocket.all).toHaveLength(0);
    expect(result.current).toEqual([]);
  });
});
