import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import PlatformComposer from "../src/renderer/src/components/Chat/PlatformComposer";
import { LiquidGlassSidebarFooter, LiquidGlassSidebarHeader } from "../src/renderer/src/components/LiquidGlassSidebar";
import SenderAvatar from "../src/renderer/src/components/Messages/SenderAvatar";
import SendButton from "../src/renderer/src/components/Chat/SendButton";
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
const liquidGlassSettings = {
  customTheme: { current: "liquid-glass" },
  telemetry: { enabled: false },
  chatrooms: { showInfoBar: false },
  sevenTV: {},
};

const sendTwitch = vi.fn();
const sendMessage = vi.fn();
const close = vi.fn();
const minimize = vi.fn();
const maximize = vi.fn();
const openSettings = vi.fn();

beforeEach(() => {
  sendTwitch.mockReset().mockResolvedValue({ ok: true, messageId: "tw-sent" });
  sendMessage.mockReset().mockResolvedValue(true);
  close.mockReset();
  minimize.mockReset();
  maximize.mockReset();
  openSettings.mockReset();
  window.app = {
    close,
    minimize,
    maximize,
    reply: { onData: () => () => {} },
    twitch: { emotes: vi.fn().mockResolvedValue([]) },
    settingsDialog: { open: openSettings },
    authDialog: { open: vi.fn() },
    update: { onUpdate: () => () => {}, onDismiss: () => () => {} },
  };
  useChatStore.setState({
    chatrooms: [kickRoom, twitchRoom],
    currentUser: { id: 1, username: "viewer_kick" },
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

describe("Liquid Glass theme", () => {
  it("registers Liquid Glass in THEME_OPTIONS and defaults timestamps to hh:mm separately", () => {
    expect(THEME_OPTIONS.some((option) => option.value === "liquid-glass" && option.label === "Liquid Glass")).toBe(true);
    expect(chatTimestampFormat({ customTheme: { current: "liquid-glass" }, general: { timestampFormat: "disabled" } })).toBe(
      "hh:mm",
    );
    expect(
      chatTimestampFormat({
        customTheme: { current: "liquid-glass", liquidGlassTimestampFormat: "disabled" },
        general: { timestampFormat: "h:mm" },
      }),
    ).toBe("disabled");
    expect(chatTimestampFormat({ customTheme: { current: "default" }, general: { timestampFormat: "h:mm" } })).toBe("h:mm");
  });

  it("renders sidebar traffic lights, KickTalk header, add button, Settings pill, and mentions toggle", () => {
    const onAdd = vi.fn();
    const onMentions = vi.fn();
    const view = render(
      <>
        <LiquidGlassSidebarHeader onToggleAddChatroom={onAdd} />
        <LiquidGlassSidebarFooter mentionsOpen={false} onToggleMentions={onMentions} />
      </>,
    );

    expect(view.getByText("KickTalk")).toBeTruthy();
    expect(view.getByText("Channels")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Close" }));
    fireEvent.click(view.getByRole("button", { name: "Minimize" }));
    fireEvent.click(view.getByRole("button", { name: "Maximize" }));
    fireEvent.click(view.getByRole("button", { name: "Add chatroom" }));
    fireEvent.click(view.getByRole("button", { name: "Settings" }));
    fireEvent.click(view.getByRole("button", { name: "Mentions" }));

    expect(close).toHaveBeenCalledTimes(1);
    expect(minimize).toHaveBeenCalledTimes(1);
    expect(maximize).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(onMentions).toHaveBeenCalledTimes(1);
  });

  it("renders deterministic initials avatar when sender image is absent", () => {
    const view = render(<SenderAvatar username="heaf_beast" color="#c2410c" />);
    expect(view.getByText("HB")).toBeTruthy();
  });

  it("renders Message #channel placeholder and circular send button for Kick and Twitch", async () => {
    const kickView = render(
      <PlatformComposer chatroomId={kickRoom.id} settings={liquidGlassSettings} autoFocus={false} />,
    );
    expect(kickView.getByText("Message #vegas")).toBeTruthy();
    const field = kickView.container.querySelector(".chatInput");
    await act(async () => {
      field.__lexicalEditor.update(() => {
        $getRoot().clear();
        $getRoot().append($createParagraphNode().append($createTextNode("liquid kick send")));
      });
    });
    fireEvent.click(kickView.getByRole("button", { name: "Send message" }));
    expect(sendMessage).toHaveBeenCalledWith(kickRoom.id, "liquid kick send", expect.any(Object));
    kickView.unmount();

    const twitchView = render(
      <PlatformComposer
        chatroomId={twitchRoom.id}
        twitchRoom={twitchRoom}
        settings={liquidGlassSettings}
        autoFocus={false}
      />,
    );
    const twitchField = twitchView.getByRole("textbox", { name: "Twitch message" });
    expect(twitchField.getAttribute("placeholder")).toBe("Message #lirik");
    fireEvent.change(twitchField, { target: { value: "liquid twitch send" } });
    fireEvent.click(twitchView.getByRole("button", { name: "Send message" }));
    expect(sendTwitch).toHaveBeenCalledWith(twitchRoom.id, "liquid twitch send", null);
  });

  it("renders each theme's own Send button and nothing for other themes", () => {
    const send = (theme) => render(<SendButton theme={theme} type="button" aria-label="Send message" />).container;
    const swiss = send("swiss");
    expect(swiss.querySelector("button.swissSend svg")).toBeTruthy();
    const consoleSend = send("console");
    expect(consoleSend.querySelector("button.consoleSend").textContent).toBe("SEND");
    const glass = send("liquid-glass");
    expect(glass.querySelector("button.lgSendButton svg")).toBeTruthy();
    expect(send("default").innerHTML).toBe("");
    expect(send(false).innerHTML).toBe("");
  });
});
