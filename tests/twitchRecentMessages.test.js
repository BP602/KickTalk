import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTwitchIpc, TWITCH_CHANNELS } from "../src/main/services/twitch/ipc.js";
import { createRecentMessages, parseIrcLine, toNotification } from "../src/main/services/twitch/recentMessages.js";

const ROOM = "42";
const SENT = 1767225601000;
const SENT_ISO = new Date(SENT).toISOString();
const tags = (extra) => `@id=msg-1;room-id=${ROOM};tmi-sent-ts=${SENT};user-id=13;display-name=Alice;historical=1;${extra}`;
const privmsg = (extra, text) => `${tags(extra)} :alice!alice@alice.tmi.twitch.tv PRIVMSG #old :${text}`;
const convert = (line) => toNotification(parseIrcLine(line), ROOM);

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    handler(req, res);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/v2/recent-messages`;
  return { requests, history: createRecentMessages({ baseUrl: base, timeoutMs: 500 }) };
}

const json = (body, status = 200) => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

describe("recent-messages IRC conversion", () => {
  it("builds EventSub-shaped chat messages with badges, emotes, mentions and colors", () => {
    const line = privmsg(
      "badge-info=subscriber/14;badges=subscriber/12,premium/1;color=#1E90FF;emotes=25:6-10/1902:0-4",
      "Keepo Kappa @Bob hi user@mail.test",
    );
    expect(convert(line)).toEqual({
      type: "channel.chat.message",
      timestamp: SENT_ISO,
      event: {
        broadcaster_user_id: ROOM,
        message_id: "msg-1",
        chatter_user_id: "13",
        chatter_user_login: "alice",
        chatter_user_name: "Alice",
        color: "#1E90FF",
        badges: [
          { set_id: "subscriber", id: "12", info: "14" },
          { set_id: "premium", id: "1", info: "" },
        ],
        message: {
          text: "Keepo Kappa @Bob hi user@mail.test",
          fragments: [
            { type: "emote", text: "Keepo", emote: { id: "1902", emote_set_id: "", owner_id: "", format: ["static"] } },
            { type: "text", text: " " },
            { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "", owner_id: "", format: ["static"] } },
            { type: "text", text: " " },
            { type: "mention", text: "@Bob", mention: { user_id: "", user_login: "bob", user_name: "Bob" } },
            { type: "text", text: " hi user@mail.test" },
          ],
        },
      },
    });
  });

  it("strips /me wrappers and counts emote ranges in code points, not UTF-16 units", () => {
    const { event } = convert(privmsg("emotes=25:2-6", "\u0001ACTION 😀 Kappa\u0001"));
    expect(event.message.text).toBe("😀 Kappa");
    expect(event.message.fragments).toEqual([
      { type: "text", text: "😀 " },
      { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "", owner_id: "", format: ["static"] } },
    ]);
    // Ranges outside the text or overlapping each other fall back to plain text instead of misplacing emotes.
    expect(convert(privmsg("emotes=25:6-40", "hello Kappa")).event.message.fragments).toEqual([
      { type: "text", text: "hello Kappa" },
    ]);
    expect(convert(privmsg("emotes=25:0-4/26:3-6", "Kappa x")).event.message.fragments).toEqual([
      { type: "text", text: "Kappa x" },
    ]);
  });

  it("keeps native GIF fragments ordered with emotes, mentions and Unicode text", () => {
    const url = "https://media4.giphy.com/media/abc123/giphy.gif";
    const emote = (id, text) => ({ type: "emote", text, emote: { id, emote_set_id: "", owner_id: "", format: ["static"] } });
    const { event } = convert(
      privmsg(`emotes=25:7-11;gifs=13-17|g1|${url}`, "😀 @Bob Kappa dance"),
    );
    expect(event.message.fragments).toEqual([
      { type: "text", text: "😀 " },
      { type: "mention", text: "@Bob", mention: { user_id: "", user_login: "bob", user_name: "Bob" } },
      { type: "text", text: " " },
      emote("25", "Kappa"),
      { type: "text", text: " " },
      { type: "gif", text: "dance", gif: { id: "g1", url } },
    ]);
  });

  it("leaves captions as text for unsafe, malformed or overlapping GIFs without losing valid neighbours", () => {
    const url = "https://media4.giphy.com/media/abc123/giphy.gif";
    const text = "😀 Kappa good bad";
    const gifs = [
      `0-1|bad|https://evil.example/giphy.gif`,
      `2-6|overlap|${url}`,
      `8-11|ok|${url}`,
      `13-99|range|${url}`,
      `x-y|nan|${url}`,
      `13-16|no-url`,
    ].join(",");
    const { event } = convert(privmsg(`emotes=25:2-6;gifs=${gifs}`, text));
    expect(event.message.fragments).toEqual([
      { type: "text", text: "😀 " },
      { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "", owner_id: "", format: ["static"] } },
      { type: "text", text: " " },
      { type: "gif", text: "good", gif: { id: "ok", url } },
      { type: "text", text: " bad" },
    ]);
    expect(convert(privmsg("gifs=garbage", "hi there")).event.message.fragments).toEqual([
      { type: "text", text: "hi there" },
    ]);
  });

  it("unescapes tag values and maps replies and shared-chat sources", () => {
    const line = privmsg(
      String.raw`reply-parent-msg-id=parent-1;reply-parent-user-id=14;reply-parent-user-login=bob;reply-parent-display-name=B\so\:b;reply-parent-msg-body=hello\sworld\:\\done\;source-room-id=99;source-id=src-1`,
      "@bob hi",
    );
    const { event } = convert(line);
    expect(event.reply).toEqual({
      parent_message_id: "parent-1",
      parent_message_body: "hello world;\\done",
      parent_user_id: "14",
      parent_user_login: "bob",
      parent_user_name: "B o;b",
      thread_message_id: "parent-1",
      thread_user_id: "14",
      thread_user_login: "bob",
      thread_user_name: "B o;b",
    });
    expect(event).toMatchObject({ source_broadcaster_user_id: "99", source_message_id: "src-1" });
  });

  it("keeps only chat lines for the requested room and falls back to the service receive time", () => {
    expect(convert(privmsg("", "hi").replace(`room-id=${ROOM}`, "room-id=77"))).toBeNull();
    expect(convert(`${tags("")} :tmi.twitch.tv CLEARCHAT #old :alice`)).toBeNull();
    expect(convert(privmsg("", "hi").replace("user-id=13", "user-id=x"))).toBeNull();
    expect(parseIrcLine("@only-tags")).toBeNull();
    const received = privmsg("rm-received-ts=1767225602000", "hi").replace(`tmi-sent-ts=${SENT};`, "");
    expect(convert(received).timestamp).toBe(new Date(1767225602000).toISOString());

    const notice = convert(
      `${tags(String.raw`msg-id=sub;system-msg=Alice\ssubscribed\sfor\s3\smonths!`)} :tmi.twitch.tv USERNOTICE #old`,
    );
    expect(notice).toMatchObject({
      type: "channel.chat.notification",
      event: { message_id: "msg-1", system_message: "Alice subscribed for 3 months!", notice_type: "sub" },
    });
    // IRC notice ids take their EventSub names, including Shared Chat copies and announcement colors.
    const usernotice = (extra) => convert(`${tags(`${extra};system-msg=Notice`)} :tmi.twitch.tv USERNOTICE #old`).event;
    expect(usernotice("msg-id=subgift").notice_type).toBe("sub_gift");
    expect(usernotice("msg-id=anongiftpaidupgrade").notice_type).toBe("gift_paid_upgrade");
    expect(usernotice("msg-id=raid").notice_type).toBe("raid");
    expect(usernotice("msg-id=sharedchatnotice;source-msg-id=submysterygift").notice_type).toBe(
      "shared_chat_community_sub_gift",
    );
    expect(usernotice("msg-id=announcement;msg-param-color=BLUE")).toMatchObject({
      notice_type: "announcement",
      announcement: { color: "BLUE" },
    });
    expect(usernotice("msg-id=sharedchatnotice;source-msg-id=announcement;msg-param-color=#fff")).toMatchObject({
      notice_type: "shared_chat_announcement",
      shared_chat_announcement: { color: null },
    });
  });
});

