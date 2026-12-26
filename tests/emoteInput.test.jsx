import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';
import './support/storeIsolation';
import './support/componentStubs';

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  REDO_COMMAND,
  UNDO_COMMAND,
} from 'lexical';
import { $rootTextContent } from '@lexical/text';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import ChatInput from '../src/renderer/src/components/Chat/Input';
import { computeAccessibleKickEmotes } from '../src/renderer/src/components/Chat/Input/useAccessibleKickEmotes';
import { kickEmoteInputRegex } from '@utils/constants';

vi.mock('../src/renderer/src/providers/SettingsProvider', () => ({ useSettings: () => ({ updateSettings: vi.fn() }) }));
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  MessageParser: ({ message }) => message?.content ?? null,
}));
vi.mock('../src/renderer/src/components/Chat/hooks/useAllStvEmotes', () => ({ useAllStvEmotes: () => [] }));
vi.mock('../src/renderer/src/components/Cosmetics/EmoteImage', () => ({ default: () => null }));

const ROOM = 101;
const settings = {
  general: {},
  chatrooms: { showInfoBar: false },
  telemetry: { enabled: true },
  sevenTV: {},
};

const sendMessageMock = vi.fn(async () => true);

// A channel set, a global set with duplicate names, a locked subscriber emote, and a 7TV-platform entry.
const emoteSets = [
  {
    name: 'channel_set',
    emotes: [
      { id: 1, name: 'KEKW', platform: 'kick' },
      { id: 2, name: 'OK', platform: 'kick' },
      { id: 3, name: 'AB', platform: 'kick' },
      { id: 4, name: 'CDEF', platform: 'kick' },
      { id: 5, name: 'SubOnly', platform: 'kick', subscribers_only: true },
      { id: 6, name: 'LockedFirst', platform: 'kick', subscribers_only: true },
      { id: 7, name: 'E_1', platform: 'kick' },
    ],
  },
  {
    name: 'global',
    emotes: [
      { id: 8, name: 'GL', platform: 'kick' },
      { id: 9, name: 'LockedFirst', platform: 'kick' },
      { id: 10, name: 'KEKW', platform: 'kick' },
      { id: 'seven-1', name: 'Seven', platform: '7tv' },
    ],
  },
];

const makeRoom = (emotes, userChatroomInfo = {}) => ({
  id: ROOM,
  username: 'room',
  slug: 'room',
  streamerData: { id: ROOM, slug: 'room', user: { username: 'room' }, subscriber_badges: [] },
  userChatroomInfo,
  emotes,
  channel7TVEmotes: [],
});

const accessibleFor = (emotes, userChatroomInfo = {}) =>
  computeAccessibleKickEmotes([makeRoom(emotes, userChatroomInfo)], ROOM);

const openComposer = async ({ emotes = emoteSets, userChatroomInfo = {}, draft } = {}) => {
  useChatStore.setState({
    chatrooms: [makeRoom(emotes, userChatroomInfo)],
    messages: {},
    chatters: {},
    draftMessages: new Map(),
    currentChatroomId: ROOM,
    currentUser: { username: 'tester' },
    sendMessage: sendMessageMock,
  });
  const { container } = render(
    <ChatInput chatroomId={ROOM} composerId="main" settings={settings} autoFocus={false} />,
  );
  const input = container.querySelector('.chatInput');
  await waitFor(() => expect(input?.__lexicalEditor).toBeTruthy());
  if (draft !== undefined) await replaceDraft(input, draft);
  return input;
};

const updateEditor = async (input, fn, options) => {
  await act(async () => {
    input.__lexicalEditor.update(fn, { discrete: true, ...options });
  });
};

const replaceDraft = async (input, text, options) => {
  await updateEditor(
    input,
    () => {
      const root = $getRoot();
      root.clear();
      root.append($createParagraphNode().append($createTextNode(text)));
      $setSelection(null);
    },
    options,
  );
};

// Inserts like a paste at the caret in the first text node; offset defaults to the end of the draft.
const insertAt = async (input, text, offset, options) => {
  await updateEditor(
    input,
    () => {
      const root = $getRoot();
      let paragraph = root.getFirstChild();
      if (!paragraph) {
        paragraph = $createParagraphNode();
        root.append(paragraph);
      }
      let textNode = paragraph.getFirstChild();
      if (!$isTextNode(textNode)) {
        textNode = $createTextNode('');
        paragraph.append(textNode);
      }
      const caret = offset ?? textNode.getTextContentSize();
      const selection = $createRangeSelection();
      selection.anchor.set(textNode.getKey(), caret, 'text');
      selection.focus.set(textNode.getKey(), caret, 'text');
      $setSelection(selection);
      selection.insertText(text);
    },
    options,
  );
};

