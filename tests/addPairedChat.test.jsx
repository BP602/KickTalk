import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { findLinkedChannels, findOpenCounterpart, resolveChannel } from "@utils/services/seventv/linkedChannels.js";
import AddChatroomDialog from "../src/renderer/src/components/AddChatroomDialog";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

vi.mock("@utils/services/seventv/linkedChannels.js", () => ({
  findLinkedChannels: vi.fn(),
  findOpenCounterpart: vi.fn(),
  resolveChannel: vi.fn(),
}));
vi.mock("../src/renderer/src/providers/ChatProvider", async () => {
  const { create } = await import("zustand");
  return { default: create(() => ({})) };
});

const kick = { user: { username: "Kick_User" }, slug: "kick-user", chatroom: { id: 21 } };
const linkedTwitch = { login: "alternate_twitch", id: "32" };
const manualTwitch = { login: "manual_twitch", id: "43" };
const addRooms = vi.fn();
const setPair = vi.fn();
const switchRoom = vi.fn();
const twitchStatus = (signedIn) => ({ account: signedIn ? { id: "70", login: "viewer" } : null });

const renderDialog = (initialOpen = true) => {
  const Harness = () => {
    const [open, setOpen] = useState(initialOpen);
    return <AddChatroomDialog open={open} onOpenChange={setOpen} onChatroomAdded={switchRoom} />;
  };
  return render(<Harness />);
};

const kickInput = () => screen.getByPlaceholderText("Enter streamer name...");
const twitchInput = () => screen.getByRole("textbox", { name: "Twitch channel" });
const submit = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Add Chatroom" })));
const change = (input, value) => fireEvent.change(input, { target: { value } });
const discover = () => act(async () => vi.advanceTimersByTimeAsync(300));
const advance = (ms) => act(async () => vi.advanceTimersByTimeAsync(ms));
const paste = (input, value) => {
  fireEvent.paste(input, { clipboardData: { getData: () => value } });
  change(input, value);
};
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  addRooms.mockReturnValue({ id: 21 });
  resolveChannel.mockImplementation(async (platform, handle) => {
    if (platform === "kick" && (handle === "kick_user" || handle === "kick-user")) return kick;
    if (platform === "twitch" && handle === linkedTwitch.login) return linkedTwitch;
    if (platform === "twitch" && handle === manualTwitch.login) return manualTwitch;
    return null;
  });
  findLinkedChannels.mockResolvedValue([]);
  findOpenCounterpart.mockResolvedValue(null);
  useChatStore.setState({ addRooms, setPair, chatrooms: [], pairs: [], twitchStatus: twitchStatus(true) }, true);
});

const OPEN_TWITCH = { id: "twitch:32", platform: "twitch", broadcasterId: "32", username: "alternate_twitch" };
const OPEN_KICK = { id: 21, platform: "kick", username: "Kick_User", streamerData: kick };

it("merges an added Kick channel into its open 7TV-linked Twitch tab, even signed out of Twitch", async () => {
  const pairedKick = { id: 5, platform: "kick" };
  const pairedTwitch = { id: "twitch:6", platform: "twitch", broadcasterId: "6" };
  useChatStore.setState({
    twitchStatus: twitchStatus(false),
    chatrooms: [pairedKick, pairedTwitch, OPEN_TWITCH],
    pairs: [{ kickId: 5, twitchId: "twitch:6", combined: false, target: "kick" }],
  });
  findOpenCounterpart.mockResolvedValue(OPEN_TWITCH);
  renderDialog();
  change(kickInput(), "kick_user");
  await submit();

  // Only unpaired Twitch rooms are candidates; a separated pair stays as the user left it.
  expect(findOpenCounterpart).toHaveBeenCalledWith("kick", kick, [OPEN_TWITCH]);
  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: null, combined: false });
  expect(setPair).toHaveBeenCalledWith(21, "twitch:32", true);
  expect(switchRoom).toHaveBeenCalledWith(21);
});

it("merges an added Twitch channel into its open linked Kick tab and opens the combined tab", async () => {
  addRooms.mockReturnValue({ id: "twitch:32" });
  useChatStore.setState({ chatrooms: [OPEN_KICK] });
  findOpenCounterpart.mockResolvedValue(OPEN_KICK);
  renderDialog();
  change(twitchInput(), "alternate_twitch");
  await submit();

  expect(findOpenCounterpart).toHaveBeenCalledWith("twitch", linkedTwitch, [OPEN_KICK]);
  expect(setPair).toHaveBeenCalledWith(21, "twitch:32", true);
  expect(switchRoom).toHaveBeenCalledWith(21);
});

