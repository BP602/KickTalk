import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import PlatformComposer from "../src/renderer/src/components/Chat/PlatformComposer";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({}) }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));

const kickRoom = { id: 21, platform: "kick", username: "kick_channel", streamerData: {} };
const twitchRoom = { id: "twitch:21", platform: "twitch", username: "twitch_channel", broadcasterId: "21" };
const otherRoom = { id: "twitch:22", platform: "twitch", username: "other_channel", broadcasterId: "22" };
const settings = { telemetry: { enabled: true }, chatrooms: { showInfoBar: false }, sevenTV: {} };
const signedIn = {
  configured: true,
  account: { id: "56", login: "twitch_writer" },
  pending: false,
  sessionOnly: false,
};
const twitchMessage = {
  id: "tw-parent",
  platform: "twitch",
  chatroom_id: twitchRoom.id,
  type: "message",
  content: "Twitch parent",
  sender: { id: "twitch:7", username: "tw_author" },
};
const kickMessage = {
  id: "kick-parent",
  type: "message",
  content: "Kick parent",
  sender: { id: 7, username: "kick_author" },
};
const sendTwitch = vi.fn();
const sendMessage = vi.fn();
const sendReply = vi.fn();
const emotes = vi.fn();
const replyListeners = new Set();

beforeEach(() => {
  sendTwitch.mockReset().mockResolvedValue({ ok: true, messageId: "sent" });
  sendMessage.mockReset().mockResolvedValue(true);
  sendReply.mockReset().mockResolvedValue(true);
  emotes.mockReset().mockResolvedValue([{ id: "25", name: "Kappa", url: "https://example.test/emote.png" }]);
  window.app = {
    reply: {
      onData: (listener) => {
        replyListeners.add(listener);
        return () => replyListeners.delete(listener);
      },
    },
    twitch: { emotes },
  };
  useChatStore.setState({
    chatrooms: [kickRoom, twitchRoom, otherRoom],
    currentUser: { username: "kick_writer" },
    draftMessages: new Map(),
    messages: { [twitchRoom.id]: [twitchMessage] },
    pairs: [{ kickId: kickRoom.id, twitchId: twitchRoom.id, combined: true, target: "kick" }],
    twitchStatus: signedIn,
    twitchStvEmotes: {},
    twitchEmotes: {},
    // Stands in for the slice action: loads through the bridge into the room-scoped cache.
    loadTwitchEmotes: async (roomId) => {
      const list = await emotes(twitchRoom.broadcasterId);
      useChatStore.setState((state) => ({
        twitchEmotes: { ...state.twitchEmotes, [roomId]: { list, loading: false, failed: false } },
      }));
    },
    sendTwitch,
    sendMessage,
    sendReply,
  });
});

afterEach(() => {
  cleanup();
  replyListeners.clear();
  delete window.app;
});

function CombinedComposer({ composerId = "main", theme }) {
  const pair = useChatStore((state) => state.pairs[0]);
  return (
    <PlatformComposer
      chatroomId={kickRoom.id}
      composerId={composerId}
      twitchRoom={twitchRoom}
      pair={pair}
      settings={theme ? { ...settings, customTheme: { current: theme } } : settings}
      autoFocus={false}
    />
  );
}

const twitchOnly = (room) => (
  <PlatformComposer chatroomId={room.id} twitchRoom={room} settings={settings} autoFocus={false} />
);
const toggle = (view) => view.getByRole("button", { name: /^(Sending to|Replying on) / });
const platform = (view) => (/Kick/.test(toggle(view).getAttribute("aria-label").split(".")[0]) ? "kick" : "twitch");
const twitchText = (view) => view.getByRole("textbox", { name: "Twitch message" });
const choose = (view, value) => {
  if (platform(view) !== value) fireEvent.click(toggle(view));
};
const shortcut = (target, init = {}) =>
  fireEvent.keyDown(target, { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true, ...init });
const typeTwitch = (view, value) => fireEvent.change(twitchText(view), { target: { value } });
const submit = (field) => fireEvent.keyDown(field, { key: "Enter", code: "Enter", keyCode: 13 });
const replyTwitch = (message = twitchMessage, composerId = "main") =>
  act(() => {
    window.dispatchEvent(new CustomEvent("twitch:reply", { detail: { message, composerId } }));
  });

