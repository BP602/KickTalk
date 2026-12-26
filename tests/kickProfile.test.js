import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { getSelfInfo as kickApiGetSelfInfo } from "../utils/services/kick/kickAPI";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";

let useChatStore;
let getSelfInfo;

const ME = { id: 9, username: "viewer" };
const unavailable = () => Promise.reject(new Error("Kick profile unavailable"));

const SELF_INFO_TIMEOUT_MS = 10_000;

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

describe("getSelfInfo", () => {
  beforeEach(() => {
    axios.get.mockReset();
  });

  it("bounds the profile request to 10 seconds so a hung read cannot block later attempts", async () => {
    axios.get.mockResolvedValue({ data: ME });
    await expect(kickApiGetSelfInfo("token", "session")).resolves.toEqual({ data: ME });
    expect(axios.get).toHaveBeenCalledExactlyOnceWith(
      "https://kick.com/api/v1/user",
      expect.objectContaining({ timeout: SELF_INFO_TIMEOUT_MS }),
    );
  });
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

it("shares one session profile read between concurrent startup callers", async () => {
  let resolve;
  getSelfInfo.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const first = useChatStore.getState().cacheCurrentUser();
  const second = useChatStore.getState().cacheCurrentUser();
  expect(getSelfInfo).toHaveBeenCalledTimes(1);
  resolve(ME);
  await expect(first).resolves.toBe(ME);
  await expect(second).resolves.toBe(ME);
  expect(useChatStore.getState()).toMatchObject({ currentUser: ME, kickProfileUnavailable: false });
});

it("discards an older session's answer after the account changes", async () => {
  let tokens = { token: "one", session: "session-one" };
  window.app.auth = {
    getToken: () => tokens,
    getKickAccountId: () => (tokens.token === "one" ? "1" : "2"),
  };
  const NEW = { id: 2, username: "new-viewer" };
  let resolveOld;
  let resolveNew;
  getSelfInfo
    .mockImplementationOnce(() => new Promise((done) => { resolveOld = done; }))
    .mockImplementationOnce(() => new Promise((done) => { resolveNew = done; }));

  const oldRead = useChatStore.getState().cacheCurrentUser();
  tokens = { token: "two", session: "session-two" };
  const newRead = useChatStore.getState().cacheCurrentUser();
  expect(getSelfInfo).toHaveBeenCalledTimes(2);

  resolveNew(NEW);
  await expect(newRead).resolves.toBe(NEW);
  expect(useChatStore.getState().currentUser).toBe(NEW);
  resolveOld(ME);
  await expect(oldRead).resolves.toBeNull();
  expect(useChatStore.getState().currentUser).toBe(NEW);
});

it("starts a fresh read when the session changes while the old read is pending", async () => {
  let tokens = { token: "one", session: "session-one" };
  window.app.auth = { getToken: () => tokens, getKickAccountId: () => "1" };
  const NEW = { id: 2, username: "new-viewer" };
  let resolveOld;
  getSelfInfo
    .mockImplementationOnce(() => new Promise((done) => { resolveOld = done; }))
    .mockResolvedValueOnce(NEW);

  const oldRead = useChatStore.getState().cacheCurrentUser();
  tokens = { token: "two", session: "session-two" };
  resolveOld(ME);
  await expect(oldRead).resolves.toBe(NEW);
  expect(getSelfInfo).toHaveBeenCalledTimes(2);
  expect(useChatStore.getState().currentUser).toBe(NEW);
});