it("does not merge when the user cleared the counterpart or the added room already has a partner", async () => {
  findLinkedChannels.mockResolvedValue([linkedTwitch]);
  useChatStore.setState({ chatrooms: [OPEN_TWITCH] });
  findOpenCounterpart.mockResolvedValue(OPEN_TWITCH);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();
  change(twitchInput(), "");
  await submit();
  expect(findOpenCounterpart).not.toHaveBeenCalled();
  expect(setPair).not.toHaveBeenCalled();
  cleanup();

  findLinkedChannels.mockResolvedValue([]);
  useChatStore.setState({
    chatrooms: [OPEN_KICK, { id: "twitch:9", platform: "twitch" }, OPEN_TWITCH],
    pairs: [{ kickId: 21, twitchId: "twitch:9", combined: false, target: "kick" }],
  });
  renderDialog();
  change(kickInput(), "kick_user");
  await submit();
  expect(findOpenCounterpart).not.toHaveBeenCalled();
  expect(setPair).not.toHaveBeenCalled();
  expect(addRooms).toHaveBeenLastCalledWith({ kick, twitch: null, combined: false });
});

it.each(["closed", "paired"])("opens the new Twitch tab alone when its counterpart was %s during lookup", async (state) => {
  const link = deferred();
  findOpenCounterpart.mockReturnValue(link.promise);
  addRooms.mockReturnValue({ id: OPEN_TWITCH.id });
  useChatStore.setState({ chatrooms: [OPEN_KICK] });
  renderDialog();
  change(twitchInput(), linkedTwitch.login);
  await submit();

  if (state === "closed") {
    useChatStore.setState({ chatrooms: [] });
  } else {
    useChatStore.setState({ pairs: [{ kickId: OPEN_KICK.id, twitchId: "twitch:9", combined: false, target: "kick" }] });
  }
  await act(async () => link.resolve(OPEN_KICK));

  expect(setPair).not.toHaveBeenCalled();
  expect(switchRoom).toHaveBeenCalledWith(OPEN_TWITCH.id);
});

it("does not add the Twitch room if its account signs out during the 7TV lookup", async () => {
  const link = deferred();
  findOpenCounterpart.mockReturnValue(link.promise);
  useChatStore.setState({ chatrooms: [OPEN_KICK] });
  renderDialog();
  change(twitchInput(), linkedTwitch.login);
  await submit();

  await act(async () => {
    useChatStore.setState({ twitchStatus: twitchStatus(false) });
    link.resolve(OPEN_KICK);
  });

  expect(screen.getByText("The Twitch account changed. Review the channels and try again.")).toBeTruthy();
  expect(addRooms).not.toHaveBeenCalled();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("keeps the signed-out Kick shortcut, focus and draft without looking up Twitch", async () => {
  useChatStore.setState({ twitchStatus: twitchStatus(false) });
  renderDialog(false);

  fireEvent.keyDown(window, { key: "t", ctrlKey: true });
  expect(document.activeElement).toBe(kickInput());
  expect(screen.queryByRole("textbox", { name: "Twitch channel" })).toBeNull();
  change(kickInput(), "Kick_User");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(window, { key: "j", metaKey: true });
  expect(document.activeElement).toBe(kickInput());
  expect(kickInput().value).toBe("Kick_User");
  await discover();
  await submit();

  expect(resolveChannel.mock.calls).toEqual([["kick", "kick_user"]]);
  expect(findLinkedChannels).not.toHaveBeenCalled();
  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: null, combined: false });
  expect(switchRoom).toHaveBeenCalledWith(21);
});

it("does not resolve a pasted Twitch URL until an account signs in", async () => {
  useChatStore.setState({ twitchStatus: twitchStatus(false) });
  renderDialog();
  change(kickInput(), "https://twitch.tv/alternate_twitch");
  await discover();
  await submit();

  expect(screen.getAllByRole("alert")).toContain(screen.getByText(/Sign in to Twitch/));
  expect(resolveChannel).not.toHaveBeenCalled();
  expect(addRooms).not.toHaveBeenCalled();
});

it("routes a pasted Twitch link to its own field and can add only Twitch", async () => {
  addRooms.mockReturnValue({ id: "twitch:32" });
  renderDialog();
  change(kickInput(), "https://www.twitch.tv/Alternate_Twitch?tt_content=channel");

  expect(kickInput().value).toBe("");
  expect(twitchInput().value).toBe("alternate_twitch");
  await submit();
  expect(addRooms).toHaveBeenCalledWith({ kick: null, twitch: linkedTwitch, combined: false });
  expect(switchRoom).toHaveBeenCalledWith("twitch:32");
});

