// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node's experimental localStorage shadows jsdom's and is unusable here, so the store gets an in-memory one.
vi.hoisted(() => {
  const values = new Map();
  const storage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  }
});
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import Chat from '../src/renderer/src/components/Chat';
import SplitPaneChat from '../src/renderer/src/components/SplitPaneChat';
import { MAIN_COMPOSER_ID, splitComposerId } from '../src/renderer/src/components/Chat/composerIdentity';
import { forwardReplyOpen } from '../src/main/replyOpen';

// Keep unrelated startup services out of the real store and composer.
vi.mock('../utils/fetchQueue', () => ({ default: vi.fn() }));
vi.mock('../utils/services/connectionManager', () => ({ default: vi.fn() }));
vi.mock('../src/renderer/src/providers/CosmeticsProvider', () => ({ default: vi.fn() }));
vi.mock('../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn() }));
vi.mock('../src/renderer/src/components/Chat/StreamerInfo', () => ({ default: () => null }));
vi.mock('../src/renderer/src/components/Chat/Input/InfoBar', () => ({ default: () => null }));
vi.mock('../src/renderer/src/providers/SettingsProvider', () => ({ useSettings: () => ({ updateSettings: vi.fn() }) }));
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message?.content ?? null,
}));
vi.mock('../src/renderer/src/components/Cosmetics/Badges', () => ({
  KickBadges: () => null,
  KickTalkBadges: () => null,
  StvBadges: () => null,
}));
vi.mock('../src/renderer/src/components/Messages/ModActions', () => ({ default: () => null }));
// jsdom has no layout, so the real virtualizer would render zero rows. Render every row instead.
vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  const Virtuoso = React.forwardRef(({ data = [], itemContent, computeItemKey, className }, _ref) =>
    React.createElement(
      'div',
      { className },
      data.map((item, index) =>
        React.createElement(React.Fragment, { key: computeItemKey ? computeItemKey(index, item) : index }, itemContent(index, item)),
      ),
    ),
  );
  return { Virtuoso };
});
vi.mock('../src/renderer/src/utils/ChatUtils', async (importOriginal) => ({
  ...(await importOriginal()),
  getTimestampFormat: () => '',
}));

const ROOM_A = 101;
const ROOM_B = 202;
const ROOM_C = 303;

const settings = {
  general: { timestampFormat: 'disabled' },
  moderation: {},
  notifications: {},
  chatrooms: { showInfoBar: false },
  telemetry: { enabled: true },
  sevenTV: {},
};

const room = (id, username) => ({
  id,
  username,
  slug: username,
  streamerData: { subscriber_badges: [] },
  streamStatus: null,
  isStreamerLive: false,
  userChatroomInfo: {},
});

const chatMessage = (id, chatroomId, username, content) => ({
  id,
  chatroom_id: chatroomId,
  content,
  type: 'message',
  created_at: new Date(0).toISOString(),
  sender: { id: username.length * 100, username, slug: username },
  metadata: {},
});

// Preload seam: reply.open forwards through the real main validator, and every subscribed
// composer receives the forwarded payload, as the shared reply:data channel does in the app.
let replyListeners;
const sendMessageMock = vi.fn(async () => true);
const sendReplyMock = vi.fn(async () => true);

const installPreloadStub = () => {
  replyListeners = new Set();
  const mainReplyOpen = (payload) =>
    forwardReplyOpen(payload?.data, (reply) => {
      for (const listener of [...replyListeners]) listener(reply);
    });

  window.app = {
    reply: {
      open: (data) => {
        // Mirrors preload `ipcRenderer.invoke('reply:open', { data })`, which resolves asynchronously.
        return Promise.resolve().then(() => mainReplyOpen({ data }));
      },
      onData: (callback) => {
        const handler = (data) => callback(data);
        replyListeners.add(handler);
        return () => replyListeners.delete(handler);
      },
    },
    telemetry: {},
  };
};

const mainPane = (chatroomId) => (
  <Chat
    chatroomId={chatroomId}
    composerId={MAIN_COMPOSER_ID}
    kickUsername="viewer"
    kickId="999"
    settings={settings}
    updateSettings={vi.fn()}
    showCloseButton={false}
    onClose={vi.fn()}
  />
);

const splitPane = (chatroomId) => (
  <SplitPaneChat
    chatroomId={chatroomId}
    kickUsername="viewer"
    kickId="999"
    settings={settings}
    updateSettings={vi.fn()}
    onClose={vi.fn()}
  />
);

const composerOf = (container) => container.querySelector('.chatInput');
const bannerOf = (container) => container.querySelector('.replyInputContainer');
const bannerText = (container) => bannerOf(container)?.textContent ?? null;
const replyButton = (container, username) => container.querySelector(`[aria-label="Reply to ${username}"]`);

const typeDraft = async (container, text) => {
  const editor = composerOf(container).__lexicalEditor;
  await act(async () => {
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode(text));
      root.append(paragraph);
    });
  });
  await waitFor(() => expect(composerOf(container).textContent).toBe(text));
};

const pressEnter = async (container) => {
  await act(async () => {
    fireEvent.keyDown(composerOf(container), { key: 'Enter', code: 'Enter', keyCode: 13 });
  });
};

const reply = async (container, username) => {
  await act(async () => {
    fireEvent.click(replyButton(container, username));
  });
};

