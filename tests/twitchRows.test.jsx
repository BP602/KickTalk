import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { Profiler } from "react";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import useCosmeticsStore from "../src/renderer/src/providers/CosmeticsProvider";
import { twitchCardRows } from "../src/renderer/src/utils/twitchCardRows";
import { startTwitch } from "../src/renderer/src/providers/twitchSlice";
import { ComposerIdentityContext } from "../src/renderer/src/components/Chat/composerIdentity";
import PlatformComposer from "../src/renderer/src/components/Chat/PlatformComposer";
import Mentions from "../src/renderer/src/components/Dialogs/Mentions";
import TwitchUserCard from "../src/renderer/src/components/Dialogs/TwitchUserCard";
import User from "../src/renderer/src/components/Dialogs/User";
import MessagesHandler from "../src/renderer/src/components/Messages/MessagesHandler";
import TwitchMessage, { twitchMenuSections } from "../src/renderer/src/components/Messages/TwitchMessage";
import TwitchHeader from "../src/renderer/src/components/Chat/TwitchHeader";
import TwitchInput from "../src/renderer/src/components/Chat/TwitchInput";
import { AccountsSection } from "../src/renderer/src/components/Dialogs/Settings/Sections/Accounts";

vi.mock("../src/renderer/src/components/Messages/ModActions", () => ({ default: () => null }));
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({}) }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  MessageParser: ({ message }) => message.content,
}));
// jsdom cannot measure a scroll viewport; render all items with the real row renderer.
vi.mock("react-virtuoso", async () => {
  const { Fragment, createElement, forwardRef } = await import("react");
  return {
    Virtuoso: forwardRef(({ data, itemContent, computeItemKey }, _ref) =>
      data.map((item, index) =>
        createElement(Fragment, { key: computeItemKey(index, item) }, itemContent(index, item)),
      ),
    ),
  };
});

const KICK = { id: 42, username: "kick_viewer", displayName: "Kick Room", slug: "kick_room" };
const TWITCH = {
  id: "twitch:42",
  platform: "twitch",
  broadcasterId: "42",
  username: "twitch_room",
  displayName: "Twitch Room",
  slug: "twitch_room",
};
const OTHER = { id: "twitch:99", platform: "twitch", broadcasterId: "99", username: "other_room" };
const PAIR = { kickId: KICK.id, twitchId: TWITCH.id, combined: true, target: "kick" };
const ACCOUNT = { id: "7", login: "twitch_viewer" };
const ALICE = { chatter_user_id: "13", chatter_user_login: "alice", chatter_user_name: "Alice" };
const SELF = { chatter_user_id: ACCOUNT.id, chatter_user_login: ACCOUNT.login, chatter_user_name: "Twitch Viewer" };
const TIMESTAMP = "2026-01-01T00:00:01.000Z";
const BADGE_URL = "https://static-cdn.jtvnw.net/badges/v1/test-vip/2";
const VIP = { set_id: "vip", id: "1", info: "" };
const EMPTY_ROWS = [];
const settings = {
  chatrooms: { eventVisibility: { subscriptions: false } },
  general: { timestampFormat: "disabled" },
  moderation: {},
  notifications: { background: true, backgroundRgba: "rgb(255, 0, 0)", phrases: ["check point"] },
  sevenTV: {},
};

let publish;
let stop;
let bridge;

beforeEach(async () => {
  localStorage.clear();
  useChatStore.setState({
    chatrooms: [KICK, TWITCH, OTHER],
    pairs: [PAIR],
    messages: {},
    mentions: {},
    twitchStates: {},
    twitchBadges: {},
    currentChatroomId: null,
    splitPaneChatrooms: [],
    currentUser: { id: 7, username: KICK.username },
    draftMessages: new Map(),
  });
  bridge = {
    status: async () => ({ configured: true, account: ACCOUNT }),
    onStatus: () => () => {},
    onEvent: (callback) => {
      publish = callback;
      return () => {};
    },
    setRooms: async () => {},
    resolve: async () => null,
    chatSettings: async () => null,
    badges: async (id) =>
      id === TWITCH.broadcasterId ? { "vip/1": BADGE_URL, "unsafe/1": "javascript:alert(1)" } : {},
    send: vi.fn(),
    history: async () => ({ ok: false, reason: "disabled" }),
  };
  window.app = {
    twitch: bridge,
    userDialog: { open: vi.fn() },
    reply: { open: vi.fn() },
    store: { get: async () => ({ enabled: true, sound: false }), onUpdate: () => () => {} },
  };
  await act(async () => {
    stop = startTwitch(useChatStore);
  });
});

afterEach(() => {
  cleanup();
  stop?.();
  delete window.app;
  localStorage.clear();
});

function eventSub(type, event, room = TWITCH, flags = {}) {
  publish({
    kind: "notification",
    broadcasterId: room.broadcasterId,
    type,
    event,
    timestamp: TIMESTAMP,
    ...flags,
  });
}

function notify(type, event, room) {
  eventSub(`channel.chat.${type}`, event, room);
}

function twitchChat(id, text, { room = TWITCH, sender = ALICE, fragments = [], ...extra } = {}) {
  notify("message", { message_id: id, ...sender, message: { text, fragments }, ...extra }, room);
}

function kickChat(id, content, userId = 13, chatroomId = KICK.id) {
  return {
    id,
    content,
    chatroom_id: chatroomId,
    created_at: TIMESTAMP,
    type: "message",
    metadata: {},
    sender: { id: userId, username: "kick_chatter", slug: "kick_chatter" },
  };
}

const ALICE_ROW = {
  platform: "twitch",
  chatroom_id: TWITCH.id,
  id: "stale",
  created_at: TIMESTAMP,
  arrival: 1,
  type: "message",
  content: "Plain line",
  fragments: [],
  badges: [],
  sender: { id: "twitch:13", username: "alice", displayName: "Alice", identity: { color: "" } },
};

function Timeline(props) {
  return (
    <MessagesHandler
      settings={settings}
      chatroomId={TWITCH.id}
      twitchRoom={TWITCH}
      slug={KICK.slug}
      username={KICK.username}
      userId={7}
      userChatroomInfo={{ is_moderator: true }}
      allStvEmotes={EMPTY_ROWS}
      subscriberBadges={EMPTY_ROWS}
      {...props}
    />
  );
}

function TwitchTimeline() {
  const messages = useChatStore((state) => state.messages[TWITCH.id] ?? EMPTY_ROWS);
  return <Timeline messages={messages} />;
}

it("renders native fragments, safe links, and the receiving Twitch room badge map", () => {
  twitchChat("rich", "Kappa invalid @twitch_viewer https://example.test/clip!", {
    color: "#123456",
    badges: [VIP, { set_id: "unknown", id: "1" }, { set_id: "unsafe", id: "1" }],
    fragments: [
      { type: "emote", text: "Kappa", emote: { id: "25" } },
      { type: "emote", text: "invalid", emote: { id: "../other" } },
      { type: "mention", text: "@twitch_viewer", mention: { user_id: ACCOUNT.id, user_login: ACCOUNT.login } },
      { type: "text", text: " https://example.test/clip!" },
    ],
  });

  const view = render(<TwitchTimeline />);
  const profile = view.getByRole("link", { name: "Alice" });
  expect(profile.href).toBe("https://www.twitch.tv/alice");
  expect(profile.style.color).toBe("rgb(18, 52, 86)");
  expect(view.getByRole("img", { name: "vip" }).src).toBe(BADGE_URL);
  const emote = view.getByRole("img", { name: "Kappa" });
  expect(emote.src).toBe("https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0");
  expect(emote.srcset).toContain("/25/default/dark/3.0 3x");
  expect(view.getAllByRole("img").map((img) => img.alt)).toEqual(["vip", "Kappa"]);
  expect(view.getByText("invalid", { exact: false })).toBeTruthy();
  expect(view.getByText("@twitch_viewer")).toBeTruthy();
  expect(view.getByRole("link", { name: "https://example.test/clip" }).href).toBe("https://example.test/clip");
});

it("renders native Twitch GIF fragments without rewriting their URL and keeps captions on failure", () => {
  const url = "https://media4.giphy.com/media/fixture/giphy.gif?cid=abc&rid=giphy.gif&ct=g";
  twitchChat("gif", "Before [Wave] after", {
    fragments: [
      { type: "text", text: "Before " },
      { type: "gif", text: "[Wave]", gif: { id: "fixture", url } },
      { type: "text", text: " after" },
    ],
  });
  const blocked = [
    "http://media4.giphy.com/media/fixture/giphy.gif",
    "https://media4.giphy.com.example.test/media/fixture/giphy.gif",
    "https://example.test@media4.giphy.com/media/fixture/giphy.gif",
    "https://media4.giphy.com:8443/media/fixture/giphy.gif",
    "https://127.0.0.1/media/fixture/giphy.gif",
  ];
  blocked.forEach((value, i) => twitchChat(`blocked-${i}`, "Blocked GIF", {
    fragments: [{ type: "gif", text: "Blocked GIF", gif: { url: value } }],
  }));
  const rows = useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={rows} />);
  const image = () => view.queryByRole("img", { name: "[Wave]" });
  expect(image()?.getAttribute("src")).toBe(url);
  expect(view.queryByText("[Wave]")).toBeNull();
  expect(view.getAllByText("Blocked GIF")).toHaveLength(blocked.length);
  expect(view.queryByRole("img", { name: "Blocked GIF" })).toBeNull();
  expect(image().parentElement.textContent).toMatch(/^Before\s+after$/);

  view.rerender(<Timeline messages={rows} settings={{ ...settings, general: { animateEmotes: false } }} />);
  expect(image()).toBeNull();
  expect(view.getByText("[Wave]")).toBeTruthy();
  view.rerender(<Timeline messages={rows} />);
  fireEvent.error(image());
  expect(image()).toBeNull();
  expect(view.getByText("[Wave]")).toBeTruthy();
});

