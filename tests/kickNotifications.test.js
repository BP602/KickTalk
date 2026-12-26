import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatFeed } from "../src/renderer/src/components/Chat/chatFeed";
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";

const ROOM = 42;
const ME = { id: 9, username: "fixture_viewer" };
const DEFAULT_SETTINGS = { enabled: true, sound: false, phrases: [] };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

let store;
let calls;
let updates;
let stored;
let played;
let audioInstances;
let getImpl;

const fresh = () => new Date().toISOString();
const stale = () => new Date(Date.now() - 6000).toISOString();
let nextId = 0;
const message = (content, { senderId = 100, senderUsername = "viewer", type = "message", createdAt, metadata, ...extra } = {}) => ({
  id: `m-${++nextId}`,
  chatroom_id: ROOM,
  type,
  content,
  created_at: createdAt ?? fresh(),
  sender: { id: senderId, username: senderUsername },
  metadata: metadata ?? {},
  ...extra,
});
const notify = (value, after = value) => {
  stored = after;
  for (const callback of [...updates]) callback({ notifications: value });
};
const mentionTypes = () => (store.getState().mentions[ROOM] || []).map(({ type, message: row }) => [type, row.id]);
const notifyCalls = () => calls.filter((key) => key === "notifications").length;

beforeEach(async () => {
  vi.resetModules();
  calls = [];
  updates = new Set();
  stored = { ...DEFAULT_SETTINGS };
  getImpl = null;
  nextId = 0;
  played = vi.fn(async () => {});
  audioInstances = [];
  vi.stubGlobal("Audio", class { constructor() { this.volume = 1; audioInstances.push(this); } play() { return played(); } });
  vi.stubGlobal("localStorage", {
    getItem: (key) => (key === "kickId" ? String(ME.id) : key === "kickUsername" ? ME.username : null),
    setItem: () => {},
    removeItem: () => {},
  });
  vi.stubGlobal("window", {
    location: { pathname: "/fixture.html" },
    app: {
      store: {
        get: vi.fn(async (key) => {
          calls.push(key);
          if (key !== "notifications") return {};
          if (getImpl) return getImpl();
          return { ...stored };
        }),
        onUpdate: vi.fn((callback) => {
          updates.add(callback);
          return () => updates.delete(callback);
        }),
      },
      notificationSounds: { getSoundUrl: vi.fn(async () => "sound://ping") },
      logs: { add: vi.fn() },
      replyLogs: { add: vi.fn() },
      telemetry: { recordError: vi.fn() },
    },
  });
  ({ default: store } = await import("../src/renderer/src/providers/ChatProvider.jsx"));
  store.setState({
    chatrooms: [{ id: ROOM, username: "fixture_streamer", streamerData: { user: { username: "fixture_streamer" } } }],
    mentions: {},
    messages: {},
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Kick alerts with live settings", () => {
  it("waits for one cold-start read, then handles a burst with no per-message settings read", async () => {
    const pending = deferred();
    getImpl = () => pending.promise;
    const first = store.getState().handleNotification(ROOM, message(`hey @${ME.username}`));
    await settle();
    expect(notifyCalls()).toBe(1);
    expect(store.getState().mentions[ROOM]).toBeUndefined();

    pending.resolve({ enabled: true, sound: false, phrases: ["squad"] });
    await first;
    expect(mentionTypes()).toEqual([["mention", "m-1"]]);

    const burst = [
      ...Array.from({ length: 30 }, (_, i) => message(`@${ME.username} burst ${i}`, { senderId: 200 + i })),
      ...Array.from({ length: 30 }, (_, i) => message(`squad burst ${i}`, { senderId: 300 + i })),
      ...Array.from({ length: 30 }, (_, i) => message(`plain burst ${i}`, { senderId: 400 + i })),
      ...Array.from({ length: 10 }, (_, i) => message(`@${ME.username} own ${i}`, { senderId: ME.id })),
      ...Array.from({ length: 10 }, (_, i) => message(`@${ME.username} stale ${i}`, { createdAt: stale() })),
      ...Array.from({ length: 10 }, (_, i) =>
        message("reply body", {
          senderId: 500 + i,
          type: "reply",
          metadata: { original_sender: { id: ME.id, username: ME.username } },
        }),
      ),
    ];
    await Promise.all(burst.map((row) => store.getState().handleNotification(ROOM, row)));
    await settle();

    expect(notifyCalls()).toBe(1);
    const types = mentionTypes();
    expect(types.filter(([type]) => type === "mention")).toHaveLength(31);
    expect(types.filter(([type]) => type === "highlight")).toHaveLength(30);
    expect(types.filter(([type]) => type === "reply")).toHaveLength(10);
    expect(types).toHaveLength(71);
    expect(played).not.toHaveBeenCalled();
  });

  it("applies preference writes immediately without stale config, resets and extra IPC", async () => {
    stored = { enabled: true, sound: false, phrases: ["old"] };
    const handle = store.getState().handleNotification;
    await handle(ROOM, message("plain warmup"));
    expect(notifyCalls()).toBe(1);

    // Writes for other settings keys leave alerts untouched.
    for (const callback of [...updates]) callback({ general: { wrapChatroomsList: true } });
    await handle(ROOM, message(`@${ME.username} after unrelated write`));
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention"]);
    expect(notifyCalls()).toBe(1);

    notify({ enabled: false, sound: true, phrases: ["old"] });
    await handle(ROOM, message(`@${ME.username} while disabled`));
    await handle(ROOM, message("old phrase while disabled"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention"]);
    expect(played).not.toHaveBeenCalled();

    notify({ enabled: true, sound: false, phrases: [] });
    await handle(ROOM, message("old phrase removed"));
    await handle(ROOM, message(`@${ME.username} silent mention`));
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "mention"]);
    expect(played).not.toHaveBeenCalled();

    // Partial writes merge over the last known object like SettingsProvider; missing fields stay put.
    notify({ phrases: ["new"] });
    await handle(ROOM, message("old phrase still removed"));
    await handle(ROOM, message("new phrase highlight"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "mention", "highlight"]);
    expect(played).not.toHaveBeenCalled();

    notify({ sound: true });
    await handle(ROOM, message(`@${ME.username} with sound`));
    await handle(ROOM, message("new phrase with sound"));
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "mention", "highlight", "mention", "highlight"]);
    expect(played).toHaveBeenCalledTimes(2);
    expect(notifyCalls()).toBe(1);

    // A delete broadcasts null and re-reads the stored default once.
    notify(null, { enabled: false, sound: true, phrases: ["new"] });
    await settle();
    await handle(ROOM, message(`@${ME.username} after reset`));
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "mention", "highlight", "mention", "highlight"]);
    expect(notifyCalls()).toBe(2);
  });

  it("merges a partial live write over a pending cold-start read without losing unchanged keys", async () => {
    const pending = deferred();
    getImpl = () => pending.promise;
    const handle = store.getState().handleNotification;

    const duringColdStart = handle(ROOM, message(`@${ME.username} during cold start`));
    await settle();
    notify({ sound: true });
    await settle();
    expect(notifyCalls()).toBe(1);
    expect(mentionTypes()).toEqual([]);

    pending.resolve({ enabled: true, sound: false, phrases: ["ping"], volume: 0.4, soundFile: "base.wav" });
    await duringColdStart;
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention"]);
    expect(played).toHaveBeenCalledTimes(1);
    expect(window.app.notificationSounds.getSoundUrl).toHaveBeenCalledWith("base.wav");
    expect(audioInstances.at(-1).volume).toBe(0.4);
    expect(notifyCalls()).toBe(1);

    // Unchanged keys from the full snapshot survive the raced partial write.
    await handle(ROOM, message("ping after merge"));
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "highlight"]);
    expect(played).toHaveBeenCalledTimes(2);

    // Back-to-back writes apply in order; the latest one decides.
    notify({ enabled: false, sound: true, phrases: ["ping"] });
    notify({ enabled: true, sound: false, phrases: [] });
    await handle(ROOM, message(`@${ME.username} latest write wins`));
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "highlight", "mention"]);
    expect(played).toHaveBeenCalledTimes(2);
    expect(notifyCalls()).toBe(1);
  });

  it("recovers an initial read failure on the next demand with one coalesced retry", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let attempts = 0;
    const retry = deferred();
    getImpl = () => {
      attempts++;
      if (attempts === 1) return Promise.reject(new Error("ipc failed"));
      return retry.promise;
    };
    const handle = store.getState().handleNotification;

    await handle(ROOM, message(`@${ME.username} failed read`));
    await settle();
    expect(mentionTypes()).toEqual([]);
    expect(notifyCalls()).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("[Notifications]"), expect.any(Error));

    const burst = Array.from({ length: 8 }, (_, i) =>
      message(`@${ME.username} retry ${i}`, { senderId: 200 + i }),
    );
    const pending = burst.map((row) => handle(ROOM, row));
    await settle();
    expect(notifyCalls()).toBe(2);

    retry.resolve({ enabled: true, sound: false, phrases: ["ping"] });
    await Promise.all(pending);
    await settle();
    expect(mentionTypes()).toHaveLength(8);
    expect(played).not.toHaveBeenCalled();
    expect(notifyCalls()).toBe(2);
  });

  it("awaits a pending reset and ignores a superseded snapshot instead of using deleted settings", async () => {
    const cold = deferred();
    const reset = deferred();
    const loads = [cold, reset];
    getImpl = () => loads.shift().promise;
    const handle = store.getState().handleNotification;

    const duringColdStart = handle(ROOM, message(`@${ME.username} cold`));
    await settle();
    expect(notifyCalls()).toBe(1);
    const duringReset = handle(ROOM, message("old phrase during reset"));
    notify(null, { enabled: true, sound: false, phrases: ["new"] });
    await settle();
    expect(notifyCalls()).toBe(2);

    cold.resolve({ enabled: true, sound: false, phrases: ["old"] });
    await settle();
    expect(mentionTypes()).toEqual([]);
    expect(loads).toHaveLength(0);

    reset.resolve({ enabled: true, sound: false, phrases: ["new"] });
    await Promise.all([duringColdStart, duringReset]);
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention"]);
    expect(notifyCalls()).toBe(2);

    await handle(ROOM, message("new phrase after reset"));
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "highlight"]);
    expect(notifyCalls()).toBe(2);
  });

  it("keeps existing freshness timing when cold-start settings arrive late", async () => {
    vi.useFakeTimers();
    const pending = deferred();
    getImpl = () => pending.promise;
    const handle = store.getState().handleNotification;

    const aging = handle(ROOM, message(`@${ME.username} aging`));
    await Promise.resolve();
    vi.advanceTimersByTime(5001);
    pending.resolve({ enabled: true, sound: true, phrases: [] });
    await aging;
    await settle();
    expect(mentionTypes()).toEqual([]);
    expect(played).not.toHaveBeenCalled();

    await handle(ROOM, message(`@${ME.username} fresh now`));
    await settle();
    expect(mentionTypes().map(([type]) => type)).toEqual(["mention"]);
    expect(played).toHaveBeenCalledTimes(1);
  });

  it("keeps alerts off when disabled or without a store bridge", async () => {
    stored = { enabled: false, sound: true, phrases: ["ping"] };
    const handle = store.getState().handleNotification;
    const burst = [
      message(`@${ME.username} disabled`),
      message("ping disabled"),
      message("reply disabled", {
        type: "reply",
        metadata: { original_sender: { id: ME.id, username: ME.username } },
      }),
    ];
    await Promise.all(burst.map((row) => handle(ROOM, row)));
    await settle();
    expect(mentionTypes()).toEqual([]);
    expect(played).not.toHaveBeenCalled();
    expect(notifyCalls()).toBe(1);

    store.setState({ mentions: {} });
    delete window.app.store;
    await expect(handle(ROOM, message(`@${ME.username} no bridge`))).resolves.toBeUndefined();
    expect(mentionTypes()).toEqual([]);
  });

  it("alerts once per reply, mention and phrase, skipping stale, own, replay, already-sounded and plain rows", async () => {
    stored = { enabled: true, sound: true, phrases: ["ping"] };
    const handle = store.getState().handleNotification;

    await handle(ROOM, message(`@${ME.username} own`, { senderId: ME.id }));
    await handle(ROOM, message(`@${ME.username} stale`, { createdAt: stale() }));
    await handle(ROOM, message(`@${ME.username} old reply`, { type: "reply", is_old: true }));
    await handle(ROOM, message(`@${ME.username} already sounded`, { soundPlayed: true }));
    await handle(ROOM, message("plain message"));
    await settle();
    expect(mentionTypes()).toEqual([]);
    expect(played).not.toHaveBeenCalled();

    await handle(ROOM, message(`@${ME.username}`));
    await handle(ROOM, message(`ping @${ME.username}`, {
      type: "reply",
      metadata: { original_sender: { id: ME.id, username: ME.username } },
    }));
    await handle(ROOM, message("ping phrase"));
    await settle();

    expect(mentionTypes().map(([type]) => type)).toEqual(["mention", "reply", "highlight"]);
    expect(mentionTypes()).toHaveLength(3);
    expect(played).toHaveBeenCalledTimes(3);
    expect(notifyCalls()).toBe(1);
  });

  it("matches mixed-case phrase snapshots literally, including empty phrases and unconfigured alerts", async () => {
    stored = { enabled: true, sound: false };
    const handle = store.getState().handleNotification;

    await handle(ROOM, message("unconfigured warmup"));
    expect(mentionTypes()).toEqual([]);

    notify({ phrases: ["MiXeD PhRaSe", "ÄÖÜ CAFÉ"] });
    await handle(ROOM, message("prefix mixed phrase suffix"));
    await handle(ROOM, message("prefix äöü café suffix"));
    await handle(ROOM, message("nonmatching message"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["highlight", "highlight"]);
    expect(played).not.toHaveBeenCalled();

    // A partial write with new cased phrases replaces the normalized list; unchanged sound stays off.
    notify({ phrases: ["NEW PHrase"] });
    await handle(ROOM, message("old mixed phrase removed"));
    await handle(ROOM, message("new phrase active"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["highlight", "highlight", "highlight"]);
    expect(played).not.toHaveBeenCalled();

    // An empty phrase remains a literal substring of defined content, matching includes("").
    notify({ phrases: [""] });
    await handle(ROOM, message("anything"));
    expect(mentionTypes()).toHaveLength(4);
    expect(played).not.toHaveBeenCalled();

    // Clearing phrases disables the check without extra reads.
    notify({ phrases: [] });
    await handle(ROOM, message("anything"));

    expect(mentionTypes()).toHaveLength(4);
    expect(notifyCalls()).toBe(1);
  });

  it("ignores malformed phrase entries without breaking valid phrases or reusing stale snapshots", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    stored = { enabled: true, sound: false, phrases: ["OLD phrase"] };
    const handle = store.getState().handleNotification;

    await handle(ROOM, message("old phrase warmup"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["highlight"]);

    notify({ phrases: [null, "MiXeD New"] });
    await handle(ROOM, message("old phrase should not match"));
    await handle(ROOM, message("mixed new matches"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["highlight", "highlight"]);

    notify({ phrases: [42, "", null] });
    await handle(ROOM, message("empty still works"));
    expect(mentionTypes().map(([type]) => type)).toEqual(["highlight", "highlight", "highlight"]);

    notify({ phrases: [null, undefined] });
    await handle(ROOM, message("mixed new is gone"));
    expect(mentionTypes()).toHaveLength(3);
    expect(error).not.toHaveBeenCalled();
    expect(played).not.toHaveBeenCalled();
  });

  it("routes a live Kick message burst through one shared settings read", async () => {
    stored = { enabled: true, sound: false, phrases: ["ping"] };
    const events = Array.from({ length: 120 }, (_, i) => {
      const content = i % 6 === 0 ? `@${ME.username} live ${i}` : i % 6 === 1 ? `ping live ${i}` : `plain live ${i}`;
      return {
        event: "ChatMessageEvent",
        data: JSON.stringify({
          id: `live-${i}`,
          chatroom_id: ROOM,
          type: "message",
          content,
          created_at: fresh(),
          sender: { id: 1000 + i, username: `viewer${i}` },
          metadata: {},
        }),
      };
    });
    await Promise.all(events.map((event) => store.getState().handleKickMessage(ROOM, event)));
    await settle();

    expect((store.getState().mentions[ROOM] || []).filter(({ type }) => type === "mention")).toHaveLength(20);
    expect((store.getState().mentions[ROOM] || []).filter(({ type }) => type === "highlight")).toHaveLength(20);
    expect(notifyCalls()).toBe(1);
    expect(played).not.toHaveBeenCalled();
  });

  it("keeps storage, logs, unread counts, mentions and sound ahead of the paused list beat", async () => {
    stored = { enabled: true, sound: true, phrases: [] };
    const feed = createChatFeed(store, ROOM, undefined, 0, {
      pausedInterval: 60_000,
      isHighlight: (row) => /@fixture_viewer/i.test(row.content ?? ""),
    });
    const stop = feed.subscribe(() => {});
    feed.setPaused(true);

    await store.getState().handleKickMessage(ROOM, {
      event: "ChatMessageEvent",
      data: JSON.stringify(message("plain live", { senderId: 55 })),
    });
    expect(store.getState().messages[ROOM]).toHaveLength(1);
    expect(window.app.logs.add).toHaveBeenCalledTimes(1);
    expect(store.getState().getUnreadMessageCount(ROOM)).toBe(1);
    expect(feed.getSnapshot()).toEqual([]);

    await store.getState().handleKickMessage(ROOM, {
      event: "ChatMessageEvent",
      data: JSON.stringify(message(`@${ME.username} live mention`, { senderId: 56 })),
    });
    await settle();
    expect(store.getState().messages[ROOM]).toHaveLength(2);
    expect(store.getState().mentions[ROOM]).toHaveLength(1);
    expect(played).toHaveBeenCalledTimes(1);
    expect(window.app.logs.add).toHaveBeenCalledTimes(2);
    expect(store.getState().getUnreadMessageCount(ROOM)).toBe(2);
    // The mention flushed the list at once, while the plain row waited for the beat.
    expect(feed.getSnapshot()).toHaveLength(2);
    stop();
  });
});
