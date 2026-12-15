import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerMainIpcHandlers } from "../src/main/ipcHandlers.js";
import { createEventSub } from "../src/main/services/twitch/eventSub.js";
import { createTwitchBridge } from "../src/preload/twitch.js";

const mainDir = fileURLToPath(new URL("../src/main", import.meta.url));
const clientId = "synthetic-client";
const account = { id: "101", login: "first_user" };
const replacement = { id: "102", login: "second_user" };
const signedOut = { configured: true, account: null, pending: false, elevated: false, sessionOnly: false };
const message = { broadcasterId: "201", accountId: account.id, text: "hello" };
const trustedError = "Twitch IPC is restricted to trusted windows";
const invalidError = "invalid_twitch_request";
const apps = [];
let fetch;

beforeEach(() => {
  fetch = vi.fn(async () => {
    throw new Error("Unexpected Twitch HTTP request");
  });
  vi.stubGlobal("fetch", fetch);
});

afterEach(() => {
  for (const app of apps.splice(0)) app.emit("before-quit");
  vi.unstubAllGlobals();
});

// Exercise the real frame policy and preload bridge without an Electron window or a network socket.
async function fixture({ twitchServices, savedSession } = {}) {
  const handlers = new Map();
  const windows = [];
  const app = new EventEmitter();
  const openExternal = vi.fn();
  const socket = vi.fn(function () {
    throw new Error("Unexpected Twitch socket");
  });
  const sessionCiphertext = Buffer.from("synthetic-ciphertext");
  const secrets = new Map(savedSession ? [["session", sessionCiphertext.toString("base64")]] : []);
  apps.push(app);

  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      const renderer = new EventEmitter();
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: "about:blank" },
        send: (channel, payload) => renderer.emit(channel, { sender: this.webContents }, payload),
        isDestroyed: () => false,
        setWindowOpenHandler() {},
      });
      this.renderer = renderer;
      windows.push(this);
    }

    loadFile(path) {
      this.webContents.mainFrame.url = pathToFileURL(path).href;
    }
    isDestroyed() {
      return false;
    }
    setThumbarButtons() {}
    getPosition() {
      return [0, 0];
    }
    getSize() {
      return [1200, 800];
    }
  }

  const api = registerMainIpcHandlers({
    app,
    BrowserWindow,
    mainDir,
    isDev: false,
    ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      removeHandler: (channel) => handlers.delete(channel),
      on() {},
    },
    store: { get: (key) => (key === undefined ? {} : undefined) },
    shell: { openExternal },
    metrics: { incrementOpenWindows() {} },
    twitchClientId: clientId,
    twitchServices: {
      createEventSub: (options) => createEventSub({ ...options, WebSocketImpl: socket }),
      ...twitchServices,
    },
    twitchStore: {
      get: (key) => secrets.get(key),
      set: (key, value) => secrets.set(key, value),
      delete: (key) => secrets.delete(key),
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      decryptString: () => JSON.stringify(savedSession),
      encryptString: () => sessionCiphertext,
    },
  });
  api.createWindow();
  await handlers.get("settingsDialog:open")({}, { data: null });
  const [main, settings] = windows;
  const event = (window) => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  for (const window of windows) {
    window.renderer.invoke = (channel, ...args) => handlers.get(channel)(event(window), ...args);
    window.twitch = createTwitchBridge(window.renderer);
  }
  return {
    api,
    app,
    main,
    settings,
    openExternal,
    socket,
    from: (sender) => createTwitchBridge({ invoke: (channel, ...args) => handlers.get(channel)(sender, ...args) }),
    event,
  };
}

function controlledAuth() {
  let snapshot = signedOut;
  let onChange;
  const change = (patch) => {
    snapshot = { ...snapshot, ...patch };
    onChange(snapshot);
    return snapshot;
  };
  const login = vi.fn(() => change({ pending: true }));
  const cancel = vi.fn(() => change({ pending: false }));
  const logout = vi.fn(() => change({ account: null, pending: false, elevated: false }));
  const setElevated = vi.fn((enabled) => change({ elevated: enabled && snapshot.account !== null }));
  return {
    createAuth(options) {
      onChange = options.onChange;
      return { status: () => snapshot, login, cancel, logout, setElevated, start() {}, dispose() {} };
    },
    setAccount: (account) => change({ account, pending: false }),
    change,
    login,
    cancel,
    logout,
    setElevated,
  };
}

