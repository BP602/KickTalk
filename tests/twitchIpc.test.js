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
const signedOut = {
  configured: true,
  account: null,
  pending: false,
  elevated: false,
  moderation: false,
  moderationGranted: false,
  sessionOnly: false,
};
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
async function fixture({ twitchServices, savedSession, twitchTelemetry, historyEnabled = false } = {}) {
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
    getNormalBounds() {
      return { x: 0, y: 0, width: 1200, height: 800 };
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
    store: (() => {
      const values = {};
      return {
        store: values,
        get: (key, fallback) => (key === undefined ? values : key === "twitch.recentMessages" ? historyEnabled : (values[key] ?? fallback)),
        set: (key, value) => {
          if (typeof key === "string") values[key] = value;
          else Object.assign(values, key);
        },
        delete: (key) => { delete values[key]; },
      };
    })(),
    shell: { openExternal },
    metrics: { incrementOpenWindows() {} },
    kickRealtime: { close() {} },
    twitchClientId: clientId,
    twitchTelemetry,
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
  let onDiagnostic;
  const change = (patch) => {
    snapshot = { ...snapshot, ...patch };
    onChange(snapshot);
    return snapshot;
  };
  const login = vi.fn(() => change({ pending: true }));
  const cancel = vi.fn(() => change({ pending: false }));
  const logout = vi.fn(() => change({ account: null, pending: false, elevated: false }));
  const setElevated = vi.fn((enabled) => change({ elevated: enabled && snapshot.account !== null }));
  const setModeration = vi.fn((enabled) => change({ moderation: enabled && snapshot.account !== null }));
  return {
    createAuth(options) {
      onChange = options.onChange;
      onDiagnostic = options.onDiagnostic;
      return { status: () => snapshot, login, cancel, logout, setElevated, setModeration, start() {}, dispose() {} };
    },
    setAccount: (account) => change({ account, pending: false }),
    diagnose: (event) => onDiagnostic(event),
    change,
    login,
    cancel,
    logout,
    setElevated,
    setModeration,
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

// Records each diagnostic the Twitch IPC layer hands to telemetry, in order.
function recordingTelemetry() {
  const calls = [];
  const names = [
    "recordEventSubState",
    "recordSendFailed",
    "recordSendOutcome",
    "recordAuthState",
    "recordStreamsPoll",
    "recordHistoryGapFill",
    "recordRoomsReleased",
    "recordRoomsRestored",
  ];
  const telemetry = Object.fromEntries(names.map((name) => [name, (event) => calls.push([name, event])]));
  return { telemetry, calls, named: (name) => calls.filter(([call]) => call === name).map(([, event]) => event) };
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

it("rejects a subscription that resolves after the account changed", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const pending = Promise.withResolvers();
  const helix = {
    subscribe: vi.fn(() => pending.promise),
    unsubscribe: vi.fn(async () => {}),
  };
  const { main } = await fixture({
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => helix },
  });
  await main.twitch.setRooms([message.broadcasterId]);
  auth.setAccount(account);
  const [old] = transport.transports;
  const subscription = { broadcasterId: message.broadcasterId, type: "channel.chat.message", sessionId: "session" };
  const request = old.helix.subscribe(subscription);
  expect(helix.subscribe).toHaveBeenCalledTimes(1);
  auth.setAccount(replacement);
  pending.resolve("stale-subscription");
  await expect(request).rejects.toMatchObject({ code: "account_changed" });
  expect(helix.unsubscribe).not.toHaveBeenCalled();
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

it("applies a live-status poll only to the rooms it asked about that are still open", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => vi.useRealTimers());
  const auth = controlledAuth();
  const transport = controlledEventSub();
  let answer;
  const streams = vi.fn(() => new Promise((resolve) => (answer = resolve)));
  const { main } = await fixture({
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({ streams }) },
  });
  const events = [];
  main.twitch.onEvent((event) => event.kind === "stream" && events.push(event));
  auth.setAccount(account);
  await main.twitch.setRooms(["201", "202"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(streams.mock.calls.at(-1)).toEqual([["201", "202"]]);

  // 201 closes and 203 opens while Twitch is answering.
  await main.twitch.setRooms(["202", "203"]);
  answer(new Map([["201", { id: "1", startedAt: "2026-12-14T20:00:00Z", title: "Closed", viewers: 1 }]]));
  await new Promise((done) => setImmediate(done));
  expect(events).toEqual([{ kind: "stream", broadcasterId: "202", live: false }]);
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
    expect(Object.keys(status).sort()).toEqual([
      "account",
      "configured",
      "elevated",
      "moderation",
      "moderationGranted",
      "pending",
      "sessionOnly",
    ]);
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

  // The list is refreshed every 15 minutes; a failed refresh keeps the last list.
  moderatedChannels.mockResolvedValueOnce(["303"]);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(calls(first).at(-1)).toEqual(access(account.id, true, "303"));
  moderatedChannels.mockRejectedValueOnce(new Error("private detail"));
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(moderatedChannels).toHaveBeenCalledTimes(3);
  expect(calls(first).at(-1)).toEqual(access(account.id, true, "303"));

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

it("accepts moderation opt-ins only as booleans from trusted windows", async () => {
  const auth = controlledAuth();
  const { main, settings, event, from } = await fixture({ twitchServices: { createAuth: auth.createAuth } });
  for (const enabled of ["true", 1, null, undefined, {}, []]) {
    await expect(main.twitch.setModeration(enabled)).rejects.toThrow(invalidError);
    await expect(settings.twitch.setModeration(enabled)).rejects.toThrow(invalidError);
  }
  expect(auth.setModeration).not.toHaveBeenCalled();

  auth.setAccount(account);
  await expect(settings.twitch.setModeration(true)).resolves.toMatchObject({ moderation: true });
  await expect(main.twitch.setModeration(false)).resolves.toMatchObject({ moderation: false });
  await expect(from({ ...event(main), sender: {} }).setModeration(true)).rejects.toThrow(trustedError);
  expect(auth.setModeration.mock.calls).toEqual([[true], [false]]);
  auth.setModeration.mockRejectedValueOnce(new Error("private detail"));
  await expect(main.twitch.setModeration(true)).resolves.toMatchObject({ moderation: false });

  // Actions and the moderated list belong to the chat window alone.
  await expect(settings.twitch.moderatedChannels()).rejects.toThrow(trustedError);
  await expect(
    settings.twitch.moderate({ accountId: account.id, broadcasterId: "201", action: "unban", userId: "55" }),
  ).rejects.toThrow(trustedError);
  await expect(settings.twitch.pinned({ accountId: account.id, broadcasterId: "201" })).rejects.toThrow(trustedError);
});

it("sends a moderation action only for an opted-in, signed-in account in an open room, and answers with a reason", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const moderate = vi.fn(async () => ({ ok: true }));
  const { main } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ moderate, moderatedChannels: async () => [], streams: async () => new Map() }),
    },
  });
  const { twitch } = main;
  const ban = { accountId: account.id, broadcasterId: "201", action: "ban", userId: "55" };

  for (const payload of [
    null,
    [],
    { ...ban, token: "not-accepted" },
    { ...ban, accountId: 101 },
    { ...ban, broadcasterId: "room" },
    { ...ban, userId: 55 },
    { ...ban, action: "clear" },
    { ...ban, action: "delete" },
    { ...ban, action: "delete", messageId: "a/b" },
    { ...ban, action: "delete", messageId: "m1" },
    { ...ban, userId: undefined },
    { ...ban, userId: account.id },
    { ...ban, action: "timeout" },
    { ...ban, action: "timeout", duration: 0 },
    { ...ban, action: "timeout", duration: 1_209_601 },
    { ...ban, duration: 60 },
    { ...ban, reason: "x".repeat(501) },
    { ...ban, action: "unban", reason: "sorry" },
    { ...ban, messageId: "m1" },
    { ...ban, action: "pin", messageId: "m1" },
    { ...ban, action: "pin", userId: undefined, messageId: "m1", duration: 1801 },
    { ...ban, action: "unpin", userId: undefined, messageId: "m1", duration: 60 },
  ]) {
    await expect(twitch.moderate(payload)).rejects.toThrow(invalidError);
  }

  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  auth.setAccount(account);
  await expect(twitch.moderate({ ...ban, accountId: replacement.id })).resolves.toEqual({
    ok: false,
    reason: "account_changed",
  });
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "moderation_off" });
  auth.change({ moderation: true });
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "room_closed" });
  expect(moderate).not.toHaveBeenCalled();

  await twitch.setRooms(["201"]);
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: true });
  const timeout = { ...ban, action: "timeout", duration: 600, reason: "spam" };
  await expect(twitch.moderate(timeout)).resolves.toEqual({ ok: true });
  const remove = { accountId: account.id, broadcasterId: "201", action: "delete", messageId: "m1" };
  await expect(twitch.moderate(remove)).resolves.toEqual({ ok: true });
  const pin = { ...remove, action: "pin", duration: 1200 };
  await expect(twitch.moderate(pin)).resolves.toEqual({ ok: true });
  const unpin = { ...remove, action: "unpin" };
  await expect(twitch.moderate(unpin)).resolves.toEqual({ ok: true });
  expect(moderate.mock.calls.map(([call]) => call)).toEqual([
    { ...ban, messageId: undefined, duration: undefined, reason: undefined },
    { ...timeout, messageId: undefined },
    { ...remove, userId: undefined, duration: undefined, reason: undefined },
    { ...pin, userId: undefined, reason: undefined },
    { ...unpin, userId: undefined, duration: undefined, reason: undefined },
  ]);

  // Only a short reason code crosses back; Twitch's text, a thrown error and a malformed answer never do.
  moderate.mockResolvedValueOnce({ ok: false, reason: "not_moderator" });
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "not_moderator" });
  moderate.mockResolvedValueOnce({ ok: false, reason: "Twitch said no: token abc" });
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "twitch_failed" });
  moderate.mockRejectedValueOnce(new Error("private detail"));
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "uncertain" });

  // Closing the room, or the opt-in, stops later actions.
  await twitch.setRooms([]);
  await expect(twitch.moderate(ban)).resolves.toEqual({ ok: false, reason: "room_closed" });
});