describe("recent-messages HTTP client", () => {
  it("sends only the channel login and window, and reports gaps and full pages", async () => {
    const lines = [privmsg("", "first"), privmsg("", "second").replace("id=msg-1", "id=msg-2"), 5, "garbage"];
    const { requests, history } = await serve(json({ messages: lines, error: "x", error_code: "channel_not_joined" }));
    const result = await history.load({ login: "old", broadcasterId: ROOM, limit: 4, after: 1000, before: 2000 });
    expect(result.events.map(({ event }) => event.message.text)).toEqual(["first", "second"]);
    expect(result).toMatchObject({ incomplete: true, truncated: true });
    const url = new URL(requests[0].url, "http://loopback");
    expect(url.pathname).toBe("/api/v2/recent-messages/old");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "4",
      hide_moderation_messages: "true",
      hide_moderated_messages: "true",
      after: "1000",
      before: "2000",
    });
    expect(requests[0].headers.authorization).toBeUndefined();
    expect(requests[0].headers["user-agent"]).toMatch(/^KickTalk/);

    const other = await serve(json({ messages: [privmsg("", "only")], error: null, error_code: null }));
    expect(await other.history.load({ login: "old", broadcasterId: ROOM, limit: 100 })).toMatchObject({
      incomplete: false,
      truncated: false,
    });
  });

  it.each([
    ["channel_ignored", json({ error: "ignored" }, 403)],
    ["unavailable", json({}, 503)],
    ["rejected", json({}, 400)],
    ["invalid_response", (_req, res) => res.end("not json")],
    ["invalid_response", json({ messages: "nope" })],
  ])("maps failures to the stable code %s", async (code, handler) => {
    const { history } = await serve(handler);
    await expect(history.load({ login: "old", broadcasterId: ROOM, limit: 100 })).rejects.toMatchObject({ code });
  });

  it("times out a stalled response", async () => {
    const { history } = await serve(() => {});
    await expect(history.load({ login: "old", broadcasterId: ROOM, limit: 100 })).rejects.toMatchObject({
      code: "timeout",
    });
  });
});

