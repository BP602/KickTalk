import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createEventSub } from "../src/main/services/twitch/eventSub.js";
import { createHelix } from "../src/main/services/twitch/helix.js";
import { VIEWER_TYPES } from "../src/main/services/twitch/subscriptionTypes.js";

const ENDPOINT = "wss://eventsub.wss.twitch.tv/ws";
const TYPES = VIEWER_TYPES.map(({ type }) => type);
const CHAT = "channel.chat.message";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let fixture;

afterEach(async () => {
  try {
    await fixture?.stop();
  } finally {
    fixture = undefined;
  }
});

// Real createHelix over loopback HTTP and a real EventSub WebSocket client over loopback ws. No Twitch host is
// contacted: the WebSocket constructor maps the public endpoint to 127.0.0.1.
async function startRealFixture({ onPost, latency = 0, refreshFails = false } = {}) {
  const requests = [];
  const subscriptions = [];
  const deleted = [];
  const aborted = [];
  const events = [];
  const diagnostics = [];
  const stats = { active: 0, peak: 0, nextId: 0 };
  const auth = {
    status: () => ({ account: { id: "1", login: "viewer" } }),
    credentials: async () => ({ clientId: "synthetic-client", accessToken: "synthetic-token", userId: "1" }),
    refresh: async () => {
      if (refreshFails) throw new Error("synthetic refresh failure");
    },
  };
  const server = createServer(async (req, res) => {
    const t0 = Date.now();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const entry = { t0, t1: null, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) };
    let body;
    if (bodyText) {
      try {
        body = JSON.parse(bodyText);
        entry.body = body;
        entry.type = body.type;
        entry.broadcasterId = body.condition?.broadcaster_user_id;
        entry.sessionId = body.transport?.session_id;
      } catch {
        // A non-JSON body is answered as a bad request below.
      }
    }
    requests.push(entry);
    stats.active += 1;
    stats.peak = Math.max(stats.peak, stats.active);
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      stats.active -= 1;
    };
    const send = (status, payload, headers = {}) => {
      entry.t1 = Date.now();
      if (res.destroyed || res.writableEnded) {
        settle();
        return;
      }
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(payload === undefined ? undefined : JSON.stringify(payload));
      settle();
    };
    res.once("close", () => {
      if (!res.writableEnded) {
        entry.aborted = true;
        aborted.push(entry);
      }
      settle();
    });
    const later = (fn) => {
      if (latency > 0) setTimeout(fn, latency);
      else fn();
    };
    const accept = () => {
      const id = `sub-${++stats.nextId}`;
      const subscription = {
        id,
        type: body.type,
        broadcasterId: entry.broadcasterId,
        sessionId: entry.sessionId,
        condition: body.condition,
        transport: body.transport,
      };
      subscriptions.push(subscription);
      entry.id = id;
      send(202, {
        data: [
          {
            id,
            status: "enabled",
            type: body.type,
            version: "1",
            condition: body.condition,
            transport: { method: "websocket", session_id: body.transport.session_id },
          },
        ],
      });
      return id;
    };
    const reject = (status, headers) => send(status, { error: "synthetic" }, headers);
    try {
      if (url.pathname !== "/helix/eventsub/subscriptions") {
        send(404, { error: "not found" });
        return;
      }
      if (req.method === "DELETE") {
        const id = url.searchParams.get("id");
        deleted.push(id);
        later(() => send(204));
        return;
      }
      if (req.method !== "POST" || !body) {
        send(400, { error: "invalid" });
        return;
      }
      if (onPost) {
        const held = onPost({
          body,
          entry,
          accept: () => later(accept),
          reject: (status, headers) => later(() => reject(status, headers)),
          rawAccept: accept,
          rawReject: reject,
        });
        if (held === true) return;
      }
      later(accept);
    } catch {
      send(500, { error: "synthetic" });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const wsPort = wss.address().port;
  const sockets = [];
  wss.on("connection", (socket) => {
    sockets.push(socket);
    const id = `session-${sockets.length}`;
    setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            metadata: { message_type: "session_welcome" },
            payload: { session: { id, keepalive_timeout_seconds: 30 } },
          }),
        );
      }
    }, 0);
  });
  class LoopbackWebSocket extends WebSocket {
    constructor(url, options) {
      if (url !== ENDPOINT && !url.startsWith(`${ENDPOINT}?`)) throw new Error("Rejected nonfixture URL");
      super(`ws://127.0.0.1:${wsPort}/ws`, options);
    }
  }
  const helix = createHelix({
    auth,
    baseUrl: `http://127.0.0.1:${server.address().port}/helix`,
    timeoutMs: 2000,
  });
  const service = createEventSub({
    helix,
    WebSocketImpl: LoopbackWebSocket,
    emit: (event) => events.push(event),
    diagnose: (event) => diagnostics.push(event),
  });
  const until = async (predicate, description, timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
      await sleep(2);
    }
  };
  const posts = () => requests.filter(({ method }) => method === "POST");
  const subscriptionsFor = (id) => subscriptions.filter(({ broadcasterId }) => broadcasterId === id);
  const connected = (id, count = 1, timeout) =>
    until(
      () => events.filter((e) => e.kind === "state" && e.broadcasterId === id && e.state === "connected").length >= count,
      `room ${id} connected (${count})`,
      timeout,
    );
  const stop = async () => {
    service.close();
    for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await new Promise((resolve) => wss.close(resolve));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { service, helix, server, wss, sockets, requests, subscriptions, deleted, aborted, events, diagnostics, stats, posts, subscriptionsFor, connected, until, stop };
}

