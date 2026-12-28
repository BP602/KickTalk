import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import EmoteImage from "../src/renderer/src/components/Cosmetics/EmoteImage";
import { StvBadges } from "../src/renderer/src/components/Cosmetics/Badges";
import { usePaintStyle } from "../src/renderer/src/components/Cosmetics/usePaintStyle";
import SettingsProvider from "../src/renderer/src/providers/SettingsProvider";
import { reportCosmeticFailure } from "../src/renderer/src/telemetry/assetFailure";
import { noteNetworkRecovered } from "../src/renderer/src/utils/networkRecovery";

vi.mock("../src/renderer/src/components/Cosmetics/BadgeTooltip", () => ({ default: () => null }));

const report = vi.fn();
const reports = () => report.mock.calls.map(([payload]) => payload);
const pass = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
let online;
let animateEmotes;

beforeEach(() => {
  vi.useFakeTimers();
  online = true;
  animateEmotes = false;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  vi.stubGlobal("telemetry", { reportAssetFailure: report });
  vi.stubGlobal("ImageDecoder", class { decode() { return Promise.reject(new Error("not an image")); } close() {} });
  window.app = { store: { get: async () => ({ general: { animateEmotes } }), onUpdate: () => () => {} } };
});
afterEach(async () => {
  cleanup();
  // Reports still waiting must not reach the next test.
  await vi.advanceTimersByTimeAsync(60_000);
  report.mockClear();
  delete window.app;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (status) => ({ ok: status === 200, status, headers: { get: () => "image/gif" }, arrayBuffer: async () => new ArrayBuffer(1) });
const show = (node) => render(<SettingsProvider>{node}</SettingsProvider>);
const Painted = ({ url }) => {
  const { ref, style } = usePaintStyle({ url, backgroundImage: `url("${url}")` });
  return <span ref={ref} style={style}>name</span>;
};

describe("a still that cannot be shown", () => {
  it.each([
    ["a missing file", async () => answer(404), "http_4xx", 0],
    ["a server error", async () => answer(503), "http_5xx", 0],
    ["a file that is no image", async () => answer(200), "decode", 0],
    ["a refused connection", async () => { throw new TypeError("Failed to fetch"); }, "network", 30_000],
    ["a connection lost halfway", async () => ({ ...answer(200), arrayBuffer: async () => { throw new TypeError("network error"); } }), "network", 30_000],
  ])("is reported with its reason: %s", async (name, fetch, reason, delay) => {
    vi.stubGlobal("fetch", vi.fn(fetch));
    show(<><EmoteImage type="kick" id={name} alt="one" /><EmoteImage type="kick" id={name} alt="two" /></>);
    await pass(10);
    if (delay) {
      expect(report).not.toHaveBeenCalled();
      await pass(delay);
    }
    expect(reports()).toEqual([{ role: "emote", host: "kick_files", variant: "still", reason }]);
  });

  it("names badges and paints", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(404)));
    show(<><StvBadges badge={{ url: "https://cdn.7tv.app/badge/b/3x.webp", title: "b" }} tooltip={false} /><Painted url="https://cdn.7tv.app/paint/p/1x.webp" /></>);
    await pass(10);
    expect(reports().map(({ role, host, reason }) => [role, host, reason]).sort())
      .toEqual([["badge", "seventv_cdn", "http_4xx"], ["paint", "seventv_cdn", "http_4xx"]]);
  });
});

describe("an image the browser loads itself", () => {
  it("is reported without a reason, and hidden or replaced as before", async () => {
    animateEmotes = true;
    const { container, getByAltText } = show(
      <><EmoteImage type="stv" id="x" alt="emote" /><StvBadges badge={{ url: "https://cdn.kicktalk.app/Founder.webp", title: "badge" }} tooltip={false} /></>,
    );
    await pass(10);
    fireEvent.error(getByAltText("emote"));
    fireEvent.error(getByAltText("badge"));
    expect(container.querySelector(".chatroomBadge")).toBeNull();
    await pass(30_000);
    expect(reports()).toEqual([
      { role: "emote", host: "seventv_cdn", variant: "original", reason: "unknown" },
      { role: "badge", host: "kicktalk_cdn", variant: "original", reason: "unknown" },
    ]);
  });
});

describe("the reader's own connection", () => {
  const fail = () => reportCosmeticFailure("emote", "original", "https://cdn.7tv.app/emote/x/1x.webp");

  it("reports nothing while offline or when it goes offline shortly after", async () => {
    online = false;
    fail();
    online = true;
    await pass(60_000);
    fail();
    await pass(5_000);
    online = false;
    await pass(60_000);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports nothing when a chat had to reconnect, even if the browser never noticed being offline", async () => {
    fail();
    await pass(10_000);
    noteNetworkRecovered();
    await pass(60_000);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports many images failing together once", async () => {
    for (let i = 0; i < 50; i++) fail();
    await pass(30_000);
    expect(report).toHaveBeenCalledTimes(1);
  });
});
