import { describe, expect, it, vi } from 'vitest';
import { MetricsHelper, PRIMARY_A, PRIMARY_B, ROOM_A, ROOM_B, MESSAGE_EVENT, metricPoints, metricTotal, publicChannels, sleep, spanExporter, SpanStatusCode, telemetry, until, setupControllerSuite } from './support/realtimeFixture.js';

describe('KickRealtimeController with the real Centrifugo wire protocol', () => {
  const { ctx, stateEvents, publications, latestState, waitConnected } = setupControllerSuite();

  it('passes validated desired rooms to the synchronous callback and skips invalid payloads', async () => {
    const seen = [];
    const pending = ctx.controller.setRooms([ROOM_A], (desired) => seen.push([...desired.values()]));
    expect(seen).toEqual([[ROOM_A]]);
    await pending;

    const invalid = vi.fn();
    await expect(ctx.controller.setRooms([{ ...ROOM_A, chatroomId: 0 }], invalid)).rejects.toThrow('Invalid realtime room');
    expect(invalid).not.toHaveBeenCalled();
  });

  it('exports one ready shared Kick socket, not zero or one per room alias', async () => {
    ctx.fixture.heldChannels.add(PRIMARY_A);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(102);
    await until(() => ctx.fixture.connections[0]?.pending.has(PRIMARY_A), 'held primary ACK');
    const points = await metricPoints('kicktalk_websocket_connections_active');
    expect(points.reduce((sum, point) => sum + point.value, 0)).toBe(1);
  });

  it('exports explicit zeros until gateway and primary ACKs, then clears room removal and teardown idempotently', async () => {
    ctx.fixture.options.holdConnect = true;
    ctx.fixture.heldChannels.add(PRIMARY_A);
    ctx.fixture.heldChannels.add(PRIMARY_B);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await until(() => ctx.fixture.connections[0]?.pendingConnect, 'held gateway ACK after native open');
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(0);
    expect(spanExporter.getFinishedSpans().some((span) => span.attributes['kick.realtime.state'] === 'native_open')).toBe(true);
    ctx.fixture.releaseGateway();
    await until(() => ctx.fixture.connections[0]?.pending.has(PRIMARY_A), 'aliases ACKed but primary held');
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    ctx.fixture.releaseSubscription(PRIMARY_A);
    await waitConnected(101);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(1);
    ctx.fixture.releaseSubscription(PRIMARY_B);
    await waitConnected(102);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(2);
    await ctx.controller.setRooms([ROOM_B]);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(1);
    await ctx.controller.setRooms([]);
    await ctx.controller.setRooms([]);
    ctx.controller.close();
    ctx.controller.close();
    expect(await metricPoints('kicktalk_websocket_connections_active')).toEqual([
      expect.objectContaining({ value: 0, attributes: { transport: 'kick', connection_kind: 'shared_socket' } }),
    ]);
    expect(await metricPoints('kicktalk_realtime_rooms_ready')).toEqual([
      expect.objectContaining({ value: 0, attributes: { transport: 'kick', connection_kind: 'primary_room' } }),
    ]);
  });

  it('separates private warnings from primary terminal failures without exposing private identity or errors', async () => {
    ctx.session = { token: 'SECRET_SESSION_TOKEN', session: 'SECRET_CSRF', userId: 987654321 };
    ctx.fixture.subscribeErrors.set('private-userfeed.987654321', { code: 103, message: 'SECRET_PRIVATE_ERROR' });
    const warnings = await metricTotal('kicktalk_realtime_private_subscription_warnings_total');
    const terminal = await metricTotal('kicktalk_realtime_terminal_failures_total');
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(101);
    await waitConnected(102);
    await until(() => latestState(101)?.reason === 'realtime_private_subscription_denied', 'private warning');
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(2);
    expect(await metricTotal('kicktalk_realtime_private_subscription_warnings_total') - warnings).toBe(1);
    expect(await metricTotal('kicktalk_realtime_terminal_failures_total') - terminal).toBe(0);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    expect(await metricTotal('kicktalk_realtime_private_subscription_warnings_total') - warnings).toBe(1);
    const attributes = spanExporter.getFinishedSpans().map((span) => span.attributes);
    expect(attributes.some((value) => value['kick.realtime.channel_kind'] === 'private_userfeed')).toBe(true);
    for (const secret of ['987654321', 'SECRET_', 'private-userfeed.', 'kick.realtime.channel"']) {
      expect(JSON.stringify(attributes)).not.toContain(secret);
    }
    ctx.fixture.subscribeErrors.set(PRIMARY_A, { code: 103, message: 'SECRET_PRIMARY_ERROR' });
    await ctx.controller.retry();
    await until(() => latestState(101)?.state === 'failed', 'primary rejection');
    await waitConnected(102);
    expect(await metricTotal('kicktalk_realtime_terminal_failures_total') - terminal).toBe(1);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(1);
    await ctx.controller.setRooms([ROOM_A]);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
  });

  it('never reports readiness for rejected gateway ACKs and counts only one terminal room transition', async () => {
    ctx.fixture.connectError = { code: 103, message: 'SECRET_GATEWAY_DENIAL' };
    const terminal = await metricTotal('kicktalk_realtime_terminal_failures_total');
    const errors = await metricTotal('kicktalk_connection_errors_total');
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => latestState(101)?.state === 'failed', 'gateway rejection');
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_terminal_failures_total') - terminal).toBe(1);
    expect(await metricTotal('kicktalk_connection_errors_total')).toBe(errors);
    expect(JSON.stringify(spanExporter.getFinishedSpans().map((span) => span.attributes))).not.toContain('SECRET_GATEWAY_DENIAL');
  });

  it('tracks disabled lifecycle without recording traces and re-enables with current zeros', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    telemetry.enabled = false;
    spanExporter.reset();
    ctx.fixture.heldChannels.add(PRIMARY_A);
    await ctx.controller.retry();
    await until(() => ctx.fixture.connections.at(-1)?.pending.has(PRIMARY_A), 'disabled replacement primary ACK');
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(0);
    ctx.fixture.releaseSubscription(PRIMARY_A);
    await waitConnected(101);
    telemetry.enabled = true;
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(1);
    telemetry.enabled = false;
    ctx.controller.close();
    ctx.controller.close();
    expect(spanExporter.getFinishedSpans()).toEqual([]);
    telemetry.enabled = true;
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(0);
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    ctx.session = {};
    ctx.controller.close(); // The main logout path uses the same close boundary.
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(0);
  });

  it('counts a long outage as one episode, retries indefinitely, and never goes failed', async () => {
    const episodes = await metricTotal('kicktalk_realtime_reconnect_episodes_total');
    const attempts = await metricTotal('kicktalk_realtime_reconnect_attempts_total');
    const terminal = await metricTotal('kicktalk_realtime_terminal_failures_total');
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(101);
    await waitConnected(102);
    // Socket-only outage: attempts re-run discovery and re-subscribe, but the
    // cached gateway token is reused. Drop every replacement at its primary
    // so the outage stays open past the old three-attempt budget: the rooms
    // stay reconnecting, all under one episode.
    // Both primaries must be dropped: an ACKed primary clears the episode.
    ctx.fixture.subscribeHandler = (connection, command) => {
      if (command.subscribe.channel !== PRIMARY_A && command.subscribe.channel !== PRIMARY_B) return true;
      ctx.fixture.later(() => ctx.fixture.disconnect(connection), 1);
      return false;
    };
    ctx.fixture.closeSocket(ctx.fixture.connections[0], 1011, 'SECRET_SOCKET_REASON');
    await until(() => stateEvents(101).filter((event) => event.state === 'reconnecting').length >= 4, 'fourth reconnecting state');
    await until(() => ctx.fixture.requests.filter((entry) => entry.path === '/api/v1/realtime/connection').length >= 4, 'fourth discovery attempt');
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(latestState(101)?.state).toBe('reconnecting');
    expect(latestState(102)?.state).toBe('reconnecting');
    // One episode for the whole outage, however many attempts it took.
    expect(await metricTotal('kicktalk_realtime_reconnect_episodes_total') - episodes).toBe(1);
    expect(await metricTotal('kicktalk_realtime_reconnect_attempts_total') - attempts).toBeGreaterThanOrEqual(3);
    expect(await metricTotal('kicktalk_realtime_terminal_failures_total') - terminal).toBe(0);
    ctx.fixture.subscribeHandler = null;
    await waitConnected(101);
    await waitConnected(102);
    expect(await metricTotal('kicktalk_realtime_reconnect_episodes_total') - episodes).toBe(1);
    const spans = spanExporter.getFinishedSpans();
    const delays = spans.filter((span) => span.name === 'kick.realtime.recovery' && span.attributes['kick.realtime.state'] === 'scheduled')
      .map((span) => span.attributes['kick.realtime.delay_ms']);
    expect(delays.length).toBeGreaterThanOrEqual(4);
    // Capped with jitter: never above the 20 ms test cap, never below half of it.
    expect(delays.every((delay) => delay >= 5 && delay <= 20)).toBe(true);
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain('SECRET_SOCKET_REASON');
    expect(spans.filter((span) => span.status.code === SpanStatusCode.ERROR)).toEqual([]);
    // Recovered by the end of the test: both rooms ready again.
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(2);
  });

  it('starts a fresh logical recovery episode only after the prior primary readiness recovers', async () => {
    const episodes = await metricTotal('kicktalk_realtime_reconnect_episodes_total');
    const attempts = await metricTotal('kicktalk_realtime_reconnect_attempts_total');
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(101);
    await waitConnected(102);
    for (let count = 2; count <= 3; count++) {
      ctx.fixture.closeSocket(ctx.fixture.connections.at(-1), 1001, 'SECRET_CLOSE_REASON');
      await until(() => ctx.fixture.connections.length === count, 'replacement shared socket');
      await waitConnected(101);
      await waitConnected(102);
      expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(1);
      expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(2);
    }
    expect(await metricTotal('kicktalk_realtime_reconnect_episodes_total') - episodes).toBe(2);
    expect(await metricTotal('kicktalk_realtime_reconnect_attempts_total') - attempts).toBe(2);
    expect(spanExporter.getFinishedSpans().filter((span) => span.attributes['kick.realtime.state'] === 'ready')
      .map((span) => span.attributes['kick.realtime.episode'])).toEqual([1, 2]);
    // Recovered reconnects stay out of error views.
    const spans = spanExporter.getFinishedSpans();
    expect(spans.filter((span) => span.name === 'kick.realtime.recovery').length).toBeGreaterThan(0);
    expect(spans.filter((span) => span.status.code === SpanStatusCode.ERROR)).toEqual([]);
  });

  it('labels retained renderer 7TV error and retry notifications separately from Kick', async () => {
    const errors = await metricTotal('kicktalk_connection_errors_total');
    const retries = await metricTotal('kicktalk_websocket_reconnections_total');
    MetricsHelper.recordConnectionError('stv_ws_error', 101);
    MetricsHelper.recordReconnection(101, 'stv_ws_close');
    expect(await metricTotal('kicktalk_connection_errors_total') - errors).toBe(1);
    expect(await metricTotal('kicktalk_websocket_reconnections_total') - retries).toBe(1);
    expect((await metricPoints('kicktalk_connection_errors_total')).every((point) => point.attributes.transport === 'seventv')).toBe(true);
    expect((await metricPoints('kicktalk_websocket_reconnections_total')).every((point) => point.attributes.transport === 'seventv')).toBe(true);
    expect(await metricTotal('kicktalk_websocket_connections_active')).toBe(0);
    expect(await metricTotal('kicktalk_realtime_rooms_ready')).toBe(0);
  });

  it('stays connecting after native open and other ACKs until the primary room subscription is ready', async () => {
    ctx.fixture.heldChannels.add(PRIMARY_A);
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => ctx.fixture.connections[0]?.pending.has(PRIMARY_A), 'pending primary subscription');
    const connection = ctx.fixture.connections[0];
    expect(connection.socket.readyState).toBe(WebSocket.OPEN);
    expect([...connection.subscriptions].sort()).toEqual(publicChannels(ROOM_A).filter((channel) => channel !== PRIMARY_A).sort());
    expect(stateEvents(101).some((event) => event.state === 'connecting')).toBe(true);
    expect(stateEvents(101).some((event) => event.state === 'connected')).toBe(false);
    expect(ctx.controller.getSnapshot().find((room) => room.chatroomId === 101).state).not.toBe('connected');
    const discovery = ctx.fixture.requests.find((entry) => entry.path === '/api/v1/realtime/connection');
    expect(discovery).toMatchObject({
      method: 'POST',
      body: { client: { type: 'web' }, capabilities: { accepted_providers: [{ provider: 'centrifugo' }] } },
      headers: { accept: 'application/json', 'content-type': 'application/json', 'x-app-platform': 'web', origin: 'https://kick.com' },
    });
    expect(discovery.body.client.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(ctx.fixture.authRequests()[0].body).toEqual({ client_id: discovery.body.client.id });
    expect(ctx.fixture.authRequests()[0].headers.authorization).toBeUndefined();

    ctx.fixture.releaseSubscription(PRIMARY_A);
    await waitConnected(101);
    expect(ctx.controller.getSnapshot().find((room) => room.chatroomId === 101)).toMatchObject({ state: 'connected', attempt: 0 });
    expect(ctx.fixture.channelAuthRequests()).toHaveLength(0);
    expect(stateEvents(101).filter((event) => event.state === 'connected')).toHaveLength(1);
  });

  it('shares one socket and subscription per channel across rooms without duplicate room deliveries', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await waitConnected(102);
    await ctx.controller.setRooms([ROOM_B, ROOM_A]);
    const channels = [...new Set([...publicChannels(ROOM_A), ...publicChannels(ROOM_B)])].sort();
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe').map((command) => command.subscribe.channel).sort()).toEqual(channels);
    expect(ctx.controller.getHealthSummary()).toEqual({
      rooms: 2, ready: 2, reconnecting: 0, failed: 0, gatewayConnected: true, msSinceLastChatMessage: null,
    });

    const sharedEvent = 'App\\Events\\StreamerIsLive';
    ctx.fixture.publish('channel.501', sharedEvent, { id: 'fixture-live', channel_id: 501 });
    await until(() => publications(102).length >= 1, 'shared publication');
    expect(ctx.controller.getHealthSummary().msSinceLastChatMessage).toBeNull();
    const message = { id: 'fixture-message', chatroom_id: 101, content: 'fixture text', sender: { id: 1, username: 'fixture' } };
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, message);
    ctx.fixture.publish('chatrooms.101', MESSAGE_EVENT, message);
    ctx.fixture.publish('chatroom_101', MESSAGE_EVENT, { sender: message.sender, content: message.content, chatroom_id: 101, id: message.id });
    await until(() => publications(101).length >= 2 && publications(102).length >= 1, 'shared and primary publications');
    await sleep(40);
    expect(publications(101)).toHaveLength(2);
    expect(publications(102)).toHaveLength(1);
    expect(publications(101).find((event) => event.event === MESSAGE_EVENT)).toMatchObject({
      chatroomId: 101, channel: PRIMARY_A, event: MESSAGE_EVENT, data: JSON.stringify(message),
    });
    expect(publications(102)[0]).toMatchObject({ chatroomId: 102, channel: 'channel.501', event: sharedEvent });
    expect(ctx.controller.getHealthSummary().msSinceLastChatMessage).toEqual(expect.any(Number));
    expect(stateEvents(101).filter((event) => event.state === 'connected')).toHaveLength(1);
    expect(stateEvents(102).filter((event) => event.state === 'connected')).toHaveLength(1);
  });

  it('delivers non-consecutive repeats of an idless chatroom state while retaining alias and stable message dedup', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const updateEvent = 'App\\Events\\ChatroomUpdatedEvent';
    const emotesOn = { emotes_mode: true };
    const emotesOff = { emotes_mode: false };
    ctx.fixture.publish(PRIMARY_A, updateEvent, emotesOn);
    ctx.fixture.publish('chatrooms.101', updateEvent, emotesOn);
    ctx.fixture.publish(PRIMARY_A, updateEvent, emotesOff);
    ctx.fixture.publish('chatrooms.101', updateEvent, emotesOn);
    const updates = () => publications(101).filter((event) => event.event === updateEvent);
    await until(() => updates().length >= 3, 'A-B-A chatroom state publications');
    await sleep(40);
    expect(updates()).toHaveLength(3);
    expect(updates().map((event) => JSON.parse(event.data).emotes_mode)).toEqual([true, false, true]);

    const message = { id: 'fixture-state-sequence-message', chatroom_id: 101, content: 'fixture text', sender: { id: 1, username: 'fixture' } };
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, message);
    ctx.fixture.publish('chatrooms.101', MESSAGE_EVENT, message);
    ctx.fixture.publish('chatroom_101', MESSAGE_EVENT, { sender: message.sender, content: message.content, chatroom_id: 101, id: message.id });
    await until(() => publications(101).length >= 4, 'stable-ID message after state sequence');
    await sleep(40);
    expect(publications(101)).toHaveLength(4);
    expect(publications(101).filter((event) => event.event === MESSAGE_EVENT)).toEqual([
      expect.objectContaining({ channel: PRIMARY_A, data: JSON.stringify(message) }),
    ]);
  });

  it('delivers room clears without a body, suppresses aliases, and keeps subsequent clears ordered with chat', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const clear = 'App\\Events\\ChatroomClearEvent';
    const alias = 'chatrooms.101';
    const message = { id: 'between-clears', content: 'fixture text' };
    ctx.fixture.publish(PRIMARY_A, clear);
    ctx.fixture.publish(alias, clear, {});
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, message);
    ctx.fixture.publish(alias, MESSAGE_EVENT, message);
    // The second clear reaches the room through an alias first. It is not a copy of the pre-chat clear.
    ctx.fixture.publish(alias, clear, {});
    ctx.fixture.publish(PRIMARY_A, clear);
    // A repeat on the originating channel is also a clear, even with no intervening chat.
    ctx.fixture.publish(alias, clear, {});
    ctx.fixture.publish(PRIMARY_A, clear);
    const sentinel = 'App\\Events\\ChatroomUpdatedEvent';
    ctx.fixture.publish(PRIMARY_A, sentinel, { emotes_mode: true });
    await until(() => publications(101).some((event) => event.event === sentinel), 'publication after three clears');

    expect(publications(101).map(({ event, channel, data }) => [event, channel, JSON.parse(data)])).toEqual([
      [clear, PRIMARY_A, {}],
      [MESSAGE_EVENT, PRIMARY_A, message],
      [clear, alias, {}],
      [clear, alias, {}],
      [sentinel, PRIMARY_A, { emotes_mode: true }],
    ]);
  });

  it.each([
    ['pin created-deleted-created', 'PinnedMessageCreatedEvent', 'PinnedMessageDeletedEvent', { message: { id: 'fixture-pin' } }, {}],
    ['pin deleted-created-deleted', 'PinnedMessageDeletedEvent', 'PinnedMessageCreatedEvent', {}, { message: { id: 'fixture-pin' } }],
    ['poll updated-deleted-updated', 'PollUpdateEvent', 'PollDeleteEvent', { poll: { title: 'fixture-poll' } }, {}],
    ['poll deleted-updated-deleted', 'PollDeleteEvent', 'PollUpdateEvent', {}, { poll: { title: 'fixture-poll' } }],
    ['live stopped-live', 'StreamerIsLive', 'StopStreamBroadcast', { livestream: { id: 701 } }, {}],
    ['stopped live-stopped', 'StopStreamBroadcast', 'StreamerIsLive', {}, { livestream: { id: 701 } }],
  ])('delivers all opposing %s transitions while suppressing their adjacent aliases', async (_name, first, opposite, firstData, oppositeData) => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const sequence = [
      [`App\\Events\\${first}`, firstData],
      [`App\\Events\\${opposite}`, oppositeData],
      [`App\\Events\\${first}`, firstData],
    ];
    for (const [event, data] of sequence) {
      ctx.fixture.publish(PRIMARY_A, event, data);
      ctx.fixture.publish('chatrooms.101', event, data);
      ctx.fixture.publish('chatroom_101', event, data);
    }
    await until(() => publications(101).length >= 3, 'three opposing lifecycle transitions');
    await sleep(40);
    expect(publications(101).map((event) => [event.event, JSON.parse(event.data)])).toEqual(sequence);
    expect(publications(101).every((event) => event.channel === PRIMARY_A)).toBe(true);
  });

  it('tracks primary readiness independently when a new room joins an already connected socket', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.heldChannels.add(PRIMARY_B);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await until(() => ctx.fixture.connections[0].pending.has(PRIMARY_B), 'second room pending primary');
    expect(latestState(101).state).toBe('connected');
    expect(latestState(102).state).not.toBe('connected');
    expect(ctx.fixture.connections).toHaveLength(1);
    ctx.fixture.releaseSubscription(PRIMARY_B);
    await waitConnected(102);
  });

  it.each([401, 403])('stops on HTTP %i authentication without exposing response data or retrying automatically', async (status) => {
    ctx.fixture.options.authStatus = status;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => latestState(101)?.state === 'failed', 'terminal token authorization failure');
    const failure = latestState(101);
    expect(failure).toMatchObject({ kind: 'state', chatroomId: 101, state: 'failed', code: status });
    expect(failure.reason).toEqual(expect.any(String));
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-token-');
    // The failed room exports an ERROR span carrying its room id and reason.
    const errorSpans = spanExporter.getFinishedSpans()
      .filter((span) => span.status.code === SpanStatusCode.ERROR);
    expect(errorSpans).toHaveLength(1);
    expect(errorSpans[0].attributes).toMatchObject({
      'kick.realtime.state': 'failed',
      'kick.realtime.room_id': 101,
      'kick.realtime.reason': failure.reason,
      'kick.realtime.code': status,
    });
    await sleep(120);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(ctx.fixture.connections).toHaveLength(0);
  });

  it('allows an explicit room retry to recover a terminal authentication failure', async () => {
    ctx.fixture.options.authStatus = 401;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => latestState(101)?.state === 'failed', 'initial terminal failure');
    ctx.fixture.options.authStatus = 200;
    await ctx.controller.retry(101);
    await waitConnected(101);
    expect(ctx.fixture.authRequests()).toHaveLength(2);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 101, state: 'connected', attempt: 0 })]);
  });

  it('retries transient HTTP token failures indefinitely instead of exhausting into failed', async () => {
    ctx.fixture.options.authStatus = 503;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => ctx.fixture.authRequests().length >= 4, 'fourth HTTP token attempt');
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
    expect(latestState(101)?.state).toBe('reconnecting');
    expect(latestState(101).attempt).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    expect(ctx.fixture.connections).toHaveLength(0);
    // Recovery is still possible after the outage ends.
    ctx.fixture.options.authStatus = 200;
    await waitConnected(101);
  });

  it('marks a room added after fatal authentication as failed until an explicit retry', async () => {
    ctx.fixture.options.authStatus = 401;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => latestState(101)?.state === 'failed', 'initial terminal room state');
    const terminal = { ...latestState(101) };
    expect(terminal.reason).toEqual(expect.any(String));
    expect(terminal.code).toBe(401);
    expect(ctx.fixture.authRequests()).toHaveLength(1);

    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await until(() => latestState(102)?.state === 'failed', 'new room inherits terminal state');
    expect(latestState(102)).toMatchObject({ state: 'failed', reason: terminal.reason, code: terminal.code });
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    await sleep(120);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(ctx.fixture.connections).toHaveLength(0);
    expect(latestState(102).state).toBe('failed');

    ctx.fixture.options.authStatus = 200;
    await ctx.controller.retry(102);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    expect(ctx.fixture.authRequests()).toHaveLength(2);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.controller.getSnapshot()).toEqual([
      expect.objectContaining({ chatroomId: 101, state: 'connected', attempt: 0 }),
      expect.objectContaining({ chatroomId: 102, state: 'connected', attempt: 0 }),
    ]);
  });

  it('keeps a room added during a transient outage in the shared recovery instead of failing it', async () => {
    ctx.fixture.options.authStatus = 503;
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => ctx.fixture.authRequests().length >= 2, 'second attempt during outage');
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await until(() => latestState(102)?.state === 'reconnecting', 'new room joins recovery');
    expect(stateEvents(102).some((event) => event.state === 'failed')).toBe(false);
    ctx.fixture.options.authStatus = 200;
    await Promise.all([waitConnected(101), waitConnected(102)]);
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('keeps counting attempts on socket open or connect ACK before primary readiness instead of resetting', async () => {
    ctx.fixture.subscribeHandler = (connection, command) => {
      if (command.subscribe.channel !== PRIMARY_A) return true;
      ctx.fixture.later(() => ctx.fixture.disconnect(connection), 1);
      return false;
    };
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => ctx.fixture.connections.length >= 4, 'fourth pre-readiness attempt');
    expect(stateEvents(101).some((event) => event.state === 'connected')).toBe(false);
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
    expect(latestState(101)?.state).toBe('reconnecting');
    expect(latestState(101).attempt).toBeGreaterThanOrEqual(3);
    const attempts = stateEvents(101)
      .filter((event) => ['connecting', 'reconnecting'].includes(event.state))
      .map((event) => event.attempt);
    expect(attempts.every((attempt, index) => index === 0 || attempt >= attempts[index - 1])).toBe(true);
    expect(new Set(attempts).size).toBeGreaterThanOrEqual(3);
  });

  it('resets the retry budget after primary readiness so independent later outages can recover', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    for (let outage = 0; outage < 4; outage += 1) {
      const previousCount = ctx.fixture.connections.length;
      ctx.fixture.disconnect(ctx.fixture.connections.at(-1));
      await until(() => ctx.fixture.connections.length > previousCount, 'replacement physical connection');
      await waitConnected(101);
      expect(ctx.controller.getSnapshot().find((room) => room.chatroomId === 101).attempt).toBe(0);
    }
    expect(ctx.fixture.connections).toHaveLength(5);
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
  });

  it('treats a permanent protocol connect error as terminal and sanitizes its reason', async () => {
    ctx.fixture.connectError = { code: 101, message: 'fixture-token-1 fixture-private-response-marker' };
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => latestState(101)?.state === 'failed', 'terminal protocol authorization');
    expect(latestState(101).code).toBe(101);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-token-');
    await sleep(120);
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('honors fatal server disconnect advice instead of reconnecting a ready room', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.disconnect(ctx.fixture.connections[0], 3500, 'fixture-private-response-marker');
    await until(() => latestState(101)?.state === 'failed', 'terminal server disconnect');
    expect(latestState(101).code).toBe(3500);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    await sleep(120);
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('keeps retrying transient server disconnects after readiness when primary readiness is not regained', async () => {
    let dropPrimary = false;
    ctx.fixture.subscribeHandler = (connection, command) => {
      if (!dropPrimary || command.subscribe.channel !== PRIMARY_A) return true;
      ctx.fixture.later(() => ctx.fixture.disconnect(connection), 1);
      return false;
    };
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    dropPrimary = true;
    ctx.fixture.disconnect(ctx.fixture.connections.at(-1));
    await until(() => ctx.fixture.connections.length >= 5, 'fifth physical connection during outage');
    expect(stateEvents(101).filter((event) => event.state === 'connected')).toHaveLength(1);
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
    expect(latestState(101)).toMatchObject({ state: 'reconnecting', code: 3001 });
    expect(latestState(101).attempt).toBeGreaterThanOrEqual(3);
    dropPrimary = false;
    await waitConnected(101);
    expect(stateEvents(101).filter((event) => event.state === 'connected')).toHaveLength(2);
  });

  it('treats a fatal-range server disconnect in the 4500 range as terminal without reconnecting', async () => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.disconnect(ctx.fixture.connections[0], 4500, 'fixture terminal disconnect');
    await until(() => latestState(101)?.state === 'failed', 'terminal 4500 server disconnect');
    expect(latestState(101).code).toBe(4500);
    await sleep(120);
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('retries a temporary protocol connect error indefinitely instead of treating it as terminal', async () => {
    ctx.fixture.connectError = { code: 111, message: 'fixture temporary connect error', temporary: true };
    await ctx.controller.setRooms([ROOM_A]);
    await until(() => ctx.fixture.connections.length >= 4, 'fourth attempt after temporary connect errors');
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
    expect(latestState(101)).toMatchObject({ state: 'reconnecting', code: 111 });
    expect(stateEvents(101).some((event) => event.state === 'reconnecting')).toBe(true);
    ctx.fixture.connectError = null;
    await waitConnected(101);
  });

  it.each([3500, 4500])('treats a fatal-range raw socket close (%i) as terminal without reconnecting', async (code) => {
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    ctx.fixture.closeSocket(ctx.fixture.connections[0], code);
    await until(() => latestState(101)?.state === 'failed', 'terminal raw socket close');
    expect(latestState(101).code).toBe(code);
    await sleep(120);
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('keeps retrying transient raw socket closes when primary readiness is not regained', async () => {
    let dropPrimary = false;
    ctx.fixture.subscribeHandler = (connection, command) => {
      if (!dropPrimary || command.subscribe.channel !== PRIMARY_A) return true;
      ctx.fixture.later(() => ctx.fixture.closeSocket(connection, 1012), 1);
      return false;
    };
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    dropPrimary = true;
    ctx.fixture.closeSocket(ctx.fixture.connections.at(-1), 1012);
    await until(() => ctx.fixture.connections.length >= 5, 'fifth physical connection after raw closes');
    expect(stateEvents(101).filter((event) => event.state === 'connected')).toHaveLength(1);
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
    expect(latestState(101)).toMatchObject({ state: 'reconnecting' });
    dropPrimary = false;
    await waitConnected(101);
  });

  it('keeps another ready room receiving when one primary subscription is permanently denied', async () => {
    ctx.fixture.subscribeErrors.set(PRIMARY_A, { code: 103, message: 'fixture-private-response-marker' });
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await until(() => latestState(101)?.state === 'failed', 'terminal room subscription denial');
    await waitConnected(102);
    expect(latestState(101).code).toBe(103);
    expect(ctx.fixture.connections).toHaveLength(1);
    ctx.fixture.publish(PRIMARY_B, MESSAGE_EVENT, { id: 'fixture-surviving-room', chatroom_id: 102 });
    await until(() => publications(102).length === 1, 'surviving room publication');
    expect(publications(101)).toHaveLength(0);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    await sleep(120);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === PRIMARY_A)).toHaveLength(1);
  });
});
