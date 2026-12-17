import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";

let useChatStore;
let getSelfInfo;

const ME = { id: 9, username: "viewer" };
const unavailable = () => Promise.reject(new Error("Kick profile unavailable"));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  getSelfInfo = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      location: { pathname: "/fixture.html" },
      app: { store: { get: vi.fn(async () => ({})) }, telemetry: { recordError: vi.fn() }, kick: { getSelfInfo } },
    }),
  );
  ({ default: useChatStore } = await import("../src/renderer/src/providers/ChatProvider.jsx"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps an unreachable Kick profile signed in and retries with backoff until Kick answers", async () => {
  getSelfInfo.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable).mockResolvedValueOnce(ME);
  expect(await useChatStore.getState().cacheCurrentUser()).toBeNull();
  expect(useChatStore.getState()).toMatchObject({ currentUser: null, kickProfileUnavailable: true });

  await vi.advanceTimersByTimeAsync(5_000);
  expect(getSelfInfo).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(getSelfInfo).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(getSelfInfo).toHaveBeenCalledTimes(3);
  expect(useChatStore.getState()).toMatchObject({ currentUser: ME, kickProfileUnavailable: false });

  await vi.advanceTimersByTimeAsync(600_000);
  window.dispatchEvent(new Event("online"));
  expect(getSelfInfo).toHaveBeenCalledTimes(3);
});

it("retries at once when the network returns, and shows signed out only when Kick refuses the session", async () => {
  getSelfInfo.mockImplementationOnce(unavailable).mockResolvedValueOnce(null);
  await useChatStore.getState().cacheCurrentUser();
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  expect(getSelfInfo).toHaveBeenCalledTimes(2);
  expect(useChatStore.getState()).toMatchObject({ currentUser: null, kickProfileUnavailable: false });

  await vi.advanceTimersByTimeAsync(600_000);
  expect(getSelfInfo).toHaveBeenCalledTimes(2);
});

it("never replaces a known account because a later lookup failed", async () => {
  useChatStore.setState({ currentUser: ME });
  getSelfInfo.mockImplementationOnce(unavailable);
  await useChatStore.getState().cacheCurrentUser();
  expect(useChatStore.getState()).toMatchObject({ currentUser: ME, kickProfileUnavailable: false });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(getSelfInfo).toHaveBeenCalledTimes(1);
});