it("reads a room's pin only for an opted-in, signed-in account in an open room, and answers with a reason", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const pin = { messageId: "m1", sender: { id: "55", login: "alice", displayName: "Alice" } };
  const pinned = vi.fn(async () => pin);
  const { main } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ pinned, moderatedChannels: async () => [], streams: async () => new Map() }),
    },
  });
  const { twitch } = main;
  const read = { accountId: account.id, broadcasterId: "201" };

  for (const payload of [null, [], { ...read, messageId: "m1" }, { ...read, accountId: 101 }, { ...read, broadcasterId: "room" }, { accountId: account.id }]) {
    await expect(twitch.pinned(payload)).rejects.toThrow(invalidError);
  }

  await expect(twitch.pinned(read)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  auth.setAccount(account);
  await expect(twitch.pinned({ ...read, accountId: replacement.id })).resolves.toEqual({ ok: false, reason: "account_changed" });
  await expect(twitch.pinned(read)).resolves.toEqual({ ok: false, reason: "moderation_off" });
  auth.change({ moderation: true });
  await expect(twitch.pinned(read)).resolves.toEqual({ ok: false, reason: "room_closed" });
  expect(pinned).not.toHaveBeenCalled();

  await twitch.setRooms(["201"]);
  await expect(twitch.pinned(read)).resolves.toEqual({ ok: true, pin });
  pinned.mockResolvedValueOnce(null);
  await expect(twitch.pinned(read)).resolves.toEqual({ ok: true, pin: null });
  expect(pinned.mock.calls).toEqual([[read], [read]]);

  // A 403 means the account no longer moderates the room; other failures cross back as a short code only.
  pinned.mockRejectedValueOnce(Object.assign(new Error("private detail"), { code: "forbidden", status: 403 }));
  await expect(twitch.pinned(read)).resolves.toEqual({ ok: false, reason: "not_moderator" });
  pinned.mockRejectedValueOnce(new Error("private detail"));
  const failed = await twitch.pinned(read);
  expect(failed.ok).toBe(false);
  expect(JSON.stringify(failed)).not.toContain("private");
});

