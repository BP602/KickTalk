import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import { startTwitchModeration, twitchModerationFailure } from "../src/renderer/src/providers/twitchModeration";
import { openTwitchUserCard } from "../src/renderer/src/utils/twitchUserCard";
import TwitchUserCard from "../src/renderer/src/components/Dialogs/TwitchUserCard";
import { AccountsSection } from "../src/renderer/src/components/Dialogs/Settings/Sections/Accounts";

vi.mock("../src/renderer/src/components/Messages/ModActions", () => ({ default: () => null }));
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({}) }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));

const ROOM = { id: "twitch:42", platform: "twitch", broadcasterId: "42", username: "twitch_room", displayName: "Twitch Room" };
const ACCOUNT = { id: "7", login: "twitch_viewer" };
const STATUS = { configured: true, account: ACCOUNT, pending: false, elevated: false, moderation: true };
const SESSION = "123e4567-e89b-42d3-a456-426614174000";
const ALICE = { id: "twitch:13", username: "alice", displayName: "Alice", identity: { color: "#123456" } };
const settings = { chatrooms: { eventVisibility: {} }, general: { timestampFormat: "disabled" }, moderation: {}, sevenTV: {} };

const setStatus = (patch = {}, moderated = { accountId: ACCOUNT.id, ids: ["42"] }) =>
  useChatStore.setState({
    chatrooms: [ROOM],
    messages: {},
    twitchStatus: { ...STATUS, ...patch },
    twitchModeratedRooms: moderated,
  });

let bridge;

beforeEach(() => {
  localStorage.clear();
  bridge = { moderate: vi.fn(async () => ({ ok: true })) };
  window.app = { twitch: bridge };
  setStatus();
});

afterEach(() => {
  cleanup();
  delete window.app;
  localStorage.clear();
});

it("allows moderating only the account's own room and rooms its own list names, and only with the opt-in on", () => {
  const can = (roomId) => useChatStore.getState().canModerateTwitch(roomId);
  expect(can("twitch:42")).toBe(true);
  expect(can("twitch:7")).toBe(true);
  expect(can("twitch:99")).toBe(false);
  expect(can("42")).toBe(false);
  expect(can(undefined)).toBe(false);
  expect(can("kick:42")).toBe(false);

  // A list read for another account says nothing about this one.
  setStatus({}, { accountId: "8", ids: ["42", "99"] });
  expect(can("twitch:42")).toBe(false);
  expect(can("twitch:7")).toBe(true);

  setStatus({ moderation: false });
  expect(can("twitch:42")).toBe(false);
  expect(can("twitch:7")).toBe(false);
  setStatus({ moderation: undefined });
  expect(can("twitch:7")).toBe(false);
  setStatus({ account: null });
  expect(can("twitch:7")).toBe(false);
  expect(can("twitch:42")).toBe(false);
});

it("sends the action as the signed-in account and answers with a reason, never Twitch's text", async () => {
  const { twitchModerate } = useChatStore.getState();
  await expect(twitchModerate({ roomId: "twitch:42", action: "timeout", userId: "twitch:13", duration: 600, reason: "spam" }))
    .resolves.toEqual({ ok: true });
  await expect(twitchModerate({ roomId: "twitch:42", action: "delete", messageId: "m1" })).resolves.toEqual({ ok: true });
  await expect(twitchModerate({ roomId: "twitch:7", action: "unban", userId: "13" })).resolves.toEqual({ ok: true });
  expect(bridge.moderate.mock.calls.map(([payload]) => payload)).toEqual([
    { accountId: "7", broadcasterId: "42", action: "timeout", userId: "13", duration: 600, reason: "spam" },
    { accountId: "7", broadcasterId: "42", action: "delete", messageId: "m1" },
    { accountId: "7", broadcasterId: "7", action: "unban", userId: "13" },
  ]);

  bridge.moderate.mockResolvedValueOnce({ ok: false, reason: "already_banned" });
  await expect(twitchModerate({ roomId: "twitch:42", action: "ban", userId: "13" })).resolves.toEqual({
    ok: false,
    reason: "already_banned",
  });
  bridge.moderate.mockResolvedValueOnce({ ok: false, reason: { message: "private" } });
  await expect(twitchModerate({ roomId: "twitch:42", action: "ban", userId: "13" })).resolves.toEqual({
    ok: false,
    reason: "uncertain",
  });
  bridge.moderate.mockRejectedValueOnce(new Error("IPC unavailable"));
  await expect(twitchModerate({ roomId: "twitch:42", action: "ban", userId: "13" })).resolves.toEqual({
    ok: false,
    reason: "uncertain",
  });
});