async function typeKick(field, text) {
  await act(async () => {
    field.__lexicalEditor.update(() => {
      const paragraph = $createParagraphNode().append($createTextNode(text));
      $getRoot().clear().append(paragraph);
    });
  });
  await waitFor(() => expect(field.textContent).toBe(text));
}

it("sends only the visible Swiss draft and keeps an over-limit Kick draft for editing", async () => {
  const view = render(<CombinedComposer theme="swiss" />);
  const send = () => fireEvent.click(view.getByRole("button", { name: "Send message" }));
  const kick = view.container.querySelector(".chatInput");
  const long = "x".repeat(501);
  await typeKick(kick, long);
  send();
  expect(sendMessage).not.toHaveBeenCalled();
  expect(kick.textContent).toBe(long);

  choose(view, "twitch");
  typeTwitch(view, "Twitch draft");
  await act(async () => send());
  expect(sendTwitch).toHaveBeenCalledExactlyOnceWith(twitchRoom.id, "Twitch draft", null);
  expect(twitchText(view).value).toBe("");
  choose(view, "kick");
  expect(kick.textContent).toBe(long);
  await typeKick(kick, "shorter");
  await act(async () => send());
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(kickRoom.id, "shorter", expect.any(Object));
  expect(kick.textContent).toBe("");
});

it.each([
  ["default", undefined, "Message #kick_channel on Kick", "Message #twitch_channel on Twitch"],
  ["console", "console", "Type a message to kick_channel...", "Type a message to twitch_channel..."],
])("addresses the real channel, not the tab nickname, in the %s theme", (_name, theme, kickHint, twitchHint) => {
  useChatStore.setState({
    chatrooms: [
      { ...kickRoom, displayName: "My Tab" },
      { ...twitchRoom, displayName: "Twitch Nick" },
      otherRoom,
    ],
  });
  const view = render(<CombinedComposer theme={theme} />);
  expect(view.getByText(kickHint)).toBeTruthy();
  choose(view, "twitch");
  expect(twitchText(view).getAttribute("placeholder")).toBe(twitchHint);
  expect(view.queryByText(/My Tab|Twitch Nick/)).toBeNull();
  expect(view.container.innerHTML).not.toMatch(/My Tab|Twitch Nick/);
});

it("keeps independent Kick and Twitch drafts after changing the visible destination", async () => {
  const view = render(<CombinedComposer />);
  const kickField = view.container.querySelector(".chatInput");
  expect(view.getByText("Message #kick_channel on Kick")).toBeTruthy();
  expect(toggle(view).getAttribute("aria-label")).toBe("Sending to Kick. Switch to Twitch (Ctrl+Shift+S)");
  expect(toggle(view).title).toContain("as @kick_writer");
  await typeKick(kickField, "Kick draft");
  choose(view, "twitch");
  expect(twitchText(view).getAttribute("placeholder")).toBe("Message #twitch_channel on Twitch");
  expect(toggle(view).getAttribute("aria-label")).toBe("Sending to Twitch. Switch to Kick (Ctrl+Shift+S)");
  expect(toggle(view).title).toContain("as @twitch_writer");
  expect(document.activeElement).toBe(twitchText(view));
  typeTwitch(view, "Twitch draft");
  choose(view, "kick");
  expect(kickField.textContent).toBe("Kick draft");
  choose(view, "twitch");
  expect(twitchText(view).value).toBe("Twitch draft");
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendTwitch).not.toHaveBeenCalled();
});