describe('split-pane reply isolation with two mounted composers', () => {
  const mA = chatMessage('m-A', ROOM_A, 'alice', 'Hello from A');
  const mB = chatMessage('m-B', ROOM_B, 'bob', 'Hello from B');
  const mB2 = chatMessage('m-B2', ROOM_B, 'dave', 'Second B message');

  beforeEach(() => {
    installPreloadStub();
    sendMessageMock.mockClear();
    sendReplyMock.mockClear();
    useChatStore.setState({
      chatrooms: [room(ROOM_A, 'room_a'), room(ROOM_B, 'room_b'), room(ROOM_C, 'room_c')],
      messages: { [ROOM_A]: [mA], [ROOM_B]: [mB, mB2] },
      draftMessages: new Map(),
      sendMessage: sendMessageMock,
      sendReply: sendReplyMock,
    });
  });

  afterEach(() => {
    cleanup();
    delete window.app;
  });

  it('shows a reply in pane A only, with its own original message as the target', async () => {
    const a = render(mainPane(ROOM_A));
    const b = render(splitPane(ROOM_B));

    await reply(a.container, 'alice');

    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));
    expect(bannerText(b.container)).toBeNull();

    await typeDraft(a.container, 'answer from A');
    await pressEnter(a.container);

    await waitFor(() => expect(sendReplyMock).toHaveBeenCalledTimes(1));
    expect(sendReplyMock).toHaveBeenCalledWith(ROOM_A, 'answer from A', {
      original_message: { id: 'm-A', content: 'Hello from A' },
      original_sender: { username: 'alice' },
    });
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('shows a reply in pane B only, and keeps distinct replies active in both panes', async () => {
    const a = render(mainPane(ROOM_A));
    const b = render(splitPane(ROOM_B));

    await reply(a.container, 'alice');
    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));

    await reply(b.container, 'dave');
    await waitFor(() => expect(bannerText(b.container)).toContain('@dave'));

    expect(bannerText(a.container)).toContain('@alice');
    expect(bannerText(a.container)).not.toContain('@dave');
  });

  it('keeps the other pane draft and focus when a reply starts in pane A', async () => {
    const a = render(mainPane(ROOM_A));
    const b = render(splitPane(ROOM_B));

    await typeDraft(b.container, 'draft kept in B');
    composerOf(b.container).focus();

    await reply(a.container, 'alice');

    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));
    expect(bannerText(b.container)).toBeNull();
    expect(composerOf(b.container).textContent).toBe('draft kept in B');
    await waitFor(() => expect(document.activeElement).toBe(composerOf(a.container)));
  });

  it('cancelling a reply clears only the composer it belongs to', async () => {
    const a = render(mainPane(ROOM_A));
    const b = render(splitPane(ROOM_B));

    await reply(a.container, 'alice');
    await reply(b.container, 'dave');
    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));
    await waitFor(() => expect(bannerText(b.container)).toContain('@dave'));

    await act(async () => {
      fireEvent.click(a.container.querySelector('.replyInputCloseButton'));
    });

    expect(bannerOf(a.container)).toBeNull();
    expect(bannerText(b.container)).toContain('@dave');
  });

  it('sends an ordinary message from pane B while pane A holds a reply', async () => {
    const a = render(mainPane(ROOM_A));
    const b = render(splitPane(ROOM_B));

    await reply(a.container, 'alice');
    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));

    await typeDraft(b.container, 'plain B message');
    await pressEnter(b.container);

    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledWith(ROOM_B, 'plain B message'));
    expect(sendReplyMock).not.toHaveBeenCalled();
    expect(bannerText(a.container)).toContain('@alice');
  });

  it('does not leave a reply target for another room after a room switch', async () => {
    const a = render(mainPane(ROOM_A));

    await reply(a.container, 'alice');
    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));

    await act(async () => {
      a.rerender(mainPane(ROOM_C));
    });
    expect(bannerOf(a.container)).toBeNull();

    // A late reply for the room that was switched away from must not reappear or land in room C.
    await act(async () => {
      window.app.reply.open({ chatroomId: ROOM_A, composerId: MAIN_COMPOSER_ID, message: mA });
    });
    await act(async () => {
      a.rerender(mainPane(ROOM_A));
    });
    expect(bannerOf(a.container)).toBeNull();
  });

  it('removes the listener of an unmounted pane and ignores replies for it', async () => {
    const a = render(mainPane(ROOM_A));
    const b = render(splitPane(ROOM_B));

    await waitFor(() => expect(replyListeners.size).toBe(2));

    b.unmount();
    expect(replyListeners.size).toBe(1);

    await reply(a.container, 'alice');
    await waitFor(() => expect(bannerText(a.container)).toContain('@alice'));

    await act(async () => {
      window.app.reply.open({ chatroomId: ROOM_B, composerId: splitComposerId(ROOM_B), message: mB });
    });
    expect(bannerText(a.container)).toContain('@alice');
    expect(bannerText(a.container)).not.toContain('@bob');
  });

  it('isolates two composers for the same room shown in the main panel and a split pane', async () => {
    const main = render(mainPane(ROOM_B));
    const split = render(splitPane(ROOM_B));

    await reply(split.container, 'dave');
    await waitFor(() => expect(bannerText(split.container)).toContain('@dave'));
    expect(bannerOf(main.container)).toBeNull();

    await typeDraft(split.container, 'split reply');
    await pressEnter(split.container);
    await waitFor(() => expect(sendReplyMock).toHaveBeenCalledWith(ROOM_B, 'split reply', expect.objectContaining({
      original_message: { id: 'm-B2', content: 'Second B message' },
    })));

    await typeDraft(main.container, 'main ordinary');
    await pressEnter(main.container);
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledWith(ROOM_B, 'main ordinary'));
  });
});