it("applies live 7TV cosmetics once across linked accounts without sharing numeric IDs", () => {
  const initialCosmetics = useCosmeticsStore.getState();
  onTestFinished(() => useCosmeticsStore.setState(initialCosmetics));
  const handle = (type, object) => useChatStore.getState().handleStvMessage({ type, body: { object } });
  const badge = { kind: "BADGE", data: { id: "fixture-badge", title: "Fixture 7TV Badge", url: "https://example.test/badge.webp" } };
  const paint = { kind: "PAINT", data: { id: "fixture-paint", color: "#00ff00" } };
  const user = { id: "linked-stv-user", connections: [
    { platform: "TWITCH", id: ALICE.chatter_user_id, username: "alice" },
    { platform: "KICK", id: "9", username: "kick-alice" },
  ] };
  const badgeEntitlement = { kind: "BADGE", ref_id: badge.data.id, user };
  const paintEntitlement = { kind: "PAINT", ref_id: paint.data.id, user };
  twitchChat("stv", "With cosmetics", { color: "#123456", badges: [VIP] });
  twitchChat("same-as-kick", "No cosmetics", { sender: {
    chatter_user_id: "9", chatter_user_login: "kick_alice", chatter_user_name: "Unrelated",
  } });
  const messages = [kickChat("kick-linked", "Linked Kick row", 9), ...useChatStore.getState().messages[TWITCH.id]];
  const timeline = (props = {}) => <Timeline messages={messages} chatroomId={KICK.id} paired {...props} />;
  const view = render(timeline());
  const twitchRow = within(view.getByText("With cosmetics").closest('[data-platform="twitch"]'));
  const kickRow = within(view.getByText("Linked Kick row").closest(".chatMessageItem"));
  const profile = twitchRow.getByRole("link", { name: "Alice" });
  const kickName = kickRow.getByText("kick_chatter");
  expect(profile.style.color).toBe("rgb(18, 52, 86)");

  act(() => {
    handle("entitlement.create", badgeEntitlement);
    handle("cosmetic.create", badge);
    handle("cosmetic.create", paint);
    handle("entitlement.create", paintEntitlement);
  });
  const { getUserStyle, getPlatformUserStyle } = useCosmeticsStore.getState();
  const linked = getPlatformUserStyle("twitch:13");
  expect(getUserStyle("kick_alice").badge).toBe(linked.badge);
  expect(getPlatformUserStyle("kick:9").paint).toBe(linked.paint);
  expect(getPlatformUserStyle("kick:13")).toBeNull();
  expect(twitchRow.getByRole("img", { name: "Fixture 7TV Badge" }).src).toBe(badge.data.url);
  expect(kickRow.getByRole("img", { name: "Fixture 7TV Badge" }).src).toBe(badge.data.url);
  expect(twitchRow.getByRole("img", { name: "vip" }).src).toBe(BADGE_URL);
  expect(profile.classList.contains("chatMessageUsernamePaint")).toBe(true);
  expect(kickName.closest(".chatMessageUsername").classList.contains("chatMessageUsernamePaint")).toBe(true);
  expect(view.getByRole("link", { name: "Unrelated" }).classList.contains("chatMessageUsernamePaint")).toBe(false);

  const changed = vi.fn();
  const unsubscribe = useCosmeticsStore.subscribe(changed);
  onTestFinished(unsubscribe);
  act(() => {
    handle("cosmetic.create", badge);
    handle("entitlement.create", badgeEntitlement);
    handle("entitlement.create", paintEntitlement);
  });
  expect(changed).not.toHaveBeenCalled();
  expect(twitchRow.getAllByRole("img", { name: "Fixture 7TV Badge" })).toHaveLength(1);
  expect(kickRow.getAllByRole("img", { name: "Fixture 7TV Badge" })).toHaveLength(1);

  view.rerender(timeline({ settings: { ...settings, sevenTV: { paints: false, badges: false } } }));
  expect(view.queryByRole("img", { name: "Fixture 7TV Badge" })).toBeNull();
  expect(profile.style.color).toBe("rgb(18, 52, 86)");
  expect(view.getByRole("img", { name: "vip" })).toBeTruthy();
  view.rerender(timeline());
  expect(twitchRow.getByRole("img", { name: "Fixture 7TV Badge" })).toBeTruthy();

  act(() => handle("entitlement.delete", { ...badgeEntitlement, user: { id: user.id } }));
  expect(view.queryByRole("img", { name: "Fixture 7TV Badge" })).toBeNull();
  expect(getUserStyle("kick_alice").badge).toBeUndefined();
  expect(profile.classList.contains("chatMessageUsernamePaint")).toBe(true);

  act(() => handle("cosmetic.delete", paint));
  expect(profile.classList.contains("chatMessageUsernamePaint")).toBe(false);
  expect(profile.style.color).toBe("rgb(18, 52, 86)");
});

it("labels shared-chat replies by origin and replaces a removed parent with a deleted quote", () => {
  twitchChat("parent", "Original quote", { sender: SELF });
  twitchChat("reply", "Shared reply", {
    source_broadcaster_user_id: OTHER.broadcasterId,
    source_broadcaster_user_login: OTHER.username,
    source_message_id: "source-reply",
    reply: {
      parent_message_id: "parent",
      parent_message_body: "Original quote",
      parent_user_id: ACCOUNT.id,
      parent_user_name: "Twitch Viewer",
      parent_user_login: ACCOUNT.login,
    },
  });
  twitchChat("native", "Native chat", {
    source_broadcaster_user_id: TWITCH.broadcasterId,
    source_broadcaster_user_login: "old_channel_login",
  });
  const view = render(<TwitchTimeline />);
  const replyRow = within(view.getByText("Shared reply").closest('[data-platform="twitch"]'));
  expect(replyRow.getByText("@Twitch Viewer")).toBeTruthy();
  expect(replyRow.getByText("Original quote")).toBeTruthy();
  expect(replyRow.getByText("via other_room")).toBeTruthy();
  expect(view.queryByText("via old_channel_login")).toBeNull();

  act(() => notify("message_delete", { message_id: "parent" }));
  expect(replyRow.getByText("Original message deleted")).toBeTruthy();
  expect(view.queryByText("Original quote")).toBeNull();
});

it("highlights native Twitch mentions and custom phrases, not Kick names or the Twitch user’s own rows", () => {
  twitchChat("mention", "Hi @TWITCH_VIEWER!");
  twitchChat("kick-name", "@kick_viewer says hello");
  twitchChat("phrase", "A CHECK POINT");
  twitchChat("own", "Check point from me", { sender: SELF });
  notify("notification", { message_id: "notice", system_message: "Check point system notice" });

  const { container } = render(<TwitchTimeline />);
  expect(
    [...container.querySelectorAll('[data-platform="twitch"].highlighted')].map((row) => row.dataset.messageId),
  ).toEqual(["mention", "phrase"]);
});

it("opens a Twitch reply only in the originating composer and mutes locally without Kick actions", () => {
  twitchChat("parent", "Reply here");
  const view = render(
    <>
      <ComposerIdentityContext.Provider value="split:twitch:42">
        <TwitchTimeline />
      </ComposerIdentityContext.Provider>
      <div data-testid="main">
        <PlatformComposer chatroomId={TWITCH.id} twitchRoom={TWITCH} autoFocus={false} />
      </div>
      <div data-testid="split">
        <PlatformComposer chatroomId={TWITCH.id} twitchRoom={TWITCH} composerId="split:twitch:42" autoFocus={false} />
      </div>
    </>,
  );
  const row = within(view.getByText("Reply here").closest('[data-platform="twitch"]'));
  expect(row.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
    "Reply to Alice",
    "Copy Message",
    "Mute Alice locally",
  ]);
  fireEvent.click(row.getByRole("button", { name: "Reply to Alice" }));
  expect(within(view.getByTestId("split")).getByText("@alice")).toBeTruthy();
  expect(within(view.getByTestId("split")).getByRole("button", { name: "Cancel reply" })).toBeTruthy();
  expect(within(view.getByTestId("main")).queryByRole("button", { name: "Cancel reply" })).toBeNull();
  expect(window.app.reply.open).not.toHaveBeenCalled();
  expect(window.app.userDialog.open).not.toHaveBeenCalled();

  fireEvent.click(row.getByRole("button", { name: "Mute Alice locally" }));
  act(() => twitchChat("muted", "Later from Alice"));
  expect(view.queryByText("Reply here")).toBeNull();
  expect(view.queryByText("Later from Alice")).toBeNull();
  expect(view.queryByRole("button", { name: "Cancel reply" })).toBeNull();
});

it("warns about an uncertain Twitch send and offers copy without retry or reply", async () => {
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "network", uncertain: true });
  const view = render(<TwitchTimeline />);
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Unconfirmed chat");
  });

  const row = within(view.getByText("Unconfirmed chat").closest('[data-platform="twitch"]'));
  expect(row.getByRole("status").textContent).toBe("Twitch did not confirm this message. It may have been sent.");
  expect(row.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Copy message"]);

  // It may already be delivered, so not even a direct call sends it again.
  const [uncertain] = useChatStore.getState().messages[TWITCH.id];
  await act(async () => {
    expect(await useChatStore.getState().retryTwitchMessage(TWITCH.id, uncertain.id)).toEqual({ ok: false, reason: "not_failed" });
  });
  expect(bridge.send).toHaveBeenCalledTimes(1);
  expect(useChatStore.getState().messages[TWITCH.id]).toEqual([uncertain]);
});

it("explains a send Twitch dropped for a channel restriction, and keeps generic text for unknown reasons", async () => {
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "msg_verified_email" });
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "dropped" });
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "something_new" });
  const view = render(<TwitchTimeline />);
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Needs email");
    await useChatStore.getState().sendTwitch(TWITCH.id, "Plain drop");
    await useChatStore.getState().sendTwitch(TWITCH.id, "Unknown drop");
  });
  const status = (text) => within(view.getByText(text).closest('[data-platform="twitch"]')).getByRole("status").textContent;
  expect(status("Needs email")).toBe("This channel requires a verified email address. Verify it in Twitch security settings.");
  expect(status("Plain drop")).toBe("Twitch could not send this message. You can retry or copy it.");
  expect(status("Unknown drop")).toBe("Twitch could not send this message. You can retry or copy it.");
});

it("dims Recent Messages history rows like Kick's old rows and leaves live rows alone", () => {
  twitchChat("history", "From before", { color: "#123456" });
  twitchChat("live", "Just now");
  const [history, live] = useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={[{ ...history, is_old: true }, live]} />);
  const rowOf = (text) => view.getByText(text).closest('[data-platform="twitch"]');
  expect(rowOf("From before").classList.contains("old")).toBe(true);
  expect(rowOf("Just now").classList.contains("old")).toBe(false);

  // An old row that is also removed keeps both markers, as a Kick row does.
  const removed = { ...history, is_old: true, deleted: true };
  view.rerender(<Timeline messages={[removed, live]} />);
  expect([...rowOf("From before").classList]).toEqual(expect.arrayContaining(["old", "deleted"]));
});