it("switches destination with Ctrl+Shift+S only from inside its own composer", async () => {
  const rendered = render(
    <>
      <div data-testid="main">
        <CombinedComposer />
      </div>
      <button type="button">elsewhere</button>
    </>,
  );
  const main = within(rendered.getByTestId("main"));
  const kickField = rendered.container.querySelector(".chatInput");
  shortcut(rendered.getByText("elsewhere"));
  expect(platform(main)).toBe("kick");
  expect(shortcut(kickField)).toBe(false);
  expect(platform(main)).toBe("twitch");
  expect(useChatStore.getState().pairs[0].target).toBe("twitch");
  expect(document.activeElement).toBe(twitchText(main));
  shortcut(twitchText(main), { ctrlKey: false });
  shortcut(twitchText(main), { shiftKey: false });
  expect(platform(main)).toBe("twitch");
  shortcut(twitchText(main));
  expect(platform(main)).toBe("kick");
  expect(document.activeElement).toBe(kickField);
});

it("defaults to the only live platform and otherwise to the remembered choice, and honors a switch until live changes", () => {
  const view = render(<CombinedComposer />);
  const setLive = (kick, twitch) =>
    act(() =>
      useChatStore.setState({
        chatrooms: [{ ...kickRoom, isStreamerLive: kick }, { ...twitchRoom, live: twitch }, otherRoom],
      }),
    );
  act(() => useChatStore.getState().setPairTarget(kickRoom.id, "twitch"));
  setLive(true, false);
  expect(platform(view)).toBe("kick");
  setLive(false, true);
  expect(platform(view)).toBe("twitch");
  setLive(true, true);
  expect(platform(view)).toBe("twitch");
  setLive(false, false);
  expect(platform(view)).toBe("twitch");

  setLive(false, true);
  fireEvent.click(toggle(view));
  expect(platform(view)).toBe("kick");
  expect(useChatStore.getState().pairs[0].target).toBe("kick");
  expect(JSON.parse(localStorage.getItem("chatroomPairs"))[0]).not.toHaveProperty("manualLive");
  setLive(true, false);
  expect(platform(view)).toBe("kick");
  setLive(false, true);
  expect(platform(view)).toBe("twitch");
  setLive(true, true);
  expect(platform(view)).toBe("kick");
});

it("lets one composer's shortcut press switch the shared destination only once", () => {
  const rendered = render(
    <>
      <div data-testid="main">
        <CombinedComposer />
      </div>
      <div data-testid="split">
        <CombinedComposer composerId="split:21" />
      </div>
    </>,
  );
  const split = within(rendered.getByTestId("split"));
  // A window-level listener would run in both composers and switch twice, ending back on Kick.
  shortcut(rendered.getByTestId("main").querySelector(".chatInput"));
  expect(useChatStore.getState().pairs[0].target).toBe("twitch");
  expect(platform(split)).toBe("twitch");
});

it("disables the toggle and ignores the shortcut while a reply locks the platform", () => {
  const view = render(<CombinedComposer />);
  expect(toggle(view).disabled).toBe(false);
  replyTwitch();
  expect(toggle(view).disabled).toBe(true);
  expect(toggle(view).getAttribute("aria-label")).toBe("Replying on Twitch");
  expect(toggle(view).title).toBe("Replying on Twitch");
  shortcut(twitchText(view));
  expect(useChatStore.getState().pairs[0].target).toBe("kick");
  expect(platform(view)).toBe("twitch");
  act(() => useChatStore.setState({ messages: { [twitchRoom.id]: [] } }));
  expect(toggle(view).disabled).toBe(false);
  expect(platform(view)).toBe("kick");
});

it("has no platform toggle in a Twitch-only room", () => {
  const view = render(twitchOnly(twitchRoom));
  expect(view.queryByRole("button", { name: /^(Sending to|Replying on) / })).toBeNull();
  expect(twitchText(view).getAttribute("placeholder")).toBe("Send a message...");
});

