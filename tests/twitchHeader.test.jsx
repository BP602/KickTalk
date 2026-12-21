import { afterEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import TwitchHeader from "../src/renderer/src/components/Chat/TwitchHeader";

vi.mock("../src/renderer/src/components/Chat/StreamTitle", () => ({ default: ({ title }) => <span>{title}</span> }));
vi.mock("../src/renderer/src/components/Chat/ChattersButton", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Chat/hooks/useStreamlink", () => ({
  useStreamlink: () => ({ enabled: false, launch: vi.fn() }),
}));
vi.mock("../src/renderer/src/components/Chat/hooks/useTwitchEventCards", () => ({
  useTwitchEventCards: () => ({ buttons: null, cards: null }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.app;
  useChatStore.setState({ twitchPins: {} });
});

const room = { id: "twitch:9", platform: "twitch", username: "chan", title: "Playing", live: true, viewers: 1234 };
const hover = (view) => fireEvent.mouseOver(view.container.querySelector(".chatStreamerLiveStatus"));
const header = (twitchRoom, props = {}) =>
  render(<TwitchHeader twitchRoom={twitchRoom} settings={{}} onSearch={() => {}} {...props} />);

it("shows the viewer count while live, singular for one", () => {
  const view = header(room);
  expect(view.queryByText(/viewers/)).toBeNull();
  hover(view);
  expect(view.getByText("Live with 1,234 viewers")).toBeTruthy();
  cleanup();
  const one = header({ ...room, viewers: 1 });
  hover(one);
  expect(one.getByText("Live with 1 viewer")).toBeTruthy();
});

const ACCOUNT = { id: "7", login: "viewer" };
const moderate = (moderation = true, ids = ["9"]) =>
  act(() =>
    useChatStore.setState({
      twitchStatus: { configured: true, account: ACCOUNT, pending: false, elevated: false, moderation },
      twitchModeratedRooms: { accountId: ACCOUNT.id, ids },
    }),
  );
const menuLabels = (view) => {
  fireEvent.contextMenu(view.container.querySelector(".chatStreamerInfo"));
  return screen.queryAllByRole("menuitem").map((item) => item.textContent);
};

it("offers the Mod View and the quick tools toggle only to a moderator of the room", () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const updateSettings = vi.fn();
  const settings = { moderation: { quickModTools: false, other: 1 } };

  const plain = header(room, { settings, updateSettings });
  expect(menuLabels(plain)).not.toContain("Open Mod View in Browser");
  expect(plain.queryByRole("button", { name: "Moderator" })).toBeNull();
  plain.unmount();

  // Neither the opt-in off nor a room the account does not moderate is enough.
  moderate(false);
  const off = header(room);
  expect(menuLabels(off)).not.toContain("Open Mod View in Browser");
  off.unmount();
  moderate(true, ["10"]);
  const other = header(room);
  expect(menuLabels(other)).not.toContain("Open Mod View in Browser");
  other.unmount();

  moderate();
  const view = header(room, { settings, updateSettings });
  expect(menuLabels(view)).toContain("Open Mod View in Browser");
  fireEvent.click(screen.getByRole("menuitem", { name: "Open Mod View in Browser" }));
  expect(open).toHaveBeenCalledWith("https://www.twitch.tv/moderator/chan", "_blank");
  fireEvent.click(view.getByRole("button", { name: "Moderator" }));
  expect(updateSettings).toHaveBeenCalledWith("moderation", { quickModTools: true, other: 1 });
  open.mockRestore();
});

const PIN = {
  messageId: "m1",
  sender: { id: "13", login: "alice", displayName: "Alice" },
  pinnedBy: { id: "7", login: "viewer", displayName: "Viewer" },
  text: "Read the rules",
  fragments: [{ type: "text", text: "Read the rules" }],
  startsAt: "2026-12-16T10:00:00Z",
  endsAt: null,
};
const twitchBridge = (pin = PIN) => {
  const twitch = {
    pinned: vi.fn(async () => ({ ok: true, pin })),
    moderate: vi.fn(async () => ({ ok: true })),
  };
  window.app = { twitch };
  return twitch;
};
const flush = () => act(async () => {});

it("shows the room's pin only to a moderator, and unpins it", async () => {
  const twitch = twitchBridge();
  moderate(false);
  const plain = header(room);
  await flush();
  expect(twitch.pinned).not.toHaveBeenCalled();
  expect(plain.container.querySelector(".pinnedMessage")).toBeNull();
  expect(plain.queryByRole("button", { name: "Pin Message" })).toBeNull();
  plain.unmount();

  moderate();
  const view = header(room);
  await flush();
  expect(twitch.pinned).toHaveBeenCalledWith({ accountId: "7", broadcasterId: "9" });
  const bar = view.container.querySelector(".pinnedMessage");
  expect(bar.classList.contains("open")).toBe(true);
  expect(bar.textContent).toContain("Read the rules");
  expect(bar.textContent).toContain("Sent by");
  expect(bar.textContent).toContain("Alice");

  // The header toggle hides and shows the bar without unpinning.
  const toggle = view.getByRole("button", { name: "Pin Message" });
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(toggle);
  expect(bar.classList.contains("open")).toBe(false);
  fireEvent.click(toggle);
  expect(bar.classList.contains("open")).toBe(true);
  expect(twitch.moderate).not.toHaveBeenCalled();

  // The bar's auto-aligned tooltips stay hidden until positioned, so their buttons are found by label.
  twitch.pinned.mockResolvedValue({ ok: true, pin: null });
  await act(async () => fireEvent.click(view.getByLabelText("Unpin Message")));
  await flush();
  expect(twitch.moderate).toHaveBeenCalledWith({ accountId: "7", broadcasterId: "9", action: "unpin", messageId: "m1" });
  expect(view.container.querySelector(".pinnedMessage")).toBeNull();
  expect(view.queryByRole("button", { name: "Pin Message" })).toBeNull();
});

it("tells the moderator why an unpin failed and keeps the pin", async () => {
  const twitch = twitchBridge();
  twitch.moderate.mockResolvedValue({ ok: false, reason: "not_pinned" });
  moderate();
  const view = header(room);
  await flush();
  await act(async () => fireEvent.click(view.getByLabelText("Unpin Message")));
  expect(view.getByRole("alert").textContent).toBe("This message is no longer pinned.");
  expect(view.container.querySelector(".pinnedMessage")).not.toBeNull();
});

it("reads the pin again every minute and just after it expires, since Twitch sends no pin event", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-16T10:00:00Z"));
  const twitch = twitchBridge({ ...PIN, endsAt: "2026-12-16T10:00:20Z" });
  moderate();
  const view = header(room);
  await act(async () => {});
  expect(twitch.pinned).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector(".pinnedMessage").textContent).toContain("Pin expires");

  twitch.pinned.mockResolvedValue({ ok: true, pin: null });
  await act(() => vi.advanceTimersByTimeAsync(21_000));
  expect(twitch.pinned).toHaveBeenCalledTimes(2);
  expect(view.container.querySelector(".pinnedMessage")).toBeNull();

  twitch.pinned.mockResolvedValue({ ok: true, pin: { ...PIN, messageId: "m2", text: "New pin", fragments: [] } });
  await act(() => vi.advanceTimersByTimeAsync(39_000));
  expect(twitch.pinned).toHaveBeenCalledTimes(3);
  expect(view.container.querySelector(".pinnedMessage").textContent).toContain("New pin");

  // Losing the right to moderate drops the pin and stops reading it.
  moderate(true, []);
  await act(async () => {});
  expect(view.container.querySelector(".pinnedMessage")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(twitch.pinned).toHaveBeenCalledTimes(3);
});

