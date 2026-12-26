import { EventEmitter, once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createEventSub } from "../src/main/services/twitch/eventSub.js";
import { BROADCASTER_TYPES, MODERATOR_TYPES } from "../src/main/services/twitch/subscriptionTypes.js";

const ENDPOINT = "wss://eventsub.wss.twitch.tv/ws";
const TYPES = [
  "channel.chat.message",
  "channel.chat.message_delete",
  "channel.chat.clear_user_messages",
  "channel.chat.clear",
  "channel.chat.notification",
  "channel.chat_settings.update",
  "channel.chat.user_message_hold",
  "channel.chat.user_message_update",
];
const TIMESTAMP = "2026-01-02T03:04:05.000Z";
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let fixture;

async function startFixture(onSubscribe, onUnsubscribe) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const changes = new EventEmitter();
  const signal = () => changes.emit("change");
  const sockets = [];
  const clients = [];
  const urls = [];
  const events = [];
  const diagnostics = [];
  const subscriptions = [];
  const deleted = [];
  class LoopbackWebSocket extends WebSocket {
    constructor(url, options) {
      urls.push(url);
      if (url !== ENDPOINT && !url.startsWith(`${ENDPOINT}?`)) throw new Error("Rejected nonfixture URL");
      const { pathname, search } = new URL(url);
      super(`ws://127.0.0.1:${server.address().port}${pathname}${search}`, options);
      clients.push(this);
    }
  }
  server.on("connection", (socket) => {
    sockets.push(socket);
    signal();
  });
  const service = createEventSub({
    WebSocketImpl: LoopbackWebSocket,
    emit(event) {
      events.push(event);
      signal();
    },
    diagnose(event) {
      diagnostics.push(event);
    },
    helix: {
      async subscribe(request) {
        const subscription = { ...request, id: `sub-${subscriptions.length + 1}` };
        subscriptions.push(subscription);
        signal();
        return onSubscribe?.(subscription) ?? subscription.id;
      },
      async unsubscribe(id) {
        deleted.push(id);
        signal();
        await onUnsubscribe?.(id);
      },
    },
  });
  function until(predicate, description) {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        changes.off("change", check);
        realClearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        if (predicate()) finish();
      };
      const timer = realSetTimeout(() => finish(new Error(`Timed out waiting for ${description}`)), 1500);
      changes.on("change", check);
    });
  }
  return {
    service,
    sockets,
    clients,
    urls,
    events,
    diagnostics,
    subscriptions,
    deleted,
    until,
    send(index, messageType, payload = {}, metadata = {}) {
      sockets[index].send(JSON.stringify({ metadata: { message_type: messageType, ...metadata }, payload }));
    },
    welcome(index, id, timeout = 30) {
      this.send(index, "session_welcome", { session: { id, keepalive_timeout_seconds: timeout } });
    },
    reconnect(index, url) {
      this.send(index, "session_reconnect", { session: { reconnect_url: url } });
    },
    chat(
      index,
      subscription,
      messageId,
      event = { broadcaster_user_id: subscription.broadcasterId },
      kind = "notification",
    ) {
      this.send(
        index,
        kind,
        {
          subscription: {
            id: subscription.id,
            type: subscription.type,
            condition: { broadcaster_user_id: subscription.broadcasterId },
          },
          event,
        },
        { subscription_type: subscription.type, message_id: messageId, message_timestamp: TIMESTAMP },
      );
    },
    connected(id, count = 1) {
      return until(
        () => events.filter((event) => event.broadcasterId === id && event.state === "connected").length >= count,
        `room ${id} connected (${count})`,
      );
    },
    async stop() {
      service.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const notifications = () => fixture.events.filter((event) => event.kind === "notification");
const gaps = () => fixture.events.filter((event) => event.gap);
const roomIds = (count) => Array.from({ length: count }, (_, index) => String(index + 1));
const roomSubscriptions = (id) => fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === id);
const subscriptionTypes = (id) => roomSubscriptions(id).map(({ type }) => type);
const broadcasterTypes = BROADCASTER_TYPES.map(({ type }) => type);
const moderatorTypes = MODERATOR_TYPES.map(({ type }) => type);

async function welcomeFirst(rooms, timeout) {
  fixture.service.setRooms(rooms);
  await fixture.until(() => fixture.sockets.length === 1, "first socket");
  fixture.welcome(0, "first-session", timeout);
}

afterEach(async () => {
  try {
    await fixture?.stop();
  } finally {
    fixture = undefined;
    vi.useRealTimers();
  }
});

describe("Twitch EventSub", () => {
  it("shares one socket across rooms and retires a removed in-flight join before re-adding it", async () => {
    const old = Promise.withResolvers();
    const deleting = Promise.withResolvers();
    fixture = await startFixture(
      (subscription) => (subscription.id === "sub-1" ? old.promise : subscription.id),
      (id) => (id === "sub-1" ? deleting.promise : undefined),
    );
    fixture.service.setRooms([]);
    expect(fixture.urls).toEqual([]);
    await welcomeFirst(["42", "7", "42"]);
    await fixture.connected("7");
    const stale = fixture.subscriptions.find(({ broadcasterId }) => broadcasterId === "42");
    fixture.service.setRooms(["7"]);
    fixture.service.setRooms(["7", "42"]);
    old.resolve(stale.id);
    await fixture.until(() => fixture.deleted.includes(stale.id), "DELETE for late result");
    expect(fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "42")).toEqual([stale]);
    deleting.resolve();
    await fixture.connected("42");
    expect(fixture.urls).toEqual([ENDPOINT]);

    const joined = fixture.subscriptions.filter(({ broadcasterId, id }) => broadcasterId === "42" && id !== stale.id);
    expect(joined.map(({ type }) => type)).toEqual(TYPES);
    fixture.chat(0, stale, "stale");
    fixture.chat(0, joined[0], "wrong-broadcaster", { broadcaster_user_id: "7" });
    for (const sub of joined) fixture.chat(0, sub, sub.type, { broadcaster_user_id: "42", eventMarker: sub.type });
    await fixture.until(() => notifications().some(({ type }) => type === TYPES.at(-1)), "every chat event type");
    expect(notifications()).toEqual(
      TYPES.map((type) => ({
        kind: "notification",
        type,
        broadcasterId: "42",
        timestamp: TIMESTAMP,
        event: { broadcaster_user_id: "42", eventMarker: type },
      })),
    );

    fixture.service.setRooms(["7"]);
    await fixture.until(() => fixture.deleted.length === TYPES.length + 1, "all room subscriptions removed");
    expect(fixture.deleted).toEqual([stale, ...joined].map(({ id }) => id));
    fixture.chat(0, joined[0], "late-after-remove");
    const kept = fixture.subscriptions.find(({ broadcasterId, type }) => broadcasterId === "7" && type === TYPES[0]);
    fixture.chat(0, kept, "other-room");
    await fixture.until(
      () => notifications().some(({ broadcasterId }) => broadcasterId === "7"),
      "other room still receiving",
    );
    expect(
      notifications()
        .filter(({ broadcasterId }) => broadcasterId === "42")
        .map(({ type }) => type),
    ).toEqual(TYPES);
  });

  it("re-announces each retained room's current state when the room list is sent again", async () => {
    fixture = await startFixture((subscription) => subscription.id);
    await welcomeFirst(["42"]);
    await fixture.connected("42");
    const before = fixture.events.length;
    // A restarted renderer store resends the same rooms and must learn they are already connected.
    fixture.service.setRooms(["42"]);
    expect(fixture.events.slice(before)).toEqual([{ kind: "state", broadcasterId: "42", state: "connected" }]);
    expect(gaps()).toEqual([]);
  });

  it("hands off the same subscriptions, forwards the old socket until welcome, and deduplicates replay", async () => {
    const pending = Promise.withResolvers();
    fixture = await startFixture((sub) =>
      sub.broadcasterId === "7" && sub.type === TYPES[0] ? pending.promise : sub.id,
    );
    await welcomeFirst(["42", "7"]);
    await fixture.connected("42");
    const sub = fixture.subscriptions.find(({ broadcasterId, type }) => broadcasterId === "42" && type === TYPES[0]);
    fixture.chat(0, sub, "before-handoff");
    await fixture.until(() => notifications().length === 1, "initial chat");

    const url = `${ENDPOINT}?reconnect_token=synthetic`;
    fixture.reconnect(0, url);
    await fixture.until(() => fixture.sockets.length === 2, "handoff socket");
    fixture.chat(0, sub, "during-handoff");
    await fixture.until(() => notifications().length === 2, "chat on the retiring socket before welcome");
    const oldClosed = once(fixture.sockets[0], "close");
    fixture.welcome(1, "migrated-session");
    await fixture.connected("42", 2);
    await oldClosed;
    const initialRequest = fixture.subscriptions.find(({ broadcasterId }) => broadcasterId === "7");
    const earlyRead = once(fixture.clients[1], "message");
    fixture.chat(1, initialRequest, "early", { broadcaster_user_id: "7", marker: "early" });
    await earlyRead;
    expect(notifications().some(({ broadcasterId }) => broadcasterId === "7")).toBe(false);
    pending.resolve(initialRequest.id);
    await fixture.connected("7");

    fixture.chat(1, sub, "during-handoff", { broadcaster_user_id: "42", marker: "duplicate" });
    fixture.chat(1, sub, "after-handoff", { broadcaster_user_id: "42", marker: "new" });
    await fixture.until(() => notifications().some(({ event }) => event.marker === "new"), "chat on migrated socket");
    expect(notifications().map(({ event }) => event.marker)).toEqual([undefined, undefined, "early", "new"]);
    expect(fixture.urls).toEqual([ENDPOINT, url]);
    expect(
      fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "42").map(({ sessionId }) => sessionId),
    ).toEqual(TYPES.map(() => "first-session"));
    expect(
      fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "7").map(({ sessionId }) => sessionId),
    ).toEqual(["first-session", ...TYPES.slice(1).map(() => "migrated-session")]);
    expect(fixture.deleted).toEqual([]);
    expect(gaps()).toEqual([]);
  });

  it("extends the keepalive deadline, then backs off on an outage and joins a fresh session with one gap notice", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    fixture = await startFixture();
    await welcomeFirst(["42"], 2);
    await fixture.connected("42");
    await vi.advanceTimersByTimeAsync(1500);
    const received = once(fixture.clients[0], "message");
    fixture.send(0, "session_keepalive");
    await received;
    await vi.advanceTimersByTimeAsync(1999);
    expect(gaps()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(gaps()).toEqual([expect.objectContaining({ broadcasterId: "42", state: "reconnecting" })]);
    await vi.advanceTimersByTimeAsync(999);
    expect(fixture.urls).toEqual([ENDPOINT]);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.until(() => fixture.sockets.length === 2, "first reconnect");
    const lost = new Promise((resolve) => fixture.clients[1].once("close", resolve));
    fixture.sockets[1].terminate();
    await lost;
    await vi.advanceTimersByTimeAsync(1999);
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.until(() => fixture.sockets.length === 3, "second reconnect");
    fixture.welcome(2, "fresh-session");
    await fixture.connected("42", 2);
    const fresh = fixture.subscriptions.filter(({ sessionId }) => sessionId === "fresh-session");
    expect(fresh.map(({ type }) => type)).toEqual(TYPES);
    fixture.chat(2, fixture.subscriptions[0], "stale-old-session");
    fixture.chat(2, fresh[0], "fresh", { broadcaster_user_id: "42", marker: "fresh" });
    await fixture.until(() => notifications().some(({ event }) => event.marker === "fresh"), "fresh session chat");
    expect(notifications().map(({ event }) => event.marker)).toEqual(["fresh"]);
    expect(gaps()).toHaveLength(1);

    fixture.service.close();
    fixture.service.setRooms(["7"]);
    fixture.service.retry("42");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT, ENDPOINT]);
  });

  it("abandons a failed handoff and ignores late subscriptions and retries after shutdown", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers();
    fixture = await startFixture((sub) => (sub.broadcasterId === "7" ? pending.promise : sub.id));
    await welcomeFirst(["42", "7"]);
    await fixture.connected("42");
    fixture.reconnect(0, `${ENDPOINT}?reconnect_token=synthetic`);
    await fixture.until(() => fixture.sockets.length === 2, "handoff socket");
    fixture.sockets[1].terminate();
    await fixture.until(() => gaps().length === 1, "handoff failure gap");
    expect(gaps()[0].broadcasterId).toBe("42");

    fixture.service.close();
    const eventCount = fixture.events.length;
    pending.resolve(fixture.subscriptions.find(({ broadcasterId }) => broadcasterId === "7").id);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fixture.urls).toEqual([ENDPOINT, `${ENDPOINT}?reconnect_token=synthetic`]);
    expect(fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "7").map(({ type }) => type)).toEqual([
      TYPES[0],
    ]);
    expect(fixture.deleted).toEqual([]);
    expect(fixture.events).toHaveLength(eventCount);
  });

  it.each([
    "ws://eventsub.wss.twitch.tv/ws",
    "wss://eventsub.wss.twitch.tv.attacker.invalid/ws",
    "wss://eventsub.wss.twitch.tv@attacker.invalid/ws",
    "wss://user:pass@eventsub.wss.twitch.tv/ws",
    "wss://eventsub.wss.twitch.tv:8443/ws",
    "wss://eventsub.wss.twitch.tv/elsewhere",
    `${ENDPOINT}#fragment`,
    "/ws?reconnect_token=synthetic",
  ])("does not follow unsafe reconnect URL %s", async (url) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    fixture = await startFixture();
    await welcomeFirst(["42"]);
    await fixture.connected("42");
    fixture.reconnect(0, url);
    await fixture.until(() => gaps().length === 1, "recovery notice");
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.until(() => fixture.sockets.length === 2, "recovery to the default endpoint");
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);
  });

  it("stops a revoked room without affecting its neighbor and replaces its subscriptions only on retry", async () => {
    fixture = await startFixture();
    await welcomeFirst(["42", "7"]);
    await Promise.all([fixture.connected("42"), fixture.connected("7")]);
    const old = fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "42");
    const sibling = fixture.subscriptions.find(({ broadcasterId, type }) => broadcasterId === "7" && type === TYPES[0]);
    fixture.chat(0, old[2], "revocation", null, "revocation");
    await fixture.until(
      () => fixture.deleted.length === TYPES.length - 1,
      "other subscriptions retired after revocation",
    );
    expect(fixture.events).toContainEqual({
      kind: "state",
      broadcasterId: "42",
      state: "failed",
      reason: "subscription-revoked",
    });
    expect(fixture.deleted).toEqual(old.filter((_, index) => index !== 2).map(({ id }) => id));
    fixture.chat(0, old[0], "revoked-room");
    fixture.chat(0, sibling, "healthy-room");
    await fixture.until(
      () => notifications().some(({ broadcasterId }) => broadcasterId === "7"),
      "chat on healthy room",
    );
    expect(notifications().map(({ broadcasterId }) => broadcasterId)).toEqual(["7"]);
    expect(fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "42")).toEqual(old);

    fixture.service.retry("42");
    await fixture.connected("42", 2);
    const replacement = fixture.subscriptions.filter(({ broadcasterId }) => broadcasterId === "42").slice(old.length);
    expect(replacement.map(({ type }) => type)).toEqual(TYPES);
    fixture.chat(0, replacement[0], "rejoined");
    await fixture.until(
      () => notifications().some(({ broadcasterId }) => broadcasterId === "42"),
      "chat after explicit retry",
    );
    expect(fixture.urls).toEqual([ENDPOINT]);
  });

  it("paces joins across shards, fits 60 rooms on two sockets, and admits the 61st only when a room leaves", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    fixture = await startFixture();
    const ids = roomIds(61);
    await welcomeFirst(ids, 600);
    await fixture.connected("20");
    expect(
      fixture.subscriptions.filter(({ type }) => type === TYPES[0]).map(({ broadcasterId }) => broadcasterId),
    ).toEqual(ids.slice(0, 20));
    await vi.advanceTimersByTimeAsync(9999);
    expect(roomSubscriptions("21")).toEqual([]);
    expect(fixture.urls).toEqual([ENDPOINT]);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.until(() => fixture.sockets.length === 2, "second shard");
    fixture.welcome(1, "second-session", 600);
    await fixture.connected("40");
    expect(roomSubscriptions("41")).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.connected("60");
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);
    for (const [index, id] of ids.slice(0, 60).entries()) {
      expect(subscriptionTypes(id)).toEqual(TYPES);
      expect(new Set(roomSubscriptions(id).map(({ sessionId }) => sessionId))).toEqual(
        new Set([index < 37 ? "first-session" : "second-session"]),
      );
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.events).toContainEqual({
      kind: "state",
      broadcasterId: "61",
      state: "failed",
      reason: "room-limit",
    });
    expect(roomSubscriptions("61")).toEqual([]);
    fixture.service.setRooms(ids.slice(1));
    await fixture.connected("61");
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);
  });

  it("keeps a full shard online during another shard's handoff and subsequent outage", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers();
    fixture = await startFixture((sub) =>
      sub.broadcasterId === "38" && sub.type === TYPES[0] && sub.sessionId === "second-session"
        ? pending.promise
        : sub.id,
    );
    await welcomeFirst(roomIds(37), 600);
    await fixture.connected("20");
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.connected("37");
    expect(fixture.urls).toEqual([ENDPOINT]);

    fixture.service.setRooms(roomIds(38));
    await fixture.until(() => fixture.sockets.length === 2, "second shard for the 38th room");
    fixture.welcome(1, "second-session", 600);
    await fixture.until(() => roomSubscriptions("38").length === 1, "pending join on second shard");
    const a = roomSubscriptions("1")[0];
    const url = `${ENDPOINT}?reconnect_token=second-shard`;
    const before = fixture.events.length;
    fixture.reconnect(1, url);
    await fixture.until(() => fixture.sockets.length === 3, "handoff socket for the second shard");
    const oldClosed = once(fixture.sockets[1], "close");
    fixture.welcome(2, "migrated-session", 600);
    await oldClosed;
    pending.reject(Object.assign(new Error("Session migrated"), { status: 404 }));
    await fixture.connected("38");
    const [old, ...migrated] = roomSubscriptions("38");
    expect(old.sessionId).toBe("second-session");
    expect(migrated.map(({ type }) => type)).toEqual(TYPES);
    expect(migrated.every(({ sessionId }) => sessionId === "migrated-session")).toBe(true);
    expect(fixture.deleted).toEqual([]);
    expect(gaps()).toEqual([]);

    fixture.chat(2, migrated[0], "from-b");
    await fixture.until(() => notifications().length === 1, "chat from migrated shard");
    fixture.chat(0, a, "from-b");
    fixture.chat(0, a, "from-a");
    await fixture.until(() => notifications().length === 2, "chat from unaffected shard");
    expect(notifications().map(({ broadcasterId }) => broadcasterId)).toEqual(["38", "1"]);

    fixture.sockets[2].terminate();
    await fixture.until(() => gaps().length === 1, "gap from the lost shard");
    expect(gaps()).toEqual([
      { kind: "state", broadcasterId: "38", state: "reconnecting", reason: "connection-lost", gap: true },
    ]);
    fixture.chat(0, a, "a-during-loss");
    await fixture.until(() => notifications().length === 3, "chat during second shard outage");
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.until(() => fixture.sockets.length === 4, "replacement for the lost shard");
    fixture.welcome(3, "fresh-session", 600);
    await fixture.connected("38", 2);
    expect(
      fixture.events.slice(before).filter(({ kind, broadcasterId }) => kind === "state" && broadcasterId !== "38"),
    ).toEqual([]);
    expect(subscriptionTypes("1")).toEqual(TYPES);
    expect(
      fixture.subscriptions.filter(({ sessionId }) => sessionId === "fresh-session").map(({ broadcasterId }) => broadcasterId),
    ).toEqual(TYPES.map(() => "38"));
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT, url, ENDPOINT]);
  });

  it("accounts for elevated subscriptions when sharding and joins beyond four concurrent rooms", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const blocked = new Map(["23", "24", "25", "26"].map((id) => [id, Promise.withResolvers()]));
    fixture = await startFixture((sub) =>
      sub.type === TYPES[0] ? blocked.get(sub.broadcasterId)?.promise ?? sub.id : sub.id,
    );
    const ids = roomIds(60);
    fixture.service.setAccess({ accountId: "1", elevated: true, moderated: ids.slice(1) });
    await welcomeFirst(ids, 600);
    await fixture.connected("20");
    expect(fixture.urls).toEqual([ENDPOINT]);
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.until(() => fixture.sockets.length === 2, "second shard after reserving rooms through 25");
    fixture.welcome(1, "second-session", 600);
    await fixture.until(
      () => roomSubscriptions("26").length === 1 && roomSubscriptions("27").length >= 1,
      "chat joins for rooms beyond the first four pending joins",
    );
    expect(roomSubscriptions("27")[0].type).toBe(TYPES[0]);

    blocked.get("23").resolve(roomSubscriptions("23")[0].id);
    await fixture.connected("27");
    for (const id of ["24", "25", "26"]) blocked.get(id).resolve(roomSubscriptions(id)[0].id);
    await fixture.connected("40");
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.until(() => fixture.sockets.length === 3, "third shard for the remaining moderator rooms");
    fixture.welcome(2, "third-session", 600);
    await fixture.connected("60");
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT, ENDPOINT]);
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "first-session")).toHaveLength(294);
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "second-session")).toHaveLength(297);
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "third-session")).toHaveLength(88);

    const url = `${ENDPOINT}?reconnect_token=at-capacity`;
    fixture.reconnect(1, url);
    await fixture.until(() => fixture.sockets.length === 4, "handoff while three shards are in use");
    const oldClosed = once(fixture.sockets[1], "close");
    fixture.welcome(3, "migrated-session", 600);
    await fixture.connected("26", 2);
    await oldClosed;
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT, ENDPOINT, url]);
    expect(subscriptionTypes("26")).toEqual([...TYPES, ...moderatorTypes]);
  });

  it("adds only authorized elevated types to existing joins and removes them without renewing viewer types", async () => {
    fixture = await startFixture();
    await welcomeFirst(["own", "mod", "viewer"]);
    await Promise.all(["own", "mod", "viewer"].map((id) => fixture.connected(id)));
    const viewerSubscriptions = fixture.subscriptions.slice();
    fixture.service.setAccess({ accountId: "own", elevated: true, moderated: new Set(["mod"]) });
    await fixture.until(
      () => roomSubscriptions("own").length === 30 && roomSubscriptions("mod").length === 11,
      "broadcaster and moderator subscriptions",
    );
    expect(subscriptionTypes("own")).toEqual([...TYPES, ...broadcasterTypes, ...moderatorTypes]);
    expect(subscriptionTypes("mod")).toEqual([...TYPES, ...moderatorTypes]);
    expect(subscriptionTypes("viewer")).toEqual(TYPES);

    const moderatedClear = roomSubscriptions("mod").find(({ type }) => type === "channel.chat.clear_user_messages");
    const viewerClear = roomSubscriptions("viewer").find(({ type }) => type === "channel.chat.clear_user_messages");
    fixture.chat(0, moderatedClear, "typed");
    fixture.chat(0, viewerClear, "untyped");
    await fixture.until(() => notifications().length === 2, "clear-user-messages notifications");
    expect(notifications()[0]).toHaveProperty("typedModeration", true);
    expect(notifications()[1]).not.toHaveProperty("typedModeration");

    const elevated = fixture.subscriptions.slice(viewerSubscriptions.length);
    fixture.service.setAccess({ accountId: "own", elevated: false, moderated: [] });
    await fixture.until(() => fixture.deleted.length === elevated.length, "DELETE for every elevated subscription");
    expect(new Set(fixture.deleted)).toEqual(new Set(elevated.map(({ id }) => id)));
    fixture.chat(0, elevated[0], "removed");
    fixture.chat(0, moderatedClear, "no-longer-typed");
    await fixture.until(() => notifications().length >= 3, "viewer notification after disabling");
    expect(notifications()).toHaveLength(3);
    expect(notifications()[2]).not.toHaveProperty("typedModeration");
    expect(fixture.subscriptions).toEqual([...viewerSubscriptions, ...elevated]);
    expect(fixture.urls).toEqual([ENDPOINT]);
  });

  it("keeps a room connected after an elevated 403 and an elevated revocation", async () => {
    fixture = await startFixture((sub) => {
      if (sub.type === "channel.shoutout.create") throw Object.assign(new Error("Forbidden"), { status: 403 });
      return sub.id;
    });
    const access = { accountId: "own", elevated: true, moderated: ["mod"] };
    fixture.service.setAccess(access);
    await welcomeFirst(["mod"]);
    await fixture.connected("mod");
    expect(subscriptionTypes("mod")).toEqual([...TYPES, ...moderatorTypes]);
    const [moderate, forbidden, remaining] = roomSubscriptions("mod").slice(TYPES.length);
    fixture.chat(0, forbidden, "failed-subscription");
    fixture.chat(0, moderate, "revocation", null, "revocation");
    fixture.chat(0, moderate, "revoked-subscription");
    fixture.chat(0, remaining, "healthy-elevated-subscription");
    await fixture.until(() => notifications().length >= 1, "notification on surviving elevated subscription");
    expect(notifications().map(({ type }) => type)).toEqual([remaining.type]);

    fixture.service.setAccess(access);
    const clear = roomSubscriptions("mod").find(({ type }) => type === "channel.chat.clear_user_messages");
    fixture.chat(0, clear, "no-longer-typed");
    await fixture.until(() => notifications().length === 2, "viewer notification after revocation");
    expect(notifications()[1]).not.toHaveProperty("typedModeration");
    expect(fixture.deleted).toEqual([]);
    expect(subscriptionTypes("mod")).toEqual([...TYPES, ...moderatorTypes]);
    expect(fixture.events.filter(({ kind }) => kind === "state").map(({ state }) => state)).toEqual([
      "connecting",
      "connected",
    ]);
  });

  it("upgrades all 60 viewer rooms after opt-in, moving only the rooms needed to fit", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pendingDelete = Promise.withResolvers();
    let blockedId;
    fixture = await startFixture(undefined, (id) => {
      if (!blockedId) {
        blockedId = id;
        return pendingDelete.promise;
      }
    });
    const ids = roomIds(60);
    await welcomeFirst(ids, 600);
    await fixture.connected("20");
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.until(() => fixture.sockets.length === 2, "second viewer shard");
    fixture.welcome(1, "second-session", 600);
    await fixture.connected("40");
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.connected("60");
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);

    const viewerSubscriptions = fixture.subscriptions.slice();
    fixture.service.setAccess({ accountId: "1", elevated: true, moderated: ids.slice(1) });
    const moved = new Set(gaps().map(({ broadcasterId }) => broadcasterId));
    // The full first shard needs to shed 126 planned slots. Its own room uses 30 and the
    // other rooms use 11 each, so no plan moving fewer than ten rooms can upgrade them all.
    expect(moved.size).toBe(10);
    expect(gaps()).toHaveLength(moved.size);
    const blockedRoom = viewerSubscriptions.find(({ id }) => id === blockedId).broadcasterId;
    expect(moved.has(blockedRoom)).toBe(true);
    await vi.advanceTimersByTimeAsync(9999);
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT]);
    for (const id of moved) expect(subscriptionTypes(id)).toEqual(TYPES);

    await vi.advanceTimersByTimeAsync(1);
    await fixture.until(() => fixture.sockets.length === 3, "third shard for relocating rooms");
    fixture.welcome(2, "third-session", 600);
    await Promise.all([...moved].filter((id) => id !== blockedRoom).map((id) => fixture.connected(id, 2)));
    expect(subscriptionTypes(blockedRoom)).toEqual(TYPES);
    pendingDelete.resolve();
    await fixture.connected(blockedRoom, 2);
    const expectedTypes = (id) => id === "1" ? [...TYPES, ...broadcasterTypes, ...moderatorTypes] : [...TYPES, ...moderatorTypes];
    await fixture.until(
      () => fixture.subscriptions.length - fixture.deleted.length === 679,
      "complete coverage across all rooms",
    );
    const deleted = new Set(fixture.deleted);
    expect(deleted).toEqual(new Set(viewerSubscriptions.filter(({ broadcasterId }) => moved.has(broadcasterId)).map(({ id }) => id)));
    const active = fixture.subscriptions.filter(({ id }) => !deleted.has(id));
    for (const id of ids) {
      const room = active.filter(({ broadcasterId }) => broadcasterId === id);
      expect(room.map(({ type }) => type)).toEqual(expectedTypes(id));
      expect(new Set(room.map(({ sessionId }) => sessionId)).size).toBe(1);
    }
    for (const session of ["first-session", "second-session", "third-session"]) {
      expect(active.filter(({ sessionId }) => sessionId === session).length).toBeLessThanOrEqual(300);
    }
    expect(fixture.urls).toEqual([ENDPOINT, ENDPOINT, ENDPOINT]);
  });

  it("drops buffered events and deletes a late subscription if access is withdrawn mid-request", async () => {
    const pending = Promise.withResolvers();
    fixture = await startFixture((sub) => sub.type === "channel.moderate" ? pending.promise : sub.id);
    await welcomeFirst(["mod"]);
    await fixture.connected("mod");
    fixture.service.setAccess({ accountId: "own", elevated: true, moderated: ["mod"] });
    const moderate = roomSubscriptions("mod").find(({ type }) => type === "channel.moderate");
    expect(moderate).toBeDefined();
    const received = once(fixture.clients[0], "message");
    fixture.chat(0, moderate, "buffered");
    await received;

    fixture.service.setAccess({ accountId: "own", elevated: true, moderated: [] });
    pending.resolve(moderate.id);
    await fixture.until(() => fixture.deleted.includes(moderate.id), "DELETE for late elevated result");
    fixture.chat(0, moderate, "removed");
    fixture.chat(0, roomSubscriptions("mod")[0], "viewer");
    await fixture.until(() => notifications().some(({ type }) => type === TYPES[0]), "viewer notification");
    expect(notifications().map(({ type }) => type)).toEqual([TYPES[0]]);
    expect(subscriptionTypes("mod")).toEqual([...TYPES, ...moderatorTypes]);
  });

  it("aborts pending subscription POSTs on socket loss and joins the replacement session before the old timeout", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const aborted = [];
    fixture = await startFixture((sub) => {
      if (sub.sessionId !== "first-session") return sub.id;
      return new Promise((_resolve, reject) => {
        sub.signal.addEventListener(
          "abort",
          () => {
            aborted.push(sub);
            reject(Object.assign(new Error("aborted"), { code: "aborted", status: 0 }));
          },
          { once: true },
        );
      });
    });
    await welcomeFirst(["1", "2", "3", "4"], 600);
    await fixture.until(() => fixture.subscriptions.length === 4, "four pending old POSTs");
    expect(fixture.subscriptions.every((sub) => sub.signal && !sub.signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(5.9);
    fixture.sockets[0].terminate();
    await fixture.until(() => aborted.length === 4, "old POSTs aborted");
    expect(fixture.subscriptions.slice(0, 4).every((sub) => sub.signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(fixture.urls).toEqual([ENDPOINT]);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.until(() => fixture.sockets.length === 2, "replacement socket on the retry delay");
    fixture.welcome(1, "fresh-session", 600);
    await Promise.all(["1", "2", "3", "4"].map((id) => fixture.connected(id)));
    const fresh = fixture.subscriptions.filter(({ sessionId }) => sessionId === "fresh-session");
    expect(fresh).toHaveLength(4 * TYPES.length);
    expect(fresh.every((sub) => sub.signal && !sub.signal.aborted)).toBe(true);
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "first-session")).toHaveLength(4);
    fixture.chat(1, fixture.subscriptions[0], "old-session");
    fixture.chat(1, fresh[0], "fresh-session");
    await fixture.until(() => notifications().length === 1, "fresh session notification");
    expect(notifications()).toMatchObject([
      { broadcasterId: "1", type: TYPES[0], event: { broadcaster_user_id: "1" } },
    ]);
    expect(fixture.events.some(({ state }) => state === "failed")).toBe(false);
  });

  it("deletes a subscription that resolves after its session was dropped", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const late = Promise.withResolvers();
    fixture = await startFixture((sub) => (sub.sessionId === "first-session" ? late.promise : sub.id));
    await welcomeFirst(["7"], 600);
    await fixture.until(() => fixture.subscriptions.length === 1, "pending old subscription");
    const stale = fixture.subscriptions[0];
    await vi.advanceTimersByTimeAsync(5.9);
    fixture.sockets[0].terminate();
    await fixture.until(() => fixture.events.some(({ reason }) => reason === "connection-lost"), "reconnecting");
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.until(() => fixture.sockets.length === 2, "replacement socket");
    fixture.welcome(1, "fresh-session", 600);
    await fixture.connected("7");
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "fresh-session")).toHaveLength(TYPES.length);
    late.resolve(stale.id);
    await fixture.until(() => fixture.deleted.includes(stale.id), "DELETE for late old-session result");
    expect(fixture.deleted).toEqual([stale.id]);
    expect(fixture.subscriptions).toHaveLength(TYPES.length + 1);
    expect(fixture.events.some(({ state }) => state === "failed")).toBe(false);
    fixture.chat(1, stale, "stale-old-session");
    fixture.chat(1, fixture.subscriptions.at(-1), "fresh");
    await fixture.until(() => notifications().length === 1, "only fresh subscription delivers");
    expect(notifications()).toHaveLength(1);
  });

  it("replaces a partially joined room after a drop without duplicate deliveries or late subscriptions", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers();
    let completed = 0;
    fixture = await startFixture((sub) => {
      if (sub.type === TYPES[3] && sub.sessionId === "first-session") return pending.promise;
      if (sub.sessionId === "first-session") completed += 1;
      return sub.id;
    });
    await welcomeFirst(["7"], 600);
    await fixture.until(() => completed === 3, "three old subscriptions");
    const old = fixture.subscriptions.filter(({ sessionId }) => sessionId === "first-session");
    const late = old[3];
    await vi.advanceTimersByTimeAsync(5.9);
    fixture.sockets[0].terminate();
    await fixture.until(() => gaps().length === 1, "gap state");
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.until(() => fixture.sockets.length === 2, "replacement socket");
    fixture.welcome(1, "fresh-session", 600);
    await fixture.connected("7");
    const fresh = roomSubscriptions("7").filter(({ sessionId }) => sessionId === "fresh-session");
    expect(fresh.map(({ type }) => type)).toEqual(TYPES);
    fixture.chat(1, old[0], "stale-subscription");
    fixture.chat(1, fresh[0], "fresh-subscription");
    await fixture.until(() => notifications().length === 1, "only fresh subscription delivers");
    expect(notifications()).toMatchObject([{ broadcasterId: "7", type: TYPES[0] }]);
    pending.resolve(late.id);
    await fixture.until(() => fixture.deleted.includes(late.id), "DELETE for late mid-join subscription");
    expect(fixture.deleted).toEqual([late.id]);
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "first-session")).toHaveLength(old.length);
  });

  it("lets a live-session cancellation finish its pending POST and removes exactly that subscription", async () => {
    const pending = Promise.withResolvers();
    fixture = await startFixture((sub) => (sub.broadcasterId === "42" ? pending.promise : sub.id));
    await welcomeFirst(["42", "7"], 600);
    await fixture.connected("7");
    const old = roomSubscriptions("42")[0];
    expect(old.signal?.aborted).toBe(false);
    fixture.service.setRooms(["7"]);
    expect(old.signal?.aborted).toBe(false);
    await Promise.resolve();
    pending.resolve(old.id);
    await fixture.until(() => fixture.deleted.includes(old.id), "DELETE for accepted live-cancelled subscription");
    expect(fixture.deleted).toEqual([old.id]);
    expect(roomSubscriptions("42")).toEqual([old]);
    expect(notifications()).toEqual([]);
  });

  it("aborts pending subscriptions on stop and never removes a late result", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers();
    fixture = await startFixture(() => pending.promise);
    await welcomeFirst(["7"], 600);
    await fixture.until(() => fixture.subscriptions.length === 1, "pending subscription");
    const old = fixture.subscriptions[0];
    fixture.service.close();
    expect(old.signal.aborted).toBe(true);
    const eventCount = fixture.events.length;
    pending.resolve(old.id);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fixture.deleted).toEqual([]);
    expect(fixture.events).toHaveLength(eventCount);
  });

  it("keeps the join window after a dropped session", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    fixture = await startFixture();
    await welcomeFirst(roomIds(21), 600);
    await fixture.connected("20");
    expect(fixture.subscriptions).toHaveLength(20 * TYPES.length);
    fixture.sockets[0].terminate();
    await fixture.until(() => gaps().length === 20, "gap states");
    await vi.advanceTimersByTimeAsync(1000);
    expect(fixture.urls).toEqual([ENDPOINT]);
    expect(fixture.subscriptions).toHaveLength(20 * TYPES.length);
    await vi.advanceTimersByTimeAsync(8999);
    expect(fixture.urls).toEqual([ENDPOINT]);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.until(() => fixture.sockets.length === 2, "replacement after the join window");
    fixture.welcome(1, "fresh-session", 600);
    await fixture.connected("20", 2);
    expect(fixture.subscriptions.filter(({ sessionId }) => sessionId === "fresh-session")).toHaveLength(20 * TYPES.length);
    expect(roomSubscriptions("21")).toEqual([]);
  });

  it("keeps an in-flight subscription active across handoff and retries its 404 on the migrated session", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers();
    fixture = await startFixture((sub) =>
      sub.broadcasterId === "7" && sub.type === TYPES[0] && sub.sessionId === "first-session" ? pending.promise : sub.id,
    );
    await welcomeFirst(["7"], 600);
    await fixture.until(() => fixture.subscriptions.length === 1, "pending subscription on old session");
    const initial = fixture.subscriptions[0];
    const url = `${ENDPOINT}?reconnect_token=synthetic`;
    fixture.reconnect(0, url);
    await fixture.until(() => fixture.sockets.length === 2, "handoff socket");
    expect(initial.signal.aborted).toBe(false);
    const oldClosed = once(fixture.sockets[0], "close");
    fixture.welcome(1, "migrated-session", 600);
    await oldClosed;
    expect(initial.signal.aborted).toBe(false);
    pending.reject(Object.assign(new Error("Session migrated"), { status: 404 }));
    await fixture.connected("7");
    const migrated = roomSubscriptions("7").filter(({ sessionId }) => sessionId === "migrated-session");
    expect(migrated.map(({ type }) => type)).toEqual(TYPES);
    expect(migrated.every(({ signal }) => signal && !signal.aborted)).toBe(true);
    expect(initial.signal.aborted).toBe(false);
    expect(fixture.deleted).toEqual([]);
  });

  describe("diagnostics", () => {
    it("reports why each socket was lost, with a growing attempt count and no transport detail", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      fixture = await startFixture();
      fixture.service.setRooms(["42"]);
      await fixture.until(() => fixture.sockets.length === 1, "first socket");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fixture.diagnostics).toEqual([
        { shards: 1, rooms: 1, reason: "welcome_timeout", shardRooms: 1, attempt: 1 },
      ]);

      await vi.advanceTimersByTimeAsync(1000);
      await fixture.until(() => fixture.sockets.length === 2, "second socket");
      fixture.welcome(1, "second-session", 2);
      await fixture.connected("42");
      await vi.advanceTimersByTimeAsync(2000);
      expect(fixture.diagnostics.at(-1)).toMatchObject({ reason: "keepalive_timeout", attempt: 2 });

      await vi.advanceTimersByTimeAsync(2000);
      await fixture.until(() => fixture.sockets.length === 3, "third socket");
      fixture.welcome(2, "third-session", 600);
      await fixture.connected("42", 2);
      fixture.sockets[2].terminate();
      await fixture.until(() => fixture.diagnostics.length === 3, "closed socket diagnostic");
      expect(fixture.diagnostics.at(-1)).toMatchObject({ reason: "socket_closed", attempt: 3 });
      expect(JSON.stringify(fixture.diagnostics)).not.toMatch(/ws:|wss:|127\.0\.0\.1|first-session|second-session/);
    });

    it("resets the attempt count after a session that stayed up", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      fixture = await startFixture();
      await welcomeFirst(["42"], 600);
      await fixture.connected("42");
      await vi.advanceTimersByTimeAsync(31_000);
      fixture.sockets[0].terminate();
      await fixture.until(() => fixture.diagnostics.length === 1, "closed socket diagnostic");
      expect(fixture.diagnostics[0]).toMatchObject({ reason: "socket_closed", attempt: 1 });
    });

    it("reports an off-origin reconnect URL without exporting the URL", async () => {
      fixture = await startFixture();
      await welcomeFirst(["42"]);
      await fixture.connected("42");
      fixture.reconnect(0, "wss://attacker.example/ws?token=secret-token");
      await fixture.until(() => fixture.diagnostics.length === 1, "bad reconnect diagnostic");
      expect(fixture.diagnostics[0]).toMatchObject({ reason: "bad_reconnect_url", shardRooms: 1, attempt: 1 });
      expect(JSON.stringify(fixture.diagnostics)).not.toMatch(/attacker|secret-token/);
    });

    it("reports a WebSocket constructor failure and a socket error by code only", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const diagnostics = [];
      const make = (WebSocketImpl) =>
        createEventSub({
          WebSocketImpl,
          emit() {},
          diagnose: (event) => diagnostics.push(event),
          helix: { subscribe: async () => "id", unsubscribe: async () => {} },
        });
      const failing = make(
        class {
          constructor(url) {
            throw new Error(`cannot open ${url} token=secret-token`);
          }
        },
      );
      failing.setRooms(["42"]);
      failing.close();
      expect(diagnostics).toEqual([{ shards: 1, rooms: 1, reason: "ws_construct_failed", shardRooms: 1, attempt: 1 }]);

      diagnostics.length = 0;
      const sockets = [];
      const erroring = make(
        class extends EventEmitter {
          constructor() {
            super();
            sockets.push(this);
          }
          close() {}
          terminate() {}
        },
      );
      erroring.setRooms(["42"]);
      sockets[0].emit("error", new Error("connect ECONNREFUSED 203.0.113.9:443 secret-token"));
      erroring.close();
      expect(diagnostics).toEqual([{ shards: 1, rooms: 1, reason: "socket_error", shardRooms: 1, attempt: 1 }]);
    });

    it("reports a failed subscription with its HTTP status, a rate limit, a revocation and the room limit", async () => {
      fixture = await startFixture((sub) => {
        if (sub.broadcasterId === "1") throw Object.assign(new Error("Too Many Requests body-secret"), { status: 429 });
        if (sub.broadcasterId === "2") throw Object.assign(new Error("Bad gateway body-secret"), { status: 503 });
        return sub.id;
      });
      await welcomeFirst(["1", "2", "3"]);
      await fixture.connected("3");
      await fixture.until(
        () => ["1", "2"].every((id) => fixture.events.some((event) => event.broadcasterId === id && event.state === "failed")),
        "failed rooms",
      );
      expect(fixture.diagnostics).toContainEqual(
        expect.objectContaining({ reason: "subscription_limit", broadcasterId: "1", status: 429 }),
      );
      expect(fixture.diagnostics).toContainEqual(
        expect.objectContaining({ reason: "subscription_failed", broadcasterId: "2", status: 503 }),
      );

      const healthy = roomSubscriptions("3");
      fixture.chat(0, healthy[2], "revocation", null, "revocation");
      await fixture.until(() => fixture.diagnostics.some(({ reason }) => reason === "subscription_revoked"), "revocation diagnostic");
      expect(fixture.diagnostics).toContainEqual(expect.objectContaining({ reason: "subscription_revoked", broadcasterId: "3" }));

      fixture.service.setRooms(roomIds(61));
      expect(fixture.diagnostics).toContainEqual(expect.objectContaining({ reason: "room_limit", broadcasterId: "61" }));
      expect(JSON.stringify(fixture.diagnostics)).not.toMatch(/body-secret|Too Many|Bad gateway/);
    });

    it("keeps the transport running when the diagnostic callback throws", () => {
      const spy = vi.fn(() => {
        throw new Error("diagnostics down");
      });
      const sockets = [];
      const service = createEventSub({
        WebSocketImpl: class extends EventEmitter {
          constructor() {
            super();
            sockets.push(this);
          }
          close() {}
          terminate() {}
        },
        emit() {},
        diagnose: spy,
        helix: { subscribe: async () => "id", unsubscribe: async () => {} },
      });
      service.setRooms(["42"]);
      expect(() => sockets[0].emit("close")).not.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      service.close();
    });
  });
});