function controlledEventSub() {
  const transports = [];
  return {
    transports,
    createEventSub(options) {
      const transport = { ...options, close: vi.fn(), setRooms: vi.fn(), retry: vi.fn(), setAccess: vi.fn() };
      transports.push(transport);
      return transport;
    },
  };
}

it("restricts Twitch requests to the real main and Settings top frames", async () => {
  const auth = controlledAuth();
  const { main, settings, event, from } = await fixture({ twitchServices: { createAuth: auth.createAuth } });
  const mainEvent = event(main);
  await expect(main.twitch.status()).resolves.toEqual(signedOut);
  await expect(settings.twitch.login()).resolves.toEqual({ ...signedOut, pending: true });
  await expect(main.twitch.cancel()).resolves.toEqual(signedOut);

  await expect(from({ ...mainEvent, senderFrame: { ...mainEvent.senderFrame } }).login()).rejects.toThrow(trustedError);
  await expect(from({ ...mainEvent, sender: {} }).cancel()).rejects.toThrow(trustedError);
  for (const request of [
    () => settings.twitch.resolve({ login: account.login }),
    () => settings.twitch.badges(message.broadcasterId),
    () => settings.twitch.emotes(message.broadcasterId),
    () => settings.twitch.setRooms([message.broadcasterId]),
    () => settings.twitch.retry(message.broadcasterId),
    () => settings.twitch.send(message),
    () => settings.twitch.chatSettings(message.broadcasterId),
  ]) {
    await expect(request()).rejects.toThrow(trustedError);
  }

  await expect(settings.twitch.setElevated(false)).resolves.toEqual(signedOut);
  await expect(from({ ...mainEvent, sender: {} }).setElevated(true)).rejects.toThrow(trustedError);
  expect(auth.setElevated.mock.calls).toEqual([[false]]);

  const localUrl = new URL(mainEvent.senderFrame.url);
  localUrl.hostname = "untrusted.invalid";
  mainEvent.senderFrame.url = localUrl.href;
  await expect(main.twitch.logout()).rejects.toThrow(trustedError);
  mainEvent.senderFrame.url = settings.webContents.mainFrame.url;
  await expect(main.twitch.status()).rejects.toThrow(trustedError);
  expect(auth.login).toHaveBeenCalledTimes(1);
  expect(auth.cancel).toHaveBeenCalledTimes(1);
  expect(auth.logout).not.toHaveBeenCalled();
});

it("shares public auth changes without the native event and stops delivery to untrusted frames", async () => {
  const auth = controlledAuth();
  const { main, settings } = await fixture({ twitchServices: { createAuth: auth.createAuth } });
  const onMain = vi.fn();
  const onSettings = vi.fn();
  main.twitch.onStatus(onMain);
  const stop = settings.twitch.onStatus(onSettings);

  await settings.twitch.login();
  const pending = { ...signedOut, pending: true };
  expect(onMain.mock.calls).toEqual([[pending]]);
  expect(onSettings.mock.calls).toEqual([[pending]]);

  main.webContents.mainFrame.url = "https://untrusted.invalid/index.html";
  auth.setAccount(account);
  expect(onMain.mock.calls).toEqual([[pending]]);
  expect(onSettings.mock.calls).toEqual([[pending], [{ ...signedOut, account }]]);

  stop();
  await expect(settings.twitch.logout()).resolves.toEqual(signedOut);
  expect(onMain).toHaveBeenCalledTimes(1);
  expect(onSettings).toHaveBeenCalledTimes(2);
});

