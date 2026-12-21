import { afterEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { cleanup, render } from "@testing-library/react";
import StreamerInfo from "../src/renderer/src/components/Chat/StreamerInfo";

vi.mock("../src/renderer/src/components/Chat/StreamTitle", () => ({ default: ({ title }) => <span>{title}</span> }));
vi.mock("../src/renderer/src/components/Chat/ChattersButton", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Chat/hooks/useStreamlink", () => ({
  useStreamlink: () => ({ enabled: false, launch: vi.fn() }),
}));
vi.mock("../src/renderer/src/components/Chat/hooks/useTwitchEventCards", () => ({
  useTwitchEventCards: () => ({ buttons: null, cards: null }),
}));

afterEach(cleanup);

const WRAPPERS = ".lgHeaderIdentity, .lgHeaderNameRow, .lgHeaderAvatar, .lgHeaderActionPill";
const streamerData = { id: 1, slug: "vegas", user: { username: "vegas" }, livestream: { id: 5, viewer_count: 10 } };
const info = (theme) =>
  render(
    <StreamerInfo
      streamerData={streamerData}
      isStreamerLive
      chatroomId={1}
      settings={theme ? { customTheme: { current: theme } } : {}}
      updateSettings={() => {}}
      handleSearch={() => {}}
      platforms={<div className="platformStatuses" />}
    />,
  );

it("renders the name and platform status as flat siblings outside Liquid Glass", () => {
  for (const theme of [undefined, "swiss", "cobalt"]) {
    const view = info(theme);
    const content = view.container.querySelector(".chatStreamerInfoContent");
    expect(view.container.querySelector(WRAPPERS)).toBeNull();
    expect([...content.children].map((child) => child.className)).toEqual(["streamerName", "platformStatuses"]);
    cleanup();
  }
});

it("wraps the name row and actions in Liquid Glass only", () => {
  const view = info("liquid-glass");
  const content = view.container.querySelector(".chatStreamerInfoContent");
  expect(content.querySelector(":scope > .lgHeaderIdentity > .lgHeaderNameRow > .streamerName")).not.toBeNull();
  expect(view.container.querySelector(".lgHeaderActionPill")).not.toBeNull();
});