it("shows a verified counterpart before adding a combined room without looking up either channel again", async () => {
  findLinkedChannels.mockResolvedValue([linkedTwitch]);
  renderDialog();
  change(kickInput(), "kick.com/kick-user");
  await discover();

  expect(twitchInput().value).toBe(linkedTwitch.login);
  expect(screen.getByRole("status").textContent).toMatch(/Online · Linked channel found/);
  expect(screen.getByRole("radio", { name: "Combined" }).checked).toBe(true);
  await submit();

  expect(resolveChannel.mock.calls).toEqual([["kick", "kick-user"]]);
  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: linkedTwitch, combined: true });
});

it("leaves multiple Kick suggestions unselected for a Twitch starting channel", async () => {
  const secondKick = { user: { username: "second" }, slug: "second", chatroom: { id: 29 } };
  findLinkedChannels.mockResolvedValue([kick, secondKick]);
  renderDialog();
  change(twitchInput(), linkedTwitch.login);
  await discover();

  expect(findLinkedChannels).toHaveBeenCalledWith("twitch", linkedTwitch, expect.any(AbortSignal));
  expect(kickInput().value).toBe("");
  change(screen.getByRole("combobox", { name: /choose a linked kick channel/i }), "second");
  expect(kickInput().value).toBe("second");
  fireEvent.click(screen.getByRole("radio", { name: "Separate" }));
  await submit();

  expect(addRooms).toHaveBeenCalledWith({ kick: secondKick, twitch: linkedTwitch, combined: false });
});

it("only tries the same name when the user explicitly chooses it", async () => {
  const sameNameTwitch = { login: "kick_user", id: "59" };
  resolveChannel.mockResolvedValueOnce(kick).mockResolvedValueOnce(sameNameTwitch);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();

  expect(twitchInput().value).toBe("");
  expect(resolveChannel.mock.calls).toEqual([["kick", "kick-user"]]);
  fireEvent.click(screen.getByRole("button", { name: "Use the same name on Twitch" }));
  expect(twitchInput().value).toBe("Kick_User");
  await submit();

  expect(resolveChannel.mock.calls).toEqual([
    ["kick", "kick-user"],
    ["twitch", "kick_user"],
  ]);
  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: sameNameTwitch, combined: true });
});

it("submits a manual override instead of the resolved 7TV suggestion", async () => {
  findLinkedChannels.mockResolvedValue([linkedTwitch]);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();
  expect(twitchInput().value).toBe(linkedTwitch.login);

  change(twitchInput(), manualTwitch.login);
  expect(screen.getByRole("status").textContent).toContain("Manual entry");
  await submit();

  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: manualTwitch, combined: true });
});

it("respects clearing a linked prefill to add only one platform", async () => {
  findLinkedChannels.mockResolvedValue([linkedTwitch]);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();
  expect(twitchInput().value).toBe(linkedTwitch.login);

  change(twitchInput(), "");
  await discover();
  expect(twitchInput().value).toBe("");
  await submit();

  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: null, combined: false });
});

it("does not overwrite manual input when a linked-channel lookup completes late", async () => {
  const pendingLink = deferred();
  findLinkedChannels.mockReturnValueOnce(pendingLink.promise);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();
  expect(findLinkedChannels).toHaveBeenCalledWith("kick", kick, expect.any(AbortSignal));

  change(twitchInput(), manualTwitch.login);
  await act(async () => pendingLink.resolve([linkedTwitch]));
  expect(twitchInput().value).toBe(manualTwitch.login);
  await submit();

  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: manualTwitch, combined: true });
});

it("does not carry a linked target from a replaced source or let a stale source win", async () => {
  const staleLink = deferred();
  const nextKick = { user: { username: "next" }, slug: "next", chatroom: { id: 57 } };
  resolveChannel.mockResolvedValueOnce(kick).mockResolvedValueOnce(nextKick);
  findLinkedChannels.mockReturnValueOnce(staleLink.promise).mockResolvedValueOnce([manualTwitch]);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();
  change(kickInput(), "next");
  await discover();
  expect(twitchInput().value).toBe(manualTwitch.login);

  await act(async () => staleLink.resolve([linkedTwitch]));
  expect(twitchInput().value).toBe(manualTwitch.login);
  await submit();

  expect(addRooms).toHaveBeenCalledWith({ kick: nextKick, twitch: manualTwitch, combined: true });
});

