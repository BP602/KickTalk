import { describe, expect, it } from "vitest";
import { createTwitchModeration } from "../src/renderer/src/providers/twitchMessages.js";

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const ACCOUNT = { id: "7", login: "viewer" };
const KICK = 42;
const ORIGIN = "twitch:42";
const DEST = "twitch:43";
const SHARED = "twitch:44";
const UNRELATED = "twitch:45";
const TWITCH_ROOMS = [ORIGIN, DEST, SHARED, UNRELATED];

const row = (id, roomId = ORIGIN, at = BASE, fields = {}) => ({
  platform: "twitch",
  chatroom_id: roomId,
  id,
  created_at: iso(at),
  arrival: 1,
  type: "message",
  content: `message ${id}`,
  sender: {
    id: "twitch:13",
    username: "alice",
    displayName: "Alice",
    identity: { color: "" },
  },
  fragments: [],
  badges: [],
  reply: null,
  isRead: true,
  ...fields,
});
const bob = { id: "twitch:14", username: "bob", displayName: "Bob", identity: { color: "" } };
const mentionOf = (message, id = `${message.chatroom_id}:${message.id}`) => ({
  platform: "twitch",
  id,
  chatroomId: message.chatroom_id,
  type: "mention",
  timestamp: message.created_at,
  message,
  isRead: true,
});
const sharedFrom = (broadcasterId, messageId) => ({
  sourceBroadcasterId: broadcasterId,
  sourceMessageId: messageId,
});

function makeState({ messages = {}, mentions = {} } = {}) {
  const initial = {
    [KICK]: [{ id: "kick-row", chatroom_id: KICK, type: "message", content: "kick" }],
    [ORIGIN]: [],
    [DEST]: [],
    [SHARED]: [],
    [UNRELATED]: [],
  };
  return {
    messages: { ...initial, ...messages },
    mentions: { ...mentions },
    chatrooms: TWITCH_ROOMS.map((id, index) => ({
      id,
      platform: "twitch",
      broadcasterId: String(42 + index),
    })),
    pairs: [],
    currentChatroomId: ORIGIN,
    splitPaneChatrooms: [],
    chatHistorySettings: { chatHistoryLength: 100 },
    twitchStatus: { account: ACCOUNT },
    twitchMutedUsers: [],
    twitchModeratedRooms: { accountId: ACCOUNT.id, ids: ["42", "43", "44", "45"] },
  };
}

function moderate(state, moderation, roomId, event) {
  const patch = moderation.event(state, roomId, event);
  return patch === state ? state : { ...state, ...patch };
}