it("reads the channels the account moderates for moderation alone, and pushes only real changes to the chat window", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => vi.useRealTimers());
  const flush = () => new Promise((done) => setImmediate(done));
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const moderatedChannels = vi.fn(async () => ["302", "301"]);
  const { main, settings } = await fixture({
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({ moderatedChannels, streams: async () => new Map() }),
    },
  });
  const pushed = vi.fn();
  const pushedToSettings = vi.fn();
  main.twitch.onModeratedChanged(pushed);
  settings.twitch.onModeratedChanged(pushedToSettings);
  const none = { accountId: null, ids: [] };
  const mine = { accountId: account.id, ids: ["301", "302"] };

  auth.setAccount(account);
  await flush();
  expect(moderatedChannels).not.toHaveBeenCalled();
  await expect(main.twitch.moderatedChannels()).resolves.toEqual(none);

  auth.change({ moderation: true });
  await flush();
  expect(moderatedChannels).toHaveBeenCalledTimes(1);
  expect(pushed.mock.calls).toEqual([[mine]]);
  await expect(main.twitch.moderatedChannels()).resolves.toEqual(mine);

  // An unchanged list is not pushed again; a changed one is, and a failed read keeps what was known.
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(moderatedChannels).toHaveBeenCalledTimes(2);
  expect(pushed).toHaveBeenCalledTimes(1);
  moderatedChannels.mockResolvedValueOnce(["303"]);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(pushed).toHaveBeenLastCalledWith({ accountId: account.id, ids: ["303"] });

  // Opening a room not yet known as moderated re-reads the list at once; the account's own room and known rooms do not.
  moderatedChannels.mockClear();
  await main.twitch.setRooms(["303", account.id]);
  await flush();
  expect(moderatedChannels).not.toHaveBeenCalled();
  await main.twitch.setRooms(["303", account.id, "401"]);
  await flush();
  expect(moderatedChannels).toHaveBeenCalledTimes(1);
  expect(pushed).toHaveBeenLastCalledWith(mine);

  moderatedChannels.mockRejectedValueOnce(new Error("private detail"));
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(pushed).toHaveBeenCalledTimes(3);
  await expect(main.twitch.moderatedChannels()).resolves.toEqual(mine);

  // Each opt-in keeps the list alive; it is dropped only when neither wants it.
  const before = pushed.mock.calls.length;
  auth.change({ elevated: true });
  auth.change({ moderation: false });
  expect(pushed).toHaveBeenCalledTimes(before);
  auth.change({ elevated: false });
  expect(pushed).toHaveBeenLastCalledWith(none);
  await expect(main.twitch.moderatedChannels()).resolves.toEqual(none);
  moderatedChannels.mockClear();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(moderatedChannels).not.toHaveBeenCalled();

  // Signing out drops it too, and the Settings window never receives it.
  auth.change({ moderation: true });
  await flush();
  expect(pushed).toHaveBeenLastCalledWith(mine);
  auth.logout();
  expect(pushed).toHaveBeenLastCalledWith(none);
  expect(pushedToSettings).not.toHaveBeenCalled();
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