const readChildren = (input) =>
  input.__lexicalEditor.getEditorState().read(() => {
    const paragraph = $getRoot().getFirstChild();
    if (!paragraph) return [];
    return paragraph.getChildren().map((node) => {
      if (node.getType() === 'emote') {
        const json = node.exportJSON();
        return { type: 'emote', id: json.emoteId, name: json.emoteName, platform: json.platform };
      }
      return { type: 'text', text: node.getTextContent() };
    });
  });

const emoteChildren = (children) => children.filter((child) => child.type === 'emote');

const readSentText = (input) => input.__lexicalEditor.getEditorState().read($rootTextContent);

const readSelection = (input) =>
  input.__lexicalEditor.getEditorState().read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return null;
    const { anchor, focus } = selection;
    const paragraph = $getRoot().getFirstChild();
    if (anchor.type === 'element' && anchor.key === paragraph?.getKey()) {
      return { type: 'element', offset: anchor.offset, focusOffset: focus.offset };
    }
    if (anchor.type === 'text') {
      const children = paragraph?.getChildren() ?? [];
      const index = children.findIndex((child) => child.getKey() === anchor.key);
      return {
        type: 'text',
        index,
        offset: anchor.offset,
        text: index >= 0 ? children[index].getTextContent() : null,
      };
    }
    return { type: anchor.type, offset: anchor.offset };
  });

const emoteText = (emote) => {
  if (emote.platform === 'kick') return `[emote:${emote.id}:${emote.name}]`;
  if (emote.platform === '7tv') return ` ${emote.name} `;
  return ' ';
};

// The pre-fix transform converted one valid match per transform pass over the remaining suffix.
// This models the segments that repeated passes produced for inputs that completed under 100 passes.
const legacySegments = (text, kickEmotes) => {
  const conversions = [];
  let suffixStart = 0;
  while (suffixStart < text.length) {
    const suffix = text.slice(suffixStart);
    let found = null;
    for (const match of suffix.matchAll(kickEmoteInputRegex)) {
      const emoteName = match.groups?.emoteCase1 || match.groups?.emoteCase2;
      if (!emoteName) continue;
      const emote = kickEmotes
        ?.find((set) => set?.emotes?.find((entry) => entry.name === emoteName))
        ?.emotes?.find((entry) => entry.name === emoteName);
      if (emote && emote.__allowUse !== false) {
        found = { match, emoteName, emote };
        break;
      }
    }
    if (!found) break;
    const matchText = found.match[0].trim();
    const start = suffixStart + found.match.index + found.match[0].indexOf(matchText);
    const end = start + matchText.length;
    conversions.push({ start, end, emote: found.emote });
    suffixStart = end;
  }

  const segments = [];
  let position = 0;
  for (const { start, end, emote } of conversions) {
    if (start > position) segments.push({ type: 'text', text: text.slice(position, start) });
    segments.push({ type: 'emote', id: emote.id, name: emote.name, platform: emote.platform });
    position = end;
  }
  if (position < text.length) segments.push({ type: 'text', text: text.slice(position) });
  return segments;
};

const segmentsText = (segments) =>
  segments.map((segment) => (segment.type === 'emote' ? emoteText(segment) : segment.text)).join('');

beforeEach(() => {
  window.app = { telemetry: {}, reply: { onData: () => () => {} } };
  sendMessageMock.mockClear();
});

afterEach(() => {
  cleanup();
  delete window.app;
  vi.restoreAllMocks();
});

