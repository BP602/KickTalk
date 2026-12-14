import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import { startTwitch } from "../src/renderer/src/providers/twitchSlice";
import { ComposerIdentityContext } from "../src/renderer/src/components/Chat/composerIdentity";
import PlatformComposer from "../src/renderer/src/components/Chat/PlatformComposer";
import Mentions from "../src/renderer/src/components/Dialogs/Mentions";
import MessagesHandler from "../src/renderer/src/components/Messages/MessagesHandler";

vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({}) }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  clearChatroomEmoteCache: vi.fn(),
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
    badges: async (id) =>
      id === TWITCH.broadcasterId ? { "vip/1": BADGE_URL, "unsafe/1": "javascript:alert(1)" } : {},
    send: vi.fn(),
    history: async () => ({ ok: false, reason: "disabled" }),
  };
  window.app = { twitch: bridge, userDialog: { open: vi.fn() }, reply: { open: vi.fn() } };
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

function notify(type, event, room = TWITCH) {
  publish({
    kind: "notification",
    broadcasterId: room.broadcasterId,
    type: `channel.chat.${type}`,
    event,
    timestamp: TIMESTAMP,
  });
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
  fireEvent.contextMenu(row.getByRole("link", { name: "Alice" }));
  expect(view.queryByRole("menu")).toBeNull();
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

  twitchChat("mention", "Twitch mention @twitch_viewer", { badges: [VIP] });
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
  const view = render(<Mentions setActiveChatroom={openRoom} />);
  expect(view.getByText("#Twitch Room (Twitch)")).toBeTruthy();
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