it("rejects malformed, oversized and closed-room requests before sending chat", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const send = vi.fn(async () => ({ ok: true, messageId: "sent-id" }));
  const { main } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ send }),
    },
  });
  const { twitch } = main;
  auth.setAccount(account);
  await expect(twitch.send(message)).resolves.toEqual({ ok: false, reason: "room_closed" });
  // Main accepts up to EventSub's 60-room ceiling; the user's lower limit applies only when adding rooms.
  const rooms = Array.from({ length: 60 }, (_, i) => String(201 + i));
  await expect(twitch.setRooms(rooms)).resolves.toBe(true);
  for (const invalidRooms of [
    ["202", 203],
    [...rooms, "261"],
  ]) {
    await expect(twitch.setRooms(invalidRooms)).rejects.toThrow(invalidError);
  }
  for (const payload of [
    null,
    { ...message, broadcasterId: 201 },
    { ...message, accountId: "101/102" },
    { ...message, text: " \n" },
    { ...message, text: "🎉".repeat(501) },
    { ...message, replyId: "not a message id" },
    { ...message, accessToken: "not-accepted" },
  ]) {
    await expect(twitch.send(payload)).rejects.toThrow(invalidError);
  }
  await expect(twitch.resolve({ id: "201", login: "a_room" })).rejects.toThrow(invalidError);
  await expect(twitch.badges("https://untrusted.invalid/")).rejects.toThrow(invalidError);
  await expect(twitch.emotes(201)).rejects.toThrow(invalidError);
  await expect(twitch.retry({ broadcasterId: "201" })).rejects.toThrow(invalidError);
  await expect(twitch.send({ ...message, broadcasterId: "276" })).resolves.toEqual({
    ok: false,
    reason: "room_closed",
  });
  expect(send).not.toHaveBeenCalled();

  const reply = { ...message, broadcasterId: "220", text: "🎉".repeat(500), replyId: "parent-id" };
  await expect(twitch.send(reply)).resolves.toEqual({ ok: true, messageId: "sent-id" });
  expect(send.mock.calls).toEqual([[reply]]);

  await twitch.setRooms(["220"]);
  await expect(twitch.send(message)).resolves.toEqual({ ok: false, reason: "room_closed" });
  main.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await expect(twitch.send(reply)).resolves.toEqual({ ok: false, reason: "room_closed" });
  expect(send).toHaveBeenCalledTimes(1);
});

it("accepts only boolean identityOnly for resolve and forwards it only when true", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const resolve = vi.fn(async ({ id, login }) => ({ id: id ?? "301", login: login ?? "a_room" }));
  const { main } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ resolve }),
    },
  });
  const { twitch } = main;
  for (const identityOnly of ["true", 1, null, undefined, {}, []]) {
    await expect(twitch.resolve({ login: "a_room", identityOnly })).rejects.toThrow(invalidError);
    await expect(twitch.resolve({ id: "301", identityOnly })).rejects.toThrow(invalidError);
  }
  await expect(twitch.resolve({ login: "a_room", identityOnly: true, extra: true })).rejects.toThrow(invalidError);
  await expect(twitch.resolve({ id: "301", login: "a_room", identityOnly: true })).rejects.toThrow(invalidError);
  expect(resolve).not.toHaveBeenCalled();

  await expect(twitch.resolve({ login: "A_Room" })).resolves.toEqual({ id: "301", login: "a_room" });
  await expect(twitch.resolve({ id: "301", identityOnly: false })).resolves.toEqual({ id: "301", login: "a_room" });
  await expect(twitch.resolve({ login: "A_Room", identityOnly: true })).resolves.toEqual({
    id: "301",
    login: "a_room",
  });
  await expect(twitch.resolve({ id: "301", identityOnly: true })).resolves.toEqual({ id: "301", login: "a_room" });
  expect(resolve.mock.calls).toEqual([
    [{ login: "a_room" }],
    [{ id: "301" }],
    [{ login: "a_room", identityOnly: true }],
    [{ id: "301", identityOnly: true }],
  ]);
});

it("retains selected rooms across account swaps but retires the old transport and send identity", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const helix = {
    send: vi.fn(async () => ({ ok: true, messageId: "sent-id" })),
    subscribe: vi.fn(async () => "subscription-id"),
    unsubscribe: vi.fn(async () => {}),
  };
  const { main, settings } = await fixture({
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => helix },
  });
  const { twitch } = main;
  const onChat = vi.fn();
  const onSettingsChat = vi.fn();
  twitch.onEvent(onChat);
  settings.twitch.onEvent(onSettingsChat);
  await twitch.setRooms([message.broadcasterId]);
  auth.setAccount(account);
  const [old] = transport.transports;
  expect(old.setRooms.mock.calls).toEqual([[[message.broadcasterId]]]);
  const ready = { kind: "state", broadcasterId: message.broadcasterId, state: "ready" };
  old.emit(ready);
  expect(onChat.mock.calls).toEqual([[ready]]);
  expect(onSettingsChat).not.toHaveBeenCalled();

  auth.setAccount(replacement);
  const current = transport.transports.at(-1);
  expect(old.close).toHaveBeenCalledTimes(1);
  expect(current.setRooms.mock.calls).toEqual([[[message.broadcasterId]]]);
  old.emit(ready);
  expect(onChat.mock.calls).toEqual([[ready], [{ ...ready, state: "disconnected", reason: "account_changed" }]]);
  main.webContents.mainFrame.url = "https://untrusted.invalid/index.html";
  current.emit(ready);
  expect(onChat).toHaveBeenCalledTimes(2);
  main.loadFile(fileURLToPath(new URL("../src/renderer/index.html", import.meta.url)));

  const subscription = { broadcasterId: message.broadcasterId, type: "channel.chat.message", sessionId: "session" };
  await expect(old.helix.subscribe(subscription)).rejects.toMatchObject({ code: "account_changed" });
  await old.helix.unsubscribe("retired-subscription");
  expect(helix.subscribe).not.toHaveBeenCalled();
  expect(helix.unsubscribe).not.toHaveBeenCalled();
  await expect(current.helix.subscribe(subscription)).resolves.toBe("subscription-id");
  await expect(twitch.send(message)).resolves.toEqual({ ok: false, reason: "account_changed" });
  const newMessage = { ...message, accountId: replacement.id };
  await expect(twitch.send(newMessage)).resolves.toEqual({ ok: true, messageId: "sent-id" });
  expect(helix.send.mock.calls).toEqual([[newMessage]]);

  await settings.twitch.logout();
  expect(current.close).toHaveBeenCalledTimes(1);
  await expect(twitch.send(newMessage)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  expect(helix.send).toHaveBeenCalledTimes(1);
});