const openRoom = async (main, auth, ids = [message.broadcasterId]) => {
  auth.setAccount(account);
  await main.twitch.setRooms(ids);
};

it("reports each send as attempted and then accepted or rejected, and an uncertain send as neither", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const { telemetry, calls, named } = recordingTelemetry();
  const send = vi.fn(async () => ({ ok: true, messageId: "sent-id" }));
  const { main } = await fixture({
    twitchTelemetry: telemetry,
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({ send }) },
  });
  await openRoom(main, auth);

  await main.twitch.send(message);
  expect(named("recordSendOutcome")).toEqual([
    { outcome: "attempted", messageType: "regular", duration: 0 },
    { outcome: "api_accepted", messageType: "regular", duration: expect.any(Number) },
  ]);
  expect(named("recordSendFailed")).toEqual([]);

  calls.length = 0;
  send.mockResolvedValueOnce({ ok: false, reason: "msg_duplicate" });
  await main.twitch.send({ ...message, replyId: "parent-id" });
  expect(named("recordSendOutcome")).toEqual([
    { outcome: "attempted", messageType: "reply", duration: 0 },
    { outcome: "rejected", messageType: "reply", duration: expect.any(Number), cause: "msg_duplicate" },
  ]);
  expect(named("recordSendFailed")).toEqual([
    { broadcasterId: "201", kind: "reply", errorType: "msg_duplicate" },
  ]);

  calls.length = 0;
  send.mockResolvedValueOnce({ ok: false, reason: "timeout", uncertain: true });
  await main.twitch.send(message);
  expect(named("recordSendOutcome")).toEqual([{ outcome: "attempted", messageType: "regular", duration: 0 }]);
  expect(named("recordSendFailed")).toEqual([
    { broadcasterId: "201", kind: "regular", errorType: "uncertain", uncertainReason: "timeout" },
  ]);

  calls.length = 0;
  send.mockRejectedValueOnce(Object.assign(new Error("secret upstream text"), { code: "forbidden" }));
  await main.twitch.send(message);
  expect(named("recordSendOutcome")[1]).toMatchObject({ outcome: "rejected", cause: "forbidden" });

  calls.length = 0;
  await main.twitch.send({ ...message, broadcasterId: "999" });
  await main.twitch.send({ ...message, accountId: replacement.id });
  expect(named("recordSendOutcome").filter(({ outcome }) => outcome === "rejected").map(({ cause }) => cause)).toEqual([
    "room_closed",
    "account_changed",
  ]);
  // The refused room is not open in main, so it is not attributed.
  expect(named("recordSendFailed")[0]).toEqual({ broadcasterId: undefined, kind: "regular", errorType: "room_closed" });
  expect(JSON.stringify(calls)).not.toMatch(/hello|secret upstream|first_user|"101"/);
});

