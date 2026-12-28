import { describe, expect, it } from 'vitest';
import { PRIMARY_A, PRIMARY_B, ROOM_A, ROOM_B, MESSAGE_EVENT, AUTH_PATH, sleep, trackUnhandledRejections, until, setupControllerSuite } from './support/realtimeFixture.js';

describe('KickRealtimeController with the real Centrifugo wire protocol', () => {
  const { ctx, publications, latestState, waitConnected } = setupControllerSuite();

  it('renews an expiring token and answers server pings without reconnecting or rebuilding room subscriptions', async () => {
    ctx.fixture.options.ttl = 0.2;
    ctx.fixture.options.ping = 0.2;
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    const connection = ctx.fixture.connections[0];
    const subscriptionCount = ctx.fixture.commands('subscribe').length;
    const stateCount = ctx.events.filter((event) => event.kind === 'state').length;
    ctx.fixture.ping(connection);
    await until(() => connection.pongs === 1, 'SDK server ping pong');
    await until(() => ctx.fixture.commands('refresh').length === 1, 'SDK token renewal', 4000);
    expect(ctx.fixture.authRequests()).toHaveLength(2);
    expect(ctx.fixture.commands('refresh')[0].refresh.token).not.toBe(ctx.fixture.commands('connect')[0].connect.token);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe')).toHaveLength(subscriptionCount);
    expect(ctx.fixture.commands('unsubscribe')).toHaveLength(0);
    expect(ctx.events.filter((event) => event.kind === 'state')).toHaveLength(stateCount);
    ctx.fixture.ping(connection);
    await until(() => connection.pongs === 2, 'pong after token refresh');
    ctx.fixture.publish(PRIMARY_B, MESSAGE_EVENT, { id: 'fixture-after-renewal', chatroom_id: 102 });
    await until(() => publications(102).length === 1, 'publication after refresh');
    expect(ctx.controller.getSnapshot().every((room) => room.state === 'connected')).toBe(true);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-token-');
  }, 7000);

  it('stops on a fatal token refresh instead of leaving rooms apparently connected', async () => {
    ctx.fixture.options.ttl = 0.2;
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.options.authStatus = 403;
    await until(() => latestState(101)?.state === 'failed', 'terminal refresh authorization', 4000);
    expect(latestState(101).code).toBe(403);
    await until(() => ctx.fixture.connections[0].closed, 'socket closed after refresh failure');
    expect(ctx.fixture.authRequests()).toHaveLength(2);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    await sleep(120);
    expect(ctx.fixture.authRequests()).toHaveLength(2);
  }, 7000);

  it('tears down cleanly when the final room is removed while a real refresh command awaits its server ACK', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      ctx.fixture.options.ttl = 0.2;
      ctx.fixture.holdRefresh = true;
      await ctx.controller.setRooms([ROOM_A]);
      await waitConnected(101);
      await until(() => ctx.fixture.pendingRefreshes().length === 1, 'server-held refresh command', 4000);
      expect(ctx.fixture.authRequests()).toHaveLength(2);
      expect(ctx.fixture.commands('refresh')[0].refresh.token).not.toBe(ctx.fixture.commands('connect')[0].connect.token);
      const old = ctx.fixture.connections[0];

      await ctx.controller.setRooms([]);
      ctx.fixture.releaseRefreshes();
      await until(() => old.closed, 'socket closed with refresh ACK still racing teardown');
      expect(ctx.controller.getSnapshot()).toEqual([]);
      const requestCount = ctx.fixture.requests.length;
      const eventCount = ctx.events.length;
      await sleep(500);
      expect(ctx.fixture.requests).toHaveLength(requestCount);
      expect(ctx.fixture.authRequests()).toHaveLength(2);
      expect(ctx.fixture.connections).toHaveLength(1);
      expect(ctx.events).toHaveLength(eventCount);
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.stop();
    }
  }, 7000);

  it('replaces the stale client when explicitly retried while a real refresh command awaits its server ACK', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      ctx.fixture.options.ttl = 0.2;
      ctx.fixture.holdRefresh = true;
      await ctx.controller.setRooms([ROOM_A]);
      await waitConnected(101);
      await until(() => ctx.fixture.pendingRefreshes().length === 1, 'server-held refresh command before retry', 4000);
      expect(ctx.fixture.authRequests()).toHaveLength(2);
      const old = ctx.fixture.connections[0];
      ctx.fixture.options.ttl = null;

      await ctx.controller.retry(101);
      await waitConnected(101);
      ctx.fixture.releaseRefreshes();
      await until(() => old.closed && ctx.fixture.connections.length === 2, 'replacement socket after pending-refresh retry');
      // The replacement client reuses the cached gateway token, so no third
      // auth request is needed even though a refresh was pending.
      expect(ctx.fixture.authRequests()).toHaveLength(2);
      expect(ctx.fixture.connections[1].closed).toBe(false);
      expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 101, state: 'connected', attempt: 0 })]);
      const requestCount = ctx.fixture.requests.length;
      await sleep(500);
      expect(ctx.fixture.requests).toHaveLength(requestCount);
      expect(ctx.fixture.authRequests()).toHaveLength(2);
      expect(ctx.fixture.connections).toHaveLength(2);
      expect(latestState(101).state).toBe('connected');
      expect(unhandled.reasons).toEqual([]);
      ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-after-pending-refresh-retry' });
      await until(() => publications(101).length === 1, 'replacement publication after pending-refresh retry');
    } finally {
      unhandled.stop();
    }
  }, 7000);

  it('single-flights concurrent desired-room updates while the initial token request is pending', async () => {
    const hold = ctx.fixture.holdNextRequest(AUTH_PATH);
    const first = ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await hold.reached;
    const second = ctx.controller.setRooms([ROOM_B, ROOM_A]);
    hold.release();
    await Promise.all([first, second]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe')).toHaveLength(8);
    expect(ctx.controller.getSnapshot()).toHaveLength(2);
  });

  it('does not resurrect a removed room when its initial HTTP setup completes late', async () => {
    const hold = ctx.fixture.holdNextRequest(AUTH_PATH);
    const stale = ctx.controller.setRooms([ROOM_A]);
    await hold.reached;
    const replacement = ctx.controller.setRooms([ROOM_B]);
    const removalIndex = ctx.events.length;
    hold.release();
    await Promise.all([stale, replacement]);
    await waitConnected(102);
    expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 102, state: 'connected' })]);
    expect(ctx.events.slice(removalIndex).some((event) => event.chatroomId === 101 && event.state === 'connected')).toBe(false);
    const active = ctx.fixture.connections.filter((connection) => !connection.closed);
    expect(active).toHaveLength(1);
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-stale-setup' }, active[0]);
    ctx.fixture.publish(PRIMARY_B, MESSAGE_EVENT, { id: 'fixture-replacement' });
    await until(() => publications(102).length === 1, 'replacement room publication');
    expect(publications(101)).toHaveLength(0);
  });

  it('removes and re-adds one room without losing shared channels or accumulating delivery listeners', async () => {
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    const connection = ctx.fixture.connections[0];
    await ctx.controller.setRooms([ROOM_B]);
    await until(() => !connection.subscriptions.has(PRIMARY_A), 'removed primary unsubscribe');
    expect(connection.subscriptions.has('channel.501')).toBe(true);
    expect(connection.subscriptions.has('channel_501')).toBe(true);
    expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 102, state: 'connected' })]);
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-late-removed-room' }, connection);
    ctx.fixture.publish('channel.501', 'App\\Events\\StreamerIsLive', { id: 'fixture-shared-after-removal' });
    await until(() => publications(102).length === 1, 'remaining shared-channel owner');
    expect(publications(101)).toHaveLength(0);

    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(101);
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-readded-room', chatroom_id: 101 });
    ctx.fixture.publish('channel.501', 'App\\Events\\StreamerIsLive', { id: 'fixture-shared-after-readd' });
    await until(() => publications(101).length >= 2 && publications(102).length >= 2, 're-added room publications');
    await sleep(40);
    expect(publications(101)).toHaveLength(2);
    expect(publications(102)).toHaveLength(2);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === PRIMARY_A)).toHaveLength(2);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === 'channel.501')).toHaveLength(1);
  });

  it('ignores a late primary ACK after removal and can subscribe that room again', async () => {
    ctx.fixture.heldChannels.add(PRIMARY_A);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(102);
    await until(() => ctx.fixture.connections[0].pending.has(PRIMARY_A), 'held removed-room primary ACK');
    await ctx.controller.setRooms([ROOM_B]);
    const removalIndex = ctx.events.length;
    ctx.fixture.releaseSubscription(PRIMARY_A);
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-after-late-ack' }, ctx.fixture.connections[0]);
    await sleep(40);
    expect(ctx.events.slice(removalIndex).some((event) => event.chatroomId === 101 && event.state === 'connected')).toBe(false);
    expect(publications(101)).toHaveLength(0);
    expect(latestState(102).state).toBe('connected');
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(101);
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-after-ack-readd' });
    await until(() => publications(101).length === 1, 'publication after late ACK and re-add');
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('closes the final room and cancels token/heartbeat work, then permits a fresh room cycle', async () => {
    ctx.fixture.options.ttl = 0.2;
    ctx.fixture.options.ping = 0.2;
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const old = ctx.fixture.connections[0];
    await ctx.controller.setRooms([]);
    await until(() => old.closed, 'final room socket teardown');
    expect(ctx.controller.getSnapshot()).toEqual([]);
    const requestCount = ctx.fixture.requests.length;
    const eventCount = ctx.events.length;
    await sleep(500);
    expect(ctx.fixture.requests).toHaveLength(requestCount);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.events).toHaveLength(eventCount);

    ctx.fixture.options.ttl = null;
    await ctx.controller.setRooms([ROOM_B]);
    await waitConnected(102);
    expect(ctx.fixture.connections).toHaveLength(2);
    expect(ctx.fixture.connections[1].closed).toBe(false);
    ctx.fixture.publish(PRIMARY_B, MESSAGE_EVENT, { id: 'fixture-new-room-cycle' });
    await until(() => publications(102).length === 1, 'new cycle after final room teardown');
  }, 7000);

  it('cancels a scheduled reconnect when the final room is removed', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.state === 'reconnecting', 'scheduled room reconnect');
    await ctx.controller.setRooms([]);
    await until(() => ctx.fixture.connections.every((connection) => connection.closed), 'all reconnect sockets closed');
    const requestCount = ctx.fixture.requests.length;
    const connectionCount = ctx.fixture.connections.length;
    await sleep(120);
    expect(ctx.fixture.requests).toHaveLength(requestCount);
    expect(ctx.fixture.connections).toHaveLength(connectionCount);
    expect(ctx.controller.getSnapshot()).toEqual([]);
  });

  it('does not let final-room teardown close an immediately re-added replacement', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const remove = ctx.controller.setRooms([]);
    const readd = ctx.controller.setRooms([ROOM_A]);
    await Promise.all([remove, readd]);
    await until(() => ctx.fixture.connections.length === 2, 'immediate re-add socket');
    await waitConnected(101);
    await sleep(60);
    expect(ctx.fixture.connections[0].closed).toBe(true);
    expect(ctx.fixture.connections[1].closed).toBe(false);
    expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 101, state: 'connected' })]);
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-immediate-readd' });
    await until(() => publications(101).length === 1, 'immediate replacement publication');
  });

  it('invalidates pending setup on close without letting its late response destroy a reusable controller', async () => {
    const hold = ctx.fixture.holdNextRequest(AUTH_PATH);
    const stale = ctx.controller.setRooms([ROOM_A]);
    await hold.reached;
    await ctx.controller.close();
    expect(ctx.controller.getSnapshot()).toEqual([]);
    const replacement = ctx.controller.setRooms([ROOM_B]);
    hold.release();
    await Promise.all([stale, replacement]);
    await waitConnected(102);
    await sleep(60);
    expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 102, state: 'connected' })]);
    expect(ctx.fixture.connections.filter((connection) => !connection.closed)).toHaveLength(1);
    ctx.fixture.publish(PRIMARY_B, MESSAGE_EVENT, { id: 'fixture-after-close-race' });
    await until(() => publications(102).length === 1, 'publication after close/setup race');
    expect(publications(101)).toHaveLength(0);
  });
});
