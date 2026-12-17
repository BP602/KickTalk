import { describe, expect, it } from 'vitest';
import {
  applyChattersUpdate,
  chattersOpenPayload,
  chattersUpdatePayload,
} from '../src/main/services/chattersPayload.js';

const sessionId = '123e4567-e89b-42d3-a456-426614174000';
const kick = {
  chatroomId: 7,
  name: 'streamer',
  livestreamId: null,
  viewers: null,
  subscriberBadges: [],
  channel7TVEmotes: [],
  userChatroomInfo: null,
  chatters: [],
  stvUsers: [],
};
const open = (messagesPerSecond) => ({ sessionId, kick, messagesPerSecond });
const both = { kick: true, twitch: true };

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
    expect(chattersUpdatePayload({ sessionId, messagesPerSecond: 0 }, both)).toEqual({ messagesPerSecond: 0 });
    expect(chattersUpdatePayload({ sessionId, messagesPerSecond: 4.567 }, { kick: true })).toEqual({
      messagesPerSecond: 4.57,
    });
  });

  it('carries the rate with a list update and omits it otherwise', () => {
    const lists = { chatters: [], stvUsers: [] };
    expect(chattersUpdatePayload({ sessionId, kick: lists, messagesPerSecond: 2 }, both)).toEqual({
      kick: lists,
      messagesPerSecond: 2,
    });
    expect(chattersUpdatePayload({ sessionId, kick: lists }, both)).toEqual({ kick: lists });
  });

  it.each([null, '1', -0.5, NaN, Infinity])('rejects an invalid rate %s, even beside valid lists', (rate) => {
    const lists = { chatters: [], stvUsers: [] };
    expect(chattersUpdatePayload({ sessionId, messagesPerSecond: rate }, both)).toBeNull();
    expect(chattersUpdatePayload({ sessionId, kick: lists, messagesPerSecond: rate }, both)).toBeNull();
  });

  it.each([
    { chatters: [null], stvUsers: [] },
    { chatters: [{ id: 1, username: 42 }], stvUsers: [] },
    { chatters: [], stvUsers: [{ kickId: '1', username: 'a', displayName: null }] },
  ])('rejects Kick lists whose entries lack the searched names %#', (lists) => {
    expect(chattersUpdatePayload({ sessionId, kick: lists }, both)).toBeNull();
  });

  it('rejects an update with nothing in it', () => {
    expect(chattersUpdatePayload({ sessionId }, both)).toBeNull();
  });
});

describe('applyChattersUpdate before the dialog is ready', () => {
  it('folds a rate-only update into the pending data and leaves the lists alone', () => {
    const pending = chattersOpenPayload(open(1));
    applyChattersUpdate(pending, chattersUpdatePayload({ sessionId, messagesPerSecond: 0 }, { kick: true }));
    expect(pending.messagesPerSecond).toBe(0);
    expect(pending.kick.chatters).toEqual([]);
  });

  it('keeps the pending rate when a list-only update arrives', () => {
    const pending = chattersOpenPayload(open(5));
    const chatters = [{ id: 1, username: 'a' }];
    applyChattersUpdate(pending, chattersUpdatePayload({ sessionId, kick: { chatters, stvUsers: [] } }, { kick: true }));
    expect(pending.messagesPerSecond).toBe(5);
    expect(pending.kick.chatters).toEqual(chatters);
  });
});
