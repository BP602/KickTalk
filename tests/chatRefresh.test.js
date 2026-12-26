import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { chatRefreshInterval } from "../utils/chatRefresh";
import { createChatFeed } from "../src/renderer/src/components/Chat/chatFeed";
import { createChatMeter } from "../src/renderer/src/components/Chat/chatMeter";
import { isHighlightedMessage } from "../src/renderer/src/utils/messageIdentity";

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

it.each([100, 250, 500])("publishes every %i ms on the paused beat even when the user interval is faster", (pausedInterval) => {
  vi.useFakeTimers();
  const frame = display();
  const store = room();
  const feed = createChatFeed(store, KICK, TWITCH, 1000 / 60, { pausedInterval });
  const updates = [];
  const stop = feed.subscribe(() => updates.push(feed.getSnapshot().map((row) => row.arrival)));
  feed.setPaused(true);
  for (let n = 1; n <= 6; n++) {
    append(store, n % 2 ? KICK : TWITCH, n);
    vi.advanceTimersByTime(pausedInterval - 1);
    frame((n - 1) * pausedInterval + pausedInterval - 1);
    expect(updates).toHaveLength(n - 1);
    vi.advanceTimersByTime(1);
    frame(n * pausedInterval);
    expect(updates).toHaveLength(n);
  }
  expect(updates.at(-1)).toEqual([1, 2, 3, 4, 5, 6]);
  stop();
});

it("keeps the user's chosen interval while paused when it is slower than the paused beat", () => {
  vi.useFakeTimers();
  const frame = display();
  const store = room();
  const feed = createChatFeed(store, KICK, TWITCH, 500, { pausedInterval: 100 });
  const updates = [];
  const stop = feed.subscribe(() => updates.push(feed.getSnapshot().length));
  feed.setPaused(true);
  append(store, KICK, 1);
  vi.advanceTimersByTime(499);
  frame(499);
  expect(updates).toEqual([]);
  vi.advanceTimersByTime(1);
  frame(500);
  expect(updates).toEqual([1]);
  stop();
});

it("flushes a mention or highlight at once for either platform while ordinary rows wait", () => {
  vi.useFakeTimers();
  display();
  const store = room();
  const notifications = { background: true, phrases: ["ping"] };
  const isHighlight = (row) =>
    row.platform === "twitch"
      ? row.isMention === true || notifications.phrases.some((phrase) => row.content.toLowerCase().includes(phrase))
      : isHighlightedMessage(row, { username: "me", userId: 9, notifications });
  const feed = createChatFeed(store, KICK, TWITCH, 60, { pausedInterval: 250, isHighlight });
  const updates = [];
  const stop = feed.subscribe(() => updates.push(feed.getSnapshot().map((row) => row.arrival)));
  feed.setPaused(true);
  append(store, KICK, 1, { content: "ordinary", isRead: false });
  append(store, TWITCH, 2, { platform: "twitch", content: "ordinary" });
  expect(updates).toEqual([]);
  append(store, TWITCH, 3, { platform: "twitch", content: "ordinary", isMention: true });
  expect(updates).toEqual([[1, 2, 3]]);
  append(store, KICK, 4, { content: "ordinary" });
  expect(updates).toEqual([[1, 2, 3]]);
  append(store, KICK, 5, { content: "ping there" });
  expect(updates).toEqual([[1, 2, 3], [1, 2, 3, 4, 5]]);
  append(store, KICK, 6, { content: "hey @me" });
  expect(updates).toEqual([[1, 2, 3], [1, 2, 3, 4, 5], [1, 2, 3, 4, 5, 6]]);
  stop();
});