it("polls open rooms' live status once per minute while signed in and reports only changes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => vi.useRealTimers());
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const first = { id: "9001", startedAt: "2026-12-14T20:00:00Z", title: "First", viewers: 5 };
  const second = { id: "9002", startedAt: "2026-12-14T21:00:00Z", title: "Second", viewers: 1 };
  const reported = ({ id, startedAt, title, viewers }) => ({ live: true, title, viewers, streamId: id, startedAt });
  let live = new Map([["201", first]]);
  const streams = vi.fn(async () => live);
  const { main } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ streams }),
    },
  });
  const events = [];
  main.twitch.onEvent((event) => event.kind === "stream" && events.push(event));
  const minute = async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    await new Promise((done) => setImmediate(done));
  };

  await main.twitch.setRooms(["201", "202"]);
  await minute();
  expect(streams).not.toHaveBeenCalled();

  auth.setAccount(account);
  await minute();
  expect(streams.mock.calls).toEqual([[["201", "202"]]]);
  expect(events).toEqual([
    { kind: "stream", broadcasterId: "201", ...reported(first) },
    { kind: "stream", broadcasterId: "202", live: false },
  ]);
  await minute();
  expect(events).toHaveLength(2);

  live = new Map([["202", second]]);
  await minute();
  expect(events.slice(2)).toEqual([
    { kind: "stream", broadcasterId: "201", live: false },
    { kind: "stream", broadcasterId: "202", ...reported(second) },
  ]);
  streams.mockRejectedValueOnce(new Error("network"));
  await minute();
  expect(events).toHaveLength(4);
  // A restarted broadcast with the same title and viewer count is still a change.
  const restarted = { ...second, id: "9003", startedAt: "2026-12-14T21:30:00Z" };
  live = new Map([["202", restarted]]);
  await minute();
  expect(events.slice(4)).toEqual([{ kind: "stream", broadcasterId: "202", ...reported(restarted) }]);

  await main.twitch.setRooms(["202"]);
  await minute();
  expect(streams.mock.calls.at(-1)).toEqual([["202"]]);
  // A new account starts from no known status.
  auth.setAccount(replacement);
  await minute();
  expect(events.at(-1)).toEqual({ kind: "stream", broadcasterId: "202", ...reported(restarted) });
  expect(events).toHaveLength(6);

  auth.setAccount(null);
  const asked = streams.mock.calls.length;
  await minute();
  expect(streams).toHaveBeenCalledTimes(asked);
});

