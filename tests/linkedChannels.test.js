import { beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import queueChannelFetch from "../utils/fetchQueue.js";
import { findLinkedChannels, findOpenCounterpart, resolveChannel } from "../utils/services/seventv/linkedChannels.js";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));
vi.mock("../utils/fetchQueue.js", () => ({ default: vi.fn() }));

const kickRaw = (userId, username) => ({
  id: userId + 1000,
  user_id: userId,
  slug: username,
  user: { username },
  chatroom: { id: userId + 2000 },
});
const twitchDto = (id, login) => ({ id, login, displayName: login, avatar: "" });
const conn = (platform, id, username) => ({ platform, id, username });
const stv = (connections) => ({ status: 200, data: { user: { connections } } });
const resolveTwitch = vi.fn();
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  axios.get.mockReset();
  queueChannelFetch.mockReset();
  resolveTwitch.mockReset();
  globalThis.window = { app: { twitch: { resolve: resolveTwitch } } };
});

describe("resolveChannel", () => {
  it("resolves the same typed name independently on each platform", async () => {
    queueChannelFetch.mockResolvedValue(kickRaw(1, "same"));
    resolveTwitch.mockResolvedValue(twitchDto("999", "same"));
    await expect(resolveChannel("kick", " @same ")).resolves.toEqual(kickRaw(1, "same"));
    await expect(resolveChannel("twitch", "@Same")).resolves.toEqual(twitchDto("999", "same"));
    expect(queueChannelFetch).toHaveBeenCalledWith("same", { identityOnly: true });
    expect(resolveTwitch).toHaveBeenCalledWith({ login: "same", identityOnly: true });
  });

  it.each([["error"], [{ message: "not found" }], [null]])(
    "returns null for failed or missing Kick channel %j",
    async (value) => {
      queueChannelFetch.mockResolvedValue(value);
      await expect(resolveChannel("kick", "x")).resolves.toBeNull();
    },
  );
});

describe("findOpenCounterpart", () => {
  it("matches open rooms by native ID from 7TV alone, in both directions", async () => {
    const twitchRooms = [
      { id: "twitch:1", platform: "twitch", broadcasterId: "1" },
      { id: "twitch:555", platform: "twitch", broadcasterId: "555" },
    ];
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "same"), conn("TWITCH", "555", "renamed")]));
    await expect(findOpenCounterpart("kick", kickRaw(1, "same"), twitchRooms)).resolves.toBe(twitchRooms[1]);
    expect(resolveTwitch).not.toHaveBeenCalled();

    const kickRooms = [{ id: 2008, platform: "kick", streamerData: kickRaw(8, "other") }, { id: 2007, platform: "kick", streamerData: kickRaw(7, "linked") }];
    axios.get.mockResolvedValue(stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "linked")]));
    await expect(findOpenCounterpart("twitch", twitchDto("555", "x"), kickRooms)).resolves.toBe(kickRooms[1]);
    expect(queueChannelFetch).not.toHaveBeenCalled();
  });

  it("does not choose between multiple open linked rooms", async () => {
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "same"), conn("TWITCH", "555", "x"), conn("TWITCH", "9", "y")]));
    const rooms = [
      { id: "twitch:9", platform: "twitch", broadcasterId: "9" },
      { id: "twitch:555", platform: "twitch", broadcasterId: "555" },
    ];
    await expect(findOpenCounterpart("kick", kickRaw(1, "same"), rooms)).resolves.toBeNull();
  });

  it("asks nothing without candidate rooms and returns null on no link or a failed lookup", async () => {
    await expect(findOpenCounterpart("kick", kickRaw(1, "same"), [])).resolves.toBeNull();
    expect(axios.get).not.toHaveBeenCalled();
    const rooms = [{ id: "twitch:9", platform: "twitch", broadcasterId: "9" }];
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "same"), conn("TWITCH", "555", "x")]));
    await expect(findOpenCounterpart("kick", kickRaw(1, "same"), rooms)).resolves.toBeNull();
    axios.get.mockRejectedValue(new Error("offline"));
    await expect(findOpenCounterpart("kick", kickRaw(1, "same"), rooms)).resolves.toBeNull();
  });
});

