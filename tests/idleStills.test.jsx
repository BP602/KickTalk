import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const state = vi.hoisted(() => ({ animateEmotes: "active" }));
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({
  useSettings: () => ({ settings: { general: { animateEmotes: state.animateEmotes } } }),
}));

import EmoteImage from "../src/renderer/src/components/Cosmetics/EmoteImage";
import { ChatActivityContext, createChatActivity, QUIET_MS } from "../src/renderer/src/utils/chatActivity";

const FILE = { name: "1x.webp", static_name: "1x_static.webp" };
const MOVING = "https://cdn.7tv.app/emote/a/1x.webp";
const STILL = "https://cdn.7tv.app/emote/a/1x_static.webp";
const Pane = ({ activity, alt = "emote" }) => (
  <ChatActivityContext.Provider value={activity}>
    <EmoteImage type="stv" id="a" file={FILE} alt={alt} />
  </ChatActivityContext.Provider>
);
const src = (alt = "emote") => screen.getByAltText(alt).getAttribute("src");
const wait = (ms) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  state.animateEmotes = "active";
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("stops emotes once their own pane is quiet, and starts them at the next activity", () => {
  const quiet = createChatActivity();
  const busy = createChatActivity();
  render(<><Pane activity={quiet} alt="quiet" /><Pane activity={busy} alt="busy" /></>);

  wait(QUIET_MS - 1000);
  act(() => busy.touch());
  expect(src("quiet")).toBe(MOVING);
  wait(1000);
  expect([src("quiet"), src("busy")]).toEqual([STILL, MOVING]);

  act(() => quiet.touch());
  expect(src("quiet")).toBe(MOVING);
  wait(QUIET_MS);
  expect([src("quiet"), src("busy")]).toEqual([STILL, STILL]);
});

it("follows the pane only for that setting, and leaves no timer behind", () => {
  const activity = createChatActivity();
  state.animateEmotes = true;
  const view = render(<Pane activity={activity} />);
  expect(vi.getTimerCount()).toBe(0);
  wait(QUIET_MS * 2);
  expect(src()).toBe(MOVING);

  state.animateEmotes = false;
  view.rerender(<Pane activity={activity} key="never" />);
  act(() => activity.touch());
  expect(src()).toBe(STILL);
  view.unmount();

  state.animateEmotes = "active";
  const again = render(<Pane activity={activity} />);
  expect(vi.getTimerCount()).toBe(1);
  again.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("animates outside a chat pane", () => {
  render(<EmoteImage type="stv" id="a" file={FILE} alt="emote" />);
  wait(QUIET_MS * 2);
  expect(src()).toBe(MOVING);
});

it("keeps a shown emote moving when its still fails to load", () => {
  const activity = createChatActivity();
  const onError = vi.fn();
  render(
    <ChatActivityContext.Provider value={activity}>
      <EmoteImage type="stv" id="a" file={FILE} alt="emote" onError={onError} />
    </ChatActivityContext.Provider>,
  );
  fireEvent.load(screen.getByAltText("emote"));
  wait(QUIET_MS);
  expect(src()).toBe(STILL);
  fireEvent.error(screen.getByAltText("emote"));
  fireEvent.load(screen.getByAltText("emote"));
  expect(src()).toBe(MOVING);
  expect(onError).not.toHaveBeenCalled();
});
