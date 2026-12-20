import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";

const mounts = vi.hoisted(() => ({ chat: 0 }));
const settingsRef = vi.hoisted(() => ({ value: {} }));

vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({
  useSettings: () => ({ settings: settingsRef.value, updateSettings: () => {} }),
}));
vi.mock("../src/renderer/src/utils/stvChannelPresence", () => ({ useStvPresenceTracking: () => {} }));
vi.mock("../src/renderer/src/components/TitleBar", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/ConsoleStatusBar", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Updater", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Dialogs/Mentions", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/SplitPaneChat", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/AddChatroomDialog", () => ({ default: () => null }));
vi.mock("../src/renderer/src/components/Navbar", () => ({
  default: ({ onSelectChatroom }) => <button onClick={() => onSelectChatroom(1)}>open room</button>,
}));
vi.mock("../src/renderer/src/components/Chat", async () => {
  const { useEffect } = await import("react");
  return {
    default: function ChatStub() {
      const [draft, setDraft] = useState("");
      useEffect(() => {
        mounts.chat += 1;
      }, []);
      return <textarea aria-label="composer" value={draft} onChange={(event) => setDraft(event.target.value)} />;
    },
  };
});

import ChatPage from "../src/renderer/src/pages/ChatPage";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

const withTheme = (current) => ({ customTheme: { current }, general: {}, chatrooms: {} });

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.app = { getAppInfo: () => Promise.resolve({ appVersion: "0" }) };
});

afterEach(() => {
  cleanup();
  mounts.chat = 0;
});

describe("ChatPage theme switching", () => {
  it("keeps the main pane and its unsent composer text mounted across a theme switch", () => {
    useChatStore.setState({ chatrooms: [{ id: 1, platform: "kick", username: "vegas" }], splitPaneChatrooms: [], pairs: [] });
    settingsRef.value = withTheme("default");
    const { rerender } = render(<ChatPage />);
    fireEvent.click(screen.getByText("open room"));
    fireEvent.change(screen.getByLabelText("composer"), { target: { value: "unsent correction" } });
    expect(mounts.chat).toBe(1);

    for (const theme of ["console", "liquid-glass", "swiss", "default"]) {
      settingsRef.value = withTheme(theme);
      act(() => rerender(<ChatPage />));
      expect(screen.getAllByLabelText("composer")).toHaveLength(1);
      expect(screen.getByLabelText("composer").value).toBe("unsent correction");
    }
    expect(mounts.chat).toBe(1);
  });
});