it("routes a Twitch reply to Twitch without changing the saved Kick destination or its draft", async () => {
  const rendered = render(
    <>
      <div data-testid="main">
        <CombinedComposer />
      </div>
      <div data-testid="split">
        <CombinedComposer composerId="split:21" />
      </div>
    </>,
  );
  const mainPanel = rendered.getByTestId("main");
  const main = within(mainPanel);
  const split = within(rendered.getByTestId("split"));
  const kickField = mainPanel.querySelector(".chatInput");
  await typeKick(kickField, "Kick draft behind reply");
  replyTwitch({ ...twitchMessage, chatroom_id: otherRoom.id });
  expect(platform(main)).toBe("kick");
  replyTwitch();
  expect(platform(main)).toBe("twitch");
  expect(platform(split)).toBe("kick");
  expect(useChatStore.getState().pairs[0].target).toBe("kick");
  typeTwitch(main, "Twitch reply");
  await act(async () => submit(twitchText(main)));
  expect(sendTwitch).toHaveBeenCalledExactlyOnceWith(twitchRoom.id, "Twitch reply", twitchMessage);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendReply).not.toHaveBeenCalled();
  expect(platform(main)).toBe("kick");
  expect(kickField.textContent).toBe("Kick draft behind reply");
});

it("temporarily targets Twitch for a correction without exposing it to Kick or a different Twitch account", async () => {
  const view = render(<CombinedComposer />);
  const kickField = view.container.querySelector(".chatInput");
  await typeKick(kickField, "Unrelated Kick draft");
  const failed = {
    ...twitchMessage,
    id: "rejected",
    state: "failed",
    failureReason: "msg_duplicate",
    sender: { id: "twitch:56", username: "twitch_writer" },
  };
  act(() => {
    useChatStore.setState({ messages: { [twitchRoom.id]: [failed] } });
    window.dispatchEvent(new CustomEvent("twitch:edit", { detail: { message: failed, composerId: "main" } }));
  });
  const field = twitchText(view);
  expect(field.value).toBe(failed.content);
  expect(document.activeElement).toBe(field);
  typeTwitch(view, "Private correction");
  shortcut(field);
  expect(twitchText(view).value).toBe("Private correction");
  act(() => useChatStore.setState({ twitchStatus: { ...signedIn, account: { id: "57", login: "other_writer" } } }));
  expect(platform(view)).toBe("kick");
  expect(kickField.textContent).toBe("Unrelated Kick draft");
  choose(view, "twitch");
  expect(twitchText(view).value).toBe("");
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendTwitch).not.toHaveBeenCalled();
});

it("routes a Kick reply to Lexical even while Twitch is selected", async () => {
  const view = render(<CombinedComposer />);
  choose(view, "twitch");
  typeTwitch(view, "Twitch draft");
  act(() => {
    for (const listener of replyListeners)
      listener({ composerId: "main", chatroomId: kickRoom.id, message: kickMessage });
  });
  expect(platform(view)).toBe("kick");
  expect(toggle(view).disabled).toBe(true);
  expect(toggle(view).getAttribute("aria-label")).toBe("Replying on Kick");
  expect(view.getByText("@kick_author")).toBeTruthy();
  const kickField = view.container.querySelector(".chatInput");
  await typeKick(kickField, "Kick reply");
  await act(async () => submit(kickField));
  expect(sendReply).toHaveBeenCalledExactlyOnceWith(
    kickRoom.id,
    "Kick reply",
    {
      original_message: { id: "kick-parent", content: "Kick parent" },
      original_sender: { username: "kick_author" },
    },
    expect.any(Object),
  );
  expect(sendTwitch).not.toHaveBeenCalled();
  expect(useChatStore.getState().pairs[0].target).toBe("twitch");
  expect(twitchText(view).value).toBe("Twitch draft");
});

it("removes a moderated reply preview and restores the normal destination", () => {
  const view = render(<CombinedComposer />);
  replyTwitch();
  expect(view.getByText("Twitch parent")).toBeTruthy();
  act(() => useChatStore.setState({ messages: { [twitchRoom.id]: [] } }));
  expect(view.queryByText("Twitch parent")).toBeNull();
  expect(platform(view)).toBe("kick");
});

it("shows Twitch send failure without falling back to Kick or discarding the draft", async () => {
  sendTwitch.mockResolvedValueOnce({ ok: false, reason: "msg_requires_verified_phone_number" });
  const view = render(<CombinedComposer />);
  choose(view, "twitch");
  typeTwitch(view, "Keep me");
  await act(async () => submit(twitchText(view)));
  expect(view.getByRole("alert").textContent).toBe(
    "This channel requires a verified phone number. Add one in Twitch security settings.",
  );
  expect(twitchText(view).value).toBe("Keep me");
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendReply).not.toHaveBeenCalled();
});

