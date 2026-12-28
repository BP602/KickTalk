import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import Chat from "../src/renderer/src/components/Chat";
import { QUIET_MS } from "../src/renderer/src/utils/chatActivity";

vi.mock("../src/renderer/src/components/Chat/StreamerInfo", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Chat/Input", () => ({ default: () => <input aria-label="Composer" /> }));
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({
  useSettings: () => ({ settings: { general: { animateEmotes: "active" } }, updateSettings: vi.fn() }),
}));
vi.mock("../src/renderer/src/utils/MessageParser", async () => {
  const { default: EmoteImage } = await import("../src/renderer/src/components/Cosmetics/EmoteImage");
  const file = { name: "1x.webp", static_name: "1x_static.webp" };
  return { MessageParser: ({ message }) => <EmoteImage type="stv" id="a" file={file} alt={message.id} /> };
});
// jsdom has no layout, so the real virtualizer would render zero rows.
vi.mock("react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent, className }) => (
    <div className={className}>{data.map((row, index) => <div key={row.id}>{itemContent(index, row)}</div>)}</div>
  ),
}));

const room = (id) => ({
  id, username: `room${id}`, slug: `room${id}`, streamerData: { subscriber_badges: [] }, streamStatus: null, userChatroomInfo: {},
});
const message = (id, chatroomId) => ({
  id, chatroom_id: chatroomId, content: "emote", type: "message", created_at: new Date(0).toISOString(), metadata: {},
  sender: { id: 7, username: "viewer", slug: "viewer" },
});
const settings = { general: { timestampFormat: "disabled" }, moderation: {}, notifications: {}, chatrooms: {}, sevenTV: {} };
const still = (id) => screen.getByAltText(id).getAttribute("src").includes("_static");
const wait = (ms) => act(() => vi.advanceTimersByTime(ms));

let initial;
beforeEach(() => {
  vi.useFakeTimers();
  initial = useChatStore.getState();
  useChatStore.setState({ chatrooms: [room(1), room(2)], pairs: [], messages: { 1: [message("one", 1)], 2: [message("two", 2)] } });
});
afterEach(() => {
  cleanup();
  useChatStore.setState(initial, true);
  vi.useRealTimers();
});

it("a chat pane wakes for its own input and new messages, and for the window coming back", () => {
  render(<><Chat chatroomId={1} settings={settings} /><Chat chatroomId={2} settings={settings} autoFocus={false} /></>);
  expect([still("one"), still("two")]).toEqual([false, false]);
  const quiet = () => {
    wait(QUIET_MS + 1000);
    expect([still("one"), still("two")]).toEqual([true, true]);
  };

  for (const wake of [
    () => fireEvent.pointerMove(screen.getByAltText("one")),
    () => fireEvent.wheel(screen.getByAltText("one")),
    () => fireEvent.keyDown(screen.getAllByLabelText("Composer")[0], { key: "a" }),
  ]) {
    quiet();
    wake();
    expect([still("one"), still("two")]).toEqual([false, true]);
  }

  quiet();
  act(() => useChatStore.setState(({ messages }) => ({ messages: { ...messages, 2: [...messages[2], message("new", 2)] } })));
  wait(100);
  expect([still("one"), still("two"), still("new")]).toEqual([true, false, false]);

  wait(QUIET_MS + 1000);
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect([still("one"), still("two")]).toEqual([false, false]);
});
