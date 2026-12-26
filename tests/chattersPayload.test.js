import { describe, expect, it } from 'vitest';
import {
  applyChattersUpdate,
  chattersOpenPayload,
  chattersUpdatePayload,
  commitChattersUpdate,
  createChattersSession,
} from '../src/main/services/chattersPayload.js';
import {
  buildAppendDelta,
  extendHash,
  hashList,
  summarizeList,
} from '../utils/chattersSync.js';

const sessionId = '123e4567-e89b-42d3-a456-426614174000';
const otherSessionId = '223e4567-e89b-42d3-a456-426614174001';
const kickRoom = (overrides = {}) => ({
  chatroomId: 7,
  name: 'streamer',
  livestreamId: null,
  viewers: null,
  subscriberBadges: [],
  channel7TVEmotes: [],
  userChatroomInfo: null,
  chatters: [],
  stvUsers: [],
  ...overrides,
});
const twitchRoom = (overrides = {}) => ({
  name: 'chan',
  status: 'ready',
  live: true,
  viewers: 5,
  chatters: [],
  ...overrides,
});
const open = (messagesPerSecond, overrides = {}) => ({
  sessionId,
  messagesPerSecond,
  kick: kickRoom(),
  ...overrides,
});
const pairedOpen = (overrides = {}) => ({
  sessionId,
  messagesPerSecond: 0,
  kick: kickRoom(),
  twitch: twitchRoom(),
  ...overrides,
});
const sessionFrom = (payload) => createChattersSession(chattersOpenPayload(payload));
const applyValidated = (session, payload, pending = null) => {
  const update = chattersUpdatePayload(payload, session);
  if (!update) return null;
  commitChattersUpdate(session, update);
  if (pending) applyChattersUpdate(pending, update);
  return update;
};
const listState = (list, kind) => ({ list, hash: hashList(list, kind) });
const senderListUpdate = (prev, next, kind, previousHash) => {
  if (next === prev) return null;
  const delta = buildAppendDelta(prev, next, kind, previousHash);
  if (delta) return { value: delta, hash: extendHash(previousHash, delta.append, kind) };
  return { value: next, hash: hashList(next, kind) };
};
const random = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('chattersOpenPayload message rate', () => {
  it('keeps a zero rate and rounds to two decimals', () => {
    expect(chattersOpenPayload(open(0)).messagesPerSecond).toBe(0);
    expect(chattersOpenPayload(open(-0)).messagesPerSecond).toBe(0);
    expect(Object.is(chattersOpenPayload(open(-0)).messagesPerSecond, 0)).toBe(true);
    expect(chattersOpenPayload(open(12.3456)).messagesPerSecond).toBe(12.35);
    expect(chattersOpenPayload(open(0.004)).messagesPerSecond).toBe(0);
  });

  it.each([undefined, null, '3', -1, NaN, Infinity, -Infinity, 1e308, {}])('rejects an invalid rate %s', (rate) => {
    expect(chattersOpenPayload(open(rate))).toBeNull();
  });
});