it("does not clear a draft from a replacement account or another room when an old send completes", async () => {
  let complete;
  sendTwitch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const view = render(twitchOnly(twitchRoom));
  typeTwitch(view, "First message");
  submit(twitchText(view));
  act(() => useChatStore.setState({ twitchStatus: { ...signedIn, account: { id: "57", login: "other_writer" } } }));
  view.rerender(twitchOnly(otherRoom));
  typeTwitch(view, "Other room draft");
  await act(async () => complete({ ok: true, messageId: "first" }));
  expect(twitchText(view).value).toBe("Other room draft");
  view.rerender(twitchOnly(twitchRoom));
  expect(twitchText(view).value).toBe("First message");
});

it("does not erase a new draft that happens to match a message still sending", async () => {
  let complete;
  sendTwitch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const view = render(twitchOnly(twitchRoom));
  typeTwitch(view, "Same text");
  submit(twitchText(view));
  typeTwitch(view, "");
  typeTwitch(view, "Same text");
  submit(twitchText(view));
  expect(sendTwitch).toHaveBeenCalledTimes(1);
  await act(async () => complete({ ok: true, messageId: "sent" }));
  expect(twitchText(view).value).toBe("Same text");
});

it("inserts a native emote at the selection and enforces the Twitch send limit", async () => {
  const view = render(twitchOnly(twitchRoom));
  const prefix = `${"😀".repeat(485)} hi `;
  typeTwitch(view, `${prefix}replace there`);
  twitchText(view).setSelectionRange(prefix.length, prefix.length + "replace".length);
  fireEvent.click(view.getByRole("button", { name: "Emotes" }));
  fireEvent.click(await view.findByRole("button", { name: "Kappa" }));
  expect(twitchText(view).value).toBe(`${prefix}Kappa there`);
  expect(twitchText(view).title).toMatch(/Twitch Shared Chat/);
  typeTwitch(view, "x".repeat(501));
  submit(twitchText(view));
  expect(sendTwitch).not.toHaveBeenCalled();
  typeTwitch(view, "x".repeat(500));
  await act(async () => submit(twitchText(view)));
  expect(sendTwitch).toHaveBeenCalledExactlyOnceWith(twitchRoom.id, "x".repeat(500), null);
});

it("sends 500 astral code points intact and keeps a 501-code-point draft unsent", async () => {
  const view = render(twitchOnly(twitchRoom));
  const field = twitchText(view);
  const atLimit = "😀".repeat(500);
  const overLimit = `${atLimit}😀`;

  // fireEvent.change bypasses the browser's native UTF-16 input limit.
  expect(field.hasAttribute("maxlength")).toBe(false);
  typeTwitch(view, "😀".repeat(449));
  expect(view.queryByText(/\/500$/)).toBeNull();
  typeTwitch(view, "😀".repeat(450));
  expect(view.getByText("450/500").getAttribute("aria-label")).toBe("450 of 500 characters");
  expect(view.getByText("450/500").classList.contains("over")).toBe(false);
  typeTwitch(view, overLimit);
  expect(view.getByText("501/500").getAttribute("aria-label")).toBe("501 of 500 characters");
  expect(view.getByText("501/500").classList.contains("over")).toBe(true);
  submit(field);
  expect(sendTwitch).not.toHaveBeenCalled();
  expect(field.value).toBe(overLimit);

  typeTwitch(view, atLimit);
  expect(view.getByText("500/500").getAttribute("aria-label")).toBe("500 of 500 characters");
  await act(async () => submit(field));
  expect(sendTwitch).toHaveBeenCalledExactlyOnceWith(twitchRoom.id, atLimit, null);
});

