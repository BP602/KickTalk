import { beforeEach, expect, it, vi } from "vitest";
import axios from "axios";
import { getBanUser, getTimeoutUser, getUnbanUser } from "../utils/services/kick/kickAPI";

vi.mock("axios", () => ({ default: { post: vi.fn(), delete: vi.fn() } }));

const ROOM = "channel_fixture";
const USER = "guest_fixture";
const token = "fixture-token";
const session = "fixture-session";

beforeEach(() => vi.resetAllMocks());

it("reports a successful empty response for each moderation request", async () => {
  axios.post.mockResolvedValue({ status: 204 });
  axios.delete.mockResolvedValue({ status: 204 });
  await expect(getBanUser(ROOM, USER, token, session)).resolves.toBe(204);
  await expect(getTimeoutUser(ROOM, USER, 5, token, session)).resolves.toBe(204);
  await expect(getUnbanUser(ROOM, USER, token, session)).resolves.toBe(204);
});

it("does not try another channel slug when moderation delivery is uncertain", async () => {
  const failure = new Error("offline fixture timeout");
  axios.post.mockRejectedValue(failure);
  axios.delete.mockRejectedValue(failure);
  await expect(getBanUser(ROOM, USER, token, session)).rejects.toBe(failure);
  await expect(getTimeoutUser(ROOM, USER, 5, token, session)).rejects.toBe(failure);
  await expect(getUnbanUser(ROOM, USER, token, session)).rejects.toBe(failure);
  expect(axios.post.mock.calls.map(([url]) => url)).toEqual([
    `https://kick.com/api/v2/channels/${ROOM}/bans`,
    `https://kick.com/api/v2/channels/${ROOM}/bans`,
  ]);
  expect(axios.delete.mock.calls.map(([url]) => url)).toEqual([
    `https://kick.com/api/v2/channels/${ROOM}/bans/${USER}`,
  ]);
});
