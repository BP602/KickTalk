import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";

const ROOM = 42;
const OTHER = 43;
const sender = (id, username = `user_${id}`) => ({ id, username, identity: { badges: [] } });

let store;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("window", { location: { pathname: "/fixture.html" } });
  ({ default: store } = await import("../src/renderer/src/providers/ChatProvider.jsx"));
  store.setState({
    chatrooms: [{ id: ROOM, username: "room" }, { id: OTHER, username: "other" }],
    messages: {},
    chatters: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chatter tracking", () => {
  it("publishes first-seen senders in order without replacing the original identity", () => {
    const alice = sender(1, "alice");
    const bob = sender("1", "bob");
    const add = store.getState().addChatter;
    add(ROOM, alice);
    const first = store.getState().chatters[ROOM];

    const listener = vi.fn();
    const off = store.subscribe(listener);
    try {
      add(ROOM, bob);
      const second = store.getState().chatters[ROOM];
      expect(listener).toHaveBeenCalledTimes(1);
      expect(first).toEqual([alice]);
      expect(second).not.toBe(first);
      expect(second).toEqual([alice, bob]);
      expect(second[0]).toBe(alice);
      expect(second.at(-1)).toBe(bob);
      expect([...second]).toEqual([alice, bob]);
      expect(second.filter(({ username }) => username.includes("o")).map(({ id }) => id)).toEqual(["1"]);
      expect(JSON.parse(JSON.stringify(second))).toEqual([alice, bob]);

      add(ROOM, sender(1, "changed"));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.getState().chatters[ROOM]).toBe(second);
    } finally {
      off();
    }
  });

  it("updates one room without changing another room's list", () => {
    store.getState().addChatter(ROOM, sender(1));
    store.getState().addChatter(OTHER, sender(10));
    const roomList = store.getState().chatters[ROOM];
    const otherList = store.getState().chatters[OTHER];

    store.getState().addChatter(ROOM, sender(2));

    expect(store.getState().chatters[OTHER]).toBe(otherList);
    expect(store.getState().chatters[OTHER]).toEqual([sender(10)]);
    expect(store.getState().chatters[ROOM]).not.toBe(roomList);
    expect(store.getState().chatters[ROOM]).toEqual([sender(1), sender(2)]);
  });

  it("uses the current room list after whole-store replacement or restoration", () => {
    const add = store.getState().addChatter;
    add(ROOM, sender(1));
    const savedState = store.getState();
    add(ROOM, sender(2));

    store.setState(savedState, true);
    add(ROOM, sender(2, "again"));
    expect(store.getState().chatters[ROOM]).toEqual([sender(1), sender(2, "again")]);

    const replacement = Object.freeze([sender(9), sender(10)]);
    store.setState({ ...savedState, chatters: { [ROOM]: replacement } }, true);
    add(ROOM, sender(9, "changed"));
    expect(store.getState().chatters[ROOM]).toBe(replacement);

    add(ROOM, sender(1));
    expect(store.getState().chatters[ROOM]).toEqual([...replacement, sender(1)]);
  });

  it("clears a closed room and opens it again with a fresh list", () => {
    store.getState().addChatter(ROOM, sender(1));
    store.getState().addChatter(ROOM, sender(2));
    const beforeClose = store.getState().chatters[ROOM];

    store.getState().removeChatroom(ROOM);

    expect(store.getState().chatters[ROOM]).toBeUndefined();
    expect(beforeClose).toEqual([sender(1), sender(2)]);

    store.getState().addChatter(ROOM, sender(3));
    expect(store.getState().chatters[ROOM].map(({ id }) => id)).toEqual([3]);
    store.getState().addChatter(ROOM, sender(1));
    expect(store.getState().chatters[ROOM].map(({ id }) => id)).toEqual([3, 1]);
  });
});
