import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import useFollowLatest from "../src/renderer/src/components/Messages/useFollowLatest";

// jsdom has no layout: the scroller's size is set by hand and clamps scrollTop the way a browser does.
const VIEW = 800;
let list;
let follow;
let height;
let top;

function List({ rows, paused }) {
  const container = useRef(null);
  follow = useFollowLatest(container, rows, paused);
  const size = (element) => {
    if (!element || list === element) return;
    list = element;
    Object.defineProperties(element, {
      scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: (value) => { top = Math.min(value, height - VIEW); } },
    });
  };
  return <div ref={container}><div className="chatMessageScroller" ref={size} /></div>;
}

const gap = () => height - VIEW - top;
const frames = (count) => act(() => vi.advanceTimersByTime(count * 16));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  list = null;
  height = 9000;
  top = 100;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// The reader clicks the button, which leaves the pointer over a message, and the rows that waited are mounted after that.
const jumpUnderPointer = () => {
  const rows = [];
  const view = render(<List rows={rows} paused />);
  act(() => follow.jumpToLatest());
  view.rerender(<List rows={rows} paused={false} />);
  view.rerender(<List rows={rows} paused />);
  height += 360;
  top -= 100;
};

it("finishes a jump to the newest row although the pointer then holds the list", () => {
  jumpUnderPointer();
  expect(follow.settling()).toBe(true);
  frames(2);
  expect(gap()).toBe(0);

  frames(40);
  height += 360;
  frames(5);
  expect(gap()).toBe(360);
});

it("lets a reader who scrolls up during the jump leave", () => {
  jumpUnderPointer();
  list.dispatchEvent(new WheelEvent("wheel"));
  expect(follow.settling()).toBe(false);
  act(() => follow.setFollowing(false));
  top = 5000;
  frames(60);
  expect(top).toBe(5000);
});
