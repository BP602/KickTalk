import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const state = vi.hoisted(() => ({ animateEmotes: "active" }));
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({
  useSettings: () => ({ settings: { general: { animateEmotes: state.animateEmotes } } }),
}));

const decode = vi.hoisted(() => vi.fn());
vi.mock("../src/renderer/src/components/Cosmetics/firstFrameCache", () => ({
  stillPixels: (size) => size,
  firstFrameCache: { request: decode, release: () => {} },
}));

import PaintedName from "../src/renderer/src/components/Cosmetics/PaintedName";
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

it("stops an animated paint like an emote, without ever leaving the name unpainted", async () => {
  const url = "https://cdn.7tv.app/paint/p/layer/1x.webp";
  const paint = { id: "p", url, backgroundImage: `url('${url}')`, shadows: "drop-shadow(red 0px 0px 2px)" };
  const activity = createChatActivity();
  let settle;
  decode.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
  render(
    <ChatActivityContext.Provider value={activity}>
      <PaintedName paint={paint}>viewer</PaintedName>
    </ChatActivityContext.Provider>,
  );
  const style = () => screen.getByText("viewer").style;
  expect(style().backgroundImage).toContain(url);
  expect(decode).not.toHaveBeenCalled();

  wait(QUIET_MS);
  expect(decode).toHaveBeenCalledWith(url, Infinity, "paint");
  expect(style().backgroundImage).toContain(url);
  await act(async () => settle({ src: "blob:still" }));
  expect(style().backgroundImage).toContain("blob:still");
  expect(style().filter).toBe(paint.shadows);

  act(() => activity.touch());
  expect(style().backgroundImage).toContain(url);

  wait(QUIET_MS);
  await act(async () => settle({ failed: true }));
  expect(style().backgroundImage).toContain(url);
});

it("never decodes a gradient paint", () => {
  state.animateEmotes = false;
  decode.mockClear();
  const paint = { id: "g", url: null, backgroundImage: "linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)", shadows: null };
  render(<PaintedName paint={paint}>viewer</PaintedName>);
  expect(screen.getByText("viewer").style.backgroundImage).toContain("linear-gradient");
  expect(decode).not.toHaveBeenCalled();
});
