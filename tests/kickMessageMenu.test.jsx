import { afterEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ComposerIdentityContext } from "../src/renderer/src/components/Chat/composerIdentity";
import Message from "../src/renderer/src/components/Messages/Message";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

vi.mock("../src/renderer/src/components/Messages/ModActions", () => ({ default: () => null }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));

const ROOM = "fixture_room";
const SELF = { id: 5, username: "kick_mod" };
const ALICE = { id: 8, username: "alice", slug: "alice" };
const MOD = { is_moderator: true };

function bridge() {
  const app = {
    modActions: { getBanUser: vi.fn(async () => ({ ok: true })), getUnbanUser: vi.fn(), getTimeoutUser: vi.fn(async () => ({ ok: true })) },
    kick: { getSilenceUser: vi.fn(async () => ({ status: 200 })), getUnsilenceUser: vi.fn(async () => ({ status: 200 })) },
    auth: { getKickAccountId: () => SELF.id },
  };
  window.app = app;
  return app;
}

const tree = ({ sender = ALICE, info = MOD, ...overrides } = {}) => (
    <ComposerIdentityContext.Provider value="main">
      <Message
        message={{ id: "m1", type: "message", content: "hello there", chatroom_id: 42, sender, created_at: "2026-01-01T00:00:00Z", ...overrides }}
        userChatroomInfo={info}
        chatroomId={42}
        chatroomName={ROOM}
        username={SELF.username}
        settings={{ general: { timestampFormat: "disabled" }, moderation: {} }}
      />
    </ComposerIdentityContext.Provider>
);

const row = (options) => render(tree(options));

const menuItems = (text = "hello there") => {
  fireEvent.contextMenu(screen.getByText(text));
  return screen.queryAllByRole("menuitem").map((item) => item.textContent);
};

const realRetry = useChatStore.getState().retryFailedMessage;

afterEach(() => {
  useChatStore.setState({ retryFailedMessage: realRetry });
  cleanup();
  localStorage.clear();
  delete window.app;
});

it("offers moderators the same timeout, ban and mute items as a Twitch row, with Kick's pin", () => {
  bridge();
  row();
  expect(menuItems()).toEqual([
    "Copy Message",
    "Reply to Message",
    "Pin Message",
    "Delete Message",
    "Timeout User",
    "Ban User",
    "Open User Card",
    "View Profile on Kick",
    "Mute User",
  ]);
});

it("offers mute but no moderation to a viewer, and neither timeout, ban nor mute against yourself", () => {
  bridge();
  const viewer = row({ info: {} });
  expect(menuItems()).toEqual(["Copy Message", "Reply to Message", "Open User Card", "View Profile on Kick", "Mute User"]);
  viewer.unmount();
  row({ sender: SELF, content: "my line" });
  expect(menuItems("my line")).toEqual([
    "Copy Message",
    "Reply to Message",
    "Pin Message",
    "Delete Message",
    "Open User Card",
    "View Profile on Kick",
  ]);
});

it("never offers timeout or ban against the broadcaster, nor on an unsent message", () => {
  bridge();
  const broadcaster = row({ sender: { id: 9, username: ROOM } });
  expect(menuItems()).not.toContain("Ban User");
  expect(menuItems()).not.toContain("Timeout User");
  broadcaster.unmount();
  row({ isOptimistic: true, state: "failed" });
  const items = menuItems();
  expect(items).not.toContain("Ban User");
  expect(items).not.toContain("Mute User");
});

const failedRow = (overrides) => ({
  isOptimistic: true,
  state: "failed",
  tempId: "t1",
  failureReason: "Message may have been sent.",
  failureCode: "SEND_TIMEOUT",
  ...overrides,
});
const WARNING = "This message may already be visible. Send again?";

it("asks before resending a timed-out Kick message and sends nothing until confirmed", () => {
  bridge();
  const retry = vi.fn();
  useChatStore.setState({ retryFailedMessage: retry });
  row(failedRow());

  fireEvent.click(screen.getByRole("button", { name: "Retry sending message" }));
  expect(screen.getByRole("alert").textContent).toBe(WARNING);
  expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
  expect(retry).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(retry).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Retry sending message" }));
  expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Retry sending message" }));
  fireEvent.click(screen.getByRole("button", { name: "Send again" }));
  fireEvent.click(screen.getByRole("button", { name: "Send again" }));
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledWith(42, "t1");
});

it("does not treat the second click of a double click on Retry as confirmation", () => {
  bridge();
  const retry = vi.fn();
  useChatStore.setState({ retryFailedMessage: retry });
  row(failedRow());

  fireEvent.click(screen.getByRole("button", { name: "Retry sending message" }), { detail: 1 });
  fireEvent.click(screen.getByRole("button", { name: "Send again" }), { detail: 2 });
  expect(retry).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toBe(WARNING);
});

it("keeps one-click retry for known rejections and ignores a repeated click", () => {
  bridge();
  const retry = vi.fn();
  useChatStore.setState({ retryFailedMessage: retry });
  row(failedRow({ failureCode: "SLOW_MODE_ERROR" }));

  const button = screen.getByRole("button", { name: "Retry sending message" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledWith(42, "t1");
});

it("drops a pending confirmation when the row is echoed or replaced", () => {
  bridge();
  const retry = vi.fn();
  useChatStore.setState({ retryFailedMessage: retry });
  const view = row(failedRow());

  fireEvent.click(screen.getByRole("button", { name: "Retry sending message" }));
  view.rerender(tree({ isOptimistic: true, state: "confirmed", tempId: "t1" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();

  view.rerender(tree(failedRow()));
  fireEvent.click(screen.getByRole("button", { name: "Retry sending message" }));
  view.rerender(tree(failedRow({ tempId: "t2" })));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  expect(screen.getByRole("button", { name: "Retry sending message" })).toBeTruthy();
  expect(retry).not.toHaveBeenCalled();
});

it("runs ban, timeout and mute from the menu and shows the result in the row", async () => {
  const app = bridge();
  row();
  menuItems();
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Ban User" })));
  expect(app.modActions.getBanUser).toHaveBeenCalledWith(ROOM, "alice");
  expect(screen.getByRole("status").textContent).toBe("Ban accepted.");

  menuItems();
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Timeout User" }), { key: "ArrowRight" });
  await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "1h" })));
  expect(app.modActions.getTimeoutUser).toHaveBeenCalledWith(ROOM, "alice", 60);

  app.kick.getSilenceUser.mockResolvedValueOnce({ status: 500 });
  menuItems();
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Mute User" })));
  expect(app.kick.getSilenceUser).toHaveBeenCalledWith(ALICE.id);
  expect(screen.getByRole("alert").textContent).toBe("Couldn't mute this user. Try again.");
});
