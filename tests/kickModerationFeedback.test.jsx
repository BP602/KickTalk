import { afterEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import ModActions from "../src/renderer/src/components/Messages/ModActions";
import User from "../src/renderer/src/components/Dialogs/User";

vi.mock("../src/renderer/src/components/Messages/Message", () => ({ default: () => null }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({ clearChatroomEmoteCache: vi.fn() }));

const ALICE = { id: 8, username: "alice" };
const ROOM = { id: 42, username: "fixture_room" };

function bridge() {
  const modActions = { getBanUser: vi.fn(), getUnbanUser: vi.fn(), getTimeoutUser: vi.fn() };
  window.app = { modActions };
  return modActions;
}

const actionsFor = (sender) => <ModActions chatroomName={ROOM.username} message={{ sender }} />;

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete window.app;
});

it("shows ban progress until Kick accepts it and prevents conflicting requests from another row", async () => {
  const mod = bridge();
  const request = Promise.withResolvers();
  mod.getBanUser.mockReturnValue(request.promise);
  render(<><div data-testid="first">{actionsFor(ALICE)}</div><div data-testid="second">{actionsFor(ALICE)}</div></>);
  const first = within(screen.getByTestId("first"));
  const second = within(screen.getByTestId("second"));
  fireEvent.click(first.getByRole("button", { name: "Ban User" }));

  expect(first.getByRole("status").textContent).toBe("Banning…");
  expect(first.getByRole("button", { name: "Banning…" }).disabled).toBe(true);
  expect(first.getByRole("button", { name: "Unban User" }).disabled).toBe(true);
  fireEvent.click(second.getByRole("button", { name: "Unban User" }));
  expect(mod.getUnbanUser).not.toHaveBeenCalled();
  expect(mod.getBanUser).toHaveBeenCalledExactlyOnceWith(ROOM.username, ALICE.username);
  await act(async () => request.resolve({ ok: true }));
  expect(first.getByRole("status").textContent).toBe("Ban accepted.");
  expect(first.getByRole("button", { name: "Unban User" }).disabled).toBe(false);
});

it("keeps the selected timeout duration after a rejection and only retries on another click", async () => {
  const mod = bridge();
  const rejection = Promise.withResolvers();
  mod.getTimeoutUser.mockReturnValueOnce(rejection.promise).mockResolvedValueOnce({ ok: true });
  render(actionsFor(ALICE));
  fireEvent.click(screen.getByRole("button", { name: "Timeout Slider" }));
  fireEvent.keyDown(screen.getByRole("slider", { name: "Timeout duration" }), { key: "Home" });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

  expect(mod.getTimeoutUser).toHaveBeenCalledExactlyOnceWith(ROOM.username, ALICE.username, 1);
  expect(screen.getByRole("button", { name: "Timing out…" }).disabled).toBe(true);
  await act(async () => rejection.resolve({ ok: false, reason: "forbidden" }));
  expect(screen.getByRole("alert").textContent).toBe("Kick did not allow this action.");
  expect(screen.getByRole("button", { name: "Confirm" }).disabled).toBe(false);
  expect(mod.getTimeoutUser).toHaveBeenCalledTimes(1);

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Confirm" })));
  expect(mod.getTimeoutUser).toHaveBeenLastCalledWith(ROOM.username, ALICE.username, 1);
  expect(screen.queryByRole("slider", { name: "Timeout duration" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Timeout accepted.");
});

it("does not show an earlier unban result on a reused user card", async () => {
  const mod = bridge();
  const request = Promise.withResolvers();
  mod.getUnbanUser.mockReturnValue(request.promise);
  let onData;
  Object.assign(window.app, {
    logs: { get: async () => [], onUpdate: () => () => {} },
    userDialog: { onData(callback) { onData = callback; return () => {}; }, pin: async () => {} },
  });
  localStorage.setItem("chatrooms", JSON.stringify([ROOM]));
  render(<User />);
  const open = (sender) => act(async () => onData({
    sender, fetchedUser: sender, chatroomId: ROOM.id, userChatroomInfo: { is_moderator: true },
  }));
  await open(ALICE);
  const controls = () => within(screen.getByRole("group", { name: "Moderation" }));
  fireEvent.click(controls().getByRole("button", { name: "Unban" }));
  expect(controls().getByRole("button", { name: "Unbanning…" }).disabled).toBe(true);
  expect(mod.getUnbanUser).toHaveBeenCalledExactlyOnceWith(ROOM.username, ALICE.username);

  await open({ id: 9, username: "bob" });
  await act(async () => request.resolve({ ok: true }));
  expect(controls().queryByRole("status")).toBeNull();
  expect(controls().getByRole("button", { name: "Unban" }).disabled).toBe(false);
});
