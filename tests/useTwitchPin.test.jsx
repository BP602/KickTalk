import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, renderHook } from "@testing-library/react";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import { useTwitchPin } from "../src/renderer/src/components/Chat/hooks/useTwitchPin";

const ROOM = "twitch:9";
const ACCOUNT = { id: "7", login: "viewer" };

const setModerator = (moderation = true, ids = ["9"]) =>
  act(() =>
    useChatStore.setState({
      twitchStatus: { configured: true, account: ACCOUNT, pending: false, elevated: false, moderation },
      twitchModeratedRooms: { accountId: ACCOUNT.id, ids },
    }),
  );

beforeEach(() => {
  vi.useFakeTimers();
  window.app = { twitch: { pinned: vi.fn(async () => ({ ok: true, pin: null })) } };
});

afterEach(() => {
  cleanup();
  delete window.app;
  vi.useRealTimers();
});

describe("useTwitchPin", () => {
  it("refreshes on open and every minute while visible", async () => {
    const refresh = vi.spyOn(useChatStore.getState(), "refreshTwitchPin").mockImplementation(async () => {});
    setModerator();
    const { result } = renderHook(() => useTwitchPin(ROOM));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(result.current).toBeNull();
    refresh.mockRestore();
  });

  it("pauses polling while hidden and refreshes once when shown again", async () => {
    const refresh = vi.spyOn(useChatStore.getState(), "refreshTwitchPin").mockImplementation(async () => {});
    setModerator();
    renderHook(() => useTwitchPin(ROOM));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(refresh).toHaveBeenCalledTimes(1);

    act(() => {
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => { vi.advanceTimersByTime(300_000); });
    expect(refresh).toHaveBeenCalledTimes(1);

    act(() => {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(refresh).toHaveBeenCalledTimes(3);
    refresh.mockRestore();
  });

  it("does not poll while hidden from the start, but reads once when shown", async () => {
    const refresh = vi.spyOn(useChatStore.getState(), "refreshTwitchPin").mockImplementation(async () => {});
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    setModerator();
    renderHook(() => useTwitchPin(ROOM));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(refresh).toHaveBeenCalledTimes(3);
    refresh.mockRestore();
  });

  it("stops polling on unmount and does not refresh after hiding", async () => {
    const refresh = vi.spyOn(useChatStore.getState(), "refreshTwitchPin").mockImplementation(async () => {});
    setModerator();
    const { unmount } = renderHook(() => useTwitchPin(ROOM));
    expect(refresh).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => { vi.advanceTimersByTime(180_000); });
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockRestore();
  });
});
