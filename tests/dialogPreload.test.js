import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDialogPreload, dialogPageForUrl } from "../src/preload/dialogApi.js";

const credentials = { token: "test-token", session: "test-session" };
const settings = { customTheme: { current: "cobalt-phosphor" } };

function dialog(page, { session = {}, getSelfInfo = vi.fn(), storeSnapshot = () => settings, loadStv = vi.fn() } = {}) {
  const ipc = new EventEmitter();
  ipc.invoke = vi.fn(async (channel) => (channel === "store:get" ? storeSnapshot() : true));
  ipc.send = vi.fn();
  const win = new EventTarget();
  const values = new Map([
    ["kickId", "999"],
    ["kickUsername", "previous-account"],
    ["stvId", "main-owned-profile"],
    ["stvPersonalEmoteSets", "main-owned-emotes"],
    ["silencedUsers", "main-owned-mutes"],
  ]);
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const loadKick = vi.fn(async () => ({ getSelfInfo }));
  const readCredentials = vi.fn(async () => session);
  const shell = { openExternal: vi.fn(async () => {}) };
  const { start, globals } = createDialogPreload(page, {
    ipc,
    win,
    storage,
    readCredentials,
    loadKick,
    loadStv,
    shell,
  });
  return { ...globals, start, ipc, win, readCredentials, loadKick, loadStv, getSelfInfo, storage };
}

afterEach(() => vi.useRealTimers());

describe("dialog preload page selection", () => {
  it.each(["auth", "settings", "search", "chatters", "user", "replyThread"])(
    "selects the %s file or matching dev page",
    (page) => {
      const rendererDir = resolve("app path~1/out/renderer");
      const file = pathToFileURL(resolve(rendererDir, `${page}.html`)).href.replace("~", "%7E");
      const devUrl = "http://localhost:5173";
      expect(dialogPageForUrl(`${file}?reload=1#test`, rendererDir)).toBe(page);
      expect(dialogPageForUrl(`${devUrl}/${page}.html?reload=1`, rendererDir, devUrl)).toBe(page);
      expect(dialogPageForUrl(`http://localhost:5174/${page}.html`, rendererDir, devUrl)).toBeNull();
      expect(dialogPageForUrl(`https://localhost:5173/${page}.html`, rendererDir, devUrl)).toBeNull();
      expect(dialogPageForUrl(pathToFileURL(resolve(rendererDir, "..", `${page}.html`)).href, rendererDir)).toBeNull();
      expect(dialogPageForUrl(`${devUrl}/${page}.html`, rendererDir)).toBeNull();
      expect(dialogPageForUrl(`${devUrl}/index.html`, rendererDir, devUrl)).toBeNull();
    },
  );
});