it("retries a failed Twitch send once, in place of the failed row, with the same reply target", async () => {
  twitchChat("parent", "Original");
  const parent = useChatStore.getState().messages[TWITCH.id][0];
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "msg_ratelimit" });
  const view = render(<TwitchTimeline />);
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Second try", parent);
  });
  const failed = () => view.getByText("Second try").closest('[data-platform="twitch"]');
  expect(failed().dataset.state).toBe("failed");
  expect(within(failed()).getByRole("status").textContent).toBe("You are sending messages too quickly.");
  expect(bridge.send).toHaveBeenCalledTimes(1);

  let finish;
  bridge.send.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const retry = within(failed()).getByRole("button", { name: "Retry sending message" });
  expect(within(failed()).getByRole("button", { name: "Copy message" })).toBeTruthy();
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(bridge.send).toHaveBeenCalledTimes(2);
  expect(bridge.send.mock.calls[1][0]).toMatchObject({ text: "Second try", replyId: parent.id, broadcasterId: "42" });
  expect(view.getAllByText("Second try")).toHaveLength(1);
  expect(failed().dataset.state).toBe("pending");
  expect(within(failed()).queryByRole("button", { name: "Retry sending message" })).toBeNull();
  expect(failed().textContent).toContain("Original");

  await act(async () => finish({ ok: true, messageId: "echoed" }));
  expect(view.getAllByText("Second try")).toHaveLength(1);
  expect(failed().dataset.state).toBe("sent");
  expect(bridge.send).toHaveBeenCalledTimes(2);
});

it("keeps a failed send retryable with the new reason when its reply target is gone, without sending", async () => {
  twitchChat("parent", "Original");
  const parent = useChatStore.getState().messages[TWITCH.id][0];
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "network" });
  const view = render(<TwitchTimeline />);
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Late reply", parent);
  });
  act(() => {
    useChatStore.setState((state) => ({
      messages: { ...state.messages, [TWITCH.id]: state.messages[TWITCH.id].map((row) => (row.id === parent.id ? { ...row, deleted: true } : row)) },
    }));
  });
  const row = () => within(view.getByText("Late reply").closest('[data-platform="twitch"]'));
  await act(async () => fireEvent.click(row().getByRole("button", { name: "Retry sending message" })));
  expect(bridge.send).toHaveBeenCalledTimes(1);
  expect(row().getByRole("status").textContent).toBe("That message can no longer be replied to.");
  expect(useChatStore.getState().messages[TWITCH.id].filter((candidate) => candidate.content === "Late reply")).toHaveLength(1);
});

const CONTENT_REJECTIONS = ["msg_emoteonly", "msg_r9k", "msg_duplicate", "msg_bad_characters", "msg_rejected_mandatory", "too_long"];

// A split pane's timeline and composer next to the main pane's, so edits can be told apart by where they land.
function renderPanes() {
  const view = render(
    <>
      <ComposerIdentityContext.Provider value="split:twitch:42">
        <TwitchTimeline />
      </ComposerIdentityContext.Provider>
      <div data-testid="main">
        <PlatformComposer chatroomId={TWITCH.id} twitchRoom={TWITCH} autoFocus={false} />
      </div>
      <div data-testid="split">
        <PlatformComposer chatroomId={TWITCH.id} twitchRoom={TWITCH} composerId="split:twitch:42" autoFocus={false} />
      </div>
    </>,
  );
  const main = within(view.getByTestId("main"));
  const split = within(view.getByTestId("split"));
  const field = () => split.getByRole("textbox", { name: "Twitch message" });
  const rows = (state) => [...view.container.querySelectorAll(`[data-platform="twitch"][data-state="${state}"]`)];
  const own = (state, text) => rows(state).filter((row) => row.textContent.includes(text));
  const replyTo = (text) => {
    const parent = view.getByText(text).closest('[data-platform="twitch"]');
    fireEvent.click(within(parent).getByRole("button", { name: "Reply to Alice" }));
  };
  const type = (value) => fireEvent.change(field(), { target: { value } });
  const enter = () => act(async () => void fireEvent.keyDown(field(), { key: "Enter" }));
  return { main, split, field, rows, own, replyTo, type, enter };
}

it("offers Edit message instead of Retry on rows Twitch rejected for their content, and keeps Retry for transient failures", async () => {
  for (const reason of [...CONTENT_REJECTIONS, "msg_ratelimit"]) bridge.send.mockResolvedValueOnce({ ok: false, reason });
  const view = render(<TwitchTimeline />);
  await act(async () => {
    for (const reason of [...CONTENT_REJECTIONS, "msg_ratelimit"]) await useChatStore.getState().sendTwitch(TWITCH.id, `Text for ${reason}`);
  });
  const row = (reason) => within(view.getByText(`Text for ${reason}`).closest('[data-platform="twitch"]'));
  for (const reason of CONTENT_REJECTIONS) {
    expect(row(reason).getByRole("button", { name: "Edit message" })).toBeTruthy();
    expect(row(reason).getByRole("button", { name: "Copy message" })).toBeTruthy();
    expect(row(reason).queryByRole("button", { name: "Retry sending message" })).toBeNull();
  }
  expect(row("msg_ratelimit").getByRole("button", { name: "Retry sending message" })).toBeTruthy();
  expect(row("msg_ratelimit").queryByRole("button", { name: "Edit message" })).toBeNull();
});

it("edits a rejected reply in the originating composer and replaces the failed row only with a changed message", async () => {
  twitchChat("parent", "Parent line");
  const pane = renderPanes();
  pane.replyTo("Parent line");
  pane.type("Same text");
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "msg_duplicate" });
  await pane.enter();
  expect(bridge.send).toHaveBeenCalledTimes(1);
  const [failed] = pane.own("failed", "Same text");
  expect(pane.own("failed", "Same text")).toHaveLength(1);
  // The composer keeps the rejected draft and reply, as for any failed send.
  expect(pane.field().value).toBe("Same text");

  fireEvent.click(within(failed).getByRole("button", { name: "Edit message" }));
  expect(pane.field().value).toBe("Same text");
  expect(document.activeElement).toBe(pane.field());
  expect(pane.split.getByRole("button", { name: "Cancel edit" })).toBeTruthy();
  expect(pane.split.getByText("@alice")).toBeTruthy();
  // Normal drafts are shared by room, but the edit and reply target belong only to the split.
  expect(pane.main.queryByRole("button", { name: "Cancel edit" })).toBeNull();
  expect(pane.main.queryByRole("button", { name: "Cancel reply" })).toBeNull();
  expect(pane.own("failed", "Same text")).toHaveLength(1);

  // Opening the edit never sends, and neither does submitting the text unchanged.
  await pane.enter();
  expect(bridge.send).toHaveBeenCalledTimes(1);
  expect(pane.own("failed", "Same text")).toHaveLength(1);

  let finish;
  bridge.send.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  pane.type("Changed text");
  expect(pane.main.getByRole("textbox", { name: "Twitch message" }).value).toBe("Same text");
  await pane.enter();
  expect(bridge.send).toHaveBeenCalledTimes(2);
  expect(bridge.send.mock.calls[1][0]).toMatchObject({
    text: "Changed text",
    replyId: useChatStore.getState().messages[TWITCH.id][0].id,
    broadcasterId: "42",
  });
  await act(async () => finish({ ok: true, messageId: "corrected" }));

  expect(pane.rows("failed")).toHaveLength(0);
  expect(pane.own("failed", "Same text")).toHaveLength(0);
  expect(pane.own("sent", "Changed text")).toHaveLength(1);
  expect(pane.field().value).toBe("");
  expect(pane.split.queryByRole("button", { name: "Cancel reply" })).toBeNull();
  expect(pane.split.queryByRole("button", { name: "Cancel edit" })).toBeNull();
  expect(useChatStore.getState().draftMessages.get(TWITCH.id) ?? "").toBe("");
  expect(bridge.send).toHaveBeenCalledTimes(2);
});

it("never turns an edited reply into a top-level message when its parent disappears", async () => {
  twitchChat("parent", "Parent line");
  const [parent] = useChatStore.getState().messages[TWITCH.id];
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "msg_bad_characters" });
  await useChatStore.getState().sendTwitch(TWITCH.id, "Rejected reply", parent);
  const pane = renderPanes();
  fireEvent.click(within(pane.rows("failed")[0]).getByRole("button", { name: "Edit message" }));
  pane.type("Changed reply");
  act(() => notify("message_delete", { message_id: parent.id, target_user_id: "13" }));
  await pane.enter();
  expect(pane.split.getByRole("alert").textContent).toContain("no longer be replied to");
  expect(pane.field().value).toBe("Changed reply");
  expect(bridge.send).toHaveBeenCalledTimes(1);
});

it("restores an unrelated draft and reply when an edit is cancelled or corrected", async () => {
  twitchChat("parent", "Parent line");
  twitchChat("other", "Other parent");
  const [parent] = useChatStore.getState().messages[TWITCH.id];
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "msg_rejected_mandatory" });
  const pane = renderPanes();
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Rejected text", parent);
  });
  expect(pane.own("failed", "Rejected text")).toHaveLength(1);

  pane.replyTo("Other parent");
  pane.type("Unrelated draft");
  expect(pane.split.getByText("Other parent")).toBeTruthy();

  const edit = () => fireEvent.click(within(pane.own("failed", "Rejected text")[0]).getByRole("button", { name: "Edit message" }));
  edit();
  expect(pane.field().value).toBe("Rejected text");
  expect(document.activeElement).toBe(pane.field());
  expect(pane.split.getByText("Parent line")).toBeTruthy();
  expect(pane.split.queryByText("Other parent")).toBeNull();

  fireEvent.click(pane.split.getByRole("button", { name: "Cancel edit" }));
  expect(pane.field().value).toBe("Unrelated draft");
  expect(pane.split.getByText("Other parent")).toBeTruthy();
  expect(pane.split.queryByText("Parent line")).toBeNull();
  expect(pane.split.queryByRole("button", { name: "Cancel edit" })).toBeNull();
  expect(pane.own("failed", "Rejected text")).toHaveLength(1);
  expect(bridge.send).toHaveBeenCalledTimes(1);

  edit();
  bridge.send.mockResolvedValueOnce({ ok: true, messageId: "corrected" });
  pane.type("Corrected text");
  await pane.enter();
  expect(bridge.send.mock.calls[1][0]).toMatchObject({ text: "Corrected text", replyId: parent.id });
  expect(pane.rows("failed")).toHaveLength(0);
  expect(pane.own("sent", "Corrected text")).toHaveLength(1);
  expect(pane.field().value).toBe("Unrelated draft");
  expect(pane.split.getByText("Other parent")).toBeTruthy();
  expect(pane.split.queryByRole("button", { name: "Cancel edit" })).toBeNull();
  expect(bridge.send).toHaveBeenCalledTimes(2);
});

const menuItems = () => screen.queryAllByRole("menuitem").map((item) => item.textContent);

it("offers the Kick menu items that apply to a Twitch row, and none on removed rows", () => {
  twitchChat("a1", "Plain line");
  twitchChat("a2", "Gone line");
  const [plain, gone] = useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={[plain, { ...gone, deleted: true }]} />);
  const rowOf = (text) => view.getByText(text).closest('[data-platform="twitch"]');
  expect(rowOf("Gone line").classList.contains("deleted")).toBe(true);
  fireEvent.contextMenu(within(rowOf("Gone line")).getByRole("link", { name: "Alice" }));
  expect(screen.queryByRole("menu")).toBeNull();

  const open = window.open;
  window.open = vi.fn();
  onTestFinished(() => (window.open = open));
  fireEvent.contextMenu(within(rowOf("Plain line")).getByRole("link", { name: "Alice" }));
  expect(menuItems()).toEqual(["Copy Message", "Reply to Message", "Open User Card", "View Profile on Twitch", "Mute User"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "View Profile on Twitch" }));
  expect(window.open).toHaveBeenCalledWith("https://www.twitch.tv/alice", "_blank");
});