it("does not report an invalid send request", async () => {
  const auth = controlledAuth();
  const { telemetry, calls } = recordingTelemetry();
  const { main } = await fixture({
    twitchTelemetry: telemetry,
    twitchServices: { createAuth: auth.createAuth, createEventSub: controlledEventSub().createEventSub, createHelix: () => ({}) },
  });
  await expect(main.twitch.send({ ...message, text: " " })).rejects.toThrow(invalidError);
  await expect(main.twitch.send(null)).rejects.toThrow(invalidError);
  expect(calls).toEqual([]);
});

it("keeps a send working when a telemetry hook throws", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const throwing = new Proxy({}, { get: () => () => { throw new Error("telemetry down"); } });
  const send = vi.fn(async () => ({ ok: false, reason: "msg_banned" }));
  const { main } = await fixture({
    twitchTelemetry: throwing,
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({ send }) },
  });
  await openRoom(main, auth);
  await expect(main.twitch.send(message)).resolves.toEqual({ ok: false, reason: "msg_banned" });
  transport.transports[0].diagnose({ reason: "socket_closed" });
});

it("hands auth and EventSub diagnostics to telemetry for the current generation only", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const { telemetry, named } = recordingTelemetry();
  const { main } = await fixture({
    twitchTelemetry: telemetry,
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({}) },
  });
  auth.diagnose({ phase: "login", outcome: "denied" });
  expect(named("recordAuthState")).toEqual([{ phase: "login", outcome: "denied" }]);

  await openRoom(main, auth);
  const [old] = transport.transports;
  old.diagnose({ reason: "socket_closed", shards: 1 });
  auth.setAccount(replacement);
  old.diagnose({ reason: "keepalive_timeout", shards: 1 });
  transport.transports.at(-1).diagnose({ reason: "welcome_timeout", shards: 1 });
  expect(named("recordEventSubState").map(({ reason }) => reason)).toEqual(["socket_closed", "welcome_timeout"]);
});

it("reports a failed live-status poll once, and its recovery once, not every failed minute", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => vi.useRealTimers());
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const { telemetry, named } = recordingTelemetry();
  const streams = vi.fn(async () => new Map());
  const { main } = await fixture({
    twitchTelemetry: telemetry,
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({ streams }) },
  });
  const minute = async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    await new Promise((done) => setImmediate(done));
  };
  await openRoom(main, auth, ["201", "202"]);
  await minute();
  expect(named("recordStreamsPoll")).toEqual([]);

  streams.mockRejectedValue(Object.assign(new Error("secret body"), { code: "network" }));
  await minute();
  await minute();
  await minute();
  expect(named("recordStreamsPoll")).toEqual([
    { state: "failed", errorType: "network", consecutiveFailures: 1, rooms: 2 },
  ]);

  streams.mockResolvedValue(new Map());
  await minute();
  await minute();
  expect(named("recordStreamsPoll")).toEqual([
    { state: "failed", errorType: "network", consecutiveFailures: 1, rooms: 2 },
    { state: "recovered", consecutiveFailures: 3, rooms: 2 },
  ]);
  expect(JSON.stringify(named("recordStreamsPoll"))).not.toMatch(/secret body/);
});

