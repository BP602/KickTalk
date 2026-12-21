import { afterEach, expect, it } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { cleanup, render } from "@testing-library/react";
import ChattersButton from "../src/renderer/src/components/Chat/ChattersButton";
import { combinedLive } from "../src/renderer/src/utils/chatDisplay";

afterEach(cleanup);

const twitchRoom = { id: "twitch:9", platform: "twitch", username: "chan" };

it("shows a Twitch room as offline only once its status is known", () => {
  for (const [live, text, name] of [
    [true, "LIVE", "Chatters, live"],
    [false, "OFFLINE", "Chatters, offline"],
    // After an account change the store resets `live` to undefined until the next lookup.
    [undefined, "—", "Chatters, live status unknown"],
  ]) {
    const view = render(<ChattersButton twitchRoom={{ ...twitchRoom, live }} showStatus live={combinedLive(live)} />);
    expect(view.container.querySelector(".swissStatus").textContent).toBe(text);
    expect(view.getByRole("button", { name })).toBeTruthy();
    cleanup();
  }
});

it("treats a combined room as live when either platform is, and offline only when both are", () => {
  expect(combinedLive(true, undefined)).toBe(true);
  expect(combinedLive(false, true)).toBe(true);
  expect(combinedLive(false, undefined)).toBeUndefined();
  expect(combinedLive(false, false)).toBe(false);
});

it("leaves the Chatters name unchanged outside Swiss Modernist", () => {
  const view = render(<ChattersButton twitchRoom={{ ...twitchRoom, live: false }} live={false} />);
  expect(view.getByRole("button", { name: "Chatters" })).toBeTruthy();
  expect(view.container.querySelector(".swissStatus")).toBeNull();
});