describe('chattersUpdatePayload message rate', () => {
  it('accepts a rate-only update, including zero', () => {
    const session = sessionFrom(pairedOpen());
    expect(chattersUpdatePayload({ sessionId, sequence: 1, messagesPerSecond: 0 }, session)).toEqual({
      sequence: 1,
      messagesPerSecond: 0,
    });
    expect(chattersUpdatePayload({ sessionId, sequence: 1, messagesPerSecond: 4.567 }, session)).toEqual({
      sequence: 1,
      messagesPerSecond: 4.57,
    });
  });

  it('carries the rate with a list update and omits it otherwise', () => {
    const session = sessionFrom(pairedOpen());
    const lists = { chatroomId: 7, chatters: [], stvUsers: [] };
    expect(chattersUpdatePayload({ sessionId, sequence: 1, kick: lists, messagesPerSecond: 2 }, session)).toEqual({
      sequence: 1,
      kick: lists,
      messagesPerSecond: 2,
    });
    const second = sessionFrom(pairedOpen());
    expect(chattersUpdatePayload({ sessionId, sequence: 1, kick: lists }, second)).toEqual({
      sequence: 1,
      kick: lists,
    });
  });

  it.each([null, '1', -0.5, NaN, Infinity])('rejects an invalid rate %s, even beside valid lists', (rate) => {
    const session = sessionFrom(pairedOpen());
    const lists = { chatroomId: 7, chatters: [], stvUsers: [] };
    expect(chattersUpdatePayload({ sessionId, sequence: 1, messagesPerSecond: rate }, session)).toBeNull();
    expect(chattersUpdatePayload({ sessionId, sequence: 1, kick: lists, messagesPerSecond: rate }, session)).toBeNull();
  });

  it.each([
    { chatters: [null], stvUsers: [] },
    { chatters: [{ id: 1, username: 42 }], stvUsers: [] },
    { chatters: [], stvUsers: [{ kickId: '1', username: 'a', displayName: null }] },
  ])('rejects Kick lists whose entries lack the searched names %#', (lists) => {
    const session = sessionFrom(pairedOpen());
    expect(chattersUpdatePayload({ sessionId, sequence: 1, kick: { chatroomId: 7, ...lists } }, session)).toBeNull();
  });

  it('rejects an update with nothing in it', () => {
    expect(chattersUpdatePayload({ sessionId, sequence: 1 }, sessionFrom(pairedOpen()))).toBeNull();
  });
});

describe('chatters update sessions and sequence', () => {
  it('rejects missing, malformed, stale and cross-session sequence numbers', () => {
    const session = sessionFrom(pairedOpen());
    expect(chattersUpdatePayload({ sessionId, messagesPerSecond: 1 }, session)).toBeNull();
    expect(chattersUpdatePayload({ sessionId, sequence: 0, messagesPerSecond: 1 }, session)).toBeNull();
    expect(chattersUpdatePayload({ sessionId, sequence: 1.5, messagesPerSecond: 1 }, session)).toBeNull();
    expect(chattersUpdatePayload({ sessionId: otherSessionId, sequence: 1, messagesPerSecond: 1 }, session)).toBeNull();
    expect(applyValidated(session, { sessionId, sequence: 2, messagesPerSecond: 1 })).toBeNull();
    expect(applyValidated(session, { sessionId, sequence: 1, messagesPerSecond: 1 })).toEqual({
      sequence: 1,
      messagesPerSecond: 1,
    });
    expect(applyValidated(session, { sessionId, sequence: 1, messagesPerSecond: 2 })).toBeNull();
    expect(applyValidated(session, { sessionId, sequence: 2, messagesPerSecond: 2 })).toEqual({
      sequence: 2,
      messagesPerSecond: 2,
    });
  });

  it('recovers a sequence gap only with a full snapshot of every list in the session', () => {
    const session = sessionFrom(pairedOpen());
    const chatters = [{ id: 1, username: 'a' }];
    const twitchChatters = [{ id: 'twitch:1', username: 'b', displayName: 'B' }];
    const partial = {
      sessionId,
      sequence: 2,
      kick: { chatroomId: 7, chatters, stvUsers: [] },
    };
    expect(chattersUpdatePayload(partial, session)).toBeNull();
    expect(session.sequence).toBe(0);

    const full = {
      sessionId,
      sequence: 2,
      kick: { chatroomId: 7, chatters, stvUsers: [] },
      twitch: { status: 'ready', live: true, viewers: 5, chatters: twitchChatters },
    };
    const update = applyValidated(session, full);
    expect(update.sequence).toBe(2);
    expect(session.sequence).toBe(2);
    expect(session.lists.kick.chatters).toEqual(summarizeList(chatters, 'kick'));
    expect(session.lists.twitch.chatters).toEqual(summarizeList(twitchChatters, 'twitch'));
  });

  it('rejects a kick update for another room or a platform the session never opened', () => {
    const kickOnly = sessionFrom(open(0));
    expect(chattersUpdatePayload({
      sessionId, sequence: 1, kick: { chatroomId: 8, chatters: [], stvUsers: [] },
    }, kickOnly)).toBeNull();
    expect(chattersUpdatePayload({
      sessionId, sequence: 1, twitch: { status: 'ready', live: true, viewers: 5, chatters: [] },
    }, kickOnly)).toBeNull();

    const twitchOnly = sessionFrom({ sessionId, messagesPerSecond: 0, twitch: twitchRoom() });
    expect(chattersUpdatePayload({
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: [], stvUsers: [] },
    }, twitchOnly)).toBeNull();
  });
});