it("runs the menu's copy, reply, card and mute actions for the row, and unmutes a muted sender", async () => {
  userWindow();
  const write = vi.fn();
  Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
  twitchChat("a1", "Plain line");
  const view = render(
    <ComposerIdentityContext.Provider value="split:twitch:42">
      <TwitchTimeline />
      <PlatformComposer chatroomId={TWITCH.id} twitchRoom={TWITCH} composerId="split:twitch:42" autoFocus={false} />
    </ComposerIdentityContext.Provider>,
  );
  const link = () => within(view.container.querySelector('[data-platform="twitch"]')).getByRole("link", { name: "Alice" });
  const choose = (name) => {
    fireEvent.contextMenu(link(), { clientX: 30, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name }));
  };

  choose("Copy Message");
  expect(write).toHaveBeenCalledWith("Plain line");
  choose("Reply to Message");
  expect(view.getByRole("button", { name: "Cancel reply" })).toBeTruthy();
  choose("Open User Card");
  expect(window.app.userDialog.open).toHaveBeenCalledTimes(1);
  expect(window.app.userDialog.open.mock.calls[0][0]).toMatchObject({ sender: { id: "twitch:13" }, cords: [30, 40] });

  choose("Mute User");
  expect(useChatStore.getState().twitchMutedUsers.map((user) => user.id)).toEqual(["13"]);
  expect(view.queryByText("Plain line")).toBeNull();

  // Rows the mute left behind (Mentions, search) can still unmute: the menu follows the sender's muted state.
  const [stale] = [{ ...ALICE_ROW }];
  view.rerender(<Timeline messages={[stale]} />);
  fireEvent.contextMenu(link());
  expect(menuItems()).toContain("Unmute User");
  fireEvent.click(screen.getByRole("menuitem", { name: "Unmute User" }));
  expect(useChatStore.getState().twitchMutedUsers).toEqual([]);
});

it("does not rerender unaffected rows on mute-list replacement, and honors replaced or missing lists", () => {
  const renders = vi.fn();
  const view = render(
    <Profiler id="alice" onRender={renders}>
      <TwitchMessage message={ALICE_ROW} room={TWITCH} badges={{}} settings={settings} />
    </Profiler>,
  );
  const mounted = renders.mock.calls.length;

  // A replacement list for someone else, another platform or no list leaves this row's muted state, and its render, unchanged.
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "21", username: "Bob" }] }));
  act(() => useChatStore.setState({ twitchMutedUsers: undefined }));
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "kick:13", username: "Alice" }] }));
  expect(renders).toHaveBeenCalledTimes(mounted);

  // A replacement list that mutes the sender updates the open row menu; a replacement list without it unmutes again.
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "13", username: "Alice" }] }));
  expect(renders.mock.calls.length).toBeGreaterThan(mounted);
  fireEvent.contextMenu(view.getByRole("link", { name: "Alice" }));
  expect(menuItems()).toContain("Unmute User");
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  const muted = renders.mock.calls.length;
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "21", username: "Bob" }] }));
  expect(renders.mock.calls.length).toBeGreaterThan(muted);
  fireEvent.contextMenu(view.getByRole("link", { name: "Alice" }));
  expect(menuItems()).toContain("Mute User");
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  const unmuted = renders.mock.calls.length;
  act(() => useChatStore.setState({ twitchMutedUsers: undefined }));
  expect(renders).toHaveBeenCalledTimes(unmuted);
});

it("offers the emote links of the Twitch or 7TV emote under the pointer, and none elsewhere in the row", () => {
  const stv = { id: "stvemote1", name: "LocalEmote", flags: 0, file: { name: "1x.webp", width: 28, height: 28 } };
  useChatStore.setState({ twitchStvEmotes: { [TWITCH.id]: [{ emotes: [stv] }] } });
  twitchChat("a1", "Kappa LocalEmote words", {
    fragments: [
      { type: "emote", text: "Kappa", emote: { id: "25" } },
      { type: "text", text: " LocalEmote words" },
    ],
  });
  const view = render(<TwitchTimeline />);
  const open = window.open;
  window.open = vi.fn();
  onTestFinished(() => (window.open = open));

  fireEvent.contextMenu(view.getByAltText("Kappa"));
  expect(menuItems()).toEqual(["Copy Message", "Reply to Message", "Open Twitch Emote", "Open User Card", "View Profile on Twitch", "Mute User"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Open Twitch Emote" }));
  expect(window.open).toHaveBeenCalledWith("https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/3.0", "_blank");

  fireEvent.contextMenu(view.getByAltText("LocalEmote"));
  expect(menuItems()).toEqual(expect.arrayContaining(["Open Emote Links", "Copy Emote Links"]));
  expect(menuItems()).not.toContain("Open Twitch Emote");

  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.contextMenu(view.getByRole("link", { name: "Alice" }));
  expect(menuItems().some((label) => /Emote/.test(label))).toBe(false);
});

it("offers only copy and the profile on a row that is not sent, never reply or mute", async () => {
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "msg_slowmode" });
  const view = render(<TwitchTimeline />);
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Not sent", null);
  });
  fireEvent.contextMenu(view.getByText("Not sent"));
  expect(menuItems()).toContain("Copy Message");
  expect(menuItems()).not.toContain("Reply to Message");
  expect(menuItems()).not.toContain("Open User Card");
  expect(menuItems()).not.toContain("Mute User");
});

it("shows the shared hover cards for native Twitch emotes and badges, and keeps native titles in windows", () => {
  twitchChat("a1", "Kappa", { badges: [VIP], fragments: [{ type: "emote", text: "Kappa", emote: { id: "25" } }] });
  const view = render(<TwitchTimeline />);
  const emote = view.getByAltText("Kappa");
  expect(emote.hasAttribute("title")).toBe(false);
  expect(view.container.querySelector(".emoteTooltip")).toBeNull();

  fireEvent.mouseEnter(emote.closest(".twitchEmoteWrapper"), { clientX: 100, clientY: 100 });
  const card = view.container.querySelector(".tooltipItem");
  const cardImage = within(card).getByRole("img", { name: "Kappa" });
  expect(cardImage.src).toBe("https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/3.0");
  fireEvent.load(cardImage);
  expect(card.querySelector(".emoteTooltipPlatform").textContent).toBe("Twitch");
  fireEvent.mouseLeave(emote.closest(".twitchEmoteWrapper"));
  expect(view.container.querySelector(".tooltipItem")).toBeNull();

  const badge = view.getByRole("img", { name: "vip" });
  expect(badge.hasAttribute("title")).toBe(false);
  fireEvent.mouseEnter(badge.closest(".chatroomBadge"), { clientX: 10, clientY: 10 });
  expect(view.container.querySelector(".badgeTooltipPlatform").textContent).toBe("Twitch");
  fireEvent.mouseLeave(badge.closest(".chatroomBadge"));
  expect(view.container.querySelector(".badgeTooltipPlatform")).toBeNull();

  const [row] = useChatStore.getState().messages[TWITCH.id];
  const windowed = render(
    <TwitchMessage message={row} room={TWITCH} badges={{ "vip/1": BADGE_URL }} settings={settings} type="dialog" />,
  );
  const inWindow = within(windowed.container);
  expect(inWindow.getByAltText("Kappa").getAttribute("title")).toBe("Kappa");
  expect(inWindow.getByRole("img", { name: "vip" }).getAttribute("title")).toBe("vip");
  fireEvent.contextMenu(inWindow.getByRole("link", { name: "Alice" }));
  expect(screen.queryByRole("menu")).toBeNull();
});

it("shows the exact sent time and its age on the username, in the chat only", async () => {
  twitchChat("a1", "Plain line");
  const view = render(<TwitchTimeline />);
  const link = view.getByRole("link", { name: "Alice" });
  expect(link.hasAttribute("title")).toBe(false);
  fireEvent.focus(link);
  expect((await screen.findAllByText(/ · \d+ (sec|min|hr) ago|· \d+ days? ago/)).length).toBeGreaterThan(0);

  cleanup();
  const [row] = useChatStore.getState().messages[TWITCH.id];
  const windowed = render(<TwitchMessage message={row} room={TWITCH} badges={{}} settings={settings} type="dialog" />);
  fireEvent.focus(windowed.getByRole("link", { name: "Alice" }));
  expect(screen.queryAllByText(/ago/)).toHaveLength(0);
});

it("places moderation items in their own menu section only when moderation is enabled", () => {
  const actions = { copy: vi.fn(), reply: vi.fn(), openCard: vi.fn(), openProfile: vi.fn(), toggleMute: vi.fn() };
  const moderationItems = [{ id: "timeout", label: "Timeout User", onSelect: vi.fn() }];
  const labels = (sections) => sections.map((entries) => entries.map((entry) => entry.label));
  expect(labels(twitchMenuSections({ actions, emote: { type: "twitch", id: "25" }, moderationItems }))).toEqual([
    ["Copy Message", "Reply to Message"],
    ["Open Twitch Emote"],
    ["Open User Card", "View Profile on Twitch", "Mute User"],
  ]);
  expect(labels(twitchMenuSections({ actions, emote: { type: "twitch", id: "25" }, canModerate: true, moderationItems }))).toEqual([
    ["Copy Message", "Reply to Message"],
    ["Open Twitch Emote"],
    ["Timeout User"],
    ["Open User Card", "View Profile on Twitch", "Mute User"],
  ]);
});

// The signed-in account has opted in to moderation and moderates the Twitch room; `moderate` is main's bridge.
function asModerator(result = { ok: true }) {
  bridge.moderate = vi.fn(async () => result);
  useChatStore.setState((state) => ({
    twitchStatus: { ...state.twitchStatus, moderation: true },
    twitchModeratedRooms: { accountId: ACCOUNT.id, ids: [TWITCH.broadcasterId] },
  }));
}

const rowText = (view, text) => within(view.getByText(text).closest('[data-platform="twitch"]'));
const modSettings = { ...settings, moderation: { quickModTools: true } };

