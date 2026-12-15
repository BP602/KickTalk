import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHelix } from "../src/main/services/twitch/helix.js";

const credentials = { userId: "23", accessToken: "synthetic-access", clientId: "synthetic-client" };
const message = { broadcasterId: "97", accountId: "23", text: "synthetic chat" };
const subscription = { broadcasterId: "97", sessionId: "session_test", type: "channel.chat.message" };

function data(response, rows, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ data: rows }));
}

function sent(response) {
  data(response, [{ is_sent: true, message_id: "message-1" }]);
}

let server;
afterEach(async () => {
  if (!server) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
  server = null;
});

async function fixture(respond, { signedIn = true } = {}) {
  const requests = [];
  let current = signedIn ? credentials : null;
  const setCredentials = (next) => {
    current = next;
  };
  const auth = {
    status: () => ({ account: current ? { id: current.userId } : null }),
    credentials: async () => {
      if (!current) throw new Error("private auth detail");
      return current;
    },
    refresh: vi.fn(async () => setCredentials({ ...current, accessToken: "synthetic-refreshed" })),
  };
  server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      search: url.search,
      headers: req.headers,
      body: body && JSON.parse(body),
    };
    requests.push(record);
    respond(record, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const helix = createHelix({ auth, baseUrl: `http://127.0.0.1:${server.address().port}/helix` });
  return { helix, requests, auth, setCredentials };
}

const chatTypes = [
  "channel.chat.message",
  "channel.chat.message_delete",
  "channel.chat.clear_user_messages",
  "channel.chat.clear",
  "channel.chat.notification",
];

const user = {
  id: "97",
  login: "some_channel",
  display_name: "Some Channel",
  profile_image_url: "https://static.example/avatar.png",
};

const resolvedUser = {
  id: user.id,
  login: user.login,
  displayName: user.display_name,
  avatar: user.profile_image_url,
};