describe('chatters append deltas', () => {
  const initialChatters = [{ id: 1, username: 'one' }, { id: 2, username: 'two' }];
  const initialStv = [
    { kickId: '1', username: 'one', displayName: 'One' },
    { kickId: '3', username: 'three', displayName: 'Three' },
  ];
  const setup = () => {
    const payload = open(0, { kick: kickRoom({ chatters: initialChatters, stvUsers: initialStv }) });
    const loaded = chattersOpenPayload(payload);
    const session = createChattersSession(loaded);
    const pending = chattersOpenPayload(payload);
    return { session, pending, loaded };
  };

  it('accepts an append delta and applies it only to the appended tail', () => {
    const { session, pending } = setup();
    const appended = [{ id: 3, username: 'three' }];
    const chatters = initialChatters.concat(appended);
    const delta = buildAppendDelta(initialChatters, chatters, 'kick', hashList(initialChatters, 'kick'));
    const update = applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: delta },
    }, pending);
    expect(update).not.toBeNull();
    expect(update.kick.chatters).toEqual(delta);
    expect(pending.kick.chatters).toEqual(chatters);
    expect(pending.kick.stvUsers).toEqual(initialStv);
    expect(session.lists.kick.chatters).toEqual(summarizeList(chatters, 'kick'));
  });

  it('carries multiple appends in one delta', () => {
    const { session, pending } = setup();
    const chatters = initialChatters.concat([
      { id: 3, username: 'three' },
      { id: 4, username: 'four' },
    ]);
    const delta = buildAppendDelta(initialChatters, chatters, 'kick', hashList(initialChatters, 'kick'));
    expect(delta.append).toHaveLength(2);
    const update = applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: delta },
    }, pending);
    expect(update.kick.chatters).toEqual(delta);
    expect(pending.kick.chatters).toEqual(chatters);
  });

  it('sends the 7TV list on its own when only it changes, and replaces it on a style change without growth', () => {
    const { session, pending } = setup();
    const styled = initialStv.map((user) => user.kickId === '1'
      ? { ...user, paint: { id: 'p1' }, badge: { id: 'b1' } }
      : user);
    const update = applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, stvUsers: styled },
    }, pending);
    expect(update.kick.chatters).toBeUndefined();
    expect(update.kick.stvUsers).toBe(styled);
    expect(pending.kick.chatters).toEqual(initialChatters);
    expect(pending.kick.stvUsers).toEqual(styled);
    expect(session.lists.kick.chatters.length).toBe(initialChatters.length);

    // A later append delta still verifies against the original chatter prefix because chatters were untouched.
    const nextChatters = initialChatters.concat({ id: 3, username: 'three' });
    const delta = buildAppendDelta(initialChatters, nextChatters, 'kick', hashList(initialChatters, 'kick'));
    const appended = applyValidated(session, {
      sessionId, sequence: 2, kick: { chatroomId: 7, chatters: delta },
    }, pending);
    expect(appended.kick.chatters).toEqual(delta);
    expect(pending.kick.chatters).toEqual(nextChatters);
  });

  it.each([
    ['wrong base', (delta) => ({ ...delta, base: delta.base - 1 })],
    ['wrong first anchor', (delta) => ({ ...delta, first: { id: 99, username: 'other' } })],
    ['wrong last anchor', (delta) => ({ ...delta, last: { id: 98, username: 'other' } })],
    ['wrong hash', (delta) => ({ ...delta, hash: (delta.hash ^ 1) >>> 0 })],
    ['missing hash', ({ hash, ...delta }) => delta],
    ['missing append', ({ append, ...delta }) => delta],
    ['empty append', (delta) => ({ ...delta, append: [] })],
    ['malformed appended entry', (delta) => ({ ...delta, append: [{ id: 3, username: 42 }] })],
    ['non-array append', (delta) => ({ ...delta, append: 'x' })],
    ['negative base', (delta) => ({ ...delta, base: -1 })],
    ['non-integer hash', (delta) => ({ ...delta, hash: 1.5 })],
    ['extra malformed anchor', (delta) => ({ ...delta, first: { ...delta.first, extra: 1 } })],
  ])('rejects a malformed delta: %s', (_name, mutate) => {
    const { session, pending } = setup();
    const chatters = initialChatters.concat({ id: 3, username: 'three' });
    const delta = buildAppendDelta(initialChatters, chatters, 'kick', hashList(initialChatters, 'kick'));
    expect(applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: mutate(delta) },
    }, pending)).toBeNull();
    expect(pending.kick.chatters).toEqual(initialChatters);
    expect(session.sequence).toBe(0);
    expect(session.lists.kick.chatters).toEqual(summarizeList(initialChatters, 'kick'));
  });

  it('accepts a delta growing an empty list', () => {
    const payload = open(0);
    const session = createChattersSession(chattersOpenPayload(payload));
    const pending = chattersOpenPayload(payload);
    const chatters = [{ id: 1, username: 'one' }];
    const delta = buildAppendDelta([], chatters, 'kick', hashList([], 'kick'));
    expect(delta).toMatchObject({ base: 0, first: null, last: null });
    expect(applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: delta },
    }, pending).kick.chatters).toEqual(delta);
    expect(pending.kick.chatters).toEqual(chatters);
  });

  it('applies replacement and trim snapshots directly', () => {
    const { session, pending } = setup();
    const replacement = [{ id: 9, username: 'nine' }];
    applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: replacement },
    }, pending);
    expect(pending.kick.chatters).toEqual(replacement);
    expect(session.lists.kick.chatters).toEqual(summarizeList(replacement, 'kick'));

    applyValidated(session, {
      sessionId, sequence: 2, kick: { chatroomId: 7, chatters: [] },
    }, pending);
    expect(pending.kick.chatters).toEqual([]);
    expect(session.lists.kick.chatters).toEqual(summarizeList([], 'kick'));
  });
});