describe("dialog bridges", () => {
  it.each(["auth", "settings", "search", "chatters", "replyThread"])(
    "starts %s without provider clients or credentials",
    async (page) => {
      const { app, start, preload, ipc, storage, readCredentials, loadKick, loadStv } = dialog(page);
      const early = vi.fn();
      const unsubscribed = vi.fn();
      preload.onReady(early);
      preload.onReady(unsubscribed)();
      expect(preload.isReady()).toBe(false);
      await start();
      expect(preload.isReady()).toBe(true);
      const late = vi.fn();
      preload.onReady(late);
      expect(early).toHaveBeenCalledOnce();
      expect(late).toHaveBeenCalledOnce();
      expect(unsubscribed).not.toHaveBeenCalled();
      expect(JSON.parse(storage.getItem("settings"))).toEqual(settings);
      expect(ipc.invoke.mock.calls).toEqual([["store:get", { key: undefined }]]);
      expect(readCredentials).not.toHaveBeenCalled();
      expect(loadKick).not.toHaveBeenCalled();
      expect(loadStv).not.toHaveBeenCalled();
      expect(app.auth).toBeUndefined();
      expect(app.kick?.realtime).toBeUndefined();
      expect(app.twitch?.send).toBeUndefined();
      expect(app.store.set === undefined).toBe(page !== "settings");
    },
  );

  it("preserves Settings writes, notification sounds, account settings and event cleanup without leaking an IPC event", async () => {
    const { app, telemetry, ipc } = dialog("settings");
    const receive = vi.fn();
    const removeStoreListener = app.store.onUpdate(receive);
    const removeStatusListener = app.twitch.onStatus(receive);
    const removeHealthListener = telemetry.onHealthChange(receive);
    const themeChange = { customTheme: { current: "console" } };
    const statusChange = { account: { login: "account" } };
    const health = { enabled: true };
    const ipcEvent = { sender: Symbol("never handed to renderer") };
    ipc.emit("store:updated", ipcEvent, themeChange);
    ipc.emit("twitch:statusChanged", ipcEvent, statusChange);
    ipc.emit("telemetry:health-changed", ipcEvent, health);
    expect(receive.mock.calls).toEqual([[themeChange], [statusChange], [health]]);
    removeStoreListener();
    removeStatusListener();
    removeHealthListener();
    ipc.emit("store:updated", ipcEvent, settings);
    ipc.emit("twitch:statusChanged", ipcEvent, null);
    ipc.emit("telemetry:health-changed", ipcEvent, null);
    expect(receive).toHaveBeenCalledTimes(3);

    await app.store.set("customTheme", themeChange.customTheme);
    await app.notificationSounds.getSoundUrl("example.ogg");
    await app.twitch.setModeration(true);
    await app.twitch.unmute("viewer", "sender");
    await telemetry.createProblemReport("another_problem");
    expect(ipc.invoke.mock.calls).toEqual([
      ["store:set", { key: "customTheme", value: themeChange.customTheme }],
      ["notificationSounds:getSoundUrl", { soundFile: "example.ogg" }],
      ["twitch:moderation", true],
      ["twitch:unmute", { accountId: "viewer", userId: "sender" }],
      ["telemetry:problem-report", { symptom: "another_problem" }],
    ]);
    expect(telemetry.getOtelConfig).toBeUndefined();
    expect(app.authDialog.auth).toBeUndefined();
  });

  it("keeps auth, detached reply and chatters session envelopes on their existing channels", async () => {
    const auth = dialog("auth");
    expect(auth.app.settingsDialog).toBeUndefined();
    await auth.app.authDialog.auth({ type: "google" });
    expect(auth.ipc.invoke).toHaveBeenCalledWith("authDialog:auth", { data: { type: "google" } });

    const search = dialog("search");
    const reply = { chatroomId: 7, composerId: null, message: { id: "message" } };
    await search.app.reply.open(reply);
    expect(search.ipc.invoke).toHaveBeenCalledWith("reply:open", { data: reply });
    expect(search.app.replyThreadDialog).toBeUndefined();

    const chatters = dialog("chatters");
    chatters.app.chattersDialog.openTwitchUser("roster-session", "viewer");
    chatters.app.chattersDialog.requestResync("roster-session");
    expect(chatters.ipc.send.mock.calls).toEqual([
      ["chattersDialog:openTwitchUser", { sessionId: "roster-session", userId: "viewer" }],
      ["chattersDialog:requestResync", { sessionId: "roster-session" }],
    ]);
    expect(chatters.app.chattersDialog.update).toBeUndefined();

    const thread = dialog("replyThread");
    await thread.app.replyThreadDialog.kickSend("kick-session", "hello");
    await thread.app.replyThreadDialog.twitchSend("twitch-session", "hi", "message");
    expect(thread.ipc.invoke.mock.calls).toEqual([
      ["replyThreadDialog:kick-send", { sessionId: "kick-session", text: "hello" }],
      ["replyThreadDialog:twitch-send", { sessionId: "twitch-session", text: "hi", targetId: "message" }],
    ]);
    expect(thread.app.replyThreadDialog.kickSendResult).toBeUndefined();
    expect(thread.app.kick.sendMessage).toBeUndefined();
  });
});

