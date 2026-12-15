import { describe, expect, it } from "vitest";
import {
  buildSearchData,
  filterSearchRows,
  searchRowKey,
  searchRowsByQuery,
} from "../src/renderer/src/components/Dialogs/chatSearch";

const KICK = { id: 42, slug: "kick_room", streamerData: { user: { username: "KickRoom" } }, userChatroomInfo: { id: 1 } };
const TWITCH = { id: "twitch:42", username: "twitch_room", displayName: "Twitch Room", slug: "twitch_room" };

const kickRow = (id, content, arrival, extra = {}) => ({
  id,
  chatroom_id: 42,
  type: "message",
  content,
  arrival,
  sender: { id: 5, username: "KickChatter", slug: "kick-chatter" },
  ...extra,
});
const twitchRow = (id, content, arrival, extra = {}) => ({
  id,
  platform: "twitch",
  chatroom_id: "twitch:42",
  type: "message",
  content,
  arrival,
  sender: { id: "twitch:13", username: "alice", displayName: "Alice" },
  ...extra,
});

describe("searchRowsByQuery", () => {
  const rows = [
    kickRow("a", "Hello World", 1),
    twitchRow("b", "nothing here", 2),
    twitchRow("c", "@alice hi", 3, { sender: { id: "twitch:9", username: "bob", displayName: "Bobby" } }),
  ];

  it("matches message text without regard to case", () => {
    expect(searchRowsByQuery(rows, "hello wORLD").map((row) => row.id)).toEqual(["a"]);
  });

  it("matches a sender's username, display name or slug, with an optional @", () => {
    expect(searchRowsByQuery(rows, "ALICE").map((row) => row.id)).toEqual(["b", "c"]);
    expect(searchRowsByQuery(rows, "bobby").map((row) => row.id)).toEqual(["c"]);
    expect(searchRowsByQuery(rows, "@kickchatter").map((row) => row.id)).toEqual(["a"]);
    expect(searchRowsByQuery(rows, "kick-chat").map((row) => row.id)).toEqual(["a"]);
  });

  it("returns every row for an empty query and does not match every user for a bare @", () => {
    expect(searchRowsByQuery(rows, "  ")).toBe(rows);
    expect(searchRowsByQuery(rows, "@").map((row) => row.id)).toEqual(["c"]);
  });
});

describe("filterSearchRows", () => {
  it("keeps only text rows and replies of the requested rooms, whatever their shared ids", () => {
    const rows = [
      kickRow("same", "kick text", 1),
      twitchRow("same", "twitch text", 2),
      twitchRow("same", "other room", 3, { chatroom_id: "twitch:99" }),
      kickRow("same", "other kick room", 4, { chatroom_id: 7 }),
      twitchRow("reply", "a reply", 5, { type: "reply" }),
      twitchRow("event", "raid", 6, { type: "system" }),
    ];

    const result = filterSearchRows(rows, { kickId: 42, twitchId: "twitch:42" });
    expect(result.map((row) => row.content)).toEqual(["kick text", "twitch text", "a reply"]);
    expect(new Set(result.map(searchRowKey)).size).toBe(3);
    expect(filterSearchRows(rows, { twitchId: "twitch:42" }).map((row) => row.content)).toEqual([
      "twitch text",
      "a reply",
    ]);
    expect(filterSearchRows(rows, { kickId: 42 }).map((row) => row.content)).toEqual(["kick text"]);
  });

  it("drops a repeated row of one room but not the same id in another platform", () => {
    const rows = [twitchRow("m", "first", 1), twitchRow("m", "again", 2), kickRow("m", "kick", 3)];
    expect(filterSearchRows(rows, { kickId: 42, twitchId: "twitch:42" }).map((row) => row.content)).toEqual([
      "first",
      "kick",
    ]);
  });

  it("hides removed rows on both platforms only when removals are shown", () => {
    const rows = [
      twitchRow("t1", "removed twitch", 1, { deleted: true }),
      twitchRow("t2", "kept twitch", 2),
      kickRow("k1", "banned kick", 3, { deleted: true, modAction: "banned" }),
      kickRow("k2", "deleted kick", 4, { deleted: true }),
    ];
    const scope = { kickId: 42, twitchId: "twitch:42" };

    expect(filterSearchRows(rows, scope, { messageRemovals: true }).map((row) => row.id)).toEqual(["t2", "k2"]);
    expect(filterSearchRows(rows, scope, {}).map((row) => row.id)).toEqual(["t1", "t2", "k1", "k2"]);
  });
});

describe("buildSearchData", () => {
  const settings = { chatrooms: { eventVisibility: { messageRemovals: true } } };
  const state = (messages) => ({
    messages,
    twitchBadges: { "twitch:42": { "vip/1": "https://example.test/vip.png" } },
    twitchStvEmotes: { "twitch:42": [{ id: "channel" }] },
    personalEmoteSets: [{ id: "personal" }],
  });
  const options = { settings, allStvEmotes: [{ id: "kick-set" }], subscriberBadges: [], styleOf: (id) => (id === "twitch:13" ? { paint: "p" } : null) };

  it("merges a combined pair by arrival whatever the order each platform delivered", () => {
    const data = buildSearchData(
      state({
        42: [kickRow("k1", "one", 1), kickRow("k2", "four", 4)],
        "twitch:42": [twitchRow("t1", "two", 2), twitchRow("t2", "three", 3), twitchRow("gone", "removed", 3.5, { deleted: true })],
      }),
      { kickRoom: KICK, twitchRoom: TWITCH, ...options },
    );

    expect(data.scope).toBe("combined");
    expect(data.messages.map((row) => row.content)).toEqual(["one", "two", "three", "four"]);
    expect(data.chatroomName).toBe("KickRoom");
    expect(data.twitch.emoteSets).toEqual([{ id: "channel" }, { id: "personal" }]);
    expect(data.twitch.userStyles).toEqual({ "twitch:13": { paint: "p" } });
    expect(data.twitch.badges).toEqual({ "vip/1": "https://example.test/vip.png" });
  });

  it("searches only the Twitch room of a Twitch pane and only the Kick room of a Kick pane", () => {
    const messages = { 42: [kickRow("k1", "kick", 1)], "twitch:42": [twitchRow("t1", "twitch", 2)], "twitch:99": [twitchRow("o", "other", 3, { chatroom_id: "twitch:99" })] };

    const twitch = buildSearchData(state(messages), { twitchRoom: TWITCH, ...options });
    expect(twitch.scope).toBe("twitch");
    expect(twitch.messages.map((row) => row.content)).toEqual(["twitch"]);
    expect(twitch.chatroomId).toBeUndefined();

    const kick = buildSearchData(state(messages), { kickRoom: KICK, ...options });
    expect(kick.scope).toBe("kick");
    expect(kick.messages.map((row) => row.content)).toEqual(["kick"]);
    expect(kick.twitch).toBeUndefined();
  });

  it("opens nothing for rooms with no retained rows", () => {
    expect(buildSearchData(state({}), { kickRoom: KICK, twitchRoom: TWITCH, ...options })).toBeNull();
  });
});
