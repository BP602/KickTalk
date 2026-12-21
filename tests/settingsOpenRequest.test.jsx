import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, render } from "@testing-library/react";
import ChatPage from "../src/renderer/src/pages/ChatPage";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

const settingsState = { current: "liquid-glass" };

vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({
  useSettings: () => ({ settings: { customTheme: { current: settingsState.current } }, updateSettings: vi.fn() }),
}));
vi.mock("../src/renderer/src/components/Chat", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Navbar", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Updater", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/SplitPaneDropButton", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/SplitPaneChat", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Dialogs/Mentions", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/AddChatroomDialog", () => ({ default: () => null }));
vi.mock("react-resizable-panels", () => ({
  PanelGroup: ({ children }) => <div>{children}</div>,
  Panel: ({ children }) => <div>{children}</div>,
  PanelResizeHandle: () => null,
}));

const openSettings = vi.fn();
let openRequestHandlers;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  openSettings.mockReset();
  openRequestHandlers = new Set();
  window.app = {
    getAppInfo: vi.fn().mockResolvedValue({ appVersion: "0.0.0" }),
    settingsDialog: {
      open: openSettings,
      onOpenRequest: (handler) => {
        openRequestHandlers.add(handler);
        return () => openRequestHandlers.delete(handler);
      },
    },
  };
  useChatStore.setState({
    chatrooms: [],
    currentUser: { id: 1, username: "viewer" },
    pairs: [],
    splitPaneChatrooms: [],
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.app;
});

const requestSettingsFromTray = () => act(() => openRequestHandlers.forEach((handler) => handler()));

describe("tray Settings request", () => {
  it.each(["liquid-glass", "console", "default", "swiss"])("opens Settings once in the %s theme", (theme) => {
    settingsState.current = theme;
    render(<ChatPage />);

    expect(openRequestHandlers.size).toBe(1);
    requestSettingsFromTray();

    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({ userData: { id: 1, username: "viewer" } }));
  });
});
