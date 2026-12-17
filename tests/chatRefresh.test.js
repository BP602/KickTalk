import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { chatRefreshInterval } from "../utils/chatRefresh";
import { createChatFeed } from "../src/renderer/src/components/Chat/chatFeed";
import { createChatMeter } from "../src/renderer/src/components/Chat/chatMeter";

const KICK = 42;
const TWITCH = "twitch:42";
const room = () => createStore(() => ({ messages: {} }));
function append(store, id, arrival, extra) {
  const row = { arrival, type: "message", sender: { id: 1 }, ...extra };
  store.setState(({ messages }) => ({ messages: { ...messages, [id]: [...(messages[id] ?? []), row] } }));
}

function display() {
  let next = 0;
  const scheduled = new Map();
  vi.stubGlobal("requestAnimationFrame", (callback) => {
    scheduled.set(++next, callback);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id) => scheduled.delete(id));
  return (time) => {
    const callbacks = Array.from(scheduled.values());
    scheduled.clear();
    callbacks.forEach(callback => callback(time));
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  ...[15, 20, 30, 60, 75, 90, 120, 144, 165, 180, 240, 360].map(fps => [fps, fps]),
  ["display", 360], ["balanced", 60], ["economy", 20],
])(
  "%s publishes at its cadence on a simulated 360 Hz display without queueing the burst",
  (refreshMode, expected) => {
    const store = room();
    const frame = display();
    const feed = createChatFeed(store, KICK, TWITCH, chatRefreshInterval({ refreshMode }));
    const updates = [];
    const stop = feed.subscribe(() => updates.push(feed.getSnapshot().at(-1).arrival));
    for (let i = 0; i < 360; i++) {
      append(store, KICK, 2 * i + 1);
      append(store, TWITCH, 2 * i + 2);
      frame(i * 1000 / 360);
    }
    expect(updates).toHaveLength(expected);
    frame(1000);
    expect(feed.getSnapshot().map(row => row.arrival)).toEqual(Array.from({ length: 720 }, (_, i) => i + 1));
    append(store, KICK, 721);
    stop();
    frame(1100);
    expect(updates.at(-1)).toBe(720);
  },
);

it("carries an old visual interval over to both platforms but never delays clearing an account", () => {
  vi.useFakeTimers();
  const frame = display();
  const store = room();
  const interval = chatRefreshInterval({ batching: true, batchingInterval: 300 });
  const feed = createChatFeed(store, KICK, TWITCH, interval);
  const stop = feed.subscribe(() => {});
  append(store, TWITCH, 1);
  append(store, KICK, 2);
  vi.advanceTimersByTime(299);
  frame(299);
  expect(feed.getSnapshot()).toEqual([]);
  vi.advanceTimersByTime(1);
  frame(300);
  expect(feed.getSnapshot().map(row => row.arrival)).toEqual([1, 2]);
  append(store, TWITCH, 3);
  store.setState(({ messages }) => ({ messages: { [KICK]: messages[KICK] } }));
  expect(feed.getSnapshot().map(row => row.arrival)).toEqual([2]);
  stop();
});

it("shows one message every six seconds as 0.17 msg/s through quiet ticks, then ages it out", () => {
  vi.useFakeTimers();
  const store = room();
  const meter = createChatMeter();
  const stop = meter.watch(store, KICK, TWITCH, new Set());
  for (let arrival = 1; arrival <= 10; arrival++) {
    append(store, arrival % 2 ? KICK : TWITCH, arrival);
    meter.mount(arrival);
    for (let tick = 1; tick <= 6; tick++) {
      vi.advanceTimersByTime(1000);
      const sample = meter.sample();
      if (tick === 6) expect(sample).toMatchObject({ received: 0.17, mounted: 0.17 });
    }
  }
  vi.advanceTimersByTime(1000);
  expect(meter.sample()).toMatchObject({ received: 0.15, mounted: 0.15 });
  vi.advanceTimersByTime(60_000);
  expect(meter.sample()).toMatchObject({ received: 0, mounted: 0 });
  stop();
});

it("separates late, skipped and mounted rows across samples without counting history, remounts or muted chat", () => {
  vi.useFakeTimers();
  const store = room();
  const meter = createChatMeter();
  const stop = meter.watch(store, KICK, TWITCH, new Set(["9"]));
  append(store, KICK, 1, { is_old: true });
  append(store, KICK, 2, { sender: { id: 9 } });
  append(store, KICK, 3, { isOptimistic: true });
  append(store, 77, 4);
  append(store, TWITCH, 5);
  append(store, KICK, 6);
  vi.advanceTimersByTime(10);
  meter.mount(6);
  meter.mount(6);
  append(store, TWITCH, 7, { type: "reply" });
  vi.advanceTimersByTime(990);
  expect(meter.sample()).toEqual({ received: 3, mounted: 1, skipped: 1, pending: 1, p95: 10 });
  meter.mount(7);
  meter.mount(5);
  vi.advanceTimersByTime(1000);
  expect(meter.sample()).toEqual({ received: 1.5, mounted: 1, skipped: 0, pending: 0, p95: 990 });
  meter.setPaused(true);
  append(store, TWITCH, 8);
  expect(meter.sample()).toBeNull();
  meter.setPaused(false);
  meter.mount(8);
  vi.advanceTimersByTime(1000);
  expect(meter.sample()).toEqual({ received: 0, mounted: 0, skipped: 0, pending: 0, p95: null });
  stop();
});