describe("findLinkedChannels", () => {
  it("finds Twitch counterparts by ID without any emote data and keeps different-user same-name out", async () => {
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "same"), conn("TWITCH", "555", "renamed_login")]));
    resolveTwitch.mockResolvedValue(twitchDto("555", "renamed_login"));
    const result = await findLinkedChannels("kick", kickRaw(1, "same"));
    expect(result).toEqual([twitchDto("555", "renamed_login")]);
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(axios.get.mock.calls[0][0]).toBe("https://7tv.io/v3/users/kick/1");
    expect(resolveTwitch).toHaveBeenCalledWith({ id: "555", identityOnly: true });
  });

  it("finds Kick counterparts from a Twitch channel, matching the Kick user ID", async () => {
    axios.get.mockResolvedValue(stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "kick_name")]));
    queueChannelFetch.mockResolvedValue(kickRaw(7, "kick-name"));
    const result = await findLinkedChannels("twitch", twitchDto("555", "x"));
    expect(result).toEqual([kickRaw(7, "kick-name")]);
    expect(axios.get.mock.calls[0][0]).toBe("https://7tv.io/v3/users/twitch/555");
    expect(queueChannelFetch).toHaveBeenCalledWith("kick_name", { identityOnly: true });
  });

  it("returns every verified link for multiple connections and drops unresolvable ones", async () => {
    axios.get.mockResolvedValue(
      stv([
        conn("KICK", "1", "k"),
        conn("TWITCH", "10", "a"),
        conn("TWITCH", "11", "b"),
        conn("TWITCH", "12", "gone"),
        conn("TWITCH", "10", "dup"),
      ]),
    );
    resolveTwitch.mockImplementation(async ({ id }) => (id === "12" ? null : twitchDto(id, `l${id}`)));
    await expect(findLinkedChannels("kick", kickRaw(1, "k"))).resolves.toEqual([
      twitchDto("10", "l10"),
      twitchDto("11", "l11"),
    ]);
  });

  it("rejects a stale Kick link whose old name now belongs to another user", async () => {
    axios.get.mockResolvedValue(stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "oldname")]));
    queueChannelFetch.mockResolvedValue(kickRaw(8, "oldname"));
    await expect(findLinkedChannels("twitch", twitchDto("555", "x"))).resolves.toEqual([]);
  });

  it("rejects a Twitch response for a different ID than the linked one", async () => {
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "k"), conn("TWITCH", "555", "x")]));
    resolveTwitch.mockResolvedValue(twitchDto("556", "x"));
    await expect(findLinkedChannels("kick", kickRaw(1, "k"))).resolves.toEqual([]);
  });

  it("rejects a 7TV user that does not actually contain the queried ID", async () => {
    axios.get.mockResolvedValue(stv([conn("KICK", "2", "other"), conn("TWITCH", "555", "x")]));
    await expect(findLinkedChannels("kick", kickRaw(1, "k"))).resolves.toEqual([]);
    expect(resolveTwitch).not.toHaveBeenCalled();
  });

  it.each([
    ["7TV 404", () => axios.get.mockRejectedValue({ response: { status: 404 } })],
    ["no connections", () => axios.get.mockResolvedValue(stv([conn("KICK", "1", "k")]))],
    ["no user", () => axios.get.mockResolvedValue({ status: 200, data: {} })],
    [
      "channel resolve failure",
      () => {
        axios.get.mockResolvedValue(stv([conn("KICK", "1", "k"), conn("TWITCH", "5", "x")]));
        resolveTwitch.mockRejectedValue(new Error("network"));
      },
    ],
  ])("returns an empty list on %s", async (_name, arrange) => {
    arrange();
    await expect(findLinkedChannels("kick", kickRaw(1, "k"))).resolves.toEqual([]);
  });

  it.each([
    ["network failure", () => axios.get.mockRejectedValue(new Error("boom"))],
    ["server failure", () => axios.get.mockResolvedValue({ status: 500, data: {} })],
  ])("reports 7TV as unavailable on %s instead of returning an empty match list", async (_name, arrange) => {
    arrange();
    await expect(findLinkedChannels("kick", kickRaw(1, "k"))).resolves.toBeNull();
  });

  it("returns nothing for an unsupported platform or channel without an ID", async () => {
    await expect(findLinkedChannels("youtube", { id: "1" })).resolves.toEqual([]);
    await expect(findLinkedChannels("kick", { user: {} })).resolves.toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
  });
});

