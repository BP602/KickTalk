import { describe, expect, it, vi } from 'vitest';
import { KickRealtimeController, PRIMARY_A, ROOM_A, ROOM_B, sleep, trackUnhandledRejections, until, setupControllerSuite } from './support/realtimeFixture.js';

describe('KickRealtimeController with the real Centrifugo wire protocol', () => {
  const { ctx, stateEvents, latestState, waitConnected } = setupControllerSuite();

  it('retries transient gateway discovery failures indefinitely before creating any physical connection', async () => {
    ctx.fixture.options.discoveryStatus = 503;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => ctx.fixture.requests.filter((entry) => entry.path === '/api/v1/realtime/connection').length >= 4, 'fourth discovery attempt');
    const discoveries = () => ctx.fixture.requests.filter((entry) => entry.path === '/api/v1/realtime/connection');
    expect(new Set(discoveries().map((entry) => entry.body.client.id)).size).toBe(1);
    expect(latestState(101)).toMatchObject({ state: 'reconnecting', code: 503 });
    expect(ctx.fixture.authRequests()).toHaveLength(0);
    expect(ctx.fixture.connections).toHaveLength(0);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    ctx.fixture.options.discoveryStatus = 200;
    await waitConnected(101);
  });

  it('retries indefinitely on a capped jittered delay for 30 s, 5 min and 2 h simulated outages', async () => {
    vi.useFakeTimers();
    try {
      let discoveryCalls = 0;
      const records = [];
      const timed = new KickRealtimeController({
        fetchImpl: async () => { discoveryCalls++; return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) }; },
        apiBaseUrl: ctx.fixture.baseUrl,
        getSession: async () => ({}),
        emit: () => {},
        telemetry: (record) => records.push(record),
        minReconnectDelay: 1000, maxReconnectDelay: 45000, random: () => 0,
      });
      const timedState = () => timed.getSnapshot().find((room) => room.chatroomId === 101);
      await timed.setRooms([ROOM_A]);
      expect(discoveryCalls).toBe(1);
      expect(timedState()?.state).toBe('reconnecting');
      // 30 s, 5 min, 2 h of simulated outage: attempts keep coming, none terminal.
      for (const [label, seconds] of [['30 s', 30], ['5 min', 300], ['2 h', 7200]]) {
        const before = discoveryCalls;
        await vi.advanceTimersByTimeAsync(seconds * 1000);
        expect(discoveryCalls, label).toBeGreaterThan(before);
        expect(timedState()?.state, label).toBe('reconnecting');
        expect(timedState()?.attempt, label).toBeGreaterThan(0);
      }
      const scheduled = records.filter((record) => record.kind === 'recovery' && record.state === 'scheduled');
      expect(scheduled.length).toBeGreaterThan(20);
      expect(scheduled.every((record) => record.delayMs <= 45000)).toBe(true);
      // With random() === 0 the jitter floor is half the cap once the cap is reached.
      expect(scheduled.at(-1).delayMs).toBe(22500);
      expect(records.filter((record) => record.kind === 'recovery' && record.state === 'episode')).toHaveLength(1);
      expect(timed.getSnapshot().some((room) => room.state === 'failed')).toBe(false);
      await timed.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors Retry-After as a floor that prompts cannot reset', async () => {
    vi.useFakeTimers();
    try {
      let discoveryCalls = 0;
      const timed = new KickRealtimeController({
        fetchImpl: async () => { discoveryCalls++; return { ok: false, status: 503, headers: { get: (name) => name === 'retry-after' ? '120' : null }, json: async () => ({}) }; },
        apiBaseUrl: ctx.fixture.baseUrl,
        getSession: async () => ({}),
        emit: () => {},
        minReconnectDelay: 1000, maxReconnectDelay: 45000, random: () => 0,
      });
      await timed.setRooms([ROOM_A]);
      expect(discoveryCalls).toBe(1);
      // A prompt inside the server-imposed window must not fire an attempt.
      timed.promptRecovery();
      expect(discoveryCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(discoveryCalls).toBe(1);
      timed.promptRecovery();
      expect(discoveryCalls).toBe(1);
      // Past the first floor the scheduled timer fires the attempt; a prompt
      // still inside the next Retry-After window is ignored.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(discoveryCalls).toBe(2);
      timed.promptRecovery();
      expect(discoveryCalls).toBe(2);
      await timed.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('promptRecovery fires one attempt at once, rate-limits repeats, and records a network recovery attempt', async () => {
    vi.useFakeTimers();
    try {
      let discoveryCalls = 0;
      const records = [];
      const timed = new KickRealtimeController({
        fetchImpl: async () => { discoveryCalls++; return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) }; },
        apiBaseUrl: ctx.fixture.baseUrl,
        getSession: async () => ({}),
        emit: () => {},
        telemetry: (record) => records.push(record),
        minReconnectDelay: 1000, maxReconnectDelay: 45000, random: () => 0,
      });
      await timed.setRooms([ROOM_A]);
      expect(discoveryCalls).toBe(1);
      expect(timed.getSnapshot()[0].state).toBe('reconnecting');
      // The next scheduled attempt is a long way out (the backoff floor), so
      // only a prompt can fire one now.
      timed.promptRecovery();
      await vi.advanceTimersByTimeAsync(0);
      expect(discoveryCalls).toBe(2);
      // A second prompt within one second must not fire another attempt.
      timed.promptRecovery();
      await vi.advanceTimersByTimeAsync(0);
      expect(discoveryCalls).toBe(2);
      // The prompted attempt is recorded as a network recovery attempt, not setup.
      const prompted = records.filter((record) => record.kind === 'recovery' && record.state === 'attempt');
      expect(prompted).toHaveLength(1);
      expect(prompted[0]).toMatchObject({ reason: 'realtime_network_recovered', classification: 'network' });
      await timed.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rate-limits promptRecovery to one attempt per second and ignores prompts while connected', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.controller.promptRecovery();
    expect(ctx.fixture.connections).toHaveLength(1);
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.state === 'reconnecting', 'reconnecting after drop');
    ctx.controller.promptRecovery();
    ctx.controller.promptRecovery();
    ctx.controller.promptRecovery();
    await until(() => ctx.fixture.connections.length === 2, 'one prompt attempt');
    await sleep(60);
    expect(ctx.fixture.connections).toHaveLength(2);
    await waitConnected(101);
  });

  it('goes terminal when a fresh gateway token is denied mid-outage, after one retry with fresh tokens', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.state === 'reconnecting', 'reconnecting after drop');
    // The cached gateway token is now denied at connect (the fresh-fetch 401
    // path is covered by the HTTP authentication tests).
    ctx.fixture.connectError = { code: 101, message: 'fixture-token-denied' };
    await until(() => latestState(101)?.state === 'failed', 'terminal token rejection mid-outage');
    expect(latestState(101)).toMatchObject({ state: 'failed', code: 101 });
    expect(ctx.fixture.authRequests()).toHaveLength(2);
    const connections = ctx.fixture.connections.length;
    await sleep(150);
    expect(ctx.fixture.connections).toHaveLength(connections);
  });

  it.each([
    ['revoked', 101],
    ['expired', 109],
  ])('replaces a reused gateway token Kick rejects as %s', async (_label, code) => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const rejected = [];
    let first;
    ctx.fixture.connectError = ({ token }) => {
      first ??= token;
      if (token !== first) return null;
      rejected.push(token);
      return { code, message: 'fixture-token-rejected' };
    };
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.state === 'reconnecting', 'reconnecting after drop');
    await until(() => ['connected', 'failed'].includes(latestState(101)?.state), 'settled after rejection');
    expect(latestState(101)).toMatchObject({ state: 'connected', attempt: 0 });
    expect(rejected).toHaveLength(1);
    expect(ctx.fixture.authRequests()).toHaveLength(2);
  });

  it('recovers from an expired gateway token after a 10 minute outage by fetching fresh tokens', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      await ctx.controller.setRooms([ROOM_A]);
      await waitConnected(101);
      const issued = ctx.fixture.authRequests().length;
      ctx.fixture.disconnect(ctx.fixture.connections[0]);
      await until(() => latestState(101)?.state === 'reconnecting', 'reconnecting after drop');
      ctx.controller.gatewayTokenIssuedAt = Date.now() - 10 * 60_000;
      ctx.controller.promptRecovery();
      await until(() => ctx.fixture.authRequests().length === issued + 1, 'fresh gateway token after expiry');
      await waitConnected(101);
      expect(ctx.fixture.connections).toHaveLength(2);
      expect(unhandled.reasons).toEqual([]);
    } finally { unhandled.stop(); }
  });

  it('recovers from an expired channel token instead of looping on it', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const channel = 'private-userfeed.901';
    await until(() => ctx.fixture.channelAuthRequests(channel).length === 1, 'initial private token');
    ctx.controller.channelTokenIssuedAt.set(channel, Date.now() - 10 * 60_000);
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => ctx.fixture.connections.length === 2, 'replacement after drop');
    await until(() => ctx.fixture.channelAuthRequests(channel).length >= 2, 'fresh channel token after expiry');
    await until(() => ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel).length >= 2, 're-subscribe with fresh token');
    await waitConnected(101);
    const subscribes = ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel);
    expect(subscribes).toHaveLength(2);
    expect(subscribes[1].subscribe.token).not.toBe(subscribes[0].subscribe.token);
    expect(subscribes[1].subscribe.token).toBe(ctx.fixture.latestChannelToken(channel));
  });

  it('recovers a private channel denied with 109 on a reused token by fetching a fresh one', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const channel = 'private-userfeed.901';
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    await until(() => ctx.fixture.channelAuthRequests(channel).length === 1, 'initial private token');
    const firstToken = ctx.fixture.latestChannelToken(channel);
    // Kick rejects the still-cached token at subscribe time with 109. The
    // subscription must be rebuilt with a fresh token, not resend the same one.
    ctx.fixture.subscribeErrors.set(channel, { code: 109, message: 'fixture-channel-token-expired' });
    ctx.fixture.subscribeHandler = (connection, command) => {
      if (command.subscribe.channel === channel && command.subscribe.token !== firstToken) {
        // The fresh token is being tried: stop denying so it can ACK.
        ctx.fixture.subscribeErrors.delete(channel);
      }
      return true;
    };
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => ctx.fixture.connections.length === 2, 'replacement after drop');
    await until(() => ctx.fixture.channelAuthRequests(channel).length >= 2, 'fresh channel token after 109');
    await until(() => ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel).length >= 2, 're-subscribe with fresh token');
    await until(() => ctx.fixture.commands('subscribe').some((command) => command.subscribe.channel === channel && command.subscribe.token !== firstToken), 'fresh subscribe after 109');
    await waitConnected(101);
    const subscribes = ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel);
    // The first subscribe carries the rejected token; a later subscribe after
    // the 109 must carry a fresh token. The SDK's own resubscribe may also
    // retry the rejected token, so only the presence of a fresh subscribe is
    // pinned, not the total count.
    expect(subscribes.length).toBeGreaterThanOrEqual(2);
    expect(subscribes[0].subscribe.token).toBe(firstToken);
    expect(subscribes.some((command) => command.subscribe.token === ctx.fixture.latestChannelToken(channel))).toBe(true);
    expect(subscribes.some((command) => command.subscribe.token !== firstToken)).toBe(true);
    expect(ctx.fixture.connections.at(-1).subscriptions.has(channel)).toBe(true);
  });

  it('gives up on a private channel that keeps answering 109, never resending a refused token', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const channel = 'private-userfeed.901';
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    await until(() => ctx.fixture.connections[0].subscriptions.has(channel), 'initial private subscription');
    const sent = () => ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel)
      .map((command) => command.subscribe.token);
    const before = sent().length;
    ctx.fixture.subscribeErrors.set(channel, { code: 109, message: 'fixture-channel-token-expired' });
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.reason === 'realtime_private_subscription_denied', 'private channel given up');
    const refused = sent().slice(before);
    expect(refused).toHaveLength(3);
    expect(new Set(refused).size).toBe(3);
    await sleep(150);
    expect(sent()).toHaveLength(before + 3);
    expect(latestState(101).state).toBe('connected');
  });

  it('keeps a fresh-token gateway denial terminal', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.state === 'reconnecting', 'reconnecting after drop');
    ctx.controller.gatewayTokenIssuedAt = Date.now() - 10 * 60_000;
    ctx.fixture.connectError = { code: 101, message: 'fixture-fresh-token-denied' };
    ctx.controller.promptRecovery();
    await until(() => latestState(101)?.state === 'failed', 'terminal fresh-token denial');
    expect(latestState(101)).toMatchObject({ state: 'failed', code: 101 });
  });

  it('fetches fresh tokens after an account switch during an outage', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    await until(() => ctx.fixture.channelAuthRequests('private-userfeed.901').length >= 1, 'initial private token');
    // Keep the outage open: every replacement primary is dropped, so the
    // account switch lands before the next attempt builds its subscriptions.
    ctx.fixture.subscribeHandler = (connection, command) => {
      if (command.subscribe.channel !== PRIMARY_A) return true;
      ctx.fixture.later(() => ctx.fixture.disconnect(connection), 1);
      return false;
    };
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    // Wait for the first replacement attempt to fail too, so a recovery timer
    // is pending (not an in-flight attempt) when the account switches.
    await until(() => stateEvents(101).filter((event) => event.state === 'reconnecting').length >= 2, 'second reconnecting attempt');
    ctx.session = { token: 'fixture-account-token-2', session: 'fixture-xsrf-2', userId: 902 };
    ctx.fixture.subscribeHandler = null;
    await waitConnected(101);
    await until(() => ctx.fixture.channelAuthRequests('private-userfeed.902').length >= 1, 'private token for new account');
    expect(ctx.fixture.channelAuthRequests('private-userfeed.901').length).toBe(1);
    // The subscribe frame follows the token response, so it can arrive after the token request was seen.
    await until(() => ctx.fixture.commands('subscribe').some((command) => command.subscribe.channel === 'private-userfeed.902'), 'private subscribe for new account');
    // The new account's private subscription must not reuse the old token.
    const subscribe = ctx.fixture.commands('subscribe').find((command) => command.subscribe.channel === 'private-userfeed.902');
    expect(subscribe.subscribe.token).toBe(ctx.fixture.latestChannelToken('private-userfeed.902'));
  });

  it('drops a room removed during an outage and recovers the remaining room once', async () => {
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    ctx.fixture.disconnect(ctx.fixture.connections[0]);
    await until(() => latestState(101)?.state === 'reconnecting', 'reconnecting after drop');
    await ctx.controller.setRooms([ROOM_B]);
    expect(ctx.controller.getSnapshot().map((room) => room.chatroomId)).toEqual([102]);
    expect(latestState(102)?.state).toBe('reconnecting');
    await waitConnected(102);
    expect(ctx.fixture.connections).toHaveLength(2);
  });

  it.each([
    'ws://outside.invalid/connection/websocket',
    'wss://outside.invalid/connection/websocket',
    'wss://realtime.platform.kick.com/wrong-path',
    'wss://fixture-user:fixture-pass@realtime.platform.kick.com/connection/websocket',
  ])('rejects an unsafe discovered gateway without performing outbound traffic (%s)', async (url) => {
    ctx.fixture.httpHandler = (entry) => entry.path === '/api/v1/realtime/connection'
      ? { status: 200, body: { data: { mode: 'websocket', connections: [{ provider: 'centrifugo', credentials: { url } }] } } }
      : undefined;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => latestState(101)?.state === 'failed', 'unsafe gateway validation');
    expect(ctx.fixture.requests).toHaveLength(1);
    expect(ctx.fixture.authRequests()).toHaveLength(0);
    expect(ctx.fixture.connections).toHaveLength(0);
    expect(JSON.stringify(ctx.events)).not.toContain(url);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-pass');
    await sleep(120);
    expect(ctx.fixture.requests).toHaveLength(1);
  });
});