it("keeps restored OAuth credentials and upstream errors out of IPC results and updates", async () => {
  const accessToken = "synthetic-oauth-access";
  const refreshToken = "synthetic-oauth-refresh";
  fetch.mockImplementation(async (url, options) => {
    switch (new URL(url).pathname) {
      case "/oauth2/validate":
        expect(options.headers.authorization).toBe(`OAuth ${accessToken}`);
        return Response.json({
          client_id: clientId,
          user_id: account.id,
          login: account.login,
          scopes: ["user:read:chat", "user:write:chat"],
          expires_in: 14_400,
          access_token: accessToken,
          refresh_token: refreshToken,
        });
      case "/helix/users":
        expect(options.headers.Authorization).toBe(`Bearer ${accessToken}`);
        return Response.json({ data: [{ ...account, access_token: accessToken, refresh_token: refreshToken }] });
      case "/helix/streams":
        return Response.json({ data: [] });
      default:
        return Response.json({ message: refreshToken }, { status: 403 });
    }
  });
  const { api, main, settings } = await fixture({
    savedSession: { clientId, account, accessToken, refreshToken, expiresAt: Date.now() + 14_400_000 },
  });
  const statuses = vi.fn();
  settings.twitch.onStatus(statuses);
  const publicStatus = { ...signedOut, account };
  // The host restores the saved session when the main window is created; wait for that validation.
  await vi.waitFor(async () => expect(await main.twitch.status()).toEqual(publicStatus));
  await api.twitch.start();
  await expect(settings.twitch.status()).resolves.toEqual(publicStatus);
  for (const [status] of statuses.mock.calls)
    expect(Object.keys(status).sort()).toEqual(["account", "configured", "elevated", "pending", "sessionOnly"]);
  expect(JSON.stringify(statuses.mock.calls)).not.toMatch(/synthetic-oauth/);
  await expect(main.twitch.resolve({ login: account.login })).resolves.toEqual({
    ...account,
    displayName: account.login,
    avatar: null,
    live: false,
  });
  const failure = await main.twitch.badges(account.id).catch((error) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toBe("forbidden");
  expect(failure.cause).toBeUndefined();
  expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toMatch(/synthetic-oauth/);
});

it("validates chat settings and elevated requests, and answers null when settings are unavailable", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const settingsRow = { emote_mode: false, follower_mode: false, follower_mode_duration_minutes: null };
  const chatSettings = vi.fn(async () => settingsRow);
  const { main, settings } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ chatSettings, moderatedChannels: async () => [] }),
    },
  });
  const { twitch } = main;
  for (const id of [201, "", "abc", "201/202", null, undefined, {}]) {
    await expect(twitch.chatSettings(id)).rejects.toThrow(invalidError);
  }
  for (const enabled of ["true", 1, null, undefined, {}, []]) {
    await expect(twitch.setElevated(enabled)).rejects.toThrow(invalidError);
    await expect(settings.twitch.setElevated(enabled)).rejects.toThrow(invalidError);
  }
  expect(auth.setElevated).not.toHaveBeenCalled();

  // Only rooms that are currently open are asked about.
  await expect(twitch.chatSettings("201")).resolves.toBeNull();
  expect(chatSettings).not.toHaveBeenCalled();
  await twitch.setRooms(["201"]);
  await expect(twitch.chatSettings("201")).resolves.toEqual(settingsRow);
  chatSettings.mockRejectedValueOnce(Object.assign(new Error("private detail"), { code: "forbidden" }));
  await expect(twitch.chatSettings("201")).resolves.toBeNull();
  expect(chatSettings.mock.calls).toEqual([["201"], ["201"]]);

  auth.setAccount(account);
  await expect(settings.twitch.setElevated(true)).resolves.toMatchObject({ elevated: true });
  await expect(twitch.setElevated(false)).resolves.toMatchObject({ elevated: false });
  expect(auth.setElevated.mock.calls).toEqual([[true], [false]]);
  auth.setElevated.mockRejectedValueOnce(new Error("private detail"));
  await expect(twitch.setElevated(true)).resolves.toMatchObject({ elevated: false });
});