it("flushes pending rows at once on unpause, resume/flush, clear, delete, edit and account change", () => {
  vi.useFakeTimers();
  display();
  const store = room();
  store.setState({ currentUser: { id: 1 }, twitchStatus: { account: { id: "a" } } });
  const feed = createChatFeed(store, KICK, TWITCH, 60, { pausedInterval: 500 });
  const updates = [];
  const stop = feed.subscribe(() => updates.push(feed.getSnapshot().map((row) => row.arrival)));
  feed.setPaused(true);

  append(store, KICK, 1);
  feed.setPaused(false);
  expect(updates).toEqual([[1]]);
  feed.setPaused(true);

  append(store, KICK, 2);
  feed.flush();
  expect(updates.at(-1)).toEqual([1, 2]);

  append(store, KICK, 3);
  store.setState(({ messages }) => ({ messages: { ...messages, [KICK]: messages[KICK].map((row) => row.arrival === 2 ? { ...row, content: "edited" } : row) } }));
  expect(feed.getSnapshot().find((row) => row.arrival === 2).content).toBe("edited");

  append(store, KICK, 4);
  store.setState(({ messages }) => ({ messages: { ...messages, [KICK]: messages[KICK].map((row) => row.arrival === 3 ? { ...row, deleted: true } : row) } }));
  expect(feed.getSnapshot().find((row) => row.arrival === 3).deleted).toBe(true);

  append(store, KICK, 5);
  store.setState(({ messages }) => ({ messages: { ...messages, [KICK]: messages[KICK].filter((row) => row.arrival !== 1) } }));
  expect(feed.getSnapshot().some((row) => row.arrival === 1)).toBe(false);

  append(store, TWITCH, 6);
  store.setState(({ messages }) => ({ messages: { ...messages, [TWITCH]: [] } }));
  expect(feed.getSnapshot().some((row) => row.arrival === 6)).toBe(false);

  append(store, TWITCH, 7);
  store.setState({ currentUser: { id: 2 } });
  expect(feed.getSnapshot().some((row) => row.arrival === 7)).toBe(true);

  append(store, TWITCH, 8);
  store.setState({ twitchStatus: { account: { id: "b" } } });
  expect(feed.getSnapshot().some((row) => row.arrival === 8)).toBe(true);

  append(store, KICK, 9);
  store.setState(({ messages }) => ({ messages: { [TWITCH]: messages[TWITCH] } }));
  expect(feed.getSnapshot().map((row) => row.arrival)).not.toContain(9);
  stop();
});

it("merges every paused row once and never loses pending rows on unmount or room switch", () => {
  vi.useFakeTimers();
  const frame = display();
  const store = room();
  const feed = createChatFeed(store, KICK, TWITCH, 60, { pausedInterval: 500 });
  const updates = [];
  const stop = feed.subscribe(() => updates.push(feed.getSnapshot().length));
  feed.setPaused(true);
  for (let n = 1; n <= 8; n++) append(store, n % 2 ? KICK : TWITCH, n);
  expect(updates).toEqual([]);
  vi.advanceTimersByTime(500);
  frame(500);
  expect(updates).toEqual([8]);
  expect(feed.getSnapshot().map((row) => row.arrival)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

  // Unmount cancels the beat but the store keeps the rows; a new feed starts current.
  append(store, KICK, 9);
  append(store, TWITCH, 10);
  stop();
  expect(feed.getSnapshot()).toHaveLength(8);
  const resubscribed = [];
  const stopAgain = feed.subscribe(() => resubscribed.push(feed.getSnapshot().length));
  expect(resubscribed).toEqual([10]);
  stopAgain();

  const otherFeed = createChatFeed(store, 77, undefined, 60, { pausedInterval: 500 });
  const stopOther = otherFeed.subscribe(() => {});
  otherFeed.setPaused(true);
  store.setState(({ messages }) => ({ messages: { ...messages, 77: [{ arrival: 11, type: "message" }] } }));
  expect(otherFeed.getSnapshot()).toEqual([]);
  stopOther();
  const switched = createChatFeed(store, 77, undefined, 60);
  expect(switched.getSnapshot().map((row) => row.arrival)).toEqual([11]);
});