describe("twitch:history IPC", () => {
  function fixture({ enabled = true, account = { id: "7", login: "viewer" } } = {}) {
    const handlers = new Map();
    const load = vi.fn(async () => ({ events: [], incomplete: false, truncated: false }));
    let consent = enabled;
    const send = vi.fn();
    const contents = { send, isDestroyed: () => false, mainFrame: {} };
    const twitch = registerTwitchIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: () => {} },
      authorize: () => {},
      getMainContents: () => contents,
      getSettingsContents: () => null,
      authOptions: {},
      historyEnabled: () => consent,
      services: {
        createAuth: () => ({ status: () => ({ account }), dispose() {} }),
        createHelix: () => ({}),
        createEventSub: () => ({ setAccess() {}, setRooms() {}, close() {}, retry() {} }),
        createRecentMessages: () => ({ load }),
      },
    });
    const call = (channel, ...args) => handlers.get(channel)({}, ...args);
    return { twitch, load, send, call, setConsent: (value) => (consent = value) };
  }

  it("validates requests and enforces consent, sign-in and open rooms before any request", async () => {
    const h = fixture({ enabled: false });
    const query = { broadcasterId: ROOM, login: "Old", limit: 100 };
    for (const bad of [
      { ...query, login: "no spaces" },
      { ...query, limit: 101 },
      { ...query, limit: 0 },
      { ...query, after: 2000, before: 1000 },
      { ...query, after: -1 },
      { ...query, token: "x" },
      { ...query, broadcasterId: "abc" },
    ]) {
      await expect(h.call(TWITCH_CHANNELS.history, bad)).rejects.toThrow("invalid_twitch_request");
    }
    expect(await h.call(TWITCH_CHANNELS.history, query)).toEqual({ ok: false, reason: "disabled" });
    h.setConsent(true);
    expect(await h.call(TWITCH_CHANNELS.history, query)).toEqual({ ok: false, reason: "room_closed" });
    expect(h.load).not.toHaveBeenCalled();

    await h.call(TWITCH_CHANNELS.setRooms, [ROOM]);
    expect(await h.call(TWITCH_CHANNELS.history, { ...query, after: 1000, before: 2000 })).toEqual({
      ok: true,
      events: [],
      incomplete: false,
      truncated: false,
    });
    expect(h.load).toHaveBeenCalledWith({ login: "old", broadcasterId: ROOM, limit: 100, after: 1000, before: 2000 });

    h.load.mockRejectedValueOnce(Object.assign(new Error("upstream detail"), { code: "timeout" }));
    expect(await h.call(TWITCH_CHANNELS.history, query)).toEqual({ ok: false, reason: "timeout" });

    const signedOut = fixture({ account: null });
    expect(await signedOut.call(TWITCH_CHANNELS.history, query)).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("announces opting in to the main window only while enabled", () => {
    const h = fixture({ enabled: false });
    h.twitch.historySettingChanged();
    expect(h.send).not.toHaveBeenCalled();
    h.setConsent(true);
    h.twitch.historySettingChanged();
    expect(h.send).toHaveBeenCalledWith(TWITCH_CHANNELS.event, { kind: "history" });
  });
});