it("refuses before asking main when it is signed out, opted out, not a moderator there, or the request is malformed", async () => {
  const { twitchModerate } = useChatStore.getState();
  const ban = { roomId: "twitch:42", action: "ban", userId: "13" };

  await expect(twitchModerate({ ...ban, roomId: "twitch:99" })).resolves.toEqual({ ok: false, reason: "not_moderator" });
  await expect(twitchModerate({ ...ban, roomId: "42" })).resolves.toEqual({ ok: false, reason: "invalid_request" });
  await expect(twitchModerate({ ...ban, action: "clear" })).resolves.toEqual({ ok: false, reason: "invalid_request" });
  await expect(twitchModerate()).resolves.toEqual({ ok: false, reason: "invalid_request" });
  setStatus({ moderation: false });
  await expect(twitchModerate(ban)).resolves.toEqual({ ok: false, reason: "moderation_off" });
  setStatus({ account: null });
  await expect(twitchModerate(ban)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  expect(bridge.moderate).not.toHaveBeenCalled();

  expect(twitchModerationFailure("not_moderator")).toBe("You are not a moderator here.");
  expect(twitchModerationFailure("anything else")).toBe(twitchModerationFailure("uncertain"));
});

it("follows the moderated channels main pushes, and an older read never overwrites a newer push", async () => {
  useChatStore.setState({ twitchModeratedRooms: { accountId: null, ids: [] } });
  let push;
  let read;
  bridge.onModeratedChanged = vi.fn((callback) => {
    push = callback;
    return vi.fn();
  });
  bridge.moderatedChannels = vi.fn(() => new Promise((done) => (read = done)));
  const stop = startTwitchModeration(useChatStore);

  act(() => push({ accountId: "7", ids: ["42"] }));
  expect(useChatStore.getState().twitchModeratedRooms).toEqual({ accountId: "7", ids: ["42"] });
  await act(async () => read({ accountId: null, ids: [] }));
  expect(useChatStore.getState().twitchModeratedRooms).toEqual({ accountId: "7", ids: ["42"] });

  // Malformed snapshots grant nothing.
  act(() => push({ accountId: "7", ids: ["42", "../x"] }));
  expect(useChatStore.getState().twitchModeratedRooms).toEqual({ accountId: null, ids: [] });
  act(() => push({ accountId: "7", ids: ["99"] }));
  expect(useChatStore.getState().twitchModeratedRooms).toEqual({ accountId: "7", ids: ["99"] });
  stop();
  expect(bridge.onModeratedChanged.mock.results[0].value).toHaveBeenCalledTimes(1);

  // With no push, the first read is applied.
  bridge.onModeratedChanged = vi.fn(() => () => {});
  bridge.moderatedChannels = vi.fn(async () => ({ accountId: "7", ids: ["42"] }));
  useChatStore.setState({ twitchModeratedRooms: { accountId: null, ids: [] } });
  await act(async () => {
    startTwitchModeration(useChatStore);
  });
  expect(useChatStore.getState().twitchModeratedRooms).toEqual({ accountId: "7", ids: ["42"] });
});

const card = (extra = {}) => ({
  platform: "twitch",
  sessionId: SESSION,
  chatroomId: ROOM.id,
  room: { username: ROOM.username, displayName: ROOM.displayName },
  sender: ALICE,
  badges: [],
  badgeMap: {},
  userStyle: null,
  emoteSets: [],
  logs: [],
  canMute: true,
  canModerate: true,
  muted: false,
  cords: [0, 0],
  ...extra,
});

function cardWindow(twitchModerate) {
  window.app.kick = { getUserChatroomInfo: vi.fn(), getSilenceUser: vi.fn(), getUnsilenceUser: vi.fn() };
  window.app.logs = { get: vi.fn() };
  window.app.userDialog = { pin: vi.fn(async () => {}), close: vi.fn(), twitchModerate };
}

it("shows the card's moderation controls only when the opener allows it, and sends the user's choice for this card", async () => {
  const twitchModerate = vi.fn(async () => ({ ok: true }));
  cardWindow(twitchModerate);
  const view = render(<TwitchUserCard card={card({ canModerate: false })} settings={settings} />);
  expect(view.queryByRole("group", { name: "Moderation" })).toBeNull();
  expect(view.queryByRole("button", { name: "Ban" })).toBeNull();

  view.rerender(<TwitchUserCard card={card()} settings={settings} />);
  expect(view.getByRole("group", { name: "Moderation" })).toBeTruthy();
  await act(async () => fireEvent.click(view.getByRole("button", { name: "5m" })));
  expect(twitchModerate).toHaveBeenLastCalledWith(SESSION, { action: "timeout", duration: 300 });
  expect(view.getByRole("status").textContent).toBe("Timeout accepted.");
  await act(async () => fireEvent.click(view.getByRole("button", { name: "1w" })));
  expect(twitchModerate).toHaveBeenLastCalledWith(SESSION, { action: "timeout", duration: 604_800 });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Unban" })));
  expect(twitchModerate).toHaveBeenLastCalledWith(SESSION, { action: "unban" });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Ban" })));
  expect(twitchModerate).toHaveBeenLastCalledWith(SESSION, { action: "ban" });
});

it("tells the user why a card action failed, and disables the controls while one is pending", async () => {
  let finish;
  const twitchModerate = vi
    .fn()
    .mockImplementationOnce(() => new Promise((done) => (finish = done)))
    .mockResolvedValueOnce({ ok: false, reason: "not_moderator" })
    .mockRejectedValueOnce(new Error("IPC unavailable"));
  cardWindow(twitchModerate);
  const view = render(<TwitchUserCard card={card()} settings={settings} />);

  await act(async () => fireEvent.click(view.getByRole("button", { name: "Ban" })));
  expect(view.getByRole("button", { name: "5m" }).disabled).toBe(true);
  expect(view.getAllByText("Banning…").length).toBeGreaterThan(0);
  fireEvent.click(view.getByRole("button", { name: "5m" }));
  expect(twitchModerate).toHaveBeenCalledTimes(1);

  await act(async () => finish({ ok: true }));
  expect(view.getByRole("status").textContent).toBe("Ban accepted.");
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Ban" })));
  expect(view.getByRole("alert").textContent).toBe("You are not a moderator here.");
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Unban" })));
  expect(view.getByRole("alert").textContent).toBe(twitchModerationFailure("uncertain"));
});

function openedCard() {
  const requests = [];
  const dialog = {
    open: vi.fn(async () => true),
    update: vi.fn(),
    invalidate: vi.fn(),
    onClosed: vi.fn(() => () => {}),
    onUpdate: vi.fn(() => () => {}),
    onTwitchMuteRequest: vi.fn(() => () => {}),
    onTwitchModerateRequest: vi.fn((callback) => {
      requests.push(callback);
      return () => requests.splice(requests.indexOf(callback), 1);
    }),
    twitchModerateResult: vi.fn(),
  };
  window.app.userDialog = dialog;
  const message = { id: "a1", chatroom_id: ROOM.id, type: "message", content: "hi", sender: ALICE, created_at: "2026-01-01T00:00:01.000Z" };
  expect(openTwitchUserCard({ message, room: ROOM, badges: {}, settings, point: [1, 2] })).toBe(true);
  const [{ sessionId, canModerate }] = dialog.open.mock.calls[0];
  return { dialog, requests, sessionId, canModerate };
}

it("opens the card with moderation only where the account may moderate, and runs its requests through the store", async () => {
  const { dialog, requests, sessionId, canModerate } = openedCard();
  expect(canModerate).toBe(true);
  expect(requests).toHaveLength(1);

  await act(async () => requests[0]({ sessionId, requestId: "r1", action: "timeout", duration: 600, reason: "spam" }));
  expect(bridge.moderate).toHaveBeenLastCalledWith({
    accountId: "7",
    broadcasterId: "42",
    action: "timeout",
    userId: "13",
    duration: 600,
    reason: "spam",
  });
  expect(dialog.twitchModerateResult).toHaveBeenLastCalledWith(sessionId, "r1", { ok: true });

  // A request for another session is not this card's.
  bridge.moderate.mockClear();
  await act(async () => requests[0]({ sessionId: "another", requestId: "r2", action: "ban" }));
  expect(bridge.moderate).not.toHaveBeenCalled();
  expect(dialog.twitchModerateResult).toHaveBeenCalledTimes(1);

  // The account changing ends the card, and a late request from it moderates nothing.
  const [late] = requests;
  setStatus({ account: { id: "8", login: "other" } });
  expect(requests).toEqual([]);
  await act(async () => late({ sessionId, requestId: "r3", action: "ban" }));
  expect(bridge.moderate).not.toHaveBeenCalled();
  expect(dialog.twitchModerateResult).toHaveBeenCalledTimes(1);

  setStatus({}, { accountId: ACCOUNT.id, ids: [] });
  expect(openedCard().canModerate).toBe(false);
});

it("lets the user turn Moderation actions on and off in Accounts, and reports a failure", async () => {
  const base = { configured: true, account: ACCOUNT, elevated: false, moderation: false };
  let update;
  bridge.status = async () => base;
  bridge.onStatus = (callback) => {
    update = callback;
    return () => {};
  };
  bridge.setModeration = vi
    .fn()
    .mockResolvedValueOnce({ ...base, pending: true })
    .mockResolvedValueOnce(base)
    .mockRejectedValueOnce(new Error("IPC unavailable"));
  bridge.setElevated = vi.fn();
  const view = render(<AccountsSection onChange={vi.fn()} />);
  const toggle = await view.findByLabelText("Moderation actions");
  await act(async () => fireEvent.click(toggle));
  expect(bridge.setModeration).toHaveBeenLastCalledWith(true);
  expect(bridge.setElevated).not.toHaveBeenCalled();
  expect(toggle.disabled).toBe(true);
  expect(view.getByText(/Finish signing in in your browser/)).toBeTruthy();
  act(() => update({ ...base, moderation: true }));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => fireEvent.click(toggle));
  expect(bridge.setModeration).toHaveBeenLastCalledWith(false);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => fireEvent.click(toggle));
  expect(view.getByRole("alert").textContent).toMatch(/Twitch/);
});