it("offers pin, delete, timeout and ban in the row menu only to a moderator, and sends them for the row's message and sender", async () => {
  twitchChat("a1", "Plain line");
  const view = render(<TwitchTimeline />);
  fireEvent.contextMenu(rowText(view, "Plain line").getByRole("link", { name: "Alice" }));
  expect(menuItems()).not.toEqual(expect.arrayContaining(["Delete Message"]));
  expect(menuItems()).not.toContain("Ban User");
  expect(menuItems()).not.toContain("Pin Message");
  expect(rowText(view, "Plain line").queryByRole("button", { name: "Pin Message" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  asModerator();
  const open = () => fireEvent.contextMenu(rowText(view, "Plain line").getByRole("link", { name: "Alice" }));
  open();
  expect(menuItems()).toEqual([
    "Copy Message",
    "Reply to Message",
    "Pin Message",
    "Delete Message",
    "Timeout User",
    "Ban User",
    "Open User Card",
    "View Profile on Twitch",
    "Mute User",
  ]);
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Pin Message" })));
  expect(bridge.moderate).toHaveBeenLastCalledWith({
    accountId: "7",
    broadcasterId: "42",
    action: "pin",
    messageId: "a1",
    duration: 1200,
  });
  expect(rowText(view, "Plain line").getByRole("status").textContent).toBe("Message pinned.");

  // Twitch deletes by message alone and refuses a delete that also names a user.
  open();
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete Message" })));
  expect(bridge.moderate).toHaveBeenLastCalledWith({
    accountId: "7",
    broadcasterId: "42",
    action: "delete",
    messageId: "a1",
  });
  expect(rowText(view, "Plain line").getByRole("status").textContent).toBe("Message deleted.");

  open();
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Ban User" })));
  expect(bridge.moderate).toHaveBeenLastCalledWith({ accountId: "7", broadcasterId: "42", action: "ban", userId: "13" });

  open();
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Timeout User" }), { key: "ArrowRight" });
  await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "5m" })));
  expect(bridge.moderate).toHaveBeenLastCalledWith({
    accountId: "7",
    broadcasterId: "42",
    action: "timeout",
    userId: "13",
    duration: 300,
  });
});

it("tells the moderator why Twitch refused, and keeps moderation off the broadcaster, own and unsent rows", async () => {
  twitchChat("a1", "Plain line");
  twitchChat("b1", "From the streamer", { sender: { chatter_user_id: "42", chatter_user_login: "twitch_room", chatter_user_name: "Streamer" } });
  twitchChat("o1", "From me", { sender: SELF });
  asModerator({ ok: false, reason: "not_moderator" });
  bridge.send.mockResolvedValueOnce({ ok: false, reason: "network" });
  await act(async () => {
    await useChatStore.getState().sendTwitch(TWITCH.id, "Not sent", null);
  });
  const view = render(<Timeline messages={useChatStore.getState().messages[TWITCH.id]} />);
  const menuOf = (text) => {
    fireEvent.contextMenu(view.getByText(text));
    const items = menuItems();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    return items;
  };
  for (const text of ["From the streamer", "From me", "Not sent"]) {
    expect(menuOf(text)).not.toContain("Ban User");
  }
  expect(menuOf("Plain line")).toContain("Ban User");
  // As on Kick, the moderator may pin the broadcaster's and their own sent messages, from the menu or the row.
  expect(menuOf("From the streamer")).toContain("Pin Message");
  expect(menuOf("From me")).toContain("Pin Message");
  expect(menuOf("Not sent")).not.toContain("Pin Message");
  expect(rowText(view, "Not sent").queryByRole("button", { name: "Pin Message" })).toBeNull();
  await act(async () => fireEvent.click(rowText(view, "From me").getByRole("button", { name: "Pin Message" })));
  expect(bridge.moderate).toHaveBeenLastCalledWith({
    accountId: "7",
    broadcasterId: "42",
    action: "pin",
    messageId: "o1",
    duration: 1200,
  });

  fireEvent.contextMenu(view.getByText("Plain line"));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Ban User" })));
  expect(rowText(view, "Plain line").getByRole("alert").textContent).toBe("You are not a moderator here.");
});

it("shows the quick moderation tools only with the setting on and the right to moderate, and runs them", async () => {
  twitchChat("a1", "Plain line");
  twitchChat("o1", "From me", { sender: SELF });
  const rows = useChatStore.getState().messages[TWITCH.id];
  const tools = (view, text) => rowText(view, text).queryByRole("button", { name: "Ban User" });

  asModerator();
  const off = render(<Timeline messages={rows} />);
  expect(tools(off, "Plain line")).toBeNull();
  off.unmount();

  const view = render(<Timeline messages={rows} settings={modSettings} />);
  expect(tools(view, "From me")).toBeNull();
  await act(async () => fireEvent.click(tools(view, "Plain line")));
  expect(bridge.moderate).toHaveBeenLastCalledWith({ accountId: "7", broadcasterId: "42", action: "ban", userId: "13" });
  await act(async () => fireEvent.click(rowText(view, "Plain line").getByRole("button", { name: "Unban User" })));
  expect(bridge.moderate).toHaveBeenLastCalledWith({ accountId: "7", broadcasterId: "42", action: "unban", userId: "13" });
  expect(rowText(view, "Plain line").getByRole("status").textContent).toBe("Unban accepted.");
  view.unmount();

  // Without the right to moderate the room the setting alone shows nothing.
  useChatStore.setState({ twitchModeratedRooms: { accountId: ACCOUNT.id, ids: [] }, twitchStatus: { ...useChatStore.getState().twitchStatus, account: { id: "8", login: "other" } } });
  const plain = render(<Timeline messages={rows} settings={modSettings} />);
  expect(tools(plain, "Plain line")).toBeNull();
});

it("keeps Twitch moderation tools out of windows outside the chat", () => {
  twitchChat("a1", "Plain line");
  asModerator();
  const [row] = useChatStore.getState().messages[TWITCH.id];
  const windowed = render(<TwitchMessage message={row} room={TWITCH} badges={{}} settings={modSettings} type="dialog" />);
  expect(windowed.queryByRole("button", { name: "Ban User" })).toBeNull();
});

it("keeps only the active rooms in a mixed timeline and labels both platforms without applying Kick filters to Twitch", () => {
  localStorage.setItem("silencedUsers", JSON.stringify({ data: [{ id: 13 }] }));
  twitchChat("same-id", "Paired Twitch chat");
  twitchChat("unpaired", "Wrong Twitch room", { room: OTHER });
  notify("notification", { message_id: "notice", system_message: "Native Twitch subscription" });
  const { messages } = useChatStore.getState();
  const mixed = [
    kickChat("same-id", "Paired Kick chat", 14),
    messages[TWITCH.id][0],
    messages[OTHER.id][0],
    kickChat("off-room", "Wrong Kick room", 14, 99),
    kickChat("silenced", "Silenced Kick chat"),
    {
      ...kickChat("sub", "Kick subscription", 14),
      type: "subscription",
      metadata: { username: "subscriber", months: 3 },
    },
    messages[TWITCH.id][1],
  ];
  const view = render(<Timeline messages={mixed} chatroomId={KICK.id} paired />);
  const rows = [...view.container.querySelectorAll("[data-source]")];
  expect(rows.map((row) => row.dataset.source)).toEqual(["kick", "twitch", "twitch"]);
  // The platform is announced to screen readers; the visible mark is the row's colored edge.
  expect(within(rows[0]).getByText("Kick:")).toBeTruthy();
  expect(within(rows[0]).getByText("Paired Kick chat")).toBeTruthy();
  expect(within(rows[1]).getByText("Twitch:")).toBeTruthy();
  expect(within(rows[1]).getByText("Paired Twitch chat")).toBeTruthy();
  expect(within(rows[2]).getByText("Native Twitch subscription")).toBeTruthy();

  view.rerender(<Timeline messages={mixed} />);
  expect(view.queryByText("Paired Kick chat")).toBeNull();
  expect(view.queryByText("Wrong Twitch room")).toBeNull();
  expect(view.getByText("Paired Twitch chat")).toBeTruthy();
  expect(view.queryByText("Twitch", { exact: true })).toBeNull();

  view.rerender(<Timeline messages={mixed} chatroomId={KICK.id} twitchRoom={undefined} />);
  expect(view.getByText("Paired Kick chat")).toBeTruthy();
  expect(view.queryByText("Paired Twitch chat")).toBeNull();
});

it("renders Twitch subs, raids, announcements and stream changes as event rows under the Chat Events settings", () => {
  notify("notification", {
    message_id: "resub",
    ...ALICE,
    notice_type: "resub",
    system_message: "Alice subscribed at Tier 1. They've subscribed for 3 months!",
    message: { text: "Love it", fragments: [] },
  });
  notify("notification", {
    message_id: "raid",
    chatter_user_id: "20",
    chatter_user_login: "raider",
    chatter_user_name: "Raider",
    notice_type: "raid",
    system_message: "5 raiders from Raider have joined!",
  });
  notify("notification", {
    message_id: "announce",
    ...ALICE,
    notice_type: "announcement",
    system_message: "",
    announcement: { color: "BLUE" },
    message: { text: "Stream at 5", fragments: [] },
  });
  publish({ kind: "stream", broadcasterId: TWITCH.broadcasterId, live: false });
  publish({ kind: "stream", broadcasterId: TWITCH.broadcasterId, live: true, title: "Back again", viewers: 3 });
  const rows = useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={rows} />);
  const event = (type) => view.container.querySelector(`[data-notice-type="${type}"]`);

  // The suite's settings hide subscriptions.
  expect(event("resub")).toBeNull();
  expect(event("raid").textContent).toBe("5 raiders from Raider have joined!");
  expect(within(event("raid")).getByRole("link", { name: "Raider" }).getAttribute("href")).toBe(
    "https://www.twitch.tv/raider",
  );
  expect(event("announcement").textContent).toBe("Announcement from AliceStream at 5");
  expect(event("stream_live").textContent).toBe("Twitch Room is now live: Back again");

  const shown = { ...settings, chatrooms: { eventVisibility: { raids: false, streamStatus: false } } };
  view.rerender(<Timeline messages={rows} settings={shown} />);
  expect(event("raid")).toBeNull();
  expect(event("stream_live")).toBeNull();
  expect(event("announcement")).not.toBeNull();
  expect(event("resub").textContent).toBe("Alice subscribed at Tier 1. They've subscribed for 3 months!Love it");
  expect(within(event("resub")).getByRole("link", { name: "Alice" }).getAttribute("href")).toBe(
    "https://www.twitch.tv/alice",
  );
});