describe('Twitch updates and paired rooms', () => {
  const twitchRows = (count, extra = []) => Array.from({ length: count }, (_, index) => ({
    id: `twitch:${index + 1}`,
    username: `user${index + 1}`,
    displayName: `User ${index + 1}`,
    ...extra[index],
  }));

  it('accepts ready append deltas, metadata-only updates and rejects malformed ones', () => {
    const initial = twitchRows(2);
    const payload = pairedOpen({ twitch: twitchRoom({ chatters: initial }) });
    const loaded = chattersOpenPayload(payload);
    const session = createChattersSession(loaded);
    const pending = chattersOpenPayload(payload);

    const grown = initial.concat(twitchRows(2).map((row, index) => ({
      ...row, id: `twitch:${index + 3}`, username: `user${index + 3}`, displayName: `User ${index + 3}`,
    })));
    const delta = buildAppendDelta(initial, grown, 'twitch', hashList(initial, 'twitch'));
    const appended = applyValidated(session, {
      sessionId, sequence: 1,
      twitch: { status: 'ready', live: true, viewers: 9, chatters: delta },
    }, pending);
    expect(appended.twitch.chatters).toEqual(delta);
    expect(pending.twitch.chatters).toEqual(grown);
    expect(pending.twitch.viewers).toBe(9);

    const metaOnly = applyValidated(session, {
      sessionId, sequence: 2,
      twitch: { status: 'ready', live: false, viewers: null },
    }, pending);
    expect(metaOnly.twitch).toEqual({ status: 'ready', live: false, viewers: null });
    expect(pending.twitch.chatters).toEqual(grown);
    expect(pending.twitch.live).toBe(false);

    const badDelta = { ...buildAppendDelta(grown, grown.concat(twitchRows(1)), 'twitch', hashList(grown, 'twitch')), hash: 0 };
    expect(chattersUpdatePayload({
      sessionId, sequence: 3,
      twitch: { status: 'ready', live: false, viewers: null, chatters: badDelta },
    }, session)).toBeNull();
  });

  it('requires a full empty list when Twitch becomes signed out or closes', () => {
    const initial = twitchRows(2);
    const payload = pairedOpen({ twitch: twitchRoom({ chatters: initial }) });
    const session = createChattersSession(chattersOpenPayload(payload));
    const pending = chattersOpenPayload(payload);
    for (const status of ['signed-out', 'room-closed']) {
      expect(chattersUpdatePayload({
        sessionId, sequence: 1,
        twitch: { status, live: null, viewers: null },
      }, session)).toBeNull();
      expect(chattersUpdatePayload({
        sessionId, sequence: 1,
        twitch: { status, live: null, viewers: null, chatters: initial },
      }, session)).toBeNull();
    }
    const cleared = applyValidated(session, {
      sessionId, sequence: 1,
      twitch: { status: 'signed-out', live: null, viewers: null, chatters: [] },
    }, pending);
    expect(cleared.twitch.chatters).toEqual([]);
    expect(pending.twitch.status).toBe('signed-out');
    expect(pending.twitch.chatters).toEqual([]);
  });

  it('rejects more than the retained Twitch row limit across delta and full updates', () => {
    const initial = Array.from({ length: 3_999 }, (_, index) => ({
      id: `twitch:${index + 1}`, username: `u${index + 1}`, displayName: `U${index + 1}`,
    }));
    const payload = { sessionId, messagesPerSecond: 0, twitch: twitchRoom({ chatters: initial }) };
    const session = createChattersSession(chattersOpenPayload(payload));
    const delta = buildAppendDelta(initial, initial.concat({
      id: 'twitch:4000', username: 'u4000', displayName: 'U4000',
    }, {
      id: 'twitch:4001', username: 'u4001', displayName: 'U4001',
    }), 'twitch', hashList(initial, 'twitch'));
    expect(chattersUpdatePayload({
      sessionId, sequence: 1,
      twitch: { status: 'ready', live: true, viewers: 1, chatters: delta },
    }, session)).toBeNull();
  });
});

