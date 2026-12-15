import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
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
import TwitchMessage from "../src/renderer/src/components/Messages/TwitchMessage";
import TwitchHeader from "../src/renderer/src/components/Chat/TwitchHeader";
import TwitchInput from "../src/renderer/src/components/Chat/TwitchInput";
import { AccountsSection } from "../src/renderer/src/components/Dialogs/Settings/Sections/Accounts";

vi.mock("../src/renderer/src/components/Messages/ModActions", () => ({ default: () => null }));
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

  fireEvent.keyDown(window, { key: "Escape" });
  expect(dialog.close).toHaveBeenCalledTimes(1);

  window.app.logs.get.mockResolvedValueOnce([]);
  await act(async () => deliver({ ...kickOpen, fetchedUser: { id: 7, username: "kick_viewer" } }));
  expect(region()).toBeNull();
  expect(view.getByRole("button", { name: "Open channel" })).toBeTruthy();
});
