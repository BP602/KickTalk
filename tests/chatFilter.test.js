import { describe, expect, it } from 'vitest';
import './support/memoryLocalStorage';
import './support/storeIsolation';
import './support/componentStubs';
import { createChatFilterCache, filterChatMessages } from '../src/renderer/src/components/Messages/chatFilter';

const ROOM = 42;
const TWITCH = 'twitch:7';

const criteria = (overrides = {}) => ({
  kickId: ROOM,
  twitchId: undefined,
  silencedUserIds: new Set(),
  eventVisibility: undefined,
  ...overrides,
});

const kick = (id, extra = {}) => ({
  id,
  chatroom_id: ROOM,
  type: 'message',
  content: id,
  sender: { id: 1, username: 'viewer' },
  metadata: {},
  ...extra,
});

const twitch = (id, extra = {}) => ({
  id,
  platform: 'twitch',
  chatroom_id: TWITCH,
  type: 'message',
  content: id,
  sender: { id: 'twitch:1', username: 'twviewer' },
  ...extra,
});

const ids = (rows) => rows.map((row) => row.id);

describe('cached chat filtering', () => {
  it('reuses visible rows for hidden appends and orders new visible rows without duplicates', () => {
    const cache = createChatFilterCache();
    const input = criteria({
      silencedUserIds: new Set(['99']),
      eventVisibility: { subscriptions: false },
    });
    const rows = [kick('a'), kick('hidden-event', { type: 'subscription' })];
    const first = filterChatMessages(rows, input, cache);
    expect(ids(first)).toEqual(['a']);

    const withHidden = [...rows, kick('muted', { sender: { id: 99, username: 'muted' } })];
    const second = filterChatMessages(withHidden, input, cache);
    expect(second).toBe(first);

    const withVisible = [...withHidden, kick('b')];
    const third = filterChatMessages(withVisible, input, cache);
    expect(ids(third)).toEqual(['a', 'b']);
    expect(third).not.toBe(first);
  });

  it('invalidates cached verdicts when settings, mutes or room criteria change', () => {
    const cache = createChatFilterCache();
    const allVisible = {};
    const subscriptionsOff = { subscriptions: false };
    const rows = [
      kick('chat'),
      kick('subscription', { type: 'subscription' }),
      twitch('twitch-chat'),
      kick('other-room', { chatroom_id: 99 }),
    ];

    const initial = filterChatMessages(rows, criteria({ eventVisibility: allVisible }), cache);
    expect(ids(initial)).toEqual(['chat', 'subscription']);

    const hiddenEvents = filterChatMessages(rows, criteria({ eventVisibility: subscriptionsOff }), cache);
    expect(ids(hiddenEvents)).toEqual(['chat']);
    const restoredEvents = filterChatMessages(rows, criteria({ eventVisibility: allVisible }), cache);
    expect(ids(restoredEvents)).toEqual(['chat', 'subscription']);

    const muted = filterChatMessages(rows, criteria({ eventVisibility: allVisible, silencedUserIds: new Set(['1']) }), cache);
    expect(ids(muted)).toEqual(['subscription']);
    const unmuted = filterChatMessages(rows, criteria({ eventVisibility: allVisible }), cache);
    expect(ids(unmuted)).toEqual(['chat', 'subscription']);

    const paired = filterChatMessages(rows, criteria({ eventVisibility: allVisible, twitchId: TWITCH }), cache);
    expect(ids(paired)).toEqual(['chat', 'subscription', 'twitch-chat']);
    const otherTwitchRoom = filterChatMessages(
      rows,
      criteria({ eventVisibility: allVisible, twitchId: 'twitch:99' }),
      cache,
    );
    expect(ids(otherTwitchRoom)).toEqual(['chat', 'subscription']);
    const otherKickRoom = filterChatMessages(
      rows,
      criteria({ eventVisibility: allVisible, twitchId: TWITCH, kickId: 99 }),
      cache,
    );
    expect(ids(otherKickRoom)).toEqual(['twitch-chat', 'other-room']);
  });

  it('re-evaluates replaced rows for moderation, deletion and metadata-string changes', () => {
    const cache = createChatFilterCache();
    const removals = { messageRemovals: true };
    const input = criteria({ eventVisibility: removals, twitchId: TWITCH });
    const ordinaryDeleted = kick('regular-deleted', { deleted: true });
    const target = kick('target');
    const twitchTarget = twitch('twitch-target');
    const first = filterChatMessages([ordinaryDeleted, target, twitchTarget], input, cache);
    expect(ids(first)).toEqual(['regular-deleted', 'target', 'twitch-target']);

    const banned = { ...target, deleted: true, modAction: 'banned' };
    const hiddenTarget = filterChatMessages([ordinaryDeleted, banned, twitchTarget], input, cache);
    expect(ids(hiddenTarget)).toEqual(['regular-deleted', 'twitch-target']);

    const unbanned = { ...target, deleted: false, modAction: 'unbanned' };
    const restoredTarget = filterChatMessages([ordinaryDeleted, unbanned, twitchTarget], input, cache);
    expect(ids(restoredTarget)).toEqual(['regular-deleted', 'target', 'twitch-target']);

    const hiddenTwitch = { ...twitchTarget, deleted: true };
    const hiddenTwitchRows = filterChatMessages([ordinaryDeleted, unbanned, hiddenTwitch], input, cache);
    expect(ids(hiddenTwitchRows)).toEqual(['regular-deleted', 'target']);

    const metadataInput = criteria({ eventVisibility: { bans: false } });
    const metadataRow = kick('metadata-row', {
      type: 'metadata',
      metadata: '{"type":"moderation","action":"banned"}',
    });
    const hiddenMetadata = filterChatMessages([metadataRow], metadataInput, cache);
    expect(ids(hiddenMetadata)).toEqual([]);
    const changedMetadata = { ...metadataRow, metadata: '{"type":"subscription"}' };
    const visibleMetadata = filterChatMessages([changedMetadata], metadataInput, cache);
    expect(ids(visibleMetadata)).toEqual(['metadata-row']);
  });

  it('covers late history insertion, trims and paired ordering after a cached pass', () => {
    const cache = createChatFilterCache();
    const input = criteria({ eventVisibility: { subscriptions: false }, twitchId: TWITCH });
    const live = [kick('k2'), twitch('t3'), kick('k4')];
    expect(ids(filterChatMessages(live, input, cache))).toEqual(['k2', 't3', 'k4']);

    const lateHistory = [
      twitch('t1'),
      kick('k1', { type: 'subscription' }),
      kick('k2'),
      kick('k3', { is_old: true }),
      twitch('t3'),
      kick('k4'),
      twitch('t5'),
    ];
    expect(ids(filterChatMessages(lateHistory, input, cache))).toEqual(['t1', 'k2', 'k3', 't3', 'k4', 't5']);

    const trimmed = [...lateHistory.slice(4), kick('k6', { sender: { id: 99 } }), kick('k7')];
    const trimmedInput = criteria({
      eventVisibility: input.eventVisibility,
      silencedUserIds: new Set(['99']),
      twitchId: TWITCH,
    });
    expect(ids(filterChatMessages(trimmed, trimmedInput, cache))).toEqual(['t3', 'k4', 't5', 'k7']);

    expect(filterChatMessages([], trimmedInput, cache)).toEqual([]);
    const afterClear = filterChatMessages([kick('fresh')], trimmedInput, cache);
    expect(ids(afterClear)).toEqual(['fresh']);
  });
});