describe('applyChattersUpdate before the dialog is ready', () => {
  it('folds a rate-only update into the pending data and leaves the lists alone', () => {
    const pending = chattersOpenPayload(open(1));
    const session = createChattersSession(pending);
    applyChattersUpdate(pending, chattersUpdatePayload({ sessionId, sequence: 1, messagesPerSecond: 0 }, session));
    expect(pending.messagesPerSecond).toBe(0);
    expect(pending.kick.chatters).toEqual([]);
  });

  it('keeps the pending rate when a list-only update arrives', () => {
    const pending = chattersOpenPayload(open(5));
    const session = createChattersSession(pending);
    const chatters = [{ id: 1, username: 'a' }];
    applyChattersUpdate(pending, chattersUpdatePayload({
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters, stvUsers: [] },
    }, session));
    expect(pending.messagesPerSecond).toBe(5);
    expect(pending.kick.chatters).toEqual(chatters);
  });

  it('applies pending appends and allows a reopen to discard the old pending session', () => {
    const payloadA = open(3, { kick: kickRoom({ chatters: [{ id: 1, username: 'a' }] }) });
    const pending = chattersOpenPayload(payloadA);
    const session = createChattersSession(pending);
    const grown = payloadA.kick.chatters.concat([{ id: 2, username: 'b' }, { id: 3, username: 'c' }]);
    const delta = buildAppendDelta(payloadA.kick.chatters, grown, 'kick', hashList(payloadA.kick.chatters, 'kick'));
    applyValidated(session, {
      sessionId, sequence: 1, kick: { chatroomId: 7, chatters: delta },
    }, pending);
    expect(pending.kick.chatters).toEqual(grown);
    expect(session.sequence).toBe(1);

    // A second open while the dialog is still loading replaces the pending snapshot and session entirely.
    const payloadB = {
      sessionId: otherSessionId,
      messagesPerSecond: 0,
      kick: kickRoom({ chatroomId: 8, name: 'other', chatters: [{ id: 9, username: 'z' }] }),
    };
    const pendingB = chattersOpenPayload(payloadB);
    const sessionB = createChattersSession(pendingB);
    // The old opener's late update cannot touch the new session or pending data.
    expect(chattersUpdatePayload({
      sessionId, sequence: 2, kick: { chatroomId: 7, chatters: [] },
    }, sessionB)).toBeNull();
    expect(pendingB.kick).toMatchObject({ chatroomId: 8, chatters: [{ id: 9, username: 'z' }] });
    expect(sessionB.sequence).toBe(0);
  });
});

