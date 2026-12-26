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

  it("shares concurrent global badge and emote reads and reuses the session cache until a fresh refresh", async () => {
    const image = (name) => `https://static.example/${name}.png`;
    let revision = 1;
    const { helix, requests } = await fixture(({ path }, res) => {
      const tag = `r${revision}`;
      const badge = (set, name) => ({ set_id: set, versions: [{ id: "1", image_url_2x: image(name) }] });
      const emote = (id, name) => ({ id, name, images: { url_2x: image(name) } });
      const rows = {
        "/helix/chat/badges/global": [badge("global", `badge-${tag}`)],
        "/helix/chat/badges": [badge("channel", "channel-badge")],
        "/helix/chat/emotes/global": [emote("g1", `Global-${tag}`)],
        "/helix/chat/emotes": [emote("c1", "Channel-Emote")],
      };
      data(res, rows[path]);
    });
    const rooms = Array.from({ length: 8 }, (_, index) => String(97 + index));
    const [badges, emotes] = await Promise.all([
      Promise.all(rooms.map((id) => helix.badges(id))),
      Promise.all(rooms.map((id) => helix.emotes(id))),
    ]);
    for (const result of badges) {
      expect(result).toEqual({
        "global/1": image("badge-r1"),
        "channel/1": image("channel-badge"),
      });
    }
    for (const result of emotes) {
      expect(result).toEqual([
        { id: "g1", name: "Global-r1", url: image("Global-r1") },
        { id: "c1", name: "Channel-Emote", url: image("Channel-Emote") },
      ]);
    }
    const count = (path) => requests.filter((request) => request.path === path).length;
    expect(count("/helix/chat/badges/global")).toBe(1);
    expect(count("/helix/chat/badges")).toBe(8);
    expect(count("/helix/chat/emotes/global")).toBe(1);
    expect(count("/helix/chat/emotes")).toBe(8);

    // A later plain read reuses the session cache and still observes the first globals.
    revision = 2;
    await expect(helix.badges("97")).resolves.toMatchObject({ "global/1": image("badge-r1") });
    await expect(helix.emotes("97")).resolves.toEqual([
      { id: "g1", name: "Global-r1", url: image("Global-r1") },
      { id: "c1", name: "Channel-Emote", url: image("Channel-Emote") },
    ]);
    expect(count("/helix/chat/badges/global")).toBe(1);
    expect(count("/helix/chat/emotes/global")).toBe(1);

    // A fresh refresh re-reads the globals and observes the updated ones.
    await expect(helix.badges("97", { fresh: true })).resolves.toMatchObject({ "global/1": image("badge-r2") });
    await expect(helix.emotes("97", { fresh: true })).resolves.toEqual([
      { id: "g1", name: "Global-r2", url: image("Global-r2") },
      { id: "c1", name: "Channel-Emote", url: image("Channel-Emote") },
    ]);
    expect(count("/helix/chat/badges/global")).toBe(2);
    expect(count("/helix/chat/emotes/global")).toBe(2);
  });

  it("does not cache a failed shared global read and isolates a failing channel room", async () => {
    let globalAllowed = false;
    let failingChannel = null;
    const { helix, requests } = await fixture(({ path, query }, res) => {
      if (path === "/helix/chat/badges/global") {
        if (!globalAllowed) {
          res.writeHead(429, { "Retry-After": "3" }).end("private");
          return;
        }
        data(res, [{ set_id: "global", versions: [{ id: "1", image_url_2x: "https://static.example/global.png" }] }]);
        return;
      }
      if (path === "/helix/chat/badges") {
        if (query.broadcaster_id === failingChannel) {
          res.writeHead(503).end("private");
          return;
        }
        data(res, [
          { set_id: "channel", versions: [{ id: "1", image_url_2x: `https://static.example/${query.broadcaster_id}.png` }] },
        ]);
      }
    });
    const count = (path) => requests.filter((request) => request.path === path).length;

    const limited = await Promise.allSettled([helix.badges("97"), helix.badges("98")]);
    for (const result of limited) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: { code: "rate_limited", status: 429, retryAfterMs: 3000 },
      });
    }
    expect(count("/helix/chat/badges/global")).toBe(1);
    // The channel reads already started for both rooms still complete after the shared global failure.
    await vi.waitFor(() => expect(count("/helix/chat/badges")).toBe(2));

    globalAllowed = true;
    failingChannel = "98";
    const partial = await Promise.allSettled([helix.badges("97"), helix.badges("98")]);
    expect(partial[0]).toMatchObject({
      status: "fulfilled",
      value: {
        "global/1": "https://static.example/global.png",
        "channel/1": "https://static.example/97.png",
      },
    });
    expect(partial[1]).toMatchObject({
      status: "rejected",
      reason: { code: "unavailable", status: 503 },
    });
    expect(count("/helix/chat/badges/global")).toBe(2);

    failingChannel = null;
    await expect(helix.badges("98")).resolves.toMatchObject({
      "global/1": "https://static.example/global.png",
      "channel/1": "https://static.example/98.png",
    });
    // The recovered read reuses the cached global set from the previous round.
    expect(count("/helix/chat/badges/global")).toBe(2);
  });

  it("retries a shared global badge read once after a 401 and refreshes once", async () => {
    const { helix, requests, auth } = await fixture(({ path, headers }, res) => {
      if (path.endsWith("/global") && headers.authorization === "Bearer synthetic-access") {
        res.writeHead(401).end();
        return;
      }
      if (path.endsWith("/global")) {
        data(res, [{ set_id: "global", versions: [{ id: "1", image_url_2x: "https://static.example/global.png" }] }]);
      } else {
        data(res, [{ set_id: "channel", versions: [{ id: "1", image_url_2x: "https://static.example/channel.png" }] }]);
      }
    });
    const results = await Promise.all(["97", "98", "99", "100"].map((id) => helix.badges(id)));
    for (const result of results) {
      expect(result).toEqual({
        "global/1": "https://static.example/global.png",
        "channel/1": "https://static.example/channel.png",
      });
    }
    expect(auth.refresh).toHaveBeenCalledTimes(1);
    expect(requests.filter(({ path }) => path === "/helix/chat/badges/global")).toHaveLength(2);
    expect(requests.filter(({ path }) => path === "/helix/chat/badges")).toHaveLength(4);
  });

  it("does not share pending globals across accounts or a replaced token", async () => {
    let arriveA;
    let arriveOld;
    let releaseA;
    let releaseOld;
    const arrivedA = new Promise((resolve) => {
      arriveA = resolve;
    });
    const arrivedOld = new Promise((resolve) => {
      arriveOld = resolve;
    });
    const releasedA = new Promise((resolve) => {
      releaseA = resolve;
    });
    const releasedOld = new Promise((resolve) => {
      releaseOld = resolve;
    });
    const badge = (name) => [{ set_id: "global", versions: [{ id: "1", image_url_2x: `https://static.example/${name}.png` }] }];
    const { helix, requests, setCredentials } = await fixture(async ({ path, headers }, res) => {
      if (path === "/helix/chat/badges/global") {
        const token = headers.authorization?.replace("Bearer ", "");
        if (token === "token-a") {
          arriveA();
          await releasedA;
          data(res, badge("a"));
          return;
        }
        if (token === "token-old") {
          arriveOld();
          await releasedOld;
          data(res, badge("old"));
          return;
        }
        data(res, badge(token === "token-b" ? "b" : "new"));
        return;
      }
      data(res, [{ set_id: "channel", versions: [{ id: "1", image_url_2x: "https://static.example/channel.png" }] }]);
    });

    setCredentials({ ...credentials, userId: "23", accessToken: "token-a" });
    const first = helix.badges("97");
    await arrivedA;
    setCredentials({ ...credentials, userId: "24", accessToken: "token-b" });
    await expect(helix.badges("98")).resolves.toMatchObject({ "global/1": "https://static.example/b.png" });
    releaseA();
    await expect(first).resolves.toMatchObject({ "global/1": "https://static.example/a.png" });

    setCredentials({ ...credentials, userId: "23", accessToken: "token-old" });
    const old = helix.badges("97");
    await arrivedOld;
    setCredentials({ ...credentials, userId: "23", accessToken: "token-new" });
    await expect(helix.badges("97")).resolves.toMatchObject({ "global/1": "https://static.example/new.png" });
    releaseOld();
    await expect(old).resolves.toMatchObject({ "global/1": "https://static.example/old.png" });

    expect(
      requests.filter(({ path }) => path === "/helix/chat/badges/global").map(({ headers }) => headers.authorization),
    ).toEqual(["Bearer token-a", "Bearer token-b", "Bearer token-old", "Bearer token-new"]);
  });

  it("keeps completed globals cached per session and re-reads them for a new account", async () => {
    const { helix, requests, setCredentials } = await fixture(({ path, headers }, res) => {
      const token = headers.authorization?.replace("Bearer ", "");
      if (path === "/helix/chat/badges/global") {
        data(res, [{ set_id: "global", versions: [{ id: "1", image_url_2x: `https://static.example/${token}.png` }] }]);
        return;
      }
      data(res, [{ set_id: "channel", versions: [{ id: "1", image_url_2x: "https://static.example/channel.png" }] }]);
    });
    const count = () => requests.filter(({ path }) => path === "/helix/chat/badges/global").length;

    setCredentials({ ...credentials, userId: "23", accessToken: "token-a" });
    await expect(helix.badges("97")).resolves.toMatchObject({ "global/1": "https://static.example/token-a.png" });
    await expect(helix.badges("98")).resolves.toMatchObject({ "global/1": "https://static.example/token-a.png" });
    expect(count()).toBe(1);

    setCredentials({ ...credentials, userId: "24", accessToken: "token-b" });
    await expect(helix.badges("97")).resolves.toMatchObject({ "global/1": "https://static.example/token-b.png" });
    expect(count()).toBe(2);

    // A fresh refresh bypasses the cache for the current session.
    await expect(helix.badges("97", { fresh: true })).resolves.toMatchObject({ "global/1": "https://static.example/token-b.png" });
    expect(count()).toBe(3);
  });

  it("batches concurrent room stream lookups into one Streams request and ignores unknown users", async () => {
    const ids = ["301", "302", "303", "304", "305", "306", "307", "999"];
    const { helix, requests } = await fixture(({ path, query }, res) => {
      if (path === "/helix/users") {
        data(
          res,
          query.id === "999"
            ? []
            : [
                {
                  id: query.id,
                  login: `user${query.id}`,
                  display_name: `User ${query.id}`,
                  profile_image_url: `https://static.example/${query.id}.png`,
                },
              ],
        );
        return;
      }
      if (path === "/helix/streams") {
        data(res, [
          { id: "s1", user_id: "301", type: "live", title: "First", viewer_count: 7, started_at: "2026-12-16T10:00:00Z" },
          { id: "s2", user_id: "305", type: "live", title: "Fifth", viewer_count: 2, started_at: "2026-12-16T11:00:00Z" },
          { id: "s3", user_id: "999", type: "live", title: "Unknown", viewer_count: 99 },
        ]);
      }
    });
    const resolved = await Promise.all(ids.map((id) => helix.resolve({ id })));
    expect(resolved[0]).toEqual({
      id: "301",
      login: "user301",
      displayName: "User 301",
      avatar: "https://static.example/301.png",
      live: true,
      title: "First",
      viewers: 7,
    });
    expect(resolved[1]).toEqual({
      id: "302",
      login: "user302",
      displayName: "User 302",
      avatar: "https://static.example/302.png",
      live: false,
    });
    expect(resolved[4]).toMatchObject({ id: "305", live: true, title: "Fifth", viewers: 2 });
    expect(resolved[7]).toBeNull();
    const streamRequests = requests.filter(({ path }) => path === "/helix/streams");
    expect(streamRequests).toHaveLength(1);
    const streamQuery = new URLSearchParams(streamRequests[0].search);
    expect(streamQuery.getAll("user_id")).toEqual(ids);
    expect(streamQuery.get("first")).toBe("100");
  });

  it("keeps concurrent resolves when a shared Streams read fails and retries the next batch", async () => {
    let streamsFail = true;
    const known = new Set(["401", "402"]);
    const { helix, requests } = await fixture(({ path, query }, res) => {
      if (path === "/helix/users") {
        data(res, known.has(query.id) ? [{ id: query.id, login: `u${query.id}` }] : []);
        return;
      }
      if (path === "/helix/streams") {
        if (streamsFail) {
          res.writeHead(503).end("private");
          return;
        }
        data(res, [{ id: "s1", user_id: "401", type: "live", title: "Back", viewer_count: 4, started_at: "2026-12-16T10:00:00Z" }]);
      }
    });
    const failed = await Promise.all([helix.resolve({ id: "401" }), helix.resolve({ id: "402" })]);
    expect(failed).toEqual([
      { id: "401", login: "u401", displayName: "u401", avatar: null },
      { id: "402", login: "u402", displayName: "u402", avatar: null },
    ]);
    // No caller awaits the failed prefetched read for unknown users; it still must not surface unhandled.
    await expect(Promise.all([helix.resolve({ id: "999" }), helix.resolve({ id: "998" })])).resolves.toEqual([null, null]);
    streamsFail = false;
    const retried = await Promise.all([helix.resolve({ id: "401" }), helix.resolve({ id: "402" })]);
    expect(retried[0]).toEqual({
      id: "401",
      login: "u401",
      displayName: "u401",
      avatar: null,
      live: true,
      title: "Back",
      viewers: 4,
    });
    expect(retried[1]).toEqual({ id: "402", login: "u402", displayName: "u402", avatar: null, live: false });
    expect(requests.filter(({ path }) => path === "/helix/streams")).toHaveLength(3);
  });

  it("does not mix stream lookups across accounts", async () => {
    let arriveA;
    let releaseA;
    const arrivedA = new Promise((resolve) => {
      arriveA = resolve;
    });
    const releasedA = new Promise((resolve) => {
      releaseA = resolve;
    });
    const { helix, requests, setCredentials } = await fixture(async ({ path, query, headers }, res) => {
      if (path === "/helix/users") {
        data(res, [{ id: query.id, login: `u${query.id}` }]);
        return;
      }
      if (path === "/helix/streams") {
        if (headers.authorization === "Bearer token-a") {
          arriveA();
          await releasedA;
          data(res, [{ id: "sa", user_id: "510", type: "live", title: "A", viewer_count: 1, started_at: "2026-12-16T10:00:00Z" }]);
        } else {
          data(res, [{ id: "sb", user_id: "520", type: "live", title: "B", viewer_count: 2, started_at: "2026-12-16T10:00:00Z" }]);
        }
      }
    });
    setCredentials({ ...credentials, userId: "23", accessToken: "token-a" });
    const first = helix.resolve({ id: "510" });
    await arrivedA;
    setCredentials({ ...credentials, userId: "24", accessToken: "token-b" });
    await expect(helix.resolve({ id: "520" })).resolves.toMatchObject({ id: "520", live: true, title: "B", viewers: 2 });
    releaseA();
    await expect(first).resolves.toMatchObject({ id: "510", live: true, title: "A", viewers: 1 });
    const streamRequests = requests.filter(({ path }) => path === "/helix/streams");
    expect(streamRequests).toHaveLength(2);
    expect(streamRequests.map(({ headers }) => headers.authorization)).toEqual(["Bearer token-a", "Bearer token-b"]);
    expect(streamRequests.map(({ search }) => new URLSearchParams(search).getAll("user_id"))).toEqual([["510"], ["520"]]);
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

  it.each([
    ["msg_requires_verified_phone_number", "msg_requires_verified_phone_number"],
    ["msg_verified_email", "msg_verified_email"],
    ["msg_followersonly_followed", "msg_followersonly_followed"],
    ["msg_rejected", "dropped"],
    ["__proto__", "dropped"],
  ])("passes documented drop code %s on as reason %s, never Twitch's text", async (code, reason) => {
    const { helix } = await fixture((_request, res) =>
      data(res, [{ is_sent: false, message_id: "", drop_reason: { code, message: "private detail synthetic chat" } }]),
    );
    await expect(helix.send(message)).resolves.toEqual({ ok: false, reason });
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

  it("aborts a pending subscription request without a late retry", async () => {
    let arrived;
    const reached = new Promise((resolve) => {
      arrived = resolve;
    });
    let held;
    const { helix, requests, auth } = await fixture((_request, res) => {
      held = res;
      arrived();
    });
    const controller = new AbortController();
    const pending = helix.subscribe({ ...subscription, signal: controller.signal });
    await reached;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted", status: 0 });
    expect(requests).toHaveLength(1);
    expect(auth.refresh).not.toHaveBeenCalled();
    held.destroy();
  });

  it("does not contact Twitch or refresh auth for an already aborted subscription", async () => {
    const { helix, requests, auth } = await fixture((_request, res) => data(res, [{ id: "sub-1" }], 202));
    const credentialsSpy = vi.spyOn(auth, "credentials");
    const controller = new AbortController();
    controller.abort();
    await expect(helix.subscribe({ ...subscription, signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
      status: 0,
    });
    expect(requests).toEqual([]);
    expect(credentialsSpy).not.toHaveBeenCalled();
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  it("stops after a shared auth refresh when the subscription was aborted in the meantime", async () => {
    const { helix, requests, auth, setCredentials } = await fixture((_request, res) => res.writeHead(401).end());
    const controller = new AbortController();
    auth.refresh.mockImplementationOnce(async () => {
      controller.abort();
      setCredentials({ ...credentials, accessToken: "synthetic-refreshed" });
    });
    await expect(helix.subscribe({ ...subscription, signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
      status: 0,
    });
    expect(requests).toHaveLength(1);
    expect(auth.refresh).toHaveBeenCalledTimes(1);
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

  describe("moderation", () => {
    const moderate = { broadcasterId: "97", accountId: "23" };
    const none = (_request, res) => res.writeHead(204).end();

    it("bans, times out, unbans and deletes with the documented requests, as the signed-in moderator", async () => {
      const { helix, requests } = await fixture((request, res) =>
        request.method === "POST" ? data(res, [{ user_id: request.body.data.user_id }]) : none(request, res),
      );
      await expect(helix.moderate({ ...moderate, action: "ban", userId: "55", reason: "spam" })).resolves.toEqual({ ok: true });
      await expect(helix.moderate({ ...moderate, action: "timeout", userId: "55", duration: 600 })).resolves.toEqual({ ok: true });
      await expect(helix.moderate({ ...moderate, action: "unban", userId: "55" })).resolves.toEqual({ ok: true });
      await expect(helix.moderate({ ...moderate, action: "delete", messageId: "abc-123" })).resolves.toEqual({ ok: true });
      expect(requests.map(({ method, path, query, body }) => ({ method, path, query, body }))).toEqual([
        {
          method: "POST",
          path: "/helix/moderation/bans",
          query: { broadcaster_id: "97", moderator_id: "23" },
          body: { data: { user_id: "55", reason: "spam" } },
        },
        {
          method: "POST",
          path: "/helix/moderation/bans",
          query: { broadcaster_id: "97", moderator_id: "23" },
          body: { data: { user_id: "55", duration: 600 } },
        },
        {
          method: "DELETE",
          path: "/helix/moderation/bans",
          query: { broadcaster_id: "97", moderator_id: "23", user_id: "55" },
          body: "",
        },
        {
          method: "DELETE",
          path: "/helix/moderation/chat",
          query: { broadcaster_id: "97", moderator_id: "23", message_id: "abc-123" },
          body: "",
        },
      ]);
      expect(requests[0].headers.authorization).toBe("Bearer synthetic-access");
    });

    it.each([
      ["a missing action", { action: undefined, userId: "55" }],
      ["an unknown action", { action: "clear", userId: "55" }],
      ["a delete without a message, which would clear the whole room", { action: "delete" }],
      ["a delete with a malformed message ID", { action: "delete", messageId: "a/b" }],
      ["a delete that also names a user", { action: "delete", messageId: "m1", userId: "55" }],
      ["a ban without a user", { action: "ban" }],
      ["a ban of the moderator", { action: "ban", userId: "23" }],
      ["a ban of a non-numeric user", { action: "ban", userId: "alice" }],
      ["a ban that names a message", { action: "ban", userId: "55", messageId: "m1" }],
      ["a timeout without a duration", { action: "timeout", userId: "55" }],
      ["a zero-second timeout", { action: "timeout", userId: "55", duration: 0 }],
      ["a timeout over two weeks", { action: "timeout", userId: "55", duration: 1_209_601 }],
      ["a fractional timeout", { action: "timeout", userId: "55", duration: 1.5 }],
      ["a ban with a duration", { action: "ban", userId: "55", duration: 60 }],
      ["an over-long reason", { action: "ban", userId: "55", reason: "x".repeat(501) }],
      ["a reason on an unban", { action: "unban", userId: "55", reason: "sorry" }],
      ["a malformed room", { action: "ban", userId: "55", broadcasterId: "room" }],
      ["a malformed account", { action: "ban", userId: "55", accountId: "me" }],
      ["a pin without a message", { action: "pin" }],
      ["a pin that also names a user", { action: "pin", messageId: "m1", userId: "55" }],
      ["a pin under 30 seconds", { action: "pin", messageId: "m1", duration: 29 }],
      ["a pin over 30 minutes", { action: "pin", messageId: "m1", duration: 1801 }],
      ["an unpin with a duration", { action: "unpin", messageId: "m1", duration: 60 }],
      ["an unpin without a message", { action: "unpin" }],
    ])("refuses %s before contacting Twitch", async (_name, extra) => {
      const { helix, requests } = await fixture(none);
      await expect(helix.moderate({ ...moderate, ...extra })).resolves.toEqual({ ok: false, reason: "invalid_request" });
      expect(requests).toEqual([]);
    });

    it("accepts a two-week timeout and a 500-character reason", async () => {
      const { helix, requests } = await fixture((request, res) => data(res, [{ user_id: request.body.data.user_id }]));
      await expect(
        helix.moderate({ ...moderate, action: "timeout", userId: "55", duration: 1_209_600, reason: "x".repeat(500) }),
      ).resolves.toEqual({ ok: true });
      expect(requests[0].body.data.duration).toBe(1_209_600);
    });

    it.each([
      [400, "User is already banned", "already_banned"],
      [400, "The user specified in the user_id field may not be banned", "protected"],
      [400, "The user specified in the user_id field is not banned", "not_banned"],
      [400, "something with private ids 123", "rejected"],
      [401, "", "unauthenticated"],
      [403, "", "not_moderator"],
      [404, "", "not_found"],
      [409, "", "conflict"],
      [429, "", "rate_limited"],
    ])("reports a %i %s as %s without Twitch's text", async (status, message, reason) => {
      const { helix } = await fixture((_request, res) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message }));
      });
      const outcome = await helix.moderate({ ...moderate, action: status === 400 && /not banned/.test(message) ? "unban" : "ban", userId: "55" });
      expect(outcome).toEqual({ ok: false, reason });
    });

    it("reports a message Twitch will not delete and a missing one", async () => {
      const respond = (status, message) => (_request, res) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message }));
      };
      const protectedMessage = await fixture(respond(400, "You may not delete another moderator's messages."));
      await expect(protectedMessage.helix.moderate({ ...moderate, action: "delete", messageId: "m1" })).resolves.toEqual({
        ok: false,
        reason: "protected",
      });
      const missing = await fixture(respond(404, "The ID in message_id was not found."));
      await expect(missing.helix.moderate({ ...moderate, action: "delete", messageId: "m1" })).resolves.toEqual({
        ok: false,
        reason: "not_found",
      });
    });

    it("pins for a duration or until the stream ends, and unpins, with the documented requests", async () => {
      const { helix, requests } = await fixture(none);
      await expect(helix.moderate({ ...moderate, action: "pin", messageId: "abc-123", duration: 1200 })).resolves.toEqual({ ok: true });
      await expect(helix.moderate({ ...moderate, action: "pin", messageId: "abc-123" })).resolves.toEqual({ ok: true });
      await expect(helix.moderate({ ...moderate, action: "unpin", messageId: "abc-123" })).resolves.toEqual({ ok: true });
      expect(requests.map(({ method, path, query, body }) => ({ method, path, query, body }))).toEqual([
        {
          method: "PUT",
          path: "/helix/chat/pins",
          query: { broadcaster_id: "97", moderator_id: "23", message_id: "abc-123", duration_seconds: "1200" },
          body: "",
        },
        {
          method: "PUT",
          path: "/helix/chat/pins",
          query: { broadcaster_id: "97", moderator_id: "23", message_id: "abc-123" },
          body: "",
        },
        {
          method: "DELETE",
          path: "/helix/chat/pins",
          query: { broadcaster_id: "97", moderator_id: "23", message_id: "abc-123" },
          body: "",
        },
      ]);
    });

    it("reports a pin of the pinned message and an unpin of a message no longer pinned", async () => {
      const status = (code) => (_request, res) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "private" }));
      };
      const conflict = await fixture(status(409));
      await expect(conflict.helix.moderate({ ...moderate, action: "pin", messageId: "m1" })).resolves.toEqual({
        ok: false,
        reason: "already_pinned",
      });
      const missing = await fixture(status(404));
      await expect(missing.helix.moderate({ ...moderate, action: "unpin", messageId: "m1" })).resolves.toEqual({
        ok: false,
        reason: "not_pinned",
      });
      const forbidden = await fixture(status(403));
      await expect(forbidden.helix.moderate({ ...moderate, action: "pin", messageId: "m1" })).resolves.toEqual({
        ok: false,
        reason: "not_moderator",
      });
    });

    it("reads the pinned message as the signed-in moderator, keeping only what the chat renders", async () => {
      const row = {
        message_id: "abc-123",
        sender_user_id: "55",
        sender_user_login: "alice",
        sender_user_name: "Alice",
        pinned_by_user_id: "23",
        pinned_by_user_login: "mod",
        pinned_by_user_name: "",
        starts_at: "2026-12-16T10:00:00Z",
        ends_at: "not a time",
        message: {
          text: "hi Kappa @bob",
          fragments: [
            { type: "text", text: "hi ", extra: "dropped" },
            { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "0" } },
            { type: "emote", text: "Bad", emote: { id: "../x" } },
            { type: "mention", text: "@bob", mention: { user_id: "9" } },
          ],
        },
      };
      const { helix, requests } = await fixture((_request, res) => data(res, [{ message_id: "x/y" }, row]));
      await expect(helix.pinned(moderate)).resolves.toEqual({
        messageId: "abc-123",
        sender: { id: "55", login: "alice", displayName: "Alice" },
        pinnedBy: { id: "23", login: "mod", displayName: "mod" },
        text: "hi Kappa @bob",
        fragments: [
          { type: "text", text: "hi " },
          { type: "emote", text: "Kappa", emote: { id: "25" } },
          { type: "text", text: "Bad" },
          { type: "mention", text: "@bob" },
        ],
        startsAt: "2026-12-16T10:00:00Z",
        endsAt: null,
      });
      expect(requests.map(({ method, path, query }) => ({ method, path, query }))).toEqual([
        { method: "GET", path: "/helix/chat/pins", query: { broadcaster_id: "97", moderator_id: "23" } },
      ]);
    });

    it("reads no pin when none is pinned, and never as another account", async () => {
      const { helix, requests } = await fixture((_request, res) => data(res, []));
      await expect(helix.pinned(moderate)).resolves.toBeNull();
      await expect(helix.pinned({ ...moderate, accountId: "24" })).rejects.toMatchObject({ code: "account_changed" });
      await expect(helix.pinned({ ...moderate, broadcasterId: "room" })).rejects.toMatchObject({ code: "invalid_request" });
      expect(requests).toHaveLength(1);
    });

    it("does not call a server error, a timeout or an unreadable success a refusal", async () => {
      const failing = await fixture((_request, res) => res.writeHead(502).end());
      await expect(failing.helix.moderate({ ...moderate, action: "ban", userId: "55" })).resolves.toEqual({
        ok: false,
        reason: "uncertain",
      });
      // A ban Twitch answers without the banned user could not be confirmed.
      const other = await fixture((_request, res) => data(res, [{ user_id: "999" }]));
      await expect(other.helix.moderate({ ...moderate, action: "ban", userId: "55" })).resolves.toEqual({
        ok: false,
        reason: "uncertain",
      });
      const empty = await fixture((_request, res) => data(res, []));
      await expect(empty.helix.moderate({ ...moderate, action: "ban", userId: "55" })).resolves.toEqual({
        ok: false,
        reason: "uncertain",
      });
    });

    it("never moderates as an account other than the signed-in one", async () => {
      const { helix, requests } = await fixture(none);
      await expect(helix.moderate({ ...moderate, accountId: "24", action: "unban", userId: "55" })).resolves.toEqual({
        ok: false,
        reason: "account_changed",
      });
      expect(requests).toEqual([]);
    });

    it("refuses to moderate while signed out", async () => {
      const { helix, requests } = await fixture(none, { signedIn: false });
      await expect(helix.moderate({ ...moderate, action: "unban", userId: "55" })).resolves.toEqual({
        ok: false,
        reason: "unauthenticated",
      });
      expect(requests).toEqual([]);
    });
  });
});