describe("Twitch EventSub with the real Helix client", () => {
  it("fails the room when one of its eight subscriptions fails and removes the other seven", async () => {
    fixture = await startRealFixture({
      onPost: ({ body, reject }) => {
        if (body.type === "channel.chat.notification") {
          reject(503);
          return true;
        }
        return false;
      },
    });
    fixture.service.setRooms(["7"]);
    await fixture.until(
      () => fixture.events.some((e) => e.kind === "state" && e.broadcasterId === "7" && e.state === "failed"),
      "failed room",
    );
    await fixture.until(() => fixture.deleted.length === 7, "DELETEs for the seven accepted subscriptions");
    expect(fixture.events.filter((e) => e.kind === "state").map(({ state, reason }) => ({ state, reason }))).toEqual([
      { state: "connecting", reason: undefined },
      { state: "failed", reason: "subscription-failed" },
    ]);
    expect(fixture.posts()).toHaveLength(8);
    expect(fixture.subscriptions).toHaveLength(7);
    expect(new Set(fixture.deleted)).toEqual(new Set(fixture.subscriptions.map(({ id }) => id)));
    expect(fixture.deleted).toHaveLength(7);
    expect(fixture.diagnostics).toContainEqual(
      expect.objectContaining({ reason: "subscription_failed", broadcasterId: "7", status: 503 }),
    );
  });

  it("stops the room on 429 with Retry-After and cleans up accepted subscriptions", async () => {
    fixture = await startRealFixture({
      onPost: ({ body, reject }) => {
        if (body.type === "channel.chat.clear") {
          reject(429, { "Retry-After": "3" });
          return true;
        }
        return false;
      },
    });
    fixture.service.setRooms(["7"]);
    await fixture.until(
      () => fixture.events.some((e) => e.kind === "state" && e.broadcasterId === "7" && e.state === "failed"),
      "rate-limited room",
    );
    await fixture.until(() => fixture.deleted.length === 7, "DELETE cleanup after 429");
    const failed = fixture.events.find((e) => e.kind === "state" && e.state === "failed");
    expect(failed).toMatchObject({ broadcasterId: "7", state: "failed", reason: "subscription-limit" });
    expect(fixture.diagnostics).toContainEqual(
      expect.objectContaining({ reason: "subscription_limit", broadcasterId: "7", status: 429 }),
    );
    expect(fixture.events.some((e) => e.kind === "state" && e.state === "connected")).toBe(false);
    expect(fixture.posts()).toHaveLength(8);
    expect(fixture.subscriptions).toHaveLength(7);
    expect(new Set(fixture.deleted)).toEqual(new Set(fixture.subscriptions.map(({ id }) => id)));
  });

  it("stops rooms on an auth failure without sending their remaining subscriptions", async () => {
    fixture = await startRealFixture({
      refreshFails: true,
      onPost: ({ reject }) => {
        reject(401);
        return true;
      },
    });
    fixture.service.setRooms(["7", "8"]);
    await fixture.until(
      () =>
        ["7", "8"].every((id) => fixture.events.some((e) => e.broadcasterId === id && e.state === "failed")),
      "both rooms failed",
    );
    await sleep(50);
    expect(fixture.posts()).toHaveLength(2);
    expect(fixture.posts().every(({ type }) => type === CHAT)).toBe(true);
    expect(fixture.deleted).toEqual([]);
    expect(fixture.subscriptions).toEqual([]);
    expect(fixture.events.some((e) => e.kind === "state" && e.state === "connected")).toBe(false);
    expect(fixture.diagnostics.filter(({ reason }) => reason === "subscription_failed")).toHaveLength(2);
    expect(
      fixture.events.filter((e) => e.kind === "state" && e.state === "failed").map(({ reason }) => reason),
    ).toEqual(["subscription-failed", "subscription-failed"]);
  });

  it("retires a late subscription when a room is removed and re-added mid-join", async () => {
    const held = [];
    fixture = await startRealFixture({
      onPost: ({ body, accept }) => {
        if (body.type === CHAT && body.condition?.broadcaster_user_id === "7" && held.length === 0) {
          held.push(() => accept());
          return true;
        }
        return false;
      },
    });
    fixture.service.setRooms(["7"]);
    await fixture.until(() => held.length === 1, "held chat POST");
    fixture.service.setRooms([]);
    await fixture.until(
      () => fixture.events.some((e) => e.broadcasterId === "7" && e.state === "disconnected"),
      "room disconnected",
    );
    fixture.service.setRooms(["7"]);
    await sleep(30);
    expect(fixture.posts()).toHaveLength(1);
    held[0]();
    await fixture.until(() => fixture.deleted.length === 1, "late subscription deleted");
    await fixture.connected("7");
    const firstPost = fixture.requests.findIndex(({ method }) => method === "POST");
    const deleteIndex = fixture.requests.findIndex(({ method }) => method === "DELETE");
    const nextPost = fixture.requests.findIndex(({ method }, index) => index > firstPost && method === "POST");
    expect(deleteIndex).toBeGreaterThan(firstPost);
    expect(nextPost).toBeGreaterThan(deleteIndex);
    const removed = new Set(fixture.deleted);
    const active = fixture.subscriptions.filter(({ broadcasterId, id }) => broadcasterId === "7" && !removed.has(id));
    expect(active[0].type).toBe(CHAT);
    expect(new Set(active.map(({ type }) => type))).toEqual(new Set(TYPES));
    expect(active).toHaveLength(TYPES.length);
    expect(fixture.subscriptionsFor("7")).toHaveLength(9);
    expect(
      fixture.events.filter((e) => e.kind === "state" && e.broadcasterId === "7" && e.state === "connected"),
    ).toHaveLength(1);
  });

  it("aborts pending POSTs on socket death mid-join and joins a fresh session", async () => {
    const held = new Map();
    fixture = await startRealFixture({
      onPost: ({ body, entry, accept }) => {
        if (entry.sessionId === "session-1" && body.type === CHAT) {
          held.set(body.condition.broadcaster_user_id, () => accept());
          return true;
        }
        return false;
      },
    });
    const ids = ["7", "8", "9", "10"];
    fixture.service.setRooms(ids);
    await fixture.until(() => held.size === 4, "four pending session-1 chats");
    for (const socket of fixture.sockets) socket.terminate();
    await fixture.until(
      () => ids.every((id) => fixture.events.some((e) => e.broadcasterId === id && e.state === "reconnecting")),
      "reconnecting rooms",
    );
    await fixture.until(() => fixture.aborted.length === 4, "aborted old-session POSTs");
    expect(fixture.events.some((e) => e.gap)).toBe(false);
    await Promise.all(ids.map((id) => fixture.connected(id)));
    expect(fixture.aborted).toHaveLength(4);
    expect(fixture.deleted).toEqual([]);
    const fresh = fixture.subscriptions.filter(({ sessionId }) => sessionId === "session-2");
    expect(fresh).toHaveLength(ids.length * TYPES.length);
    expect(fresh.every(({ broadcasterId }) => ids.includes(broadcasterId))).toBe(true);
    for (const id of ids) {
      const room = fresh.filter(({ broadcasterId }) => broadcasterId === id);
      expect(room[0].type).toBe(CHAT);
      expect(new Set(room.map(({ type }) => type))).toEqual(new Set(TYPES));
    }
    expect(fixture.diagnostics.some(({ reason }) => reason === "socket_closed")).toBe(true);
    expect(fixture.events.some((e) => e.state === "failed")).toBe(false);
  });

  it("subscribes chat for every room first and keeps at most 20 subscription POSTs in flight", async () => {
    // Hold every POST until all three chat joins are in flight, then release them together:
    // the order in which separate sockets answer is not part of the contract.
    const chatHeld = [];
    fixture = await startRealFixture({
      onPost: ({ body, entry, accept }) => {
        if (body.type === CHAT && entry.sessionId === "session-1" && chatHeld.length < 3) {
          chatHeld.push(() => accept());
          return true;
        }
        return false;
      },
    });
    const ids = ["1", "2", "3"];
    fixture.service.setRooms(ids);
    await fixture.until(() => chatHeld.length === 3, "three chat joins in flight");
    expect(fixture.stats.peak).toBe(3);
    for (const release of chatHeld) release();
    await Promise.all(ids.map((id) => fixture.connected(id)));
    expect(fixture.posts()).toHaveLength(ids.length * TYPES.length);
    expect(fixture.stats.peak).toBeLessThanOrEqual(20);
    const firstChat = fixture.posts().findIndex(({ type }) => type === CHAT);
    const lastChat = fixture.posts().findLastIndex(({ type }) => type === CHAT);
    const firstOther = fixture.posts().findIndex(({ type }) => type !== CHAT);
    expect(lastChat).toBeLessThan(firstOther);
    expect(firstChat).toBe(0);
    expect(new Set(fixture.posts().slice(0, ids.length).map(({ broadcasterId }) => broadcasterId))).toEqual(new Set(ids));
    expect(new Set(fixture.posts().slice(0, ids.length).map(({ type }) => type))).toEqual(new Set([CHAT]));
  });

  it("paces 21 rooms to 20 chat joins per 10 seconds", async () => {
    // The join window is a Date.now() gate, not a timer, so fake only the clock:
    // real timers and real I/O keep running, and room 21 is admitted once the
    // fake clock passes 10s instead of after a real 10s wait.
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      fixture = await startRealFixture();
      const ids = Array.from({ length: 21 }, (_, index) => String(index + 1));
      fixture.service.setRooms(ids);
      await fixture.until(
        () => ids.slice(0, 20).every((id) => fixture.events.some((e) => e.broadcasterId === id && e.state === "connected")),
        "first 20 rooms connected",
        3000,
      );
      expect(fixture.posts().some(({ broadcasterId }) => broadcasterId === "21")).toBe(false);
      fakeNow += 10_001;
      // Re-run setRooms so pump() re-evaluates the join window against the
      // advanced clock instead of waiting for the real 10s join timer.
      fixture.service.setRooms(ids);
      await fixture.until(
        () => fixture.events.some((e) => e.broadcasterId === "21" && e.state === "connected"),
        "room 21 connected after the join window",
        3000,
      );
      expect(fixture.subscriptions).toHaveLength(ids.length * TYPES.length);
      for (const id of ids) {
        const room = fixture.subscriptionsFor(id);
        expect(new Set(room.map(({ type }) => type))).toEqual(new Set(TYPES));
        expect(room).toHaveLength(TYPES.length);
      }
      expect(fixture.subscriptionsFor("21")[0].type).toBe(CHAT);
    } finally {
      Date.now = realNow;
    }
  });
});