it("reports a history load as a gap fill only when it is bounded by an earlier message", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const { telemetry, named, calls } = recordingTelemetry();
  const load = vi.fn(async () => ({ events: [{ id: "a" }, { id: "b" }], incomplete: false, truncated: false }));
  const { main } = await fixture({
    historyEnabled: true,
    twitchTelemetry: telemetry,
    twitchServices: {
      createAuth: auth.createAuth,
      createEventSub: transport.createEventSub,
      createHelix: () => ({}),
      createRecentMessages: () => ({ load }),
    },
  });
  const query = { broadcasterId: "201", login: "a_room", limit: 100 };
  await expect(main.twitch.history(query)).resolves.toMatchObject({ ok: false, reason: "unauthenticated" });
  await openRoom(main, auth);

  await main.twitch.history(query);
  expect(named("recordHistoryGapFill")).toEqual([]);

  await main.twitch.history({ ...query, after: 1_000, before: 31_000 });
  expect(named("recordHistoryGapFill")).toEqual([
    { broadcasterId: "201", outcome: "restored", restoredCount: 2, gapMs: 30_000 },
  ]);

  load.mockResolvedValueOnce({ events: [{ id: "a" }], incomplete: true, truncated: true });
  await main.twitch.history({ ...query, after: 1_000 });
  expect(named("recordHistoryGapFill").at(-1)).toEqual({
    broadcasterId: "201",
    outcome: "incomplete",
    restoredCount: 1,
    gapMs: undefined,
  });

  load.mockResolvedValueOnce({ events: Array(3).fill({ id: "a" }), incomplete: false, truncated: true });
  await main.twitch.history({ ...query, after: 1_000 });
  expect(named("recordHistoryGapFill").at(-1)).toMatchObject({ outcome: "truncated", restoredCount: 3 });

  load.mockRejectedValueOnce(Object.assign(new Error("https://recent-messages.example/secret"), { code: "timeout" }));
  await main.twitch.history({ ...query, after: 1_000, before: 2_000 });
  expect(named("recordHistoryGapFill").at(-1)).toEqual({ broadcasterId: "201", outcome: "timeout", gapMs: 1_000 });

  // A closed room, or history switched off, is a refusal rather than a failed gap fill.
  const before = named("recordHistoryGapFill").length;
  await main.twitch.history({ ...query, broadcasterId: "999", after: 1_000 });
  expect(named("recordHistoryGapFill")).toHaveLength(before);
  expect(JSON.stringify(calls)).not.toMatch(/a_room|recent-messages|secret/);
});

it("reports rooms released by a navigation or a lost renderer, and the first room list after it", async () => {
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const { telemetry, named } = recordingTelemetry();
  const { main } = await fixture({
    twitchTelemetry: telemetry,
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({}) },
  });
  await openRoom(main, auth, ["201", "202"]);

  main.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  main.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  expect(named("recordRoomsReleased")).toEqual([]);

  main.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  main.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(named("recordRoomsReleased")).toEqual([{ reason: "navigation", rooms: 2 }]);

  await main.twitch.setRooms(["201", "202", "203"]);
  expect(named("recordRoomsRestored").at(-1)).toEqual({ rooms: 3 });
  main.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  expect(named("recordRoomsReleased").at(-1)).toEqual({ reason: "renderer_gone", rooms: 3 });

  await main.twitch.setRooms(["201"]);
  main.webContents.emit("destroyed");
  expect(named("recordRoomsReleased").at(-1)).toEqual({ reason: "renderer_destroyed", rooms: 1 });
});

it("summarizes room health with counts only, and never the account, channel or auth detail", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => vi.useRealTimers());
  const auth = controlledAuth();
  const transport = controlledEventSub();
  const { api, main } = await fixture({
    twitchServices: { createAuth: auth.createAuth, createEventSub: transport.createEventSub, createHelix: () => ({}) },
  });
  expect(api.twitch.getHealthSummary()).toEqual({
    signedIn: false, authError: null, rooms: 0, ready: 0, reconnecting: 0, failed: 0, shards: 0, msSinceLastNotification: null,
  });

  await openRoom(main, auth, ["201", "202", "203", "204"]);
  const [current] = transport.transports;
  current.shardCount = () => 2;
  for (const [broadcasterId, state] of [["201", "connected"], ["202", "reconnecting"], ["203", "failed"], ["204", "connected"]]) {
    current.emit({ kind: "state", broadcasterId, state });
  }
  current.emit({ kind: "state", broadcasterId: "204", state: "disconnected" });
  current.emit({ kind: "notification", broadcasterId: "201", type: "channel.chat.message", event: { message: { text: "hi" } } });
  vi.advanceTimersByTime(4_500);
  const summary = api.twitch.getHealthSummary();
  expect(summary).toEqual({
    signedIn: true, authError: null, rooms: 4, ready: 1, reconnecting: 1, failed: 1, shards: 2, msSinceLastNotification: 4_500,
  });
  expect(JSON.stringify(summary)).not.toMatch(/first_user|"101"|201|hi/);

  auth.change({ account: null, error: "session_expired" });
  expect(api.twitch.getHealthSummary()).toMatchObject({ signedIn: false, authError: "session_expired" });
  auth.change({ error: "Bad token: abc123!" });
  expect(api.twitch.getHealthSummary().authError).toBeNull();
});
