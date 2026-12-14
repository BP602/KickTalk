import { EventEmitter, once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createEventSub } from "../src/main/services/twitch/eventSub.js";

const ENDPOINT = "wss://eventsub.wss.twitch.tv/ws";
const TYPES = [
  "channel.chat.message",
  "channel.chat.message_delete",
  "channel.chat.clear_user_messages",
  "channel.chat.clear",
  "channel.chat.notification",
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

  it("paces chat joins and admits a room over capacity when a slot is freed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    fixture = await startFixture();
    const ids = Array.from({ length: 61 }, (_, index) => String(index + 1));
    await welcomeFirst(ids, 600);
    await fixture.connected("20");
    expect(
      fixture.subscriptions.filter(({ type }) => type === TYPES[0]).map(({ broadcasterId }) => broadcasterId),
    ).toEqual(ids.slice(0, 20));
    await vi.advanceTimersByTimeAsync(9999);
    expect(fixture.subscriptions.some(({ broadcasterId }) => broadcasterId === "21")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.connected("40");
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.connected("60");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.events).toContainEqual({
      kind: "state",
      broadcasterId: "61",
      state: "failed",
      reason: "room-limit",
    });
    expect(fixture.subscriptions.some(({ broadcasterId }) => broadcasterId === "61")).toBe(false);
    fixture.service.setRooms(ids.slice(1));
    await fixture.connected("61");
    expect(fixture.urls).toEqual([ENDPOINT]);
  });
});