it("filters Twitch mentions independently and opens their combined or separate room", () => {
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  onTestFinished(() => {
    if (descriptor) Object.defineProperty(Element.prototype, "scrollIntoView", descriptor);
    else delete Element.prototype.scrollIntoView;
  });

  eventSub("channel.chat.message", {
    message_id: "mention", ...ALICE, badges: [VIP],
    message: { text: "Twitch mention @twitch_viewer https://i.imgur.com/alert.png", fragments: [] },
  }, TWITCH, { timestamp: new Date().toISOString() });
  useChatStore.setState(({ mentions }) => ({
    mentions: {
      ...mentions,
      [KICK.id]: [
        {
          id: "mention",
          chatroomId: KICK.id,
          chatroomInfo: KICK,
          type: "mention",
          timestamp: TIMESTAMP,
          message: kickChat("mention", "Kick mention @kick_viewer"),
        },
      ],
    },
  }));
  const openRoom = vi.fn();
  const view = render(<Mentions setActiveChatroom={openRoom} settings={{ chatrooms: { linkPreviews: "off" } }} />);
  expect(view.getByText("#Twitch Room (Twitch)")).toBeTruthy();
  expect(view.container.querySelector('a[href="https://i.imgur.com/alert.png"]')).not.toBeNull();
  expect(view.container.querySelector(".linkPreview")).toBeNull();
  expect(view.getByText("Kick mention @kick_viewer")).toBeTruthy();
  expect(view.getByRole("img", { name: "vip" }).src).toBe(BADGE_URL);

  fireEvent.click(view.getByText("All Chatrooms"));
  fireEvent.click(view.getByText("Twitch Room (Twitch)"));
  expect(view.queryByText("Kick mention @kick_viewer")).toBeNull();
  expect(view.queryByRole("button", { name: "Reply to Alice" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Go to channel" }));
  expect(openRoom).toHaveBeenLastCalledWith(KICK.id);
  act(() => useChatStore.setState({ pairs: [{ ...PAIR, combined: false }] }));
  fireEvent.click(view.getByRole("button", { name: "Go to channel" }));
  expect(openRoom).toHaveBeenLastCalledWith(TWITCH.id);

  fireEvent.click(view.getByTitle("Clear all mentions"));
  expect(view.getByText("No mentions in this chatroom...")).toBeTruthy();
  act(() => useChatStore.setState({ chatrooms: [KICK, OTHER], pairs: [] }));
  expect(view.getByText("All Chatrooms")).toBeTruthy();
  expect(view.getByText("Kick mention @kick_viewer")).toBeTruthy();
});

it("adds Twitch cheer and reward labels on the chat message itself and respects Chat Events visibility", () => {
  twitchChat("enhanced", "Thanks for streaming!", {
    cheer: { bits: 42 }, message_type: "channel_points_highlighted", channel_points_custom_reward_id: "reward",
  });
  twitchChat("effect", "Effect", { message_type: "power_ups_message_effect" });
  twitchChat("emote", "Large emote", { message_type: "power_ups_gigantified_emote" });
  twitchChat("bypass", "Bypass", { message_type: "channel_points_sub_only" });
  const messages = () => useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={messages()} />);
  const row = view.getByText("Thanks for streaming!").closest("[data-message-id]");
  expect(row.classList.contains("twitchPointsHighlighted")).toBe(true);
  expect(within(row).getByText("Highlighted with channel points")).toBeTruthy();
  expect(within(row).getByText("42 Bits")).toBeTruthy();
  expect(within(row).getByText("Redeemed a channel-points reward")).toBeTruthy();
  expect(view.getByText("Power-up: message effect")).toBeTruthy();
  expect(view.getByText("Power-up: gigantified emote")).toBeTruthy();
  expect(view.getByText("Sub-only message (channel points)")).toBeTruthy();

  eventSub("channel.channel_points_custom_reward_redemption.add", {
    id: "redemption", user_id: "13", user_input: "Thanks for streaming!", reward: { id: "reward", title: "Celebration" },
  });
  view.rerender(<Timeline messages={messages()} />);
  expect(view.getAllByText("Redeemed Celebration")).toEqual([within(row).getByText("Redeemed Celebration")]);
  view.rerender(<Timeline messages={messages()} settings={{ ...settings, chatrooms: { eventVisibility: { rewards: false, cheers: false } } }} />);
  expect(view.queryByText("Redeemed Celebration")).toBeNull();
  expect(view.queryByText("42 Bits")).toBeNull();
  expect(row.classList.contains("twitchPointsHighlighted")).toBe(false);
  expect(view.getByText("Thanks for streaming!")).toBeTruthy();
});

it("keeps the link preview of a removed Kick or Twitch message", () => {
  const image = "https://i.imgur.com/point.png";
  twitchChat("moderated", `twitch shot ${image}`);
  notify("clear_user_messages", { target_user_id: "13", target_user_name: "Alice", target_user_login: "alice" });
  const messages = [
    { ...kickChat("kick-removed", `kick shot ${image}`), deleted: true },
    ...useChatStore.getState().messages[TWITCH.id],
  ];
  const view = render(<Timeline messages={messages} chatroomId={KICK.id} paired />);
  for (const text of [/twitch shot/, /kick shot/]) {
    const row = view.getByText(text).closest(".chatMessageItem");
    expect(row.classList.contains("deleted")).toBe(true);
    expect(row.querySelector(".linkPreviewImage img")?.getAttribute("src")).toBe(image);
  }
});

it("keeps a dimmed Twitch chat line without a removal notice by default", () => {
  twitchChat("moderated", "check point");
  notify("clear_user_messages", { target_user_id: "13", target_user_name: "Alice", target_user_login: "alice" });
  const messages = useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={messages} />);
  const notice = "Alice's messages were removed by a moderator";
  const chat = () => view.queryByText("check point")?.closest("[data-message-id]");
  expect(chat()?.classList.contains("deleted")).toBe(true);
  expect(chat()?.classList.contains("highlighted")).toBe(false);
  expect(within(chat()).queryByRole("button", { name: "Reply to Alice" })).toBeNull();
  expect(view.queryByText(notice)).toBeNull();

  view.rerender(<Timeline messages={messages} settings={{
    ...settings, chatrooms: { eventVisibility: { messageRemovals: true } },
  }} />);
  expect(chat()).toBeUndefined();
  expect(view.getByText(notice)).toBeTruthy();
});

it("filters Twitch event rows by category without hiding chat clear or AutoMod feedback", () => {
  notify("clear", {});
  notify("clear_user_messages", { target_user_id: "13", target_user_name: "Alice", target_user_login: "alice" });
  eventSub("channel.moderate", {
    action: "shared_chat_ban", moderator_user_name: "Mod", source_broadcaster_user_login: "other_room",
    shared_chat_ban: { user_name: "Bob", user_login: "bob" },
  });
  eventSub("channel.moderate", {
    action: "timeout", moderator_user_name: "Mod",
    timeout: { user_name: "Charlie", user_login: "charlie", expires_at: new Date(Date.parse(TIMESTAMP) + 60_000).toISOString() },
  });
  eventSub("channel.hype_train.begin", { id: "train", level: 1 });
  eventSub("channel.charity_campaign.start", { id: "charity", charity_name: "Test Fund" });
  eventSub("channel.ad_break.begin", { duration_seconds: 30 });
  eventSub("channel.shoutout.receive", { from_broadcaster_user_name: "Bob" });
  eventSub("channel.goal.begin", { id: "goal", description: "Subs", current_amount: 0, target_amount: 10 });
  eventSub("channel.channel_points_custom_reward_redemption.add", {
    id: "reward", user_id: "13", user_name: "Alice", user_login: "alice", user_input: "",
    reward: { id: "reward", title: "Stretch", cost: 50 },
  });
  notify("user_message_hold", { user_id: "7", message_id: "held", message: { text: "Own message", fragments: [] } });
  const messages = useChatStore.getState().messages[TWITCH.id];
  const view = render(<Timeline messages={messages} settings={{
    ...settings, chatrooms: { eventVisibility: { messageRemovals: true } },
  }} />);
  expect(view.getByText("Mod banned Bob").closest("[data-notice-type]").textContent).toBe("other_roomMod banned Bob");
  expect(view.getByText("Alice's messages were removed by a moderator")).toBeTruthy();
  expect(view.getByText("Your message is being held for review")).toBeTruthy();
  expect(view.getByText("Own message")).toBeTruthy();
  const setVisibility = (eventVisibility) =>
    view.rerender(<Timeline messages={messages} settings={{ ...settings, chatrooms: { eventVisibility } }} />);
  const removal = "Alice's messages were removed by a moderator";
  const timeout = /^Mod timed out Charlie/;

  setVisibility({ timeouts: false, messageRemovals: true });
  expect(view.queryByText(timeout)).toBeNull();
  expect(view.getByText(removal)).toBeTruthy();
  expect(view.getByText("Charlie's messages were removed by a moderator")).toBeTruthy();

  setVisibility({ messageRemovals: false });
  expect(view.queryByText(removal)).toBeNull();
  expect(view.getByText(timeout)).toBeTruthy();
  expect(view.queryByText("Charlie's messages were removed by a moderator")).toBeNull();
  expect(view.getByText("Mod banned Bob")).toBeTruthy();

  setVisibility(Object.fromEntries(
    ["bans", "timeouts", "messageRemovals", "hypeTrain", "charity", "ads", "shoutouts", "goalProgress", "rewards"]
      .map((key) => [key, false]),
  ));
  expect([...view.container.querySelectorAll("[data-platform=twitch]")].map((row) => row.textContent)).toEqual([
    "Chat was cleared by a moderator", "Your message is being held for reviewOwn message",
  ]);
});

it("shows Twitch chat modes on the composer without inserting mode-change rows", () => {
  eventSub("channel.chat_settings.update", { follower_mode: true, follower_mode_duration_minutes: 10, unique_chat_mode: true });
  const view = render(<TwitchInput room={TWITCH} showInfoBar />);
  const indicator = view.container.querySelector(".chatModeIndicator");
  fireEvent.focus(indicator);
  expect(view.getByText(/^Followers Only Mode \[/)).toBeTruthy();
  expect(view.getByText("Unique Chat Mode")).toBeTruthy();
  expect(useChatStore.getState().messages[TWITCH.id]).toBeUndefined();
});

it("shows display-only Twitch poll and prediction options and obeys their visibility settings", () => {
  const started = Date.now();
  const start = new Date(started).toISOString();
  const end = new Date(started + 10_000).toISOString();
  const announce = (type, event) => publish({
    kind: "notification", broadcasterId: TWITCH.broadcasterId, type, event: { started_at: start, ...event }, timestamp: start,
  });
  announce("channel.poll.begin", { id: "poll", title: "Chat poll", ends_at: end, choices: [{ id: "yes", title: "Good", votes: 4 }] });
  announce("channel.prediction.begin", {
    id: "prediction", title: "Twitch prediction", locks_at: end,
    outcomes: [{ id: "win", title: "Win", channel_points: 50 }, { id: "lose", title: "Lose", channel_points: 10 }],
  });
  const room = useChatStore.getState().chatrooms.find(({ id }) => id === TWITCH.id);
  const view = render(<TwitchHeader twitchRoom={room} settings={settings} />);
  expect(view.getByText("4 votes · 100%")).toBeTruthy();
  expect(view.getByText("Win").closest("button")).toBeNull();
  expect(view.getByText("Good").closest("button")).toBeNull();
  expect(view.queryByRole("button", { name: /^(vote|bet)$/i })).toBeNull();
  expect(view.queryByText("Sign in to vote.")).toBeNull();
  view.rerender(<TwitchHeader twitchRoom={room} settings={{ ...settings, chatrooms: { eventVisibility: { polls: false, predictions: false } } }} />);
  expect(view.queryByText("Chat poll")).toBeNull();
  expect(view.queryByText("Twitch prediction")).toBeNull();
});

it("allows users to opt in and out of Twitch's extra permissions and displays errors", async () => {
  const base = { configured: true, account: ACCOUNT, elevated: false };
  let update;
  bridge.status = async () => base;
  bridge.onStatus = (callback) => {
    update = callback;
    return () => {};
  };
  bridge.setElevated = vi.fn()
    .mockResolvedValueOnce({ ...base, pending: true })
    .mockResolvedValueOnce(base)
    .mockRejectedValueOnce(new Error("IPC unavailable"));
  const view = render(<AccountsSection onChange={vi.fn()} />);
  const toggle = await view.findByLabelText("Streamer & moderator events");
  await act(async () => fireEvent.click(toggle));
  expect(bridge.setElevated).toHaveBeenLastCalledWith(true);
  expect(toggle.disabled).toBe(true);
  expect(view.getByText(/Finish signing in in your browser/)).toBeTruthy();
  act(() => update({ ...base, elevated: true }));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => fireEvent.click(toggle));
  expect(bridge.setElevated).toHaveBeenLastCalledWith(false);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => fireEvent.click(toggle));
  expect(view.getByRole("alert").textContent).toContain("could not change Twitch event permissions");
});