it("recalls sent Twitch messages with the arrows and restores the unsent draft", async () => {
  const room = { id: "twitch:23", platform: "twitch", username: "recall_channel", broadcasterId: "23" };
  const view = render(twitchOnly(room));
  const field = twitchText(view);
  for (const text of ["first", "second"]) {
    typeTwitch(view, text);
    await act(async () => submit(field));
  }
  expect(sendTwitch.mock.calls.map(([, text]) => text)).toEqual(["first", "second"]);
  const arrow = (key) => fireEvent.keyDown(field, { key });

  typeTwitch(view, "draft");
  arrow("ArrowUp");
  expect(field.value).toBe("second");
  arrow("ArrowUp");
  arrow("ArrowUp");
  expect(field.value).toBe("first");
  arrow("ArrowDown");
  arrow("ArrowDown");
  expect(field.value).toBe("draft");
  // Editing a recalled message ends browsing: the edit becomes the draft ArrowDown returns to.
  arrow("ArrowUp");
  typeTwitch(view, "second, edited");
  arrow("ArrowUp");
  arrow("ArrowDown");
  expect(field.value).toBe("second, edited");
});

it("suggests and Tab-completes native and 7TV emote names without sending", async () => {
  useChatStore.setState({
    twitchStvEmotes: {
      [twitchRoom.id]: [
        {
          setInfo: { id: "g" },
          type: "global",
          // A single-frame file renders directly, so the test never decodes (fetches) a first frame.
          emotes: [{ id: "stv1", name: "KappaClap", flags: 0, file: { name: "1x.webp", static_name: "1x.webp" } }],
        },
      ],
    },
  });
  const view = render(twitchOnly(twitchRoom));
  const field = twitchText(view);
  fireEvent.focus(field);
  await waitFor(() => expect(emotes).toHaveBeenCalledWith("21"));

  typeTwitch(view, "hi :kap");
  const names = () => view.queryAllByRole("option").map((option) => option.querySelector("span").textContent);
  await waitFor(() => expect(names()).toEqual(["Kappa", "KappaClap"]));
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(view.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
  submit(field);
  expect(field.value).toBe("hi KappaClap ");
  expect(view.queryAllByRole("option")).toEqual([]);

  typeTwitch(view, "kap");
  fireEvent.keyDown(field, { key: "Tab" });
  expect(field.value).toBe("Kappa ");
  fireEvent.keyDown(field, { key: "Tab" });
  expect(field.value).toBe("KappaClap ");
  fireEvent.keyDown(field, { key: "Tab", shiftKey: true });
  expect(field.value).toBe("Kappa ");
  expect(sendTwitch).not.toHaveBeenCalled();
});

it("does not load Twitch emotes or send from the signed-out composer", () => {
  useChatStore.setState({ twitchStatus: { ...signedIn, account: null } });
  const view = render(twitchOnly(twitchRoom));
  expect(twitchText(view).disabled).toBe(true);
  expect(twitchText(view).getAttribute("placeholder")).toBe("Sign in to Twitch in Settings to chat");
  fireEvent.click(view.getByRole("button", { name: "Emotes" }));
  submit(twitchText(view));
  expect(emotes).not.toHaveBeenCalled();
  expect(sendTwitch).not.toHaveBeenCalled();
});

const kickEnter = (field) => fireEvent.keyDown(field, { key: "Enter", code: "Enter", keyCode: 13 });

it("counts the Kick draft from 450, blocks sending over 500 and sends exactly 500", async () => {
  const view = render(<CombinedComposer />);
  const field = view.container.querySelector(".chatInput");

  await typeKick(field, "x".repeat(449));
  expect(view.queryByText(/\/500$/)).toBeNull();
  await typeKick(field, "x".repeat(450));
  await waitFor(() => expect(view.getByText("450/500").getAttribute("aria-label")).toBe("450 of 500 characters"));
  expect(view.getByText("450/500").classList.contains("over")).toBe(false);

  await typeKick(field, "x".repeat(501));
  await waitFor(() => expect(view.getByText("501/500").classList.contains("over")).toBe(true));
  await act(async () => kickEnter(field));
  expect(sendMessage).not.toHaveBeenCalled();
  expect(field.textContent).toBe("x".repeat(501));

  await typeKick(field, "x".repeat(500));
  await act(async () => kickEnter(field));
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage.mock.calls[0][1]).toBe("x".repeat(500));
});