describe('randomised delta and full snapshot equivalence', () => {
  const makeChatter = (id) => ({ id, username: `viewer${id}`, identity: { color: `#00000${id % 10}`, badges: [] } });
  const makeStv = (id, style = 0) => ({
    kickId: String(id),
    username: `viewer${id}`,
    displayName: `Viewer ${id}`,
    paint: style ? { id: `paint${style}` } : null,
    badge: style ? { id: `badge${style}` } : null,
  });
  const makeTwitch = (id) => ({
    id: `twitch:${id}`, username: `twitch${id}`, displayName: `Twitch ${id}`,
  });

  it('always matches the full snapshot for random appends, replacements, trims and style changes', () => {
    const rand = random(0x51a7e);
    const int = (max) => Math.floor(rand() * max);
    const pick = (list) => list[int(list.length)];

    let nextId = 1;
    const initial = {
      kickChatters: Array.from({ length: 4 }, () => makeChatter(nextId++)),
      kickStv: Array.from({ length: 2 }, () => makeStv(nextId++)),
      twitchChatters: Array.from({ length: 2 }, () => makeTwitch(nextId++)),
    };
    const payload = pairedOpen({
      kick: kickRoom({ chatters: initial.kickChatters, stvUsers: initial.kickStv }),
      twitch: twitchRoom({ chatters: initial.twitchChatters }),
    });
    const loaded = chattersOpenPayload(payload);
    const session = createChattersSession(loaded);
    const pending = chattersOpenPayload(payload);
    let sender = {
      kickChatters: listState(initial.kickChatters, 'kick'),
      kickStv: listState(initial.kickStv, 'stv'),
      twitchChatters: listState(initial.twitchChatters, 'twitch'),
    };
    const expected = {
      kickChatters: initial.kickChatters.slice(),
      kickStv: initial.kickStv.slice(),
      twitchChatters: initial.twitchChatters.slice(),
    };
    let sequence = 0;

    for (let step = 0; step < 180; step++) {
      const kickUpdate = { chatroomId: 7 };
      const nextSender = { ...sender };
      const changes = {};
      const selected = new Set([pick(['kickChatters', 'kickStv', 'twitchChatters'])]);
      if (rand() < 0.35) selected.add(pick(['kickChatters', 'kickStv', 'twitchChatters']));
      for (const key of selected) {
        const current = expected[key];
        const kind = key === 'kickChatters' ? 'kick' : key === 'kickStv' ? 'stv' : 'twitch';
        const make = key === 'kickChatters' ? makeChatter : key === 'kickStv' ? makeStv : makeTwitch;
        const op = rand();
        let next;
        if (op < 0.5 || current.length < 2) {
          const count = 1 + int(3);
          const appended = Array.from({ length: count }, () => make(nextId++));
          next = current.concat(appended);
        } else if (op < 0.68) {
          // Trim/removal: a full snapshot.
          const remove = 1 + int(Math.max(1, current.length - 1));
          next = current.slice(remove);
        } else if (op < 0.86) {
          // Replacement with fresh identities: endpoints differ, so the sender must send a full snapshot.
          const count = 1 + int(5);
          next = Array.from({ length: count }, () => make(nextId++));
        } else {
          // 7TV style change on one existing entry, same length: must be a full snapshot.
          const index = int(current.length);
          next = current.map((entry, at) => at === index
            ? (kind === 'stv'
              ? { ...entry, paint: { id: `paint${step}` }, badge: { id: `badge${step}` } }
              : entry)
            : entry);
        }
        if (next.every((entry, at) => entry === current[at]) && next.length === current.length) continue;
        const listUpdate = senderListUpdate(current, next, kind, sender[key].hash);
        if (!listUpdate) continue;
        changes[key] = listUpdate.value;
        nextSender[key] = { list: next, hash: listUpdate.hash };
        expected[key] = next;
      }
      sequence += 1;
      const payloadUpdate = { sessionId, sequence };
      if (changes.kickChatters !== undefined) kickUpdate.chatters = changes.kickChatters;
      if (changes.kickStv !== undefined) kickUpdate.stvUsers = changes.kickStv;
      if (kickUpdate.chatters !== undefined || kickUpdate.stvUsers !== undefined) payloadUpdate.kick = kickUpdate;
      if (changes.twitchChatters !== undefined) {
        payloadUpdate.twitch = {
          status: 'ready',
          live: true,
          viewers: step,
          chatters: changes.twitchChatters,
        };
      } else if (step % 17 === 0) {
        payloadUpdate.twitch = { status: 'ready', live: true, viewers: step };
      }
      if (!payloadUpdate.kick && !payloadUpdate.twitch) payloadUpdate.messagesPerSecond = step;
      const update = chattersUpdatePayload(payloadUpdate, session);
      if (!update) throw new Error(`step ${step} unexpectedly rejected`);
      commitChattersUpdate(session, update);
      applyChattersUpdate(pending, update);
      sender = nextSender;
      expect(pending.kick.chatters).toEqual(expected.kickChatters);
      expect(pending.kick.stvUsers).toEqual(expected.kickStv);
      expect(pending.twitch.chatters).toEqual(expected.twitchChatters);
      expect(session.lists.kick.chatters).toEqual(summarizeList(expected.kickChatters, 'kick'));
      expect(session.lists.kick.stvUsers).toEqual(summarizeList(expected.kickStv, 'stv'));
      expect(session.lists.twitch.chatters).toEqual(summarizeList(expected.twitchChatters, 'twitch'));
      if (step % 23 === 0) {
        // A malformed delta must never change state.
        const before = JSON.stringify({ kick: pending.kick, twitch: pending.twitch });
        expect(chattersUpdatePayload({
          sessionId,
          sequence,
          kick: {
            chatroomId: 7,
            chatters: {
              base: session.lists.kick.chatters.length,
              first: null,
              last: null,
              hash: 0,
              append: [makeChatter(99999)],
            },
          },
        }, session)).toBeNull();
        expect(JSON.stringify({ kick: pending.kick, twitch: pending.twitch })).toBe(before);
      }
    }
  });
});