it.each([
  ["kick-user", kickInput, twitchInput, "Twitch"],
  [linkedTwitch.login, twitchInput, kickInput, "Kick"],
])("shows matching progress and a distinct online no-match result for %s", async (name, source, counterpart, platform) => {
  const pendingLink = deferred();
  findLinkedChannels.mockReturnValue(pendingLink.promise);
  renderDialog();
  expect(screen.getByRole("status").textContent).toContain("Enter either channel to check for a link");
  expect(findLinkedChannels).not.toHaveBeenCalled();

  change(source(), name);
  await discover();
  expect(screen.getByRole("status").textContent).toContain(`Looking for a linked ${platform} channel`);
  expect(counterpart().value).toBe("");

  await act(async () => pendingLink.resolve([]));
  expect(screen.getByRole("status").textContent).toContain(`Online · No verified ${platform} match`);
  expect(counterpart().value).toBe("");
});

it("reports an unavailable 7TV lookup and still accepts a manual counterpart", async () => {
  findLinkedChannels.mockResolvedValue(null);
  renderDialog();
  change(kickInput(), "kick-user");
  await discover();

  expect(screen.getByRole("status").textContent).toContain("Unavailable · Enter the other channel manually");
  expect(twitchInput().value).toBe("");
  change(twitchInput(), manualTwitch.login);
  await submit();

  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: manualTwitch, combined: true });
});

it("does not claim 7TV responded when a typed channel could not be resolved", async () => {
  renderDialog();
  change(kickInput(), "unknown");
  await discover();

  expect(screen.getByRole("status").textContent).toContain("Could not look up the Kick channel");
  expect(findLinkedChannels).not.toHaveBeenCalled();
});

it("starts discovery immediately for a paste or complete URL but debounces ordinary typing", async () => {
  findLinkedChannels.mockResolvedValue([linkedTwitch]);
  renderDialog();

  paste(kickInput(), "kick-user");
  await advance(0);
  expect(resolveChannel.mock.calls).toEqual([["kick", "kick-user"]]);
  expect(findLinkedChannels).toHaveBeenCalledTimes(1);
  expect(twitchInput().value).toBe(linkedTwitch.login);

  cleanup();
  renderDialog();
  change(kickInput(), "https://kick.com/kick-user");
  await advance(0);
  expect(findLinkedChannels).toHaveBeenCalledTimes(2);

  cleanup();
  renderDialog();
  change(kickInput(), "https://kick.com/");
  change(kickInput(), "https://kick.com/k");
  change(kickInput(), "https://kick.com/kick_user");
  await advance(149);
  expect(resolveChannel).toHaveBeenCalledTimes(2);
  expect(findLinkedChannels).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(findLinkedChannels).toHaveBeenCalledTimes(3);
});

it("lets a submit reuse the source lookup started by a pasted discovery that is still pending", async () => {
  const pendingKick = deferred();
  resolveChannel.mockReturnValueOnce(pendingKick.promise);
  renderDialog();
  paste(kickInput(), "kick-user");
  await advance(0);
  await submit();
  await act(async () => pendingKick.resolve(kick));

  expect(resolveChannel.mock.calls).toEqual([["kick", "kick-user"]]);
  expect(addRooms).toHaveBeenCalledWith({ kick, twitch: null, combined: false });
  expect(switchRoom).toHaveBeenCalledWith(21);
});

it("aborts the previous linked-channel request when the source changes or is overridden", async () => {
  const signals = [];
  const nextKick = { user: { username: "next" }, slug: "next", chatroom: { id: 57 } };
  resolveChannel.mockResolvedValueOnce(kick).mockResolvedValueOnce(nextKick);
  findLinkedChannels.mockImplementation((platform, channel, signal) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  renderDialog();

  change(kickInput(), "kick-user");
  await advance(150);
  await advance(0);
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);

  change(kickInput(), "next");
  expect(signals[0].aborted).toBe(true);
  await advance(150);
  await advance(0);
  expect(signals).toHaveLength(2);
  expect(signals[1].aborted).toBe(false);

  change(twitchInput(), manualTwitch.login);
  expect(signals[1].aborted).toBe(true);
});

it("does not add a room from a submit that was canceled while resolving", async () => {
  const pendingChannel = deferred();
  resolveChannel.mockReturnValueOnce(pendingChannel.promise);
  renderDialog();
  change(kickInput(), "kick-user");
  await submit();
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.keyDown(window, { key: "t", ctrlKey: true });
  change(kickInput(), "different");
  await act(async () => pendingChannel.resolve(kick));

  expect(kickInput().value).toBe("different");
  expect(addRooms).not.toHaveBeenCalled();
  expect(switchRoom).not.toHaveBeenCalled();
});