describe('Kick emote input transform', () => {
  it('converts 101 pasted Kick emotes in one transformer pass instead of dropping the paste', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const input = await openComposer();
    const pasted = `${'KEKW '.repeat(101).trim()} `;

    await insertAt(input, pasted);

    const lexicalErrors = consoleError.mock.calls.filter(([error]) =>
      String(error?.message ?? error).includes('Lexical') || String(error).includes('endlessly'),
    );
    expect(lexicalErrors).toEqual([]);
    const children = readChildren(input);
    expect(emoteChildren(children)).toHaveLength(101);
    expect(children).toEqual(legacySegments(pasted, accessibleFor(emoteSets)));
    expect(readSentText(input)).toBe(segmentsText(legacySegments(pasted, accessibleFor(emoteSets))));
    expect(useChatStore.getState().draftMessages.get(ROOM)).toBe(readSentText(input));
  });

  it.each([1, 2, 100, 101, 166])('converts every one of %i pasted Kick emotes', async (count) => {
    const input = await openComposer();
    const pasted = `${'KEKW '.repeat(count).trim()} `;
    const expected = legacySegments(pasted, accessibleFor(emoteSets));

    await insertAt(input, pasted);

    const children = readChildren(input);
    expect(emoteChildren(children)).toHaveLength(count);
    expect(children).toEqual(expected);
    expect(readSentText(input)).toBe(segmentsText(expected));
  });

  it('keeps mixed text, adjacent tokens, :name: syntax, unknown and locked emotes identical to before', async () => {
    const input = await openComposer();
    const accessible = accessibleFor(emoteSets);
    const cases = [
      'hello KEKW world :OK:',
      'KEKW KEKW',
      ':KEKW::KEKW:',
      'KEKW:OK:',
      'AB:CDEF:',
      ':KEKW: :OK: :SubOnly: SubOnly LockedFirst GL',
      'before,KEKW, after NOPE :KEKW: :OK: KEKW',
      'kekw KEKW Kekw',
      ':AB: AB :E_1: E_1',
      '  KEKW  ',
      'Seven KEKW',
    ];

    for (const text of cases) {
      await replaceDraft(input, text);
      const expected = legacySegments(text, accessible);
      expect(readChildren(input), text).toEqual(expected);
      expect(readSentText(input), text).toBe(segmentsText(expected));
    }

    await replaceDraft(input, 'hello KEKW world :CDEF:');
    expect(readChildren(input)).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' world ' },
      { type: 'emote', id: 4, name: 'CDEF', platform: 'kick' },
    ]);

    await replaceDraft(input, 'KEKW:CDEF:');
    expect(readChildren(input)).toEqual([
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'emote', id: 4, name: 'CDEF', platform: 'kick' },
    ]);

    await replaceDraft(input, ':AB: AB');
    expect(readChildren(input)).toEqual([
      { type: 'text', text: ':AB: ' },
      { type: 'emote', id: 3, name: 'AB', platform: 'kick' },
    ]);

    await replaceDraft(input, 'SubOnly LockedFirst NOPE KEKW');
    expect(readChildren(input)).toEqual([
      { type: 'text', text: 'SubOnly LockedFirst NOPE ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
    ]);
  });

  it('allows subscriber emotes only when the room subscription permits them and keeps set precedence', async () => {
    const input = await openComposer();
    await replaceDraft(input, 'SubOnly LockedFirst KEKW');
    expect(readChildren(input)).toEqual([
      { type: 'text', text: 'SubOnly LockedFirst ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
    ]);
    cleanup();

    const subscribed = await openComposer({ userChatroomInfo: { subscription: { is_subscribed: true } } });
    await replaceDraft(subscribed, 'SubOnly LockedFirst KEKW');
    expect(readChildren(subscribed)).toEqual([
      { type: 'emote', id: 5, name: 'SubOnly', platform: 'kick' },
      { type: 'text', text: ' ' },
      { type: 'emote', id: 6, name: 'LockedFirst', platform: 'kick' },
      { type: 'text', text: ' ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
    ]);
  });

  it('keeps the caret after emotes pasted into the middle of an existing draft', async () => {
    const input = await openComposer({ draft: 'hello world' });

    await insertAt(input, ' KEKW KEKW', 5);

    expect(readChildren(input)).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' world' },
    ]);
    expect(readSelection(input)).toEqual({ type: 'text', index: 4, offset: 0, text: ' world' });
    expect(readSentText(input)).toBe('hello [emote:1:KEKW] [emote:1:KEKW] world');
  });

  it('moves a caret inside a converted token to the end of that emote', async () => {
    const input = await openComposer();
    await updateEditor(input, () => {
      const root = $getRoot();
      root.clear();
      const textNode = $createTextNode('AB KEKW CD');
      root.append($createParagraphNode().append(textNode));
      textNode.select(5, 5);
    });

    expect(readChildren(input)).toEqual([
      { type: 'emote', id: 3, name: 'AB', platform: 'kick' },
      { type: 'text', text: ' ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' CD' },
    ]);
    expect(readSelection(input)).toEqual({ type: 'text', index: 3, offset: 0, text: ' CD' });
  });

  it('pastes into an existing draft at the end while keeping the draft text and caret', async () => {
    const input = await openComposer({ draft: 'existing ' });

    await insertAt(input, 'KEKW KEKW ');

    expect(readChildren(input)).toEqual([
      { type: 'text', text: 'existing ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' ' },
    ]);
    expect(readSelection(input)).toEqual({ type: 'text', index: 4, offset: 1, text: ' ' });
  });

  it('keeps the 500-character send limit when emote serialization expands past it', async () => {
    const input = await openComposer();
    const pasted = 'KEKW '.repeat(40).trim();
    await insertAt(input, pasted);
    expect(emoteChildren(readChildren(input))).toHaveLength(40);
    expect(readSentText(input).length).toBeGreaterThan(500);

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
    });

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(emoteChildren(readChildren(input))).toHaveLength(40);
  });

  it('undoes and redoes an emote paste as one step', async () => {
    const input = await openComposer({ draft: 'draft ' });
    await insertAt(input, 'KEKW KEKW', undefined, { tag: 'history-push' });
    expect(emoteChildren(readChildren(input))).toHaveLength(2);

    await act(async () => {
      input.__lexicalEditor.dispatchCommand(UNDO_COMMAND, void 0);
    });
    await waitFor(() => expect(readChildren(input)).toEqual([{ type: 'text', text: 'draft ' }]));

    await act(async () => {
      input.__lexicalEditor.dispatchCommand(REDO_COMMAND, void 0);
    });
    await waitFor(() => expect(emoteChildren(readChildren(input))).toHaveLength(2));
    expect(readChildren(input)).toEqual([
      { type: 'text', text: 'draft ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
      { type: 'text', text: ' ' },
      { type: 'emote', id: 1, name: 'KEKW', platform: 'kick' },
    ]);
  });

  it('sends the same serialized text as the legacy transform for a mixed message', async () => {
    const input = await openComposer();
    const text = 'pre KEKW :OK: AB:CDEF: SubOnly LockedFirst NOPE KEKW Seven';
    const accessible = accessibleFor(emoteSets);
    await replaceDraft(input, text);
    const expected = segmentsText(legacySegments(text, accessible));

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
    });

    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    expect(sendMessageMock.mock.calls[0][0]).toBe(ROOM);
    expect(sendMessageMock.mock.calls[0][1]).toBe(expected);
    expect(readSentText(input)).toBe('');
  });

  it('matches the legacy sent text for randomised inputs that work today', async () => {
    const input = await openComposer();
    const accessible = accessibleFor(emoteSets);
    const tokens = [
      'KEKW',
      'OK',
      'AB',
      'CDEF',
      'SubOnly',
      'LockedFirst',
      'E_1',
      'GL',
      'Seven',
      'kekw',
      'Kekw',
      'NOPE',
      'word',
      'x',
      ':KEKW:',
      ':OK:',
      ':AB:',
      ':CDEF:',
      ':SubOnly:',
      ':LockedFirst:',
      ':E_1:',
      ':GL:',
      ':Seven:',
      ':NOPE:',
      ':word:',
      ':',
      '::',
      ',',
      '.',
      '!',
      ' ',
      '  ',
    ];
    let seed = 0x1f355df;
    const random = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };

    for (let caseIndex = 0; caseIndex < 160; caseIndex++) {
      const tokenCount = 1 + Math.floor(random() * 18);
      let text = '';
      for (let i = 0; i < tokenCount; i++) {
        text += tokens[Math.floor(random() * tokens.length)];
        text += ['', ' ', '  ', ',', ':', ' : '][Math.floor(random() * 6)];
      }
      text = text.trimStart();
      if (!text) text = 'KEKW';

      await replaceDraft(input, text);
      const expected = legacySegments(text, accessible);
      expect(legacySegments(text, accessible).length, text).toBeLessThan(100);
      expect(readChildren(input), text).toEqual(expected);
      expect(readSentText(input), text).toBe(segmentsText(expected));
    }
  }, 20000);

  it('finds newly arrived chatters in @ autocomplete without re-registering editor commands', async () => {
    const input = await openComposer();
    const editor = input.__lexicalEditor;
    const registerSpy = vi.spyOn(editor, 'registerCommand');
    const listenerSpy = vi.spyOn(editor, 'registerUpdateListener');

    await act(async () => {
      useChatStore.setState({
        chatters: { [ROOM]: [{ id: 501, username: 'fresh_chatter' }] },
      });
    });

    expect(registerSpy).not.toHaveBeenCalled();
    expect(listenerSpy).not.toHaveBeenCalled();

    await insertAt(input, '@fresh', 0);
    await waitFor(() => {
      expect(document.body.textContent).toContain('fresh_chatter');
    });
  });
});