describe("Twitch moderation rows", () => {
  it("removes shared copies on a destination delete and redacts their replies and mentions", () => {
    const source = row("source", ORIGIN, BASE + 1000);
    const copy = row("local", DEST, BASE + 1000, sharedFrom("42", "source"));
    const other = row("other", DEST, BASE + 2000, { sender: bob });
    const reply = row("reply", DEST, BASE + 3000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "local", parent_user_id: "13", parent_message_body: "sensitive" },
    });
    const untouched = [row("keep", UNRELATED, BASE + 1000)];
    const state = makeState({
      messages: { [ORIGIN]: [source], [DEST]: [copy, other, reply], [UNRELATED]: untouched },
      mentions: {
        [ORIGIN]: [mentionOf(source)],
        [DEST]: [mentionOf(copy, "twitch:43:copy"), mentionOf(reply, "twitch:43:reply")],
      },
    });
    const moderation = createTwitchModeration([]);

    const next = moderate(state, moderation, DEST, {
      type: "channel.chat.message_delete",
      timestamp: iso(BASE + 5000),
      event: { message_id: "local" },
    });

    expect(next.messages[ORIGIN]).toEqual([]);
    expect(next.messages[DEST].map(({ id }) => id)).toEqual(["other", "reply"]);
    expect(next.messages[DEST][1].reply).toMatchObject({
      parent_message_body: "",
      parent_message_deleted: true,
    });
    expect(next.mentions[ORIGIN]).toEqual([]);
    expect(next.mentions[DEST].map(({ id, message }) => [id, message.reply.parent_message_deleted])).toEqual([
      ["twitch:43:reply", true],
    ]);
    expect(next.messages[KICK]).toBe(state.messages[KICK]);
    expect(next.messages[UNRELATED]).toBe(untouched);
    expect(next.mentions[UNRELATED]).toBeUndefined();

    // A replayed shared copy is rejected even though both timeline copies are gone.
    expect(moderation.accept(state, row("replayed", DEST, BASE, sharedFrom("42", "source")))).toBeNull();
  });

  it("removes destination copies on a source delete and redacts replies in other rooms", () => {
    const source = row("source", ORIGIN, BASE + 1000);
    const copy = row("copy", DEST, BASE + 1000, sharedFrom("42", "source"));
    const destReply = row("dest-reply", DEST, BASE + 3000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "copy", parent_user_id: "13", parent_message_body: "sensitive" },
    });
    const sharedReply = row("shared-reply", SHARED, BASE + 3000, {
      ...sharedFrom("42", "source-reply"),
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "source", parent_user_id: "13", parent_message_body: "sensitive" },
    });
    const untouched = [row("keep", UNRELATED, BASE + 1000)];
    const state = makeState({
      messages: { [ORIGIN]: [source], [DEST]: [copy, destReply], [SHARED]: [sharedReply], [UNRELATED]: untouched },
      mentions: {
        [ORIGIN]: [mentionOf(source)],
        [DEST]: [mentionOf(copy, "twitch:43:copy"), mentionOf(destReply, "twitch:43:reply")],
        [SHARED]: [mentionOf(sharedReply, "twitch:44:reply")],
      },
    });
    const moderation = createTwitchModeration([]);

    const next = moderate(state, moderation, ORIGIN, {
      type: "channel.chat.message_delete",
      timestamp: iso(BASE + 5000),
      event: { message_id: "source" },
    });

    expect(next.messages[ORIGIN]).toEqual([]);
    expect(next.messages[DEST].map(({ id }) => id)).toEqual(["dest-reply"]);
    expect(next.messages[DEST][0].reply).toMatchObject({
      parent_message_body: "",
      parent_message_deleted: true,
    });
    expect(next.messages[SHARED].map(({ id }) => id)).toEqual(["shared-reply"]);
    expect(next.messages[SHARED][0].reply).toMatchObject({
      parent_message_body: "",
      parent_message_deleted: true,
    });
    expect(next.mentions[ORIGIN]).toEqual([]);
    expect(next.mentions[DEST].map(({ id, message }) => [id, message.reply.parent_message_deleted])).toEqual([
      ["twitch:43:reply", true],
    ]);
    expect(next.mentions[SHARED].map(({ id, message }) => [id, message.reply.parent_message_deleted])).toEqual([
      ["twitch:44:reply", true],
    ]);
    expect(next.messages[KICK]).toBe(state.messages[KICK]);
    expect(next.messages[UNRELATED]).toBe(untouched);
  });

  it("clears source rows and copies, redacts missing-parent replies, and keeps post-clear state", () => {
    const pre = row("pre", ORIGIN, BASE + 1000);
    const post = row("post", ORIGIN, BASE + 60000);
    const copyPre = row("copy-pre", DEST, BASE + 1000, sharedFrom("42", "pre"));
    const copyPost = row("copy-post", DEST, BASE + 60000, sharedFrom("42", "post"));
    const replyMissing = row("reply-missing", ORIGIN, BASE + 61000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "absent", parent_user_id: "13", parent_message_body: "gone" },
    });
    const replyKnown = row("reply-known", ORIGIN, BASE + 61000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "post", parent_user_id: "13", parent_message_body: "kept" },
    });
    const mentionOnly = row("mention-only", ORIGIN, BASE + 62000);
    const untouched = [row("keep", UNRELATED, BASE + 1000)];
    const state = makeState({
      messages: {
        [ORIGIN]: [pre, post, replyMissing, replyKnown],
        [DEST]: [copyPre, copyPost],
        [UNRELATED]: untouched,
      },
      mentions: {
        [ORIGIN]: [mentionOf(pre), mentionOf(post, "twitch:42:post-mention"), mentionOf(mentionOnly, "twitch:42:mention-only")],
        [DEST]: [mentionOf(copyPre, "twitch:43:copy-pre"), mentionOf(copyPost, "twitch:43:copy-post")],
      },
    });
    const moderation = createTwitchModeration([]);

    const clearedPatch = moderation.event(state, ORIGIN, {
      type: "channel.chat.clear",
      timestamp: iso(BASE + 50000),
      event: {},
    });
    expect(clearedPatch).not.toBe(state);
    const cleared = { ...state, ...clearedPatch };

    expect(cleared.messages[ORIGIN].map(({ id }) => id)).toEqual(["post", "reply-missing", "reply-known"]);
    expect(cleared.messages[ORIGIN][1].reply).toMatchObject({
      parent_message_body: "",
      parent_message_deleted: true,
    });
    expect(cleared.messages[ORIGIN][2].reply.parent_message_deleted).toBeUndefined();
    expect(cleared.messages[DEST].map(({ id }) => id)).toEqual(["copy-post"]);
    expect(cleared.mentions[ORIGIN].map(({ id }) => id)).toEqual(["twitch:42:post-mention", "twitch:42:mention-only"]);
    expect(cleared.mentions[DEST].map(({ id }) => id)).toEqual(["twitch:43:copy-post"]);
    expect(cleared.messages[KICK]).toBe(state.messages[KICK]);
    expect(cleared.messages[UNRELATED]).toBe(untouched);

    // Replayed rows at or before the clear timestamp stay out; later rows can arrive.
    expect(moderation.accept(cleared, row("late", ORIGIN, BASE + 40000))).toBeNull();
    expect(
      moderation.accept(cleared, row("late-copy", DEST, BASE + 40000, sharedFrom("42", "older"))),
    ).toBeNull();
    expect(moderation.accept(cleared, row("fresh", ORIGIN, BASE + 70000))).toMatchObject({ id: "fresh" });

    // Replies after a clear keep known parents (also when only a retained mention proves them) and redact missing ones.
    const freshCandidate = row("reply-fresh", ORIGIN, BASE + 70000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "post", parent_user_id: "13", parent_message_body: "kept" },
    });
    const mentionCandidate = row("reply-mention", ORIGIN, BASE + 70000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "mention-only", parent_user_id: "13", parent_message_body: "kept" },
    });
    const missingCandidate = row("reply-missing-new", ORIGIN, BASE + 70000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "absent", parent_user_id: "13", parent_message_body: "gone" },
    });
    expect(moderation.accept(cleared, freshCandidate).reply.parent_message_deleted).toBeUndefined();
    expect(moderation.accept(cleared, mentionCandidate).reply.parent_message_deleted).toBeUndefined();
    expect(moderation.accept(cleared, missingCandidate).reply).toMatchObject({
      parent_message_body: "",
      parent_message_deleted: true,
    });
  });

  it("dims cleared-user rows in the room and shared copies, removes their mentions, and rejects stale replays", () => {
    const aliceOld = row("alice-old", ORIGIN, BASE + 1000);
    const aliceNew = row("alice-new", ORIGIN, BASE + 60000);
    const bobOld = row("bob-old", ORIGIN, BASE + 2000, { sender: bob });
    const aliceCopyOld = row("alice-copy-old", DEST, BASE + 1000, sharedFrom("42", "alice-old"));
    const aliceCopyNew = row("alice-copy-new", DEST, BASE + 60000, sharedFrom("42", "alice-new"));
    const replyOld = row("reply-old", ORIGIN, BASE + 3000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "alice-old", parent_user_id: "13", parent_message_body: "sensitive" },
    });
    const replyNew = row("reply-new", ORIGIN, BASE + 61000, {
      type: "reply",
      sender: bob,
      reply: { parent_message_id: "alice-new", parent_user_id: "13", parent_message_body: "kept" },
    });
    const untouched = [row("keep", UNRELATED, BASE + 1000)];
    const state = makeState({
      messages: {
        [ORIGIN]: [aliceOld, bobOld, aliceNew, replyOld, replyNew],
        [DEST]: [aliceCopyOld, aliceCopyNew],
        [UNRELATED]: untouched,
      },
      mentions: {
        [ORIGIN]: [mentionOf(aliceOld), mentionOf(bobOld, "twitch:42:bob"), mentionOf(aliceNew, "twitch:42:alice-new")],
        [DEST]: [mentionOf(aliceCopyOld, "twitch:43:alice-copy-old"), mentionOf(aliceCopyNew, "twitch:43:alice-copy-new")],
      },
    });
    const moderation = createTwitchModeration([]);

    const next = moderate(state, moderation, ORIGIN, {
      type: "channel.chat.clear_user_messages",
      timestamp: iso(BASE + 50000),
      event: { target_user_id: "13" },
    });

    expect(next.messages[ORIGIN].find(({ id }) => id === "alice-old")).toMatchObject({
      deleted: true,
      isMention: false,
    });
    expect(next.messages[ORIGIN].find(({ id }) => id === "alice-new").deleted).toBeUndefined();
    expect(next.messages[ORIGIN].find(({ id }) => id === "bob-old").deleted).toBeUndefined();
    expect(next.messages[ORIGIN].find(({ id }) => id === "reply-old").reply).toMatchObject({
      parent_message_body: "",
      parent_message_deleted: true,
    });
    expect(next.messages[ORIGIN].find(({ id }) => id === "reply-new").reply.parent_message_deleted).toBeUndefined();
    expect(next.messages[DEST].find(({ id }) => id === "alice-copy-old").deleted).toBe(true);
    expect(next.messages[DEST].find(({ id }) => id === "alice-copy-new").deleted).toBeUndefined();
    expect(next.mentions[ORIGIN].map(({ id }) => id)).toEqual(["twitch:42:bob", "twitch:42:alice-new"]);
    expect(next.mentions[DEST].map(({ id }) => id)).toEqual(["twitch:43:alice-copy-new"]);
    expect(next.messages[KICK]).toBe(state.messages[KICK]);
    expect(next.messages[UNRELATED]).toBe(untouched);

    expect(moderation.accept(next, row("stale-alice", ORIGIN, BASE + 40000))).toBeNull();
    expect(
      moderation.accept(next, row("stale-copy", DEST, BASE + 40000, sharedFrom("42", "older"))),
    ).toBeNull();
    expect(moderation.accept(next, row("fresh-alice", ORIGIN, BASE + 70000))).toMatchObject({ id: "fresh-alice" });
  });

  it("evicts the oldest deletion markers past the cache bound without losing recent ones", () => {
    const state = makeState();
    const moderation = createTwitchModeration([]);
    const count = 2050;
    for (let i = 0; i < count; i++) {
      // Each delete records both a destination-local key and a shared source key.
      moderation.event(state, DEST, {
        type: "channel.chat.message_delete",
        timestamp: iso(BASE + i),
        event: {
          message_id: `local-${i}`,
          source_broadcaster_user_id: "42",
          source_message_id: `source-${i}`,
        },
      });
    }
    // The first entries were evicted; later entries remain.
    expect(moderation.accept(state, row("local-0", DEST, BASE + 1000))).toMatchObject({ id: "local-0" });
    expect(
      moderation.accept(state, row("copy-0", SHARED, BASE + 1000, sharedFrom("42", "source-0"))),
    ).toMatchObject({ id: "copy-0" });
    expect(moderation.accept(state, row("source-0", ORIGIN, BASE + 1000))).toMatchObject({ id: "source-0" });
    expect(moderation.accept(state, row(`local-${count - 1}`, DEST, BASE + 1000))).toBeNull();
    expect(
      moderation.accept(
        state,
        row(`copy-${count - 1}`, SHARED, BASE + 1000, sharedFrom("42", `source-${count - 1}`)),
      ),
    ).toBeNull();
    expect(moderation.accept(state, row(`source-${count - 1}`, ORIGIN, BASE + 1000))).toBeNull();
  });
});