const BOB = { chatter_user_id: "21", chatter_user_login: "bob", chatter_user_name: "Bob" };
const ALICE_QUOTE = {
  parent_message_id: "a1",
  parent_message_body: "alice one",
  parent_user_id: ALICE.chatter_user_id,
  parent_user_login: "alice",
  parent_user_name: "Alice",
};
const BOB_QUOTE = {
  parent_message_id: "b1",
  parent_message_body: "bob one",
  parent_user_id: BOB.chatter_user_id,
  parent_user_login: "bob",
  parent_user_name: "Bob",
};
const CARD_SESSION = "11111111-2222-4333-8444-555555555555";
const hideRemovals = { ...settings, chatrooms: { eventVisibility: { messageRemovals: true } } };

// A stand-in for the native user window: what the main window sends it, and the callbacks it hands back to main.
function userWindow(opened) {
  const closed = new Set();
  const dialog = {
    open: vi.fn(async () => opened),
    update: vi.fn(),
    invalidate: vi.fn(),
    onClosed: vi.fn((callback) => {
      closed.add(callback);
      return () => closed.delete(callback);
    }),
    onUpdate: vi.fn(() => () => {}),
    onTwitchMuteRequest: vi.fn(() => () => {}),
    onTwitchModerateRequest: vi.fn(() => () => {}),
    twitchModerateResult: vi.fn(),
    pin: vi.fn(async () => {}),
    close: vi.fn(),
  };
  window.app.userDialog = dialog;
  // A card left open would keep its store subscription into the next test.
  onTestFinished(() => [...closed].forEach((callback) => callback(dialog.open.mock.calls.at(-1)?.[0].sessionId)));
  return dialog;
}

function seedCardRows() {
  twitchChat("a1", "alice one");
  twitchChat("b1", "bob one", { sender: BOB });
  twitchChat("elsewhere", "alice elsewhere", { room: OTHER });
  twitchChat("b-reply", "bob quotes alice", { sender: BOB, reply: ALICE_QUOTE });
  twitchChat("a2", "alice two", { reply: BOB_QUOTE });
  const [alice] = useChatStore.getState().messages[TWITCH.id];
  useChatStore.setState((state) => ({
    messages: {
      ...state.messages,
      [TWITCH.id]: [
        ...state.messages[TWITCH.id],
        { ...alice, id: "twitch-pending:1", state: "pending", content: "alice pending" },
        { ...alice, id: "failed", state: "failed", content: "alice failed" },
      ],
    },
  }));
}

const aliceRows = () => twitchCardRows(useChatStore.getState().messages[TWITCH.id], TWITCH.id, "twitch:13", false);
const aliceLink = (view, id = "a1") =>
  within(view.container.querySelector(`[data-message-id="${id}"]`)).getByRole("link", { name: "Alice" });

function openAliceCard(dialog) {
  seedCardRows();
  const view = render(<TwitchTimeline />);
  fireEvent.click(aliceLink(view), { clientX: 120, clientY: 80 });
  return { view, sessionId: dialog.open.mock.calls[0][0].sessionId };
}

function aliceCard(logs, extra = {}) {
  return {
    platform: "twitch",
    sessionId: CARD_SESSION,
    chatroomId: TWITCH.id,
    room: { username: TWITCH.username, displayName: TWITCH.displayName },
    sender: { id: "twitch:13", username: "alice", displayName: "Alice", identity: { color: "#123456" } },
    badges: [VIP],
    badgeMap: { "vip/1": BADGE_URL },
    userStyle: null,
    emoteSets: [],
    logs,
    canMute: true,
    canModerate: false,
    muted: false,
    cords: [0, 0],
    ...extra,
  };
}

it("opens the sender's card on a plain username click with only this room's sent messages of that sender", () => {
  const dialog = userWindow();
  seedCardRows();
  expect(useChatStore.getState().messages[OTHER.id]).toHaveLength(1);
  const view = render(<TwitchTimeline />);
  const link = aliceLink(view);
  expect(link.getAttribute("aria-haspopup")).toBe("dialog");
  expect(link.getAttribute("href")).toBe("https://www.twitch.tv/alice");

  expect(fireEvent.click(link, { clientX: 120, clientY: 80 })).toBe(false);
  expect(dialog.open).toHaveBeenCalledTimes(1);
  const [payload] = dialog.open.mock.calls[0];
  expect(payload).toMatchObject({
    platform: "twitch",
    chatroomId: TWITCH.id,
    accountId: ACCOUNT.id,
    room: { username: "twitch_room", displayName: "Twitch Room" },
    sender: { id: "twitch:13", username: "alice", displayName: "Alice" },
    cords: [120, 80],
  });
  expect(payload.sessionId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(payload.logs.map((row) => row.content)).toEqual(["alice one", "alice two"]);
  expect(within(view.container.querySelector('[data-message-id="a1"]')).getAllByRole("button")
    .map((button) => button.getAttribute("aria-label"))).toEqual(["Reply to Alice", "Copy Message", "Mute Alice locally"]);
});

it("leaves modified and middle clicks as links, and opens nothing from Mentions rows, detached rows or without a Twitch account", () => {
  const dialog = userWindow();
  seedCardRows();
  const view = render(<TwitchTimeline />);
  const link = aliceLink(view);
  expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
  expect(fireEvent.click(link, { metaKey: true })).toBe(true);
  expect(fireEvent.click(link, { shiftKey: true })).toBe(true);
  expect(fireEvent.click(link, { button: 1 })).toBe(true);
  expect(dialog.open).not.toHaveBeenCalled();
  view.unmount();

  const row = aliceRows()[0];
  const alone = (props) => {
    const rendered = render(<TwitchMessage message={row} room={TWITCH} badges={{}} settings={settings} {...props} />);
    const profile = rendered.getByRole("link", { name: "Alice" });
    expect(profile.getAttribute("aria-haspopup")).toBeNull();
    expect(fireEvent.click(profile)).toBe(true);
    rendered.unmount();
  };
  alone({ type: "dialog" });
  alone({ type: "dialog", detached: { emoteSets: [], userStyle: null } });
  act(() => useChatStore.setState({ twitchStatus: { configured: true, account: null } }));
  alone({});
  expect(dialog.open).not.toHaveBeenCalled();
});

it("pushes a card update only when the sender's retained rows change", () => {
  const dialog = userWindow();
  const { sessionId } = openAliceCard(dialog);
  const contents = (call) => dialog.update.mock.calls[call][1].map((row) => row.content);

  act(() => twitchChat("b2", "bob two", { sender: BOB }));
  act(() => twitchChat("else2", "alice again elsewhere", { room: OTHER }));
  act(() => notify("notification", { message_id: "notice", system_message: "Someone subscribed" }));
  expect(dialog.update).not.toHaveBeenCalled();

  act(() => twitchChat("a3", "alice three"));
  expect(dialog.update).toHaveBeenCalledTimes(1);
  expect(dialog.update.mock.calls[0][0]).toBe(sessionId);
  expect(contents(0)).toEqual(["alice one", "alice two", "alice three"]);

  act(() => notify("message_delete", { message_id: "a1" }));
  expect(dialog.update).toHaveBeenCalledTimes(2);
  expect(contents(1)).toEqual(["alice two", "alice three"]);
  expect(dialog.invalidate).not.toHaveBeenCalled();
});

it("follows the sender's mute state across actual changes and replaced or missing lists", () => {
  const dialog = userWindow();
  useChatStore.setState({ twitchMutedUsers: undefined });
  const { sessionId } = openAliceCard(dialog);
  expect(dialog.open.mock.calls[0][0].muted).toBe(false);
  dialog.update.mockClear();

  // An unrelated replacement, another platform's same numeric id or a missing list leaves the card unmuted.
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "21", username: "Bob" }] }));
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "kick:13", username: "Alice" }] }));
  act(() => useChatStore.setState({ twitchMutedUsers: undefined }));
  expect(dialog.update).not.toHaveBeenCalled();

  // Actual mute and unmute flip the card once each; message-list updates from muting are ignored here.
  const mutedUpdates = () =>
    dialog.update.mock.calls.filter((call) => typeof call[2] === "boolean").map(([, logs, muted]) => [logs, muted]);
  act(() => void useChatStore.getState().muteTwitchUser("twitch:13", "Alice"));
  act(() => void useChatStore.getState().unmuteTwitchUser("twitch:13"));
  // Replaced lists do the same, and a missing list keeps it unmuted.
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "13", username: "Alice" }] }));
  act(() => useChatStore.setState({ twitchMutedUsers: [{ id: "21", username: "Bob" }] }));
  act(() => useChatStore.setState({ twitchMutedUsers: undefined }));
  expect(mutedUpdates()).toEqual([
    [undefined, true],
    [undefined, false],
    [undefined, true],
    [undefined, false],
  ]);
  expect(dialog.update.mock.calls.some((call) => call[0] !== sessionId)).toBe(false);
});

it("ends the card when the signed-in Twitch account changes", () => {
  const dialog = userWindow();
  const { sessionId } = openAliceCard(dialog);
  act(() => useChatStore.setState((state) => ({
    twitchStatus: { ...state.twitchStatus, account: { id: "8", login: "other_viewer" } },
  })));
  expect(dialog.invalidate.mock.calls).toEqual([[sessionId]]);
  act(() => twitchChat("a3", "alice three"));
  expect(dialog.update).not.toHaveBeenCalled();
  expect(dialog.invalidate).toHaveBeenCalledTimes(1);
});

