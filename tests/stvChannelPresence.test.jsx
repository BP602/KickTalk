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
const entitlement = (kick, { type = 'entitlement.create', kind = 'BADGE', stvId = `stv-${kick?.id}` } = {}) => ({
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
      { kickId: '11', username: 'lurker_one', displayName: 'Lurker_One' },
      { kickId: '12', username: 'lurker_two', displayName: 'lurker_two' },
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

  it('opens nothing without a channel', () => {
    const { result } = renderHook(() => useStvChannelPresence(undefined));
    expect(FakeSocket.all).toHaveLength(0);
    expect(result.current).toEqual([]);
  });
});
