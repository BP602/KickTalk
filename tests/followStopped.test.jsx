import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import MessagesHandler from "../src/renderer/src/components/Messages/MessagesHandler";

vi.mock("../src/renderer/src/utils/MessageParser", () => ({ MessageParser: ({ message }) => message?.content ?? null }));
vi.mock("react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent, className, onScroll }) => (
    <div className={className} onScroll={onScroll}>
      {data.map((row, index) => <div key={row.id}>{itemContent(index, row)}</div>)}
    </div>
  ),
}));

// jsdom has no layout: the scroller's size is set by hand and clamps scrollTop the way a browser does.
const VIEW = 800;
let height;
let top;
let list;
const report = vi.fn();

const row = (id) => ({
  id, chatroom_id: 42, type: "message", content: id, created_at: new Date(0).toISOString(), metadata: {}, deleted: false,
  sender: { id: 5, username: "listener", slug: "listener" },
});
const settings = { general: { timestampFormat: "disabled" }, moderation: {}, notifications: {}, chatrooms: {}, sevenTV: {} };
const pass = (ms) => act(() => vi.advanceTimersByTime(ms));

const open = (props) => {
  const { container } = render(
    <MessagesHandler messages={[row("one"), row("two")]} chatroomId={42} slug="fixture" allStvEmotes={[]} subscriberBadges={[]}
      kickTalkBadges={[]} settings={settings} userChatroomInfo={{}} username="me" userId={9} donators={[]}
      onMentionJumpConsumed={() => {}} {...props} />,
  );
  list = container.querySelector(".chatMessageScroller");
  Object.defineProperties(list, {
    clientHeight: { get: () => VIEW },
    scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value) => { top = Math.min(value, height - VIEW); } },
  });
  // Until the list has settled at its end.
  pass(500);
  fireEvent.scroll(list);
};
const end = () => height - VIEW;
// The list ends up `distance` px above its end.
const shift = (distance) => {
  top = end() - distance;
  fireEvent.scroll(list);
};
const isPaused = () => screen.queryByText("Scroll to bottom") !== null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance", "setTimeout", "clearTimeout"] });
  window.app = { telemetry: { recordFollowStopped: report } };
  height = 9000;
  top = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  report.mockClear();
});

describe("a list that stops following on its own", () => {
  it("reports a pause nobody asked for, with fixed categories only", () => {
    open();
    expect(top).toBe(end());
    shift(360);
    expect(isPaused()).toBe(true);
    expect(report.mock.calls).toEqual([[{ cause: "paused", distance: "250_499", list: "kick" }]]);
  });

  it("names combined and Twitch lists", () => {
    open({ paired: true, twitchRoom: { id: "twitch:43", login: "other" } });
    shift(700);
    cleanup();
    open({ chatroomId: "twitch:43", messages: [], twitchRoom: { id: "twitch:43", login: "other" } });
    shift(1200);
    expect(report.mock.calls.map(([event]) => [event.list, event.distance])).toEqual([["combined", "500_999"], ["twitch", "1000_up"]]);
  });

  it("reports a pause after Scroll to bottom, whose click is not reader scrolling", () => {
    open();
    list.dispatchEvent(new WheelEvent("wheel"));
    shift(3000);
    expect(report).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Scroll to bottom"));
    pass(1000);
    expect(top).toBe(end());
    fireEvent.scroll(list);
    shift(360);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("reports a list that still follows but stays short of its end, once it had time to recover", () => {
    open();
    shift(180);
    pass(900);
    expect(report).not.toHaveBeenCalled();
    pass(200);
    expect(isPaused()).toBe(false);
    expect(report.mock.calls).toEqual([[{ cause: "short_of_end", distance: "100_249", list: "kick" }]]);
  });

  it("stays quiet when the list recovers, moves by less than two messages, or closes", () => {
    open();
    shift(180);
    top = end();
    pass(2000);
    shift(60);
    pass(2000);
    shift(180);
    cleanup();
    pass(2000);
    expect(report).not.toHaveBeenCalled();
  });
});

describe("a reader who scrolls", () => {
  const pointer = (target, type, init) => fireEvent(target, new MouseEvent(type, { bubbles: true, ...init }));
  const text = () => list.querySelector("[data-message-id]");

  it.each([
    ["wheel", () => list.dispatchEvent(new WheelEvent("wheel"))],
    ["touch", () => fireEvent.touchMove(list)],
    ["a key in the list", () => fireEvent.keyDown(text(), { key: "PageUp" })],
    ["a key while nothing has the focus", () => fireEvent.keyDown(document.body, { key: "PageUp" })],
    ["the scrollbar", () => pointer(list, "pointerdown", { buttons: 1 })],
    ["dragging a text selection", () => pointer(text(), "pointerdown", { buttons: 1 })],
    ["a selection drag that just ended", () => {
      pointer(text(), "pointerdown", { buttons: 1 });
      pass(3000);
      pointer(window, "pointerup", { buttons: 0 });
    }],
    ["middle-click scrolling", () => {
      pointer(text(), "pointerdown", { button: 1, buttons: 4 });
      pointer(window, "pointerup", { button: 1, buttons: 0 });
    }],
  ])("is not reported: %s", (_name, scroll) => {
    open();
    scroll();
    pass(3000);
    shift(180);
    pass(2000);
    shift(360);
    expect(isPaused()).toBe(true);
    expect(report).not.toHaveBeenCalled();
  });

  it("is not reported for typing elsewhere, which does not count as scrolling either", () => {
    open();
    fireEvent.keyDown(document.body, { key: "a" });
    pass(3000);
    expect(report).not.toHaveBeenCalled();
    shift(360);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("is not reported for a mention jump or for a pointer that holds the list", () => {
    open({ mentionJump: { messageId: "one", chatroomId: 42, platform: "kick" } });
    shift(4000);
    shift(5000);
    cleanup();
    top = 0;
    open();
    fireEvent.pointerOver(text());
    height += 900;
    fireEvent.scroll(list);
    pass(3000);
    expect(report).not.toHaveBeenCalled();
  });
});