describe("Twitch Helix", () => {
  it("does not contact Twitch before opt-in", async () => {
    const { helix, requests, auth } = await fixture((_request, res) => res.end(), { signedIn: false });
    await expect(helix.resolve({ login: "some_channel" })).rejects.toMatchObject({ status: 401 });
    await expect(helix.badges("97")).rejects.toMatchObject({ status: 401 });
    await expect(helix.emotes("97")).rejects.toMatchObject({ status: 401 });
    await expect(helix.subscribe(subscription)).rejects.toMatchObject({ status: 401 });
    await expect(helix.unsubscribe("subscription-1")).rejects.toMatchObject({ status: 401 });
    await expect(helix.send(message)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(auth.refresh).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("reads many rooms' streams in one request and keeps live rows for the requested rooms only", async () => {
    const { helix, requests } = await fixture((_request, res) =>
      data(res, [
        {
          id: "4001",
          user_id: "97",
          type: "live",
          title: "Synthetic stream",
          viewer_count: 7,
          started_at: "2026-12-14T20:00:00Z",
        },
        { id: "4002", user_id: "98", type: "", title: "Not live", viewer_count: 3 },
        { id: "4003", user_id: "55", type: "live", title: "Not requested", viewer_count: 1 },
        { id: "not-an-id", user_id: "99", type: "live", title: 5, viewer_count: -1, started_at: 5 },
      ]),
    );
    const streams = await helix.streams(["97", "98", "99"]);
    expect([...streams]).toEqual([
      ["97", { id: "4001", startedAt: "2026-12-14T20:00:00Z", title: "Synthetic stream", viewers: 7 }],
      ["99", { id: null, startedAt: null, title: "", viewers: 0 }],
    ]);
    expect(requests).toMatchObject([
      { method: "GET", path: "/helix/streams", search: "?user_id=97&user_id=98&user_id=99&first=100" },
    ]);
    const tooMany = Array.from({ length: 101 }, (_, index) => String(index + 1));
    for (const ids of [[], ["97", 98], ["not-an-id"], tooMany, null]) {
      await expect(helix.streams(ids)).rejects.toMatchObject({ status: 400 });
    }
    expect(requests).toHaveLength(1);
  });

  it("resolves a case-insensitive login and fetches stream metadata by broadcaster ID", async () => {
    const { helix, requests } = await fixture(({ path }, res) => {
      if (path === "/helix/users") data(res, [user]);
      else data(res, [{ type: "live", title: "Synthetic stream", viewer_count: 7 }]);
    });
    await expect(helix.resolve({ login: " Some_Channel " })).resolves.toEqual({
      ...resolvedUser,
      live: true,
      title: "Synthetic stream",
      viewers: 7,
    });
    expect(requests).toMatchObject([
      { method: "GET", path: "/helix/users", query: { login: "some_channel" } },
      { method: "GET", path: "/helix/streams", query: { user_id: "97" } },
    ]);
    for (const { headers } of requests) {
      expect(headers).toMatchObject({
        authorization: "Bearer synthetic-access",
        "client-id": "synthetic-client",
      });
    }
  });

  it("distinguishes an offline broadcaster from an unknown user", async () => {
    const { helix, requests } = await fixture(({ path, query }, res) => {
      data(res, path === "/helix/users" && query.id === "97" ? [user] : []);
    });
    await expect(helix.resolve({ id: "97" })).resolves.toEqual({ ...resolvedUser, live: false });
    await expect(helix.resolve({ login: "missing" })).resolves.toBeNull();
    expect(requests).toMatchObject([
      { path: "/helix/users", query: { id: "97" } },
      { path: "/helix/streams", query: { user_id: "97" } },
      { path: "/helix/users", query: { login: "missing" } },
    ]);
  });

  it("returns identity-only users after /users without requesting stream metadata", async () => {
    const { helix, requests } = await fixture(({ path, query }, res) => {
      if (path === "/helix/users") data(res, query.id === "97" || query.login === "some_channel" ? [user] : []);
      else res.destroy();
    });
    await expect(helix.resolve({ login: " Some_Channel ", identityOnly: true })).resolves.toEqual(resolvedUser);
    await expect(helix.resolve({ id: "97", identityOnly: true })).resolves.toEqual(resolvedUser);
    await expect(helix.resolve({ login: "missing", identityOnly: true })).resolves.toBeNull();
    expect(requests).toMatchObject([
      { path: "/helix/users", query: { login: "some_channel" } },
      { path: "/helix/users", query: { id: "97" } },
      { path: "/helix/users", query: { login: "missing" } },
    ]);
    expect(
      requests.every(
        ({ path, headers }) => path === "/helix/users" && headers.authorization === "Bearer synthetic-access",
      ),
    ).toBe(true);
    expect(requests.map(({ path }) => path)).not.toContain("/helix/streams");
  });

  it("still fetches stream metadata unless identityOnly is exactly true", async () => {
    const { helix, requests } = await fixture(({ path }, res) => {
      data(res, path === "/helix/users" ? [user] : [{ type: "live", title: "Synthetic stream", viewer_count: 7 }]);
    });
    const live = { ...resolvedUser, live: true, title: "Synthetic stream", viewers: 7 };
    await expect(helix.resolve({ id: "97" })).resolves.toEqual(live);
    await expect(helix.resolve({ id: "97", identityOnly: false })).resolves.toEqual(live);
    await expect(helix.resolve({ id: "97", identityOnly: "true" })).resolves.toEqual(live);
    expect(requests.map(({ path }) => path)).toEqual(Array(3).fill(["/helix/users", "/helix/streams"]).flat());
  });

  it("merges native channel and global badges and emotes without duplicate IDs", async () => {
    const image = (name) => `https://static.example/${name}.png`;
    const badge = (set, name) => ({ set_id: set, versions: [{ id: "1", image_url_2x: image(name) }] });
    const emote = (id, name) => ({ id, name, images: { url_2x: image(name) } });
    const { helix, requests } = await fixture(({ path }, res) => {
      const rows = {
        "/helix/chat/badges/global": [badge("moderator", "mod"), badge("subscriber", "global-sub")],
        "/helix/chat/badges": [badge("subscriber", "channel-sub")],
        "/helix/chat/emotes/global": [emote("1", "Global"), emote("2", "Shared")],
        "/helix/chat/emotes": [emote("2", "Shared"), emote("3", "Channel")],
      };
      data(res, rows[path]);
    });
    await expect(helix.badges("97")).resolves.toEqual({
      "moderator/1": image("mod"),
      "subscriber/1": image("channel-sub"),
    });
    await expect(helix.emotes("97")).resolves.toEqual([
      { id: "1", name: "Global", url: image("Global") },
      { id: "2", name: "Shared", url: image("Shared") },
      { id: "3", name: "Channel", url: image("Channel") },
    ]);
    const channelRequests = requests.filter(({ path }) => !path.endsWith("/global"));
    expect(channelRequests).toMatchObject([
      { path: "/helix/chat/badges", query: { broadcaster_id: "97" } },
      { path: "/helix/chat/emotes", query: { broadcaster_id: "97" } },
    ]);
  });

  it("sends a 500-character reply and refuses longer and blank messages locally", async () => {
    const { helix, requests } = await fixture((_request, res) => sent(res));
    const text = "💜".repeat(500);
    await expect(helix.send({ ...message, text, replyId: "parent-1" })).resolves.toEqual({
      ok: true,
      messageId: "message-1",
    });
    await expect(helix.send({ ...message, text: `${text}a` })).resolves.toEqual({
      ok: false,
      reason: "too_long",
    });
    await expect(helix.send({ ...message, text: "   " })).resolves.toEqual({ ok: false, reason: "empty" });
    expect(requests).toMatchObject([
      {
        method: "POST",
        path: "/helix/chat/messages",
        body: { broadcaster_id: "97", sender_id: "23", message: text, reply_parent_message_id: "parent-1" },
      },
    ]);
  });

  it("recognizes 200 is_sent=false without exposing Twitch drop text", async () => {
    const { helix, requests } = await fixture((_request, res) =>
      data(res, [
        {
          is_sent: false,
          message_id: "",
          drop_reason: { code: "automod_held", message: "private detail synthetic chat" },
        },
      ]),
    );
    await expect(helix.send(message)).resolves.toEqual({ ok: false, reason: "dropped" });
    expect(requests).toHaveLength(1);
  });

  it("retries one definitive 401 with the same account and a refreshed token", async () => {
    const { helix, auth, requests } = await fixture(({ headers }, res) => {
      if (headers.authorization === "Bearer synthetic-access") res.writeHead(401).end();
      else sent(res);
    });
    await expect(helix.send(message)).resolves.toEqual({ ok: true, messageId: "message-1" });
    expect(auth.refresh).toHaveBeenCalledTimes(1);
    expect(requests).toMatchObject([
      { headers: { authorization: "Bearer synthetic-access" }, body: { sender_id: "23" } },
      { headers: { authorization: "Bearer synthetic-refreshed" }, body: { sender_id: "23" } },
    ]);
  });

  it("uses a token that rotated while the rejected request was in flight without refreshing twice", async () => {
    const { helix, auth, requests, setCredentials } = await fixture(({ headers }, res) => {
      if (headers.authorization === "Bearer synthetic-access") {
        setCredentials({ ...credentials, accessToken: "synthetic-rotated" });
        res.writeHead(401).end();
      } else sent(res);
    });
    await expect(helix.send(message)).resolves.toEqual({ ok: true, messageId: "message-1" });
    expect(auth.refresh).not.toHaveBeenCalled();
    expect(requests.map(({ headers }) => headers.authorization)).toEqual([
      "Bearer synthetic-access",
      "Bearer synthetic-rotated",
    ]);
  });

  it("never sends under a different account, including when a refresh completes after a switch", async () => {
    const { helix, auth, requests, setCredentials } = await fixture((_request, res) => res.writeHead(401).end());
    const accountChanged = { ok: false, reason: "account_changed" };
    await expect(helix.send({ ...message, accountId: "24" })).resolves.toEqual(accountChanged);
    expect(requests).toEqual([]);
    auth.refresh.mockImplementationOnce(async () => setCredentials({ ...credentials, userId: "24" }));
    await expect(helix.send(message)).resolves.toEqual(accountChanged);
    expect(requests).toMatchObject([{ body: { sender_id: "23" } }]);
  });

  it.each([
    ["unavailable", (res) => res.writeHead(503).end("private failure details")],
    ["network", (res) => res.destroy()],
    ["invalid_response", (res) => res.writeHead(200).end("not JSON")],
  ])("does not repeat a send with an uncertain %s outcome", async (reason, reply) => {
    const { helix, auth, requests } = await fixture((_request, res) => reply(res));
    await expect(helix.send(message)).resolves.toEqual({ ok: false, reason, uncertain: true });
    expect(requests).toHaveLength(1);
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  it("does not follow a send redirect with the bearer token or message body", async () => {
    const { helix, requests } = await fixture(({ path }, res) => {
      if (path === "/helix/chat/messages") res.writeHead(307, { Location: "/redirect-target" }).end();
      else sent(res);
    });
    await expect(helix.send(message)).resolves.toEqual({ ok: false, reason: "network", uncertain: true });
    expect(requests.map(({ path }) => path)).toEqual(["/helix/chat/messages"]);
  });

  it("rejects rate-limited sends without automatically resending", async () => {
    const { helix, auth, requests } = await fixture((_request, res) => res.writeHead(429).end());
    await expect(helix.send(message)).resolves.toEqual({ ok: false, reason: "rate_limited" });
    expect(requests).toHaveLength(1);
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  it("creates exactly the supported chat subscriptions with the signed-in user and deletes by subscription ID", async () => {
    const { helix, requests } = await fixture(({ method, body }, res) => {
      if (method === "DELETE") res.writeHead(204).end();
      else data(res, [{ id: `sub-${body.type}` }], 202);
    });
    for (const type of chatTypes) {
      const id = await helix.subscribe({ ...subscription, type });
      expect(id).toBe(`sub-${type}`);
      await helix.unsubscribe(id);
    }
    await expect(helix.subscribe({ ...subscription, type: "channel.update" })).rejects.toMatchObject({ status: 400 });
    expect(requests).toMatchObject(
      chatTypes.flatMap((type) => [
        {
          method: "POST",
          path: "/helix/eventsub/subscriptions",
          body: {
            type,
            version: "1",
            condition: { broadcaster_user_id: "97", user_id: "23" },
            transport: { method: "websocket", session_id: "session_test" },
          },
        },
        { method: "DELETE", path: "/helix/eventsub/subscriptions", query: { id: `sub-${type}` } },
      ]),
    );
  });

  it.each([
    ["channel.chat_settings.update", "1", { broadcaster_user_id: "97", user_id: "23" }],
    ["channel.chat.user_message_hold", "1", { broadcaster_user_id: "97", user_id: "23" }],
    ["channel.poll.begin", "1", { broadcaster_user_id: "97" }],
    ["channel.hype_train.progress", "2", { broadcaster_user_id: "97" }],
    ["channel.channel_points_custom_reward_redemption.add", "1", { broadcaster_user_id: "97" }],
    ["channel.moderate", "2", { broadcaster_user_id: "97", moderator_user_id: "23" }],
    ["channel.shoutout.receive", "1", { broadcaster_user_id: "97", moderator_user_id: "23" }],
  ])("subscribes to %s at version %s with the condition its access level requires", async (type, version, condition) => {
    const { helix, requests } = await fixture((_request, res) => data(res, [{ id: "sub-1" }], 202));
    await expect(helix.subscribe({ ...subscription, type })).resolves.toBe("sub-1");
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toEqual({
      type,
      version,
      condition,
      transport: { method: "websocket", session_id: "session_test" },
    });
  });

  it("rejects unknown subscription types before contacting Twitch", async () => {
    const { helix, requests } = await fixture((_request, res) => data(res, [{ id: "sub-1" }], 202));
    for (const type of ["channel.update", "stream.online", "", undefined, "channel.moderate.v3"]) {
      await expect(helix.subscribe({ ...subscription, type })).rejects.toMatchObject({ status: 400 });
    }
    expect(requests).toEqual([]);
  });

  it("keeps a 403 status on subscriptions the token is not authorized for", async () => {
    const { helix } = await fixture((_request, res) => res.writeHead(403).end("private detail"));
    await expect(helix.subscribe({ ...subscription, type: "channel.poll.begin" })).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
  });

  it("lists every moderated channel across pages for the signed-in account, ignoring malformed rows", async () => {
    const pages = {
      undefined: { rows: [{ broadcaster_id: "10" }, { broadcaster_id: "11" }], cursor: "page-2" },
      "page-2": { rows: [{ broadcaster_id: "11" }, { broadcaster_id: "not-an-id" }, null, { broadcaster_id: "12" }], cursor: "page-3" },
      "page-3": { rows: [{ broadcaster_id: "13" }] },
    };
    const { helix, requests } = await fixture(({ query }, res) => {
      const page = pages[query.after];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: page.rows, pagination: page.cursor ? { cursor: page.cursor } : {} }));
    });
    await expect(helix.moderatedChannels()).resolves.toEqual(["10", "11", "12", "13"]);
    expect(requests).toMatchObject([
      { method: "GET", path: "/helix/moderation/channels", query: { user_id: "23", first: "100" } },
      { path: "/helix/moderation/channels", query: { user_id: "23", first: "100", after: "page-2" } },
      { path: "/helix/moderation/channels", query: { user_id: "23", first: "100", after: "page-3" } },
    ]);
    expect(requests[0].query).not.toHaveProperty("after");
  });

  it("returns no moderated channels for an account that moderates none, and does not contact Twitch signed out", async () => {
    const { helix, requests } = await fixture((_request, res) => data(res, []));
    await expect(helix.moderatedChannels()).resolves.toEqual([]);
    expect(requests).toHaveLength(1);

    const signedOut = await fixture((_request, res) => data(res, []), { signedIn: false });
    await expect(signedOut.helix.moderatedChannels()).rejects.toMatchObject({ status: 401 });
    expect(signedOut.requests).toEqual([]);
  });

  it("stops listing moderated channels when Twitch never ends the cursor chain", async () => {
    const { helix, requests } = await fixture((_request, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ broadcaster_id: "10" }], pagination: { cursor: "again" } }));
    });
    await expect(helix.moderatedChannels()).rejects.toMatchObject({ code: "invalid_response" });
    expect(requests.length).toBeLessThanOrEqual(50);
  });

  it("normalizes chat settings to EventSub field names and keeps nulls", async () => {
    const { helix, requests } = await fixture((_request, res) =>
      data(res, [
        {
          broadcaster_id: "97",
          emote_mode: true,
          follower_mode: true,
          follower_mode_duration: 30,
          slow_mode: false,
          slow_mode_wait_time: null,
          subscriber_mode: false,
          unique_chat_mode: true,
          non_moderator_chat_delay: 6,
        },
      ]),
    );
    await expect(helix.chatSettings("97")).resolves.toEqual({
      emote_mode: true,
      follower_mode: true,
      follower_mode_duration_minutes: 30,
      slow_mode: false,
      slow_mode_wait_time_seconds: null,
      subscriber_mode: false,
      unique_chat_mode: true,
    });
    expect(requests).toMatchObject([{ method: "GET", path: "/helix/chat/settings", query: { broadcaster_id: "97" } }]);
    expect(requests[0].query).not.toHaveProperty("moderator_id");
  });

  it("rejects invalid chat settings requests and empty responses", async () => {
    const { helix, requests } = await fixture((_request, res) => data(res, []));
    for (const id of ["", "abc", 97, null]) {
      await expect(helix.chatSettings(id)).rejects.toMatchObject({ status: 400 });
    }
    expect(requests).toEqual([]);
    await expect(helix.chatSettings("97")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("does not create subscriptions for a replaced account when credentials were already in flight", async () => {
    const { helix, auth, requests, setCredentials } = await fixture((_request, res) => data(res, [{ id: "sub" }], 202));
    vi.spyOn(auth, "credentials").mockImplementationOnce(async () => {
      const replacement = { ...credentials, userId: "24" };
      setCredentials(replacement);
      return replacement;
    });
    await expect(helix.subscribe(subscription)).rejects.toMatchObject({ status: 409, code: "account_changed" });
    expect(requests).toEqual([]);
  });

  it("surfaces subscription rate limits without disclosing the response body", async () => {
    const { helix, requests } = await fixture((_request, res) => {
      res.writeHead(429, { "Retry-After": "4" }).end("private ids and token");
    });
    await expect(helix.subscribe(subscription)).rejects.toMatchObject({
      message: "Twitch request failed (rate_limited)",
      status: 429,
      retryAfterMs: 4000,
    });
    expect(requests).toHaveLength(1);
  });
});
