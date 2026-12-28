import { describe, expect, it } from 'vitest';
import { PRIMARY_A, ROOM_A, ROOM_B, MESSAGE_EVENT, CHANNEL_AUTH_PATH, sleep, trackUnhandledRejections, until, setupControllerSuite } from './support/realtimeFixture.js';

describe('KickRealtimeController with the real Centrifugo wire protocol', () => {
  const { ctx, stateEvents, publications, latestState, waitConnected } = setupControllerSuite();

  it('shares authenticated global subscriptions across rooms while keeping credentials main-only', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const rooms = [{ ...ROOM_A, livestreamId: 701 }, { ...ROOM_B, livestreamId: 701 }];
    await ctx.controller.setRooms(rooms);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    const privateChannels = ['private-userfeed.901', 'private-channelpoints-901', 'private-livestream.701', 'predictions-channel-501'];
    await until(() => privateChannels.every((channel) => ctx.fixture.connections[0].subscriptions.has(channel)), 'authenticated global subscriptions');
    for (const channel of privateChannels) {
      expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel)).toHaveLength(1);
    }
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(ctx.fixture.authRequests()[0].headers).toMatchObject({
      authorization: 'Bearer fixture-account-token', 'x-xsrf-token': 'fixture-xsrf',
    });
    ctx.fixture.publish('private-userfeed.901', 'App\\Events\\UserSubscriptionEvent', { id: 'fixture-global-private' });
    await until(() => publications(101).length === 1 && publications(102).length === 1, 'private global room owners');
    await sleep(40);
    expect(publications(101)).toHaveLength(1);
    expect(publications(102)).toHaveLength(1);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-account-token');
    expect(JSON.stringify(ctx.controller.getSnapshot())).not.toContain('fixture-xsrf');

    await ctx.controller.setRooms([{ ...ROOM_B, livestreamId: 701 }]);
    expect(ctx.fixture.connections[0].subscriptions.has('private-userfeed.901')).toBe(true);
    ctx.fixture.publish('private-userfeed.901', 'App\\Events\\UserSubscriptionEvent', { id: 'fixture-global-remaining-owner' });
    await until(() => publications(102).length === 2, 'remaining authenticated global owner');
    expect(publications(101)).toHaveLength(1);
  });

  it('exposes a private subscription denial without killing primary chat readiness or retrying it indefinitely', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    ctx.fixture.subscribeErrors.set('private-userfeed.901', { code: 103, message: 'fixture-private-response-marker' });
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    await until(() => latestState(101)?.reason === 'realtime_private_subscription_denied'
      && latestState(102)?.reason === 'realtime_private_subscription_denied', 'visible private subscription denial');
    for (const roomId of [101, 102]) {
      expect(latestState(roomId)).toMatchObject({ state: 'connected', reason: 'realtime_private_subscription_denied', code: 103 });
    }
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-public-after-private-denial' });
    await until(() => publications(101).length === 1, 'public chat after private denial');
    expect(stateEvents(101).some((event) => event.state === 'failed')).toBe(false);
    expect(stateEvents(102).some((event) => event.state === 'failed')).toBe(false);
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    await sleep(120);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === 'private-userfeed.901')).toHaveLength(1);
  });

  it('authenticates only private channels with their issued permission JWTs under the parent connection JWT', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const privateChannels = ['private-userfeed.901', 'private-channelpoints-901', 'private-livestream.701'];
    await ctx.controller.setRooms([{ ...ROOM_A, livestreamId: 701 }, { ...ROOM_B, livestreamId: 701 }]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    await until(() => [...privateChannels, 'predictions-channel-501'].every((channel) => ctx.fixture.connections[0].subscriptions.has(channel)), 'token-authorized private subscriptions');

    expect(ctx.fixture.commands('connect')).toHaveLength(1);
    expect(ctx.fixture.commands('connect')[0].connect.token).toBe(ctx.fixture.connectionTokens[0]);
    expect(ctx.fixture.commands('connect')[0].connect.token).not.toBe('fixture-account-token');
    expect(ctx.fixture.channelAuthRequests().map((entry) => entry.body.channel).sort()).toEqual([...privateChannels].sort());
    expect(ctx.fixture.channelAuthRequests('predictions-channel-501')).toHaveLength(0);
    expect(ctx.fixture.channelAuthRequests(PRIMARY_A)).toHaveLength(0);
    for (const entry of ctx.fixture.channelAuthRequests()) {
      expect(entry.method).toBe('POST');
      expect(entry.body).toEqual({ channel: entry.body.channel });
      expect(entry.headers).toMatchObject({
        authorization: 'Bearer fixture-account-token', 'x-xsrf-token': 'fixture-xsrf',
      });
    }
    for (const channel of privateChannels) {
      const commands = ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel);
      expect(commands).toHaveLength(1);
      expect(commands[0].subscribe.token).toBe(ctx.fixture.latestChannelToken(channel));
      expect(commands[0].subscribe.token).not.toBe(ctx.fixture.connectionTokens[0]);
    }
    expect(ctx.fixture.commands('subscribe').find((command) => command.subscribe.channel === 'predictions-channel-501').subscribe.token).toBeUndefined();
    expect(ctx.fixture.commands('subscribe').find((command) => command.subscribe.channel === PRIMARY_A).subscribe.token).toBeUndefined();

    ctx.fixture.publish('private-userfeed.901', 'App\\Events\\UserSubscriptionEvent', { id: 'fixture-own-private-event' });
    ctx.fixture.publish('private-livestream.701', 'App\\Events\\LivestreamUpdated', { id: 'fixture-own-livestream-event' });
    await until(() => publications(101).length === 2 && publications(102).length === 2, 'own private events for both room owners');
    const publicBoundary = JSON.stringify({ events: ctx.events, snapshot: ctx.controller.getSnapshot() });
    for (const secret of ['fixture-account-token', 'fixture-xsrf', ctx.fixture.connectionTokens[0], ...privateChannels.map((channel) => ctx.fixture.latestChannelToken(channel))]) {
      expect(publicBoundary).not.toContain(secret);
    }
  });

  it('renews an expiring private channel JWT by sub-refresh without refreshing or changing primary chat state', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const channel = 'private-userfeed.901';
    ctx.fixture.subscriptionTtls.set(channel, 0.02);
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    await until(() => ctx.fixture.connections[0].subscriptions.has(channel), 'initial private JWT subscription');
    const initialToken = ctx.fixture.latestChannelToken(channel);
    const stateCount = stateEvents(101).length;
    expect(ctx.fixture.channelAuthRequests(channel)).toHaveLength(1);

    await until(() => ctx.fixture.commands('sub_refresh').some((command) => command.sub_refresh.channel === channel), 'private channel sub-refresh', 4000);
    const refresh = ctx.fixture.commands('sub_refresh').find((command) => command.sub_refresh.channel === channel);
    expect(ctx.fixture.channelAuthRequests(channel)).toHaveLength(2);
    expect(refresh.sub_refresh.token).toBe(ctx.fixture.latestChannelToken(channel));
    expect(refresh.sub_refresh.token).not.toBe(initialToken);
    expect(ctx.fixture.commands('refresh')).toHaveLength(0);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel)).toHaveLength(1);
    expect(ctx.fixture.commands('unsubscribe').filter((command) => command.unsubscribe.channel === channel)).toHaveLength(0);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(stateEvents(101)).toHaveLength(stateCount);
    expect(latestState(101)).toMatchObject({ state: 'connected', attempt: 0 });
    expect(latestState(101).reason).toBeUndefined();

    ctx.fixture.publish(channel, 'App\\Events\\UserSubscriptionEvent', { id: 'fixture-private-after-subrefresh' });
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-chat-after-subrefresh' });
    await until(() => publications(101).length === 2, 'private and chat publications after sub-refresh');
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-channel-jwt-');
  }, 7000);

  it.each(['sub-refresh ACK', 'channel-token HTTP'])('recovers five independent private renewal failures at %s separated by fresh readiness and successful sub-refresh ACKs', async (failure) => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const channel = 'private-userfeed.901';
    ctx.fixture.subscriptionTtls.set(channel, 0.02);
    ctx.fixture.heldSubRefreshChannels.add(channel);
    let failNextRenewal = false;
    ctx.fixture.httpHandler = (request) => {
      if (failNextRenewal && request.path === CHANNEL_AUTH_PATH && request.body?.channel === channel) {
        failNextRenewal = false;
        return { status: 503, body: { error: 'fixture temporary renewal failure' } };
      }
    };
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    const subscribeCommands = () => ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel);
    const stateCount = stateEvents(101).length;
    for (let episode = 1; episode <= 5; episode++) {
      await until(() => ctx.fixture.pendingSubRefreshes(channel).length === 1, `private renewal episode ${episode}`);
      if (episode === 5) ctx.fixture.subscriptionTtls.delete(channel);
      if (failure === 'channel-token HTTP') {
        failNextRenewal = true;
        ctx.fixture.releaseSubRefresh(channel, { sub_refresh: { expires: true, ttl: 0.02 } });
      } else {
        ctx.fixture.releaseSubRefresh(channel, { error: { code: 7, message: 'fixture temporary renewal failure', temporary: true } });
      }
      await until(() => subscribeCommands().length === episode + 1 && ctx.fixture.connections[0].subscriptions.has(channel),
        `fresh private subscription ACK for episode ${episode}`);
      ctx.fixture.publish(channel, 'App\\Events\\UserSubscriptionEvent', { id: `fixture-private-episode-${episode}` });
      ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: `fixture-chat-episode-${episode}` });
      await until(() => publications(101).length === episode * 2, `private and public delivery for episode ${episode}`);
      expect(latestState(101).reason).toBeUndefined();
      if (failure === 'sub-refresh ACK' && episode < 5) {
        await until(() => ctx.fixture.pendingSubRefreshes(channel).length === 1, `healthy renewal after episode ${episode}`);
        ctx.fixture.releaseSubRefresh(channel, { sub_refresh: { expires: true, ttl: 0.02 } });
      }
    }
    expect(subscribeCommands()).toHaveLength(6);
    expect(ctx.fixture.commands('sub_refresh').filter((command) => command.sub_refresh.channel === channel))
      .toHaveLength(failure === 'sub-refresh ACK' ? 9 : 5);
    expect(ctx.fixture.commands('unsubscribe').filter((command) => command.unsubscribe.channel === channel)).toHaveLength(5);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
    expect(stateEvents(101)).toHaveLength(stateCount);
    expect(ctx.controller.getSnapshot()).toEqual([expect.objectContaining({ chatroomId: 101, state: 'connected', attempt: 0 })]);
  });

  it.each(['subscription ACK', 'channel-token HTTP'])('bounds a private renewal episode when recovery keeps failing at %s', async (failure) => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const channel = 'private-userfeed.901';
    ctx.fixture.subscriptionTtls.set(channel, 0.02);
    ctx.fixture.heldSubRefreshChannels.add(channel);
    await ctx.controller.setRooms([ROOM_A]);
    await waitConnected(101);
    await until(() => ctx.fixture.pendingSubRefreshes(channel).length === 1, 'first private renewal');
    if (failure === 'subscription ACK') {
      ctx.fixture.subscribeErrors.set(channel, { code: 7, message: 'fixture recovery failure', temporary: true });
    } else {
      ctx.fixture.channelAuthStatuses.set(channel, 503);
    }
    ctx.fixture.releaseSubRefresh(channel, { error: { code: 7, message: 'fixture renewal failure', temporary: true } });
    await until(() => latestState(101)?.reason === 'realtime_private_subscription_denied', 'bounded private recovery exhaustion');
    const subscribes = () => ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel);
    expect(subscribes()).toHaveLength(failure === 'subscription ACK' ? 3 : 1);
    expect(ctx.fixture.channelAuthRequests(channel)).toHaveLength(failure === 'subscription ACK' ? 3 : 4);
    expect(ctx.fixture.connections[0].subscriptions.has(channel)).toBe(false);
    expect(latestState(101)).toMatchObject({ state: 'connected', attempt: 0 });
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-chat-after-private-recovery-exhaustion' });
    ctx.fixture.publish('private-channelpoints-901', 'App\\Events\\ChannelPointsUpdated', { id: 'fixture-points-after-private-recovery-exhaustion' });
    await until(() => publications(101).length === 2, 'unaffected public and other private subscriptions');
    const requestCount = ctx.fixture.channelAuthRequests(channel).length;
    const subscribeCount = subscribes().length;
    await sleep(120);
    expect(ctx.fixture.channelAuthRequests(channel)).toHaveLength(requestCount);
    expect(subscribes()).toHaveLength(subscribeCount);
    expect(ctx.fixture.connections).toHaveLength(1);
    expect(ctx.fixture.authRequests()).toHaveLength(1);
  });

  it.each(['remaining room', 'last room teardown'])('keeps recovery-token ownership safe during %s', async (destination) => {
    const unhandled = trackUnhandledRejections();
    try {
      ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
      const channel = 'private-userfeed.901';
      ctx.fixture.subscriptionTtls.set(channel, 0.02);
      ctx.fixture.heldSubRefreshChannels.add(channel);
      await ctx.controller.setRooms([ROOM_A]);
      await waitConnected(101);
      await until(() => ctx.fixture.pendingSubRefreshes(channel).length === 1, 'private renewal before recovery ownership change');
      ctx.fixture.subscriptionTtls.delete(channel);
      const hold = ctx.fixture.holdNextChannelAuth(channel);
      ctx.fixture.releaseSubRefresh(channel, { error: { code: 7, message: 'fixture renewal failure', temporary: true } });
      await hold.reached;
      await ctx.controller.setRooms(destination === 'remaining room' ? [ROOM_B] : []);
      hold.release();
      if (destination === 'remaining room') {
        await waitConnected(102);
        await until(() => ctx.fixture.connections[0].subscriptions.has(channel), 'private recovery ACK for remaining owner');
        ctx.fixture.publish(channel, 'App\\Events\\UserSubscriptionEvent', { id: 'fixture-recovery-remaining-owner' });
        await until(() => publications(102).length === 1, 'private recovery delivery to new owner');
        expect(publications(101)).toHaveLength(0);
        expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel)).toHaveLength(2);
        expect(latestState(102).reason).toBeUndefined();
      } else {
        await until(() => ctx.fixture.connections[0].closed, 'last-owner teardown during recovery');
        await sleep(100);
        expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channel)).toHaveLength(1);
        expect(ctx.controller.getSnapshot()).toEqual([]);
      }
      const requestCount = ctx.fixture.channelAuthRequests(channel).length;
      await sleep(100);
      expect(ctx.fixture.channelAuthRequests(channel)).toHaveLength(requestCount);
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.stop();
    }
  });

  it.each([401, 403, 404])('turns private channel-token HTTP %i into a terminal warning while public chat continues', async (status) => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const deniedChannel = 'private-userfeed.901';
    ctx.fixture.channelAuthStatuses.set(deniedChannel, status);
    await ctx.controller.setRooms([ROOM_A, ROOM_B]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    await until(() => latestState(101)?.reason === 'realtime_private_subscription_denied'
      && latestState(102)?.reason === 'realtime_private_subscription_denied', 'terminal private channel-token denial');
    for (const roomId of [101, 102]) {
      expect(latestState(roomId)).toMatchObject({
        state: 'connected', attempt: 0, reason: 'realtime_private_subscription_denied', code: 1,
      });
      expect(stateEvents(roomId).some((event) => event.state === 'failed')).toBe(false);
    }
    expect(ctx.fixture.channelAuthRequests(deniedChannel)).toEqual([
      expect.objectContaining({
        method: 'POST',
        body: { channel: deniedChannel },
        headers: expect.objectContaining({ authorization: `Bearer ${ctx.session.token}`, 'x-xsrf-token': 'fixture-xsrf' }),
      }),
    ]);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === deniedChannel)).toHaveLength(0);
    await until(() => ctx.fixture.connections[0].subscriptions.has('private-channelpoints-901'), 'other private subscription after denial');
    ctx.fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'fixture-chat-after-channel-token-denial' });
    ctx.fixture.publish('private-channelpoints-901', 'App\\Events\\ChannelPointsUpdated', { id: 'fixture-points-after-channel-token-denial' });
    await until(() => publications(101).length === 2 && publications(102).length === 1, 'public and surviving private publications after denial');
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-private-response-marker');
    expect(JSON.stringify(ctx.events)).not.toContain('fixture-channel-jwt-');
    await sleep(150);
    expect(ctx.fixture.channelAuthRequests(deniedChannel)).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === deniedChannel)).toHaveLength(0);
    expect(ctx.fixture.connections).toHaveLength(1);
  });

  it('clears only the departing owner warning when one room leaves a shared denied private livestream', async () => {
    ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
    const deniedChannel = 'private-livestream.77';
    const allowedChannel = 'private-livestream.78';
    const roomB = { ...ROOM_B, livestreamId: 77 };
    ctx.fixture.channelAuthStatuses.set(deniedChannel, 404);
    await ctx.controller.setRooms([{ ...ROOM_A, livestreamId: 77 }, roomB]);
    await Promise.all([waitConnected(101), waitConnected(102)]);
    await until(() => latestState(101)?.reason === 'realtime_private_subscription_denied'
      && latestState(102)?.reason === 'realtime_private_subscription_denied', 'shared denied livestream warning');
    for (const roomId of [101, 102]) {
      expect(latestState(roomId)).toMatchObject({
        state: 'connected', attempt: 0, reason: 'realtime_private_subscription_denied', code: 1,
      });
    }
    expect(ctx.fixture.channelAuthRequests(deniedChannel)).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === deniedChannel)).toHaveLength(0);
    const roomAStateCount = stateEvents(101).length;

    await ctx.controller.setRooms([{ ...ROOM_A, livestreamId: 78 }, roomB]);
    await until(() => latestState(101)?.state === 'connected' && latestState(101).reason === undefined,
      'departing owner warning cleared');
    await until(() => ctx.fixture.connections[0].subscriptions.has(allowedChannel), 'replacement private livestream subscription');
    expect(stateEvents(101).length).toBeGreaterThan(roomAStateCount);
    expect(latestState(101)).toEqual({ kind: 'state', chatroomId: 101, state: 'connected', attempt: 0 });
    expect(ctx.controller.getSnapshot()).toEqual([
      { kind: 'state', chatroomId: 101, state: 'connected', attempt: 0 },
      {
        kind: 'state', chatroomId: 102, state: 'connected', attempt: 0,
        reason: 'realtime_private_subscription_denied', code: 1,
      },
    ]);
    expect(latestState(102)).toMatchObject({
      state: 'connected', attempt: 0, reason: 'realtime_private_subscription_denied', code: 1,
    });
    expect(ctx.fixture.channelAuthRequests(deniedChannel)).toHaveLength(1);
    expect(ctx.fixture.channelAuthRequests(allowedChannel)).toHaveLength(1);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === deniedChannel)).toHaveLength(0);
    expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === allowedChannel)).toEqual([
      expect.objectContaining({ subscribe: expect.objectContaining({ token: ctx.fixture.latestChannelToken(allowedChannel) }) }),
    ]);
    expect(ctx.fixture.connections).toHaveLength(1);

    ctx.fixture.publish(deniedChannel, 'App\\Events\\LivestreamUpdated', { id: 'fixture-stale-denied-livestream' }, ctx.fixture.connections[0]);
    ctx.fixture.publish(allowedChannel, 'App\\Events\\LivestreamUpdated', { id: 'fixture-replacement-livestream' });
    await until(() => publications(101).length === 1, 'replacement livestream publication');
    await sleep(40);
    expect(publications(101)).toEqual([
      expect.objectContaining({ channel: allowedChannel, data: JSON.stringify({ id: 'fixture-replacement-livestream' }) }),
    ]);
    expect(publications(102).some((event) => event.channel === allowedChannel)).toBe(false);
    expect(latestState(102)).toMatchObject({ reason: 'realtime_private_subscription_denied', code: 1 });
  });

  it('does not resubscribe or leak a private JWT when room ownership changes during pending channel-token responses', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      ctx.session = { token: 'fixture-account-token', session: 'fixture-xsrf', userId: 901 };
      const userfeed = 'private-userfeed.901';
      const channelPoints = 'private-channelpoints-901';
      const userfeedHold = ctx.fixture.holdNextChannelAuth(userfeed);
      const channelPointsHold = ctx.fixture.holdNextChannelAuth(channelPoints);
      await ctx.controller.setRooms([ROOM_A]);
      await Promise.all([userfeedHold.reached, channelPointsHold.reached]);
      await waitConnected(101);
      await ctx.controller.setRooms([ROOM_A, ROOM_B]);
      await waitConnected(102);
      expect(ctx.fixture.channelAuthRequests(userfeed)).toHaveLength(1);
      expect(ctx.fixture.channelAuthRequests(channelPoints)).toHaveLength(1);
      expect(ctx.fixture.commands('subscribe').filter((command) => [userfeed, channelPoints].includes(command.subscribe.channel))).toHaveLength(0);

      await ctx.controller.setRooms([ROOM_B]);
      userfeedHold.release();
      await until(() => ctx.fixture.connections[0].subscriptions.has(userfeed), 'shared private subscription for remaining owner');
      expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === userfeed)).toEqual([
        expect.objectContaining({ subscribe: expect.objectContaining({ token: ctx.fixture.latestChannelToken(userfeed) }) }),
      ]);
      ctx.fixture.publish(userfeed, 'App\\Events\\UserSubscriptionEvent', { id: 'fixture-private-after-owner-removal' });
      await until(() => publications(102).length === 1, 'remaining owner private publication');
      expect(publications(101)).toHaveLength(0);

      const connection = ctx.fixture.connections[0];
      await ctx.controller.setRooms([]);
      channelPointsHold.release();
      await until(() => connection.closed, 'final teardown during pending private token response');
      await until(() => ctx.fixture.latestChannelToken(channelPoints), 'late private token reaches fixture response stage');
      await sleep(100);
      expect(ctx.fixture.commands('subscribe').filter((command) => command.subscribe.channel === channelPoints)).toHaveLength(0);
      expect(ctx.controller.getSnapshot()).toEqual([]);
      const requestCount = ctx.fixture.requests.length;
      await sleep(100);
      expect(ctx.fixture.requests).toHaveLength(requestCount);
      expect(ctx.fixture.connections).toHaveLength(1);
      expect(unhandled.reasons).toEqual([]);
      const publicBoundary = JSON.stringify(ctx.events);
      for (const secret of ['fixture-account-token', 'fixture-xsrf', ctx.fixture.latestChannelToken(userfeed), ctx.fixture.latestChannelToken(channelPoints)]) {
        expect(publicBoundary).not.toContain(secret);
      }
    } finally {
      unhandled.stop();
    }
  });
});