it("recalls sent Kick messages with the arrows and restores the unsent draft", async () => {
  // Lexical scrolls the caret into view after inserting recalled text; jsdom has no layout for a Range.
  Range.prototype.getBoundingClientRect ??= () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 });
  const view = render(<CombinedComposer />);
  const field = view.container.querySelector(".chatInput");
  for (const text of ["first", "second"]) {
    await typeKick(field, text);
    await act(async () => kickEnter(field));
    await waitFor(() => expect(field.textContent).toBe(""));
  }
  const arrow = async (key, expected) => {
    // Lexical inserts at the selection, which jsdom only has once the test places it.
    await act(async () => field.__lexicalEditor.update(() => $getRoot().selectEnd(), { tag: "skip-scroll-into-view" }));
    await act(async () => fireEvent.keyDown(field, { key, code: key, keyCode: key === "ArrowUp" ? 38 : 40 }));
    await waitFor(() => expect(field.textContent).toBe(expected));
  };

  await typeKick(field, "draft");
  await act(async () => field.__lexicalEditor.update(() => $getRoot().selectEnd(), { tag: "skip-scroll-into-view" }));
  await arrow("ArrowUp", "second");
  await arrow("ArrowUp", "first");
  await arrow("ArrowDown", "second");
  await arrow("ArrowDown", "draft");
  // Not browsing any more: ArrowDown leaves the draft alone.
  await arrow("ArrowDown", "draft");
});

const setLive = (kick, twitch) =>
  act(() =>
    useChatStore.setState({
      chatrooms: [{ ...kickRoom, isStreamerLive: kick }, { ...twitchRoom, live: twitch }, otherRoom],
    }),
  );

it("holds the Kick destination through live changes while its draft is nonempty, then releases it when cleared", async () => {
  const view = render(<CombinedComposer />);
  const field = view.container.querySelector(".chatInput");
  setLive(true, false);
  expect(platform(view)).toBe("kick");
  await typeKick(field, "Kick draft");
  setLive(false, true);
  expect(platform(view)).toBe("kick");
  expect(toggle(view).getAttribute("aria-label")).toBe("Sending to Kick. Switch to Twitch (Ctrl+Shift+S)");
  setLive(false, false);
  setLive(false, true);
  expect(platform(view)).toBe("kick");
  await typeKick(field, "");
  await waitFor(() => expect(platform(view)).toBe("twitch"));
});

it("releases a held Kick destination once the draft is sent", async () => {
  const view = render(<CombinedComposer />);
  const field = view.container.querySelector(".chatInput");
  setLive(true, false);
  await typeKick(field, "Send me");
  setLive(false, true);
  expect(platform(view)).toBe("kick");
  await act(async () => kickEnter(field));
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(platform(view)).toBe("twitch"));
});

it("holds the Twitch destination while its draft is nonempty and releases it when the draft is sent", async () => {
  const view = render(<CombinedComposer />);
  setLive(true, false);
  choose(view, "twitch");
  typeTwitch(view, "Twitch draft");
  // The saved switch is dropped when live changes, so only the draft keeps Twitch selected from here on.
  setLive(false, true);
  setLive(true, false);
  expect(platform(view)).toBe("twitch");
  await act(async () => submit(twitchText(view)));
  expect(sendTwitch).toHaveBeenCalledExactlyOnceWith(twitchRoom.id, "Twitch draft", null);
  expect(platform(view)).toBe("kick");
});

it("holds a destination for a draft made by an emote insertion or a programmatic change", async () => {
  const view = render(<CombinedComposer />);
  choose(view, "twitch");
  fireEvent.click(view.getByRole("button", { name: "Emotes" }));
  fireEvent.click(await view.findByRole("button", { name: "Kappa" }));
  expect(twitchText(view).value).toBe("Kappa ");
  setLive(true, false);
  expect(platform(view)).toBe("twitch");
  act(() => useChatStore.getState().clearDraftMessage(twitchRoom.id));
  expect(platform(view)).toBe("kick");

  choose(view, "twitch");
  act(() => useChatStore.getState().saveDraftMessage(twitchRoom.id, "Recalled"));
  expect(twitchText(view).value).toBe("Recalled");
  setLive(false, true);
  setLive(true, false);
  expect(platform(view)).toBe("twitch");
});