it("tells EventSub the account's access and the channels it moderates while the opt-in is on", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => vi.useRealTimers());
  const flush = () => new Promise((done) => setImmediate(done));
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const moderatedChannels = vi.fn(async () => ["301", "302"]);
  const { main, app } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ moderatedChannels, streams: async () => new Map() }),
    },
  });
  const access = (accountId, elevated, ...moderated) => [{ accountId, elevated, moderated: new Set(moderated) }];
  const calls = (target) => target.setAccess.mock.calls;

  // Access is applied before rooms when the transport is created, and plain sign-in asks for no moderated list.
  await main.twitch.setRooms(["201"]);
  auth.setAccount(account);
  await flush();
  const [first] = transport.transports;
  expect(calls(first)).toEqual([access(account.id, false)]);
  expect(first.setAccess.mock.invocationCallOrder[0]).toBeLessThan(first.setRooms.mock.invocationCallOrder[0]);
  expect(moderatedChannels).not.toHaveBeenCalled();

  // Opting in applies elevated access now and the moderated channels once Helix answers.
  auth.change({ elevated: true });
  expect(calls(first).at(-1)).toEqual(access(account.id, true));
  await flush();
  expect(moderatedChannels).toHaveBeenCalledTimes(1);
  expect(calls(first).at(-1)).toEqual(access(account.id, true, "301", "302"));

  // The list is refreshed every 15 minutes; a failed refresh means no moderated channels.
  moderatedChannels.mockResolvedValueOnce(["303"]);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(calls(first).at(-1)).toEqual(access(account.id, true, "303"));
  moderatedChannels.mockRejectedValueOnce(new Error("private detail"));
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(moderatedChannels).toHaveBeenCalledTimes(3);
  expect(calls(first).at(-1)).toEqual(access(account.id, true));

  // Every status change re-applies access, and opting out stops refreshing and drops the list.
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(calls(first).at(-1)).toEqual(access(account.id, true, "301", "302"));
  auth.change({ elevated: false });
  expect(calls(first).at(-1)).toEqual(access(account.id, false));
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(moderatedChannels).toHaveBeenCalledTimes(4);

  // Opting in again refreshes immediately; access reaches a transport created later too.
  await main.twitch.setRooms([]);
  auth.change({ elevated: true });
  await flush();
  expect(moderatedChannels).toHaveBeenCalledTimes(5);
  expect(transport.transports).toHaveLength(1);
  await main.twitch.setRooms(["202"]);
  expect(transport.transports).toHaveLength(1);
  auth.logout();
  expect(calls(first).at(-1)).toEqual(access(account.id, true, "301", "302"));
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(moderatedChannels).toHaveBeenCalledTimes(5);

  // Never refresh after shutdown.
  auth.setAccount(account);
  auth.change({ elevated: true });
  await flush();
  const asked = moderatedChannels.mock.calls.length;
  app.emit("before-quit");
  await vi.advanceTimersByTimeAsync(45 * 60_000);
  expect(moderatedChannels).toHaveBeenCalledTimes(asked);
});

it("ignores a moderated-channel list that arrives after the account changed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => vi.useRealTimers());
  const flush = () => new Promise((done) => setImmediate(done));
  const auth = controlledAuth();
  const transport = controlledEventSub();
  let release;
  const moderatedChannels = vi
    .fn()
    .mockImplementationOnce(() => new Promise((done) => (release = done)))
    .mockResolvedValue(["999"]);
  const { main } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ moderatedChannels, streams: async () => new Map() }),
    },
  });
  await main.twitch.setRooms(["201"]);
  auth.change({ account, elevated: true });
  const [old] = transport.transports;
  expect(moderatedChannels).toHaveBeenCalledTimes(1);

  auth.change({ account: replacement });
  await flush();
  const current = transport.transports.at(-1);
  expect(current).not.toBe(old);
  expect(moderatedChannels).toHaveBeenCalledTimes(2);
  expect(current.setAccess.mock.calls.at(-1)).toEqual([
    { accountId: replacement.id, elevated: true, moderated: new Set(["999"]) },
  ]);

  release(["301"]);
  await flush();
  const applied = [...old.setAccess.mock.calls, ...current.setAccess.mock.calls];
  expect(applied.some(([{ moderated }]) => moderated.has("301"))).toBe(false);
  expect(current.setAccess.mock.calls.at(-1)).toEqual([
    { accountId: replacement.id, elevated: true, moderated: new Set(["999"]) },
  ]);
});

it("does not contact Twitch on Kick-only startup or signed-out chat requests", async () => {
  const { api, main, settings, openExternal, socket } = await fixture();
  await api.twitch.start();
  await expect(settings.twitch.status()).resolves.toEqual(signedOut);
  await expect(settings.twitch.cancel()).resolves.toEqual(signedOut);
  await expect(settings.twitch.logout()).resolves.toEqual(signedOut);
  await expect(main.twitch.setRooms([message.broadcasterId])).resolves.toBe(true);
  await expect(main.twitch.retry(message.broadcasterId)).resolves.toBe(true);
  await expect(main.twitch.resolve({ login: account.login })).rejects.toThrow("unauthenticated");
  await expect(main.twitch.badges(message.broadcasterId)).rejects.toThrow("unauthenticated");
  await expect(main.twitch.emotes(message.broadcasterId)).rejects.toThrow("unauthenticated");
  await expect(main.twitch.send(message)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  expect(fetch).not.toHaveBeenCalled();
  expect(socket).not.toHaveBeenCalled();
  expect(openExternal).not.toHaveBeenCalled();
});
