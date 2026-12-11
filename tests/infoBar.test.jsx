import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';
import './support/storeIsolation';
import './support/componentStubs';

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import ChatInput from '../src/renderer/src/components/Chat/Input';
import InfoBar from '../src/renderer/src/components/Chat/Input/InfoBar';
import { getChatModes } from '../src/renderer/src/components/Chat/Input/chatModes';

vi.mock('../src/renderer/src/providers/SettingsProvider', () => ({ useSettings: () => ({ updateSettings: vi.fn() }) }));
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message?.content ?? null,
}));

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const ROOM = 101;

const notice = (container) => container.querySelector('.chatInfoBar')?.textContent ?? null;

describe('InfoBar notice', () => {
  const renderBar = ({ followers = { min_duration: 10 }, slow = null, userChatroomInfo, sendBlock = null } = {}) =>
    render(
      <InfoBar
        modes={getChatModes({ followers_mode: followers && { enabled: true, ...followers }, slow_mode: slow })}
        userChatroomInfo={userChatroomInfo}
        sendBlock={sendBlock}
      />,
    );

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows followers-only while the user is signed out or not following', () => {
    expect(notice(renderBar().container)).toBe('Followers Only Mode [10 minutes]');
    cleanup();
    expect(notice(renderBar({ userChatroomInfo: { is_following: false, following_since: null } }).container)).toBe(
      'Followers Only Mode [10 minutes]',
    );
  });

  it('keeps followers-only until the follow is old enough, then hides it', () => {
    vi.useFakeTimers({ now: NOW });
    expect(notice(renderBar({ userChatroomInfo: { is_following: true, following_since: minutesAgo(9) } }).container)).toContain(
      'Followers Only Mode',
    );
    cleanup();
    expect(notice(renderBar({ userChatroomInfo: { is_following: true, following_since: minutesAgo(10) } }).container)).toBeNull();
  });

  it('hides followers-only for the broadcaster and moderators', () => {
    expect(notice(renderBar({ userChatroomInfo: { is_moderator: true } }).container)).toBeNull();
    cleanup();
    expect(notice(renderBar({ userChatroomInfo: { is_broadcaster: true } }).container)).toBeNull();
  });

  it('shows followers-only after Kick rejects a send for it, even when the follow looks eligible', () => {
    const { container } = renderBar({
      followers: { min_duration: 0 },
      userChatroomInfo: { is_following: true },
      sendBlock: { code: 'FOLLOWERS_ONLY_ERROR' },
    });
    expect(notice(container)).toBe('Followers Only Mode');
  });

  it('does not show slow mode until a send is rejected, then counts down and disappears', () => {
    vi.useFakeTimers({ now: NOW });
    const slow = { enabled: true, message_interval: 3 };
    const quiet = renderBar({ followers: null, slow });
    expect(notice(quiet.container)).toBeNull();
    cleanup();

    const { container } = renderBar({ followers: null, slow, sendBlock: { code: 'SLOW_MODE_ERROR', until: NOW + 2500 } });
    expect(notice(container)).toBe('Slow Mode [3 seconds]: wait 3s');
    act(() => vi.advanceTimersByTime(1000));
    expect(notice(container)).toBe('Slow Mode [3 seconds]: wait 2s');
    act(() => vi.advanceTimersByTime(1600));
    expect(notice(container)).toBeNull();
  });
});

describe('ChatInput chat mode indicator and slow-mode notice', () => {
  const sendMessageMock = vi.fn();
  const settings = (showInfoBar) => ({
    general: {},
    chatrooms: { showInfoBar },
    telemetry: { enabled: true },
    sevenTV: {},
  });

  const setRoom = (chatroomInfo, userChatroomInfo = { is_following: true }) =>
    useChatStore.setState({
      chatrooms: [{ id: ROOM, username: 'room', slug: 'room', streamerData: { subscriber_badges: [] }, chatroomInfo, userChatroomInfo }],
      messages: {},
      draftMessages: new Map(),
      sendMessage: sendMessageMock,
    });

  const send = async (container, text) => {
    const input = container.querySelector('.chatInput');
    await act(async () => {
      input.__lexicalEditor.update(() => {
        const root = $getRoot();
        root.clear();
        root.append($createParagraphNode().append($createTextNode(text)));
      });
    });
    await waitFor(() => expect(input.textContent).toBe(text));
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
    });
  };

  beforeEach(() => {
    window.app = { telemetry: {} };
    sendMessageMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    delete window.app;
  });

  it('puts the mode icon before the 7TV button and lists active modes in its tooltip', () => {
    setRoom({ slow_mode: { enabled: true, message_interval: 10 }, followers_mode: { enabled: true, min_duration: 0 } });
    const { container } = render(<ChatInput chatroomId={ROOM} composerId="main" settings={settings(true)} />);

    const actions = container.querySelector('.chatInputActions');
    const indicator = actions.firstElementChild;
    expect(indicator.querySelector('.chatModeIndicator')).not.toBeNull();
    expect(indicator.nextElementSibling.querySelector('[aria-label="7TV Emotes"], .emoteBtn')).not.toBeNull();
    expect(indicator.querySelector('.chatModeIndicatorTooltip').textContent).toBe('Followers Only ModeSlow Mode [10 seconds]');
    expect(notice(container)).toBeNull();
  });

  it('hides the icon and notice when the chat mode bar setting is off', () => {
    setRoom({ slow_mode: { enabled: true, message_interval: 10 }, followers_mode: { enabled: true, min_duration: 10 } }, null);
    const { container } = render(<ChatInput chatroomId={ROOM} composerId="main" settings={settings(false)} />);
    expect(container.querySelector('.chatModeIndicator')).toBeNull();
    expect(notice(container)).toBeNull();
  });

  it('shows the slow-mode wait only after Kick rejects a send as too fast, and clears it on the next accepted send', async () => {
    setRoom({ slow_mode: { enabled: true, message_interval: 10 } });
    sendMessageMock
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async (_id, _content, sendContext) => {
        sendContext.failure = { code: 'SLOW_MODE_ERROR', reason: 'Chatroom is in slow mode. Slow down your messages.' };
        return false;
      })
      .mockResolvedValueOnce(true);
    const { container } = render(<ChatInput chatroomId={ROOM} composerId="main" settings={settings(true)} />);

    await send(container, 'first');
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    expect(notice(container)).toBeNull();

    await send(container, 'too fast');
    await waitFor(() => expect(notice(container)).toMatch(/^Slow Mode \[10 seconds\]: wait (9|10)s$/));

    await send(container, 'later');
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(notice(container)).toBeNull());
  });
});