it("ends the card when its room is removed", () => {
  const dialog = userWindow();
  const { sessionId } = openAliceCard(dialog);
  act(() => useChatStore.setState((state) => ({ chatrooms: state.chatrooms.filter((room) => room.id !== TWITCH.id) })));
  expect(dialog.invalidate.mock.calls).toEqual([[sessionId]]);
  expect(dialog.update).not.toHaveBeenCalled();
});

it("stops following the card once the window reports it closed", () => {
  const dialog = userWindow();
  const { sessionId } = openAliceCard(dialog);
  dialog.onClosed.mock.calls[0][0]("another-session");
  act(() => twitchChat("a3", "alice three"));
  expect(dialog.update).toHaveBeenCalledTimes(1);

  dialog.onClosed.mock.calls[0][0](sessionId);
  act(() => twitchChat("a4", "alice four"));
  expect(dialog.update).toHaveBeenCalledTimes(1);
  expect(dialog.invalidate).not.toHaveBeenCalled();
});

it("replaces the open card with the next sender's, and closes the previous card when main refuses the new one", async () => {
  const dialog = userWindow();
  seedCardRows();
  const view = render(<TwitchTimeline />);
  fireEvent.click(aliceLink(view));
  fireEvent.click(within(view.container.querySelector('[data-message-id="b1"]')).getByRole("link", { name: "Bob" }));
  expect(dialog.open).toHaveBeenCalledTimes(2);
  const [alice, bob] = dialog.open.mock.calls.map(([payload]) => payload);
  expect(bob.sender.id).toBe("twitch:21");
  expect(bob.logs.map((row) => row.content)).toEqual(["bob one", "bob quotes alice"]);

  act(() => twitchChat("a3", "alice three"));
  expect(dialog.update).not.toHaveBeenCalled();
  act(() => twitchChat("b3", "bob three", { sender: BOB }));
  expect(dialog.update.mock.calls.map(([id]) => id)).toEqual([bob.sessionId]);
  expect(alice.sessionId).not.toBe(bob.sessionId);

  // Main refusing a card leaves the window on the previous one, which this window no longer follows.
  dialog.open.mockResolvedValueOnce(false);
  await act(async () => {
    fireEvent.click(aliceLink(view));
  });
  expect(dialog.invalidate.mock.calls).toEqual([[bob.sessionId]]);
  act(() => twitchChat("a4", "alice four"));
  act(() => twitchChat("b4", "bob four", { sender: BOB }));
  expect(dialog.update).toHaveBeenCalledTimes(1);
  expect(dialog.invalidate).toHaveBeenCalledTimes(1);
});

it("renders the card as a read-only list of the retained rows, with its own actions and no Kick requests", async () => {
  seedCardRows();
  const removed = { ...aliceRows()[0], id: "gone", content: "removed line", deleted: true };
  const logs = [...aliceRows(), removed];
  const kick = { getUserChatroomInfo: vi.fn(), getSilenceUser: vi.fn(), getUnsilenceUser: vi.fn() };
  const dialog = { pin: vi.fn(async () => {}), close: vi.fn() };
  const writeText = vi.fn();
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  onTestFinished(() => {
    open.mockRestore();
    delete navigator.clipboard;
  });
  Object.assign(window.app, { kick, logs: { get: vi.fn() }, userDialog: dialog });

  const view = render(<TwitchUserCard card={aliceCard(logs)} settings={settings} />);
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Alice");
  expect(view.getByRole("img", { name: "vip" }).src).toBe(BADGE_URL);
  const region = view.getByRole("region", { name: "Recent Messages" });
  const texts = () => [...region.querySelectorAll("[data-message-id]")].map((row) => row.dataset.messageId);
  expect(texts()).toEqual(["a1", "a2", "gone"]);
  expect(region.querySelector(".userDialogMessagesCount").textContent).toBe("3");
  expect(region.querySelector('[data-message-id="gone"]').classList.contains("deleted")).toBe(true);
  // Rows are read only: no reply, copy or mute, and the username is only a link.
  expect(within(region).queryAllByRole("button")).toEqual([]);
  expect(fireEvent.click(within(region).getAllByRole("link", { name: "Alice" })[0])).toBe(true);

  view.rerender(<TwitchUserCard card={aliceCard(logs)} settings={hideRemovals} />);
  expect(texts()).toEqual(["a1", "a2"]);
  expect(region.querySelector(".userDialogMessagesCount").textContent).toBe("2");
  view.rerender(<TwitchUserCard card={aliceCard([])} settings={hideRemovals} />);
  expect(view.getByText("No messages from Alice seen yet.")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Copy username" }));
  expect(writeText).toHaveBeenCalledWith("alice");
  fireEvent.click(view.getByRole("button", { name: "Open on Twitch" }));
  expect(open).toHaveBeenCalledWith("https://www.twitch.tv/alice", "_blank", "noopener,noreferrer");
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Pin" })));
  expect(dialog.pin.mock.calls).toEqual([[false], [true]]);
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Unpin" })));
  expect(dialog.pin).toHaveBeenLastCalledWith(false);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(dialog.close).toHaveBeenCalledTimes(1);
  expect(kick.getUserChatroomInfo).not.toHaveBeenCalled();
  expect(kick.getSilenceUser).not.toHaveBeenCalled();
  expect(window.app.logs.get).not.toHaveBeenCalled();
});

it("renders detached rows from their own 7TV emotes and cosmetics, and honors the 7TV settings", () => {
  const stvEmote = { id: "stv-local", name: "LocalEmote", flags: 0, file: { name: "1x.webp", width: 28, height: 28 } };
  const userStyle = {
    badge: { id: "badge", title: "Card Badge", url: "https://example.test/badge.webp" },
    paint: { id: "paint", backgroundImage: "linear-gradient(red, blue)", shadows: null },
  };
  twitchChat("a1", "LocalEmote hi", { fragments: [{ type: "text", text: "LocalEmote hi", emote: null }] });
  const detached = { emoteSets: [{ emotes: [stvEmote] }], userStyle };
  const [row] = aliceRows();
  const show = (props) => (
    <TwitchMessage message={row} room={TWITCH} badges={{}} settings={settings} type="dialog" {...props} />
  );

  // The store knows neither the emote nor the cosmetics, so only the detached data can supply them.
  const plain = render(show());
  expect(plain.queryByAltText("LocalEmote")).toBeNull();
  expect(plain.queryByRole("img", { name: "Card Badge" })).toBeNull();
  plain.unmount();

  const view = render(show({ detached }));
  expect(view.getByAltText("LocalEmote")).toBeTruthy();
  expect(view.getByRole("img", { name: "Card Badge" }).src).toBe(userStyle.badge.url);
  expect(view.getByRole("link", { name: "Alice" }).classList.contains("chatMessageUsernamePaint")).toBe(true);

  view.rerender(show({ detached, settings: { ...settings, sevenTV: { emotes: false, badges: false, paints: false } } }));
  expect(view.queryByAltText("LocalEmote")).toBeNull();
  expect(view.queryByRole("img", { name: "Card Badge" })).toBeNull();
  expect(view.getByRole("link", { name: "Alice" }).classList.contains("chatMessageUsernamePaint")).toBe(false);
});

it("shows a Twitch card in the user window, follows its updates, and keeps a late Kick load from replacing it", async () => {
  seedCardRows();
  let deliver;
  let push;
  let finishLogs;
  const dialog = {
    onData: (callback) => {
      deliver = callback;
      return () => {};
    },
    onUpdate: (callback) => {
      push = callback;
      return () => {};
    },
    pin: vi.fn(async () => {}),
    close: vi.fn(),
    setTwitchMuted: vi.fn(async () => false),
  };
  Object.assign(window.app, {
    store: { get: async () => ({}) },
    logs: { get: vi.fn(() => new Promise((resolve) => (finishLogs = resolve))), onUpdate: () => () => {} },
    kick: { getUserChatroomInfo: vi.fn(async () => ({ data: {} })) },
    userDialog: dialog,
  });
  const kickOpen = { sender: { id: 7, username: "kick_viewer", slug: "kick-viewer" }, chatroomId: KICK.id, pinned: false,
    userStyle: null, cords: [0, 0], subscriberBadges: [], userChatroomInfo: {} };

  const view = render(<User />);
  let lateKick;
  await act(async () => {
    lateKick = deliver(kickOpen);
  });
  const foreign = { ...aliceRows()[0], id: "foreign", chatroom_id: OTHER.id, content: "other room line" };
  await act(async () => deliver(aliceCard([...useChatStore.getState().messages[TWITCH.id], foreign])));

  const region = () => view.queryByRole("region", { name: "Recent Messages" });
  const shown = () => [...region().querySelectorAll("[data-message-id]")].map((row) => row.dataset.messageId);
  expect(shown()).toEqual(["a1", "a2"]);
  expect(dialog.pin).toHaveBeenCalledWith(false);

  await act(async () => {
    finishLogs([]);
    await lateKick;
  });
  expect(window.app.kick.getUserChatroomInfo).not.toHaveBeenCalled();
  expect(shown()).toEqual(["a1", "a2"]);

  const [alice] = aliceRows();
  const next = { ...alice, id: "a3", content: "alice three" };
  const bobRow = { ...alice, id: "b9", sender: { ...alice.sender, id: "twitch:21" } };
  act(() => push({ sessionId: "another-session", logs: [next] }));
  expect(shown()).toEqual(["a1", "a2"]);
  act(() => push({ sessionId: CARD_SESSION, logs: [alice, next, bobRow] }));
  expect(shown()).toEqual(["a1", "a3"]);

  await act(async () => fireEvent.click(view.getByRole("button", { name: "Mute", exact: true })));
  expect(dialog.setTwitchMuted).toHaveBeenCalledWith(CARD_SESSION, true);
  expect(view.getByRole("alert").textContent).toBe("Couldn’t mute this user.");
  act(() => push({ sessionId: "another-session", muted: true }));
  expect(view.queryByRole("button", { name: "Unmute", exact: true })).toBeNull();
  act(() => push({ sessionId: CARD_SESSION, muted: true }));
  expect(view.getByRole("button", { name: "Unmute", exact: true })).toBeTruthy();
  expect(shown()).toEqual(["a1", "a3"]);

  fireEvent.keyDown(window, { key: "Escape" });
  expect(dialog.close).toHaveBeenCalledTimes(1);

  window.app.logs.get.mockResolvedValueOnce([]);
  await act(async () => deliver({ ...kickOpen, fetchedUser: { id: 7, username: "kick_viewer" } }));
  expect(region()).toBeNull();
  expect(view.getByRole("button", { name: "Open channel" })).toBeTruthy();
});
