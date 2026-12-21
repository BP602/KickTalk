import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import PlatformComposer from "../src/renderer/src/components/Chat/PlatformComposer";
import ConsoleStatusBar from "../src/renderer/src/components/ConsoleStatusBar";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import { chatTimestampFormat } from "../src/renderer/src/utils/chatDisplay";
import { THEME_OPTIONS } from "../utils/constants";

vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({}) }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));

const kickRoom = { id: 101, platform: "kick", username: "vegas", streamerData: {} };
const twitchRoom = { id: "twitch:202", platform: "twitch", username: "lirik", broadcasterId: "202" };
const consoleSettings = {
  customTheme: { current: "console" },
  telemetry: { enabled: false },
  chatrooms: { showInfoBar: false },
  sevenTV: {},
};

const sendTwitch = vi.fn();
const sendMessage = vi.fn();

beforeEach(() => {
  sendTwitch.mockReset().mockResolvedValue({ ok: true, messageId: "tw-sent" });
  sendMessage.mockReset().mockResolvedValue(true);
  window.app = {
    reply: { onData: () => () => {} },
    twitch: { emotes: vi.fn().mockResolvedValue([]) },
  };
  useChatStore.setState({
    chatrooms: [kickRoom, twitchRoom],
    currentUser: { username: "viewer_kick" },
    draftMessages: new Map(),
    messages: {},
    pairs: [],
    kickConnectionStates: { [kickRoom.id]: { state: "connected" } },
    twitchStates: { [twitchRoom.id]: { state: "connected" } },
    twitchStatus: {
      configured: true,
      account: { id: "56", login: "viewer_tw" },
      pending: false,
      sessionOnly: false,
    },
    twitchStvEmotes: {},
    twitchEmotes: {},
    sendTwitch,
    sendMessage,
  });
});

afterEach(() => {
  cleanup();
  delete window.app;
});

describe("Console theme", () => {
  it("registers Console in THEME_OPTIONS and defaults timestamps to hh:mm:ss separately", () => {
    expect(THEME_OPTIONS.some((option) => option.value === "console" && option.label === "Console")).toBe(true);
    expect(chatTimestampFormat({ customTheme: { current: "console" }, general: { timestampFormat: "disabled" } })).toBe(
      "hh:mm:ss",
    );
    expect(
      chatTimestampFormat({
        customTheme: { current: "console", consoleTimestampFormat: "disabled" },
        general: { timestampFormat: "h:mm" },
      }),
    ).toBe("disabled");
    expect(chatTimestampFormat({ customTheme: { current: "default" }, general: { timestampFormat: "h:mm" } })).toBe("h:mm");
  });

  it("renders ConsoleStatusBar with live connection state, platforms, channel count, and version", () => {
    const view = render(<ConsoleStatusBar shownRoomCount={2} appVersion="2.1.0" />);
    expect(view.getByText("CONNECTED")).toBeTruthy();
    expect(view.getByText("Kick")).toBeTruthy();
    expect(view.getByText("Twitch")).toBeTruthy();
    expect(view.getByText("2/2")).toBeTruthy();
    expect(view.getByText("KICKTALK 2.1.0")).toBeTruthy();
  });

  it("renders the Console channel badge, placeholder, and working SEND button for Kick", async () => {
    const view = render(
      <PlatformComposer chatroomId={kickRoom.id} settings={consoleSettings} autoFocus={false} />,
    );
    expect(view.getByLabelText("Sending to vegas on Kick")).toBeTruthy();
    expect(view.getByText("Type a message to vegas...")).toBeTruthy();

    const field = view.container.querySelector(".chatInput");
    await act(async () => {
      field.__lexicalEditor.update(() => {
        $getRoot().clear();
        $getRoot().append($createParagraphNode().append($createTextNode("console kick send")));
      });
    });

    fireEvent.click(view.getByRole("button", { name: "Send message" }));
    expect(sendMessage).toHaveBeenCalledWith(kickRoom.id, "console kick send", expect.any(Object));
  });

  it("renders the Console channel badge, placeholder, and working SEND button for Twitch", () => {
    const view = render(
      <PlatformComposer
        chatroomId={twitchRoom.id}
        twitchRoom={twitchRoom}
        settings={consoleSettings}
        autoFocus={false}
      />,
    );
    expect(view.getByLabelText("Sending to lirik on Twitch")).toBeTruthy();
    const field = view.getByRole("textbox", { name: "Twitch message" });
    expect(field.getAttribute("placeholder")).toBe("Type a message to lirik...");

    fireEvent.change(field, { target: { value: "console twitch send" } });
    fireEvent.click(view.getByRole("button", { name: "Send message" }));
    expect(sendTwitch).toHaveBeenCalledWith(twitchRoom.id, "console twitch send", null);
  });
});