it("shows no viewer count when offline or when Twitch gave none", () => {
  for (const twitchRoom of [{ ...room, live: false, viewers: 50 }, { ...room, viewers: undefined }]) {
    const view = header(twitchRoom);
    hover(view);
    expect(view.queryByText(/viewer/)).toBeNull();
    cleanup();
  }
});

// Liquid Glass wraps the name and status in extra elements that only its stylesheet lays out; any other theme
// would stack the platform status under the name.
const WRAPPERS = ".lgHeaderIdentity, .lgHeaderNameRow, .lgHeaderAvatar, .lgHeaderActionPill";

it("renders the name and platform status as flat siblings outside Liquid Glass", () => {
  for (const settings of [{}, { customTheme: { current: "swiss" } }, { customTheme: { current: "cobalt" } }]) {
    const view = header(room, { settings });
    const content = view.container.querySelector(".chatStreamerInfoContent");
    expect(view.container.querySelector(WRAPPERS)).toBeNull();
    expect([...content.children].map((child) => child.className.split(" ")[0])).toEqual(
      expect.arrayContaining(["streamerName", "platformStatuses"]),
    );
    cleanup();
  }
});

it("disables Refresh Emotes in the toolbar and the menu when no refresh is available", () => {
  const onRefreshEmotes = vi.fn();
  const settings = { customTheme: { current: "liquid-glass" } };

  const signedOut = header(room, { settings });
  const disabledButton = signedOut.getByRole("button", { name: "Refresh Emotes" });
  expect(disabledButton.hasAttribute("disabled")).toBe(true);
  fireEvent.click(disabledButton);
  expect(menuLabels(signedOut)).toContain("Refresh Emotes");
  expect(screen.getByRole("menuitem", { name: "Refresh Emotes" }).getAttribute("aria-disabled")).toBe("true");
  signedOut.unmount();

  const signedIn = header(room, { settings, onRefreshEmotes });
  const button = signedIn.getByRole("button", { name: "Refresh Emotes" });
  expect(button.hasAttribute("disabled")).toBe(false);
  fireEvent.click(button);
  expect(onRefreshEmotes).toHaveBeenCalledTimes(1);
});

it("wraps the name row and actions in Liquid Glass only", () => {
  const view = header(room, { settings: { customTheme: { current: "liquid-glass" } } });
  const content = view.container.querySelector(".chatStreamerInfoContent");
  expect(content.querySelector(":scope > .lgHeaderAvatar")).not.toBeNull();
  expect(content.querySelector(":scope > .lgHeaderIdentity > .lgHeaderNameRow > .streamerName")).not.toBeNull();
  expect(view.container.querySelector(".lgHeaderActionPill")).not.toBeNull();
});