it("switches away from a held draft by logo or shortcut and keeps both drafts independent", async () => {
  const view = render(<CombinedComposer />);
  const kickField = view.container.querySelector(".chatInput");
  setLive(true, false);
  await typeKick(kickField, "Kick draft");
  fireEvent.click(toggle(view));
  expect(platform(view)).toBe("twitch");
  expect(document.activeElement).toBe(twitchText(view));
  typeTwitch(view, "Twitch draft");
  setLive(true, true);
  setLive(true, false);
  expect(platform(view)).toBe("twitch");

  // Selecting the platform that has a draft holds it again.
  shortcut(twitchText(view));
  expect(platform(view)).toBe("kick");
  expect(document.activeElement).toBe(kickField);
  setLive(false, true);
  expect(platform(view)).toBe("kick");
  expect(kickField.textContent).toBe("Kick draft");
  expect(useChatStore.getState().draftMessages.get(twitchRoom.id)).toBe("Twitch draft");

  await typeKick(kickField, "");
  await waitFor(() => expect(platform(view)).toBe("twitch"));
  expect(twitchText(view).value).toBe("Twitch draft");
  expect(sendMessage).not.toHaveBeenCalled();
  expect(sendTwitch).not.toHaveBeenCalled();
});

it("holds a restored Kick or Twitch draft once its platform is selected", async () => {
  useChatStore.setState({ draftMessages: new Map([[kickRoom.id, "Restored kick"]]) });
  const kickView = render(<CombinedComposer />);
  const kickField = kickView.container.querySelector(".chatInput");
  await waitFor(() => expect(kickField.textContent).toBe("Restored kick"));
  setLive(false, true);
  expect(platform(kickView)).toBe("kick");
  kickView.unmount();

  useChatStore.setState({ draftMessages: new Map([[twitchRoom.id, "Restored twitch"]]) });
  setLive(true, false);
  const view = render(<CombinedComposer />);
  expect(platform(view)).toBe("kick");
  fireEvent.click(toggle(view));
  expect(twitchText(view).value).toBe("Restored twitch");
  setLive(false, true);
  setLive(true, false);
  expect(platform(view)).toBe("twitch");
});

it("keeps a reply override over a held draft and returns to the held destination afterwards", async () => {
  const view = render(<CombinedComposer />);
  const field = view.container.querySelector(".chatInput");
  setLive(true, false);
  await typeKick(field, "Kick draft");
  setLive(false, true);
  replyTwitch();
  expect(platform(view)).toBe("twitch");
  expect(toggle(view).disabled).toBe(true);
  act(() => useChatStore.setState({ messages: { [twitchRoom.id]: [] } }));
  expect(platform(view)).toBe("kick");
  expect(toggle(view).disabled).toBe(false);
});

it("holds a draft only in the composer that holds it, leaving other panes on the live default", async () => {
  const rendered = render(
    <>
      <div data-testid="main">
        <CombinedComposer />
      </div>
      <div data-testid="split">
        <CombinedComposer composerId="split:21" />
      </div>
    </>,
  );
  const main = within(rendered.getByTestId("main"));
  const split = within(rendered.getByTestId("split"));
  setLive(true, false);
  expect(platform(split)).toBe("kick");
  await typeKick(rendered.getByTestId("main").querySelector(".chatInput"), "Main draft");
  setLive(false, true);
  expect(platform(main)).toBe("kick");
  expect(platform(split)).toBe("twitch");
});

it("keeps the manual switch rule for empty drafts after a draft is released", async () => {
  const view = render(<CombinedComposer />);
  const field = view.container.querySelector(".chatInput");
  setLive(false, true);
  fireEvent.click(toggle(view));
  expect(platform(view)).toBe("kick");
  await typeKick(field, "Draft");
  await typeKick(field, "");
  expect(platform(view)).toBe("kick");
  setLive(true, false);
  expect(platform(view)).toBe("kick");
  setLive(false, true);
  expect(platform(view)).toBe("twitch");
});