describe("user card session", () => {
  it("waits for validation, shares only the signed-in ID, and leaves the main window's emotes and mutes alone", async () => {
    const profile = Promise.withResolvers();
    const card = dialog("user", { session: credentials, getSelfInfo: vi.fn(() => profile.promise) });
    const ready = vi.fn();
    const id = vi.fn();
    card.preload.onReady(ready);
    card.app.auth.onKickAccountId(id);
    const start = card.start();
    expect(card.app.auth.getKickAccountId()).toBeNull();
    expect(card.preload.isReady()).toBe(false);
    profile.resolve({ data: { id: 8, streamer_channel: { user_id: 8, slug: "example" } } });
    await start;

    expect(card.getSelfInfo).toHaveBeenCalledWith(credentials.token, credentials.session);
    expect(card.app.auth.getKickAccountId()).toBe("8");
    expect(id).toHaveBeenCalledExactlyOnceWith("8");
    expect(ready).toHaveBeenCalledOnce();
    expect(card.storage.getItem("kickUsername")).toBe("example");
    expect(card.storage.getItem("stvId")).toBe("main-owned-profile");
    expect(card.storage.getItem("stvPersonalEmoteSets")).toBe("main-owned-emotes");
    expect(card.storage.getItem("silencedUsers")).toBe("main-owned-mutes");
    expect(card.loadStv).not.toHaveBeenCalled();
    expect(card.app.auth.getToken).toBeUndefined();
    expect(card.app.auth.clearTokens).toBeUndefined();
    expect(card.ipc.invoke.mock.calls).toEqual([["store:get", { key: undefined }]]);
  });

  it("pauses timers and online recovery while the card is warm, then resumes when it receives new data", async () => {
    vi.useFakeTimers();
    const card = dialog("user", {
      session: credentials,
      getSelfInfo: vi
        .fn()
        .mockRejectedValueOnce({ response: { status: 503 } })
        .mockResolvedValue({ data: { id: 8 } }),
    });
    const changes = vi.fn();
    card.app.auth.onKickAccountId(changes);
    await card.start();
    expect(card.preload.isReady()).toBe(true);
    expect(card.getSelfInfo).toHaveBeenCalledOnce();

    const reset = vi.fn();
    const data = vi.fn();
    card.app.userDialog.onReset(reset);
    card.app.userDialog.onData(data);
    card.ipc.emit("userDialog:reset", { sender: "IPC" });
    card.win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(reset.mock.calls).toEqual([[]]);
    expect(card.getSelfInfo).toHaveBeenCalledOnce();
    expect(card.app.auth.getKickAccountId()).toBeNull();

    const next = { renderToken: 2 };
    card.ipc.emit("userDialog:data", { sender: "IPC" }, next);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(data.mock.calls).toEqual([[next]]);
    expect(card.getSelfInfo).toHaveBeenCalledTimes(2);
    expect(changes).toHaveBeenCalledExactlyOnceWith("8");
    expect(card.app.auth.getKickAccountId()).toBe("8");
    expect(card.storage.getItem("silencedUsers")).toBe("main-owned-mutes");
    expect(card.loadStv).not.toHaveBeenCalled();
    card.app.userDialog.rendered(next.renderToken);
    expect(card.ipc.send).toHaveBeenCalledWith("userDialog:rendered", next);
    card.win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(card.getSelfInfo).toHaveBeenCalledTimes(2);
  });

  it("does not arm a retry when validation fails after the warm reset, but can recover online after reopen", async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers();
    const card = dialog("user", {
      session: credentials,
      getSelfInfo: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ data: { id: 12 } }),
    });
    const start = card.start();
    await vi.advanceTimersByTimeAsync(0);
    card.ipc.emit("userDialog:reset");
    first.reject(new Error("offline"));
    await start;
    await vi.advanceTimersByTimeAsync(150_000);
    expect(card.getSelfInfo).toHaveBeenCalledOnce();

    card.ipc.emit("userDialog:data");
    card.win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(card.app.auth.getKickAccountId()).toBe("12");
    expect(card.getSelfInfo).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])("does not retry a refused account (%s), even after waking", async (status) => {
    vi.useFakeTimers();
    const card = dialog("user", {
      session: credentials,
      getSelfInfo: vi.fn().mockRejectedValue({ response: { status } }),
    });
    await card.start();
    card.win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(card.getSelfInfo).toHaveBeenCalledOnce();
    expect(card.app.auth.getKickAccountId()).toBeNull();
    expect(card.preload.isReady()).toBe(true);
  });

  it("loads an explicitly requested user's personal emotes without changing the saved account profile", async () => {
    const original = axios.defaults.adapter;
    const provider = vi.fn(async () => ({
      status: 200,
      data: {
        data: {
          users: {
            userByConnection: {
              id: "stv-99",
              personalEmoteSet: {
                id: "personal",
                name: "Personal",
                emotes: { items: [{ id: "wave", alias: "wave", addedAt: "2026-01-01T00:00:00Z" }] },
              },
              emoteSets: [{ id: "channel", kind: "NORMAL" }],
            },
          },
        },
      },
    }));
    axios.defaults.adapter = provider;
    try {
      const card = dialog("user", { loadStv: () => import("../utils/services/seventv/stvAPI.js") });
      await card.start();
      expect(provider).not.toHaveBeenCalled();
      const sets = await card.app.stv.getUserPersonalEmoteSets(99);
      expect(sets.flatMap((set) => set.emotes.map(({ id }) => id))).toEqual(["wave"]);
      expect(JSON.parse(provider.mock.calls[0][0].data).variables).toEqual({ platformId: "99" });
      expect(provider).toHaveBeenCalledOnce();
      expect(card.storage.getItem("stvPersonalEmoteSets")).toBe("main-owned-emotes");
    } finally {
      axios.defaults.adapter = original;
    }
  });

  it("does not load Kick to moderate when signed out", async () => {
    const card = dialog("user");
    await card.start();
    await expect(card.app.modActions.getBanUser("room", "guest")).resolves.toEqual({ ok: false, reason: "signed_out" });
    expect(card.loadKick).not.toHaveBeenCalled();
  });

  it("becomes ready after a settings read fails, without loading Kick when no complete session exists", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const card = dialog("user", {
        session: { token: "incomplete" },
        storeSnapshot: () => {
          throw new Error("Unavailable");
        },
      });
      await card.start();
      expect(card.loadKick).not.toHaveBeenCalled();
      expect(card.app.auth.getKickAccountId()).toBeNull();
      expect(card.preload.isReady()).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