describe("findLinkedChannels with a superseding signal", () => {
  it("bounds the 7TV request and forwards the signal to it only when given", async () => {
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "k")]));
    const controller = new AbortController();
    await findLinkedChannels("kick", kickRaw(1, "k"), controller.signal);
    await findLinkedChannels("kick", kickRaw(1, "k"));
    const [, withSignal] = axios.get.mock.calls[0];
    const [, withoutSignal] = axios.get.mock.calls[1];
    expect(withSignal.signal).toBe(controller.signal);
    expect(withSignal.timeout).toBeGreaterThan(0);
    expect(withSignal.timeout).toBeLessThanOrEqual(10_000);
    expect(withoutSignal.signal).toBeUndefined();
    expect(withoutSignal.timeout).toBe(withSignal.timeout);
  });

  it("gives the signal to Kick candidate lookups but never to Twitch IPC", async () => {
    const { signal } = new AbortController();
    axios.get.mockResolvedValue(stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "kick_name")]));
    queueChannelFetch.mockResolvedValue(kickRaw(7, "kick_name"));
    await expect(findLinkedChannels("twitch", twitchDto("555", "x"), signal)).resolves.toEqual([
      kickRaw(7, "kick_name"),
    ]);
    expect(queueChannelFetch).toHaveBeenCalledWith("kick_name", { identityOnly: true, signal });

    axios.get.mockResolvedValue(stv([conn("KICK", "1", "k"), conn("TWITCH", "555", "x")]));
    resolveTwitch.mockResolvedValue(twitchDto("555", "x"));
    await expect(findLinkedChannels("kick", kickRaw(1, "k"), signal)).resolves.toEqual([twitchDto("555", "x")]);
    expect(resolveTwitch.mock.calls).toEqual([[{ id: "555", identityOnly: true }]]);
  });

  it("does nothing when already superseded", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(findLinkedChannels("kick", kickRaw(1, "k"), controller.signal)).resolves.toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it.each([
    ["twitch", twitchDto("555", "x"), [conn("TWITCH", "555", "x"), conn("KICK", "7", "kick_name")]],
    ["kick", kickRaw(1, "k"), [conn("KICK", "1", "k"), conn("TWITCH", "555", "x")]],
  ])("resolves no stale candidate when superseded during the 7TV lookup from %s", async (platform, resolved, links) => {
    const lookup = deferred();
    axios.get.mockReturnValue(lookup.promise);
    const controller = new AbortController();
    const pending = findLinkedChannels(platform, resolved, controller.signal);
    controller.abort();
    lookup.resolve(stv(links));
    await expect(pending).resolves.toEqual([]);
    expect(queueChannelFetch).not.toHaveBeenCalled();
    expect(resolveTwitch).not.toHaveBeenCalled();
  });

  it("stops before the next Kick candidate once superseded", async () => {
    const controller = new AbortController();
    axios.get.mockResolvedValue(
      stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "first"), conn("KICK", "8", "second")]),
    );
    queueChannelFetch.mockImplementation(async () => {
      controller.abort();
      return kickRaw(7, "first");
    });
    await expect(findLinkedChannels("twitch", twitchDto("555", "x"), controller.signal)).resolves.toEqual([]);
    expect(queueChannelFetch).toHaveBeenCalledTimes(1);
  });

  it("stops before the alternate slug of a stale Kick candidate once superseded", async () => {
    const controller = new AbortController();
    axios.get.mockResolvedValue(stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "old_name")]));
    queueChannelFetch.mockImplementation(async () => {
      controller.abort();
      return kickRaw(8, "old_name");
    });
    await expect(findLinkedChannels("twitch", twitchDto("555", "x"), controller.signal)).resolves.toEqual([]);
    expect(queueChannelFetch).toHaveBeenCalledTimes(1);
  });

  it("discards a verified Twitch candidate that lands after being superseded", async () => {
    const controller = new AbortController();
    const candidate = deferred();
    axios.get.mockResolvedValue(stv([conn("KICK", "1", "k"), conn("TWITCH", "555", "x")]));
    resolveTwitch.mockReturnValue(candidate.promise);
    const pending = findLinkedChannels("kick", kickRaw(1, "k"), controller.signal);
    await vi.waitFor(() => expect(resolveTwitch).toHaveBeenCalledTimes(1));
    controller.abort();
    candidate.resolve(twitchDto("555", "x"));
    await expect(pending).resolves.toEqual([]);
  });

  it("discards a verified Kick candidate that lands after being superseded", async () => {
    const controller = new AbortController();
    const candidate = deferred();
    axios.get.mockResolvedValue(stv([conn("TWITCH", "555", "x"), conn("KICK", "7", "kick_name")]));
    queueChannelFetch.mockReturnValue(candidate.promise);
    const pending = findLinkedChannels("twitch", twitchDto("555", "x"), controller.signal);
    await vi.waitFor(() => expect(queueChannelFetch).toHaveBeenCalledTimes(1));
    controller.abort();
    candidate.resolve(kickRaw(7, "kick_name"));
    await expect(pending).resolves.toEqual([]);
  });
});
