import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';
import { context, trace } from '@opentelemetry/api';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';

let useChatStore;
let onStvMessage;
let spans;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  spans = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    __KT_TRACER__: provider.getTracer('stv-personal-set'),
    __KT_TRACE_API__: { context, trace },
    app: {
      store: { get: vi.fn(async () => ({})) },
      logs: { add: vi.fn() },
      telemetry: { recordError: vi.fn() },
    },
  });
  ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  const { default: ConnectionManager } = await import('../utils/services/connectionManager.js');
  ConnectionManager.mockImplementationOnce(function () {
    this.initializeConnections = async (_rooms, handlers) => { onStvMessage = handlers.onStvMessage; };
    this.getConnectionStatus = () => ({});
  });
  useChatStore.setState({
    chatrooms: [1, 2, 3].map((id) => ({ id, username: `fixture_${id}` })),
    personalEmoteSets: [{ setInfo: { id: 'personal-set' }, emotes: [] }],
  });
  await useChatStore.getState().initializeConnections();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pushed = (id, name) => ({ value: { id, name, data: { name, host: { files: [{ name: '1x.webp' }] } } } });

it('applies a personal emote-set update once with one span, however many rooms are open', () => {
  onStvMessage({ detail: {
    chatroomId: null, type: 'emote_set.update', isPersonalEmoteSet: true,
    body: { id: 'personal-set', pushed: [pushed('e1', 'FixtureEmote')], pulled: [], updated: [] },
  } });

  expect(useChatStore.getState().personalEmoteSets[0].emotes.map((emote) => emote.name)).toEqual(['FixtureEmote']);
  const updates = spans.getFinishedSpans().filter((span) => span.name === 'seventv.emote_set_update');
  expect(updates).toHaveLength(1);
  expect(updates[0].attributes).not.toHaveProperty('chatroom.id');
  const events = updates[0].events.map((event) => event.name);
  expect(events).toContain('processing_personal_emote_update');
  expect(events).not.toContain('personal_set_already_processed');
});

it("ignores another chatter's personal emote-set update without exporting a span", () => {
  onStvMessage({ detail: {
    chatroomId: null, type: 'emote_set.update', isPersonalEmoteSet: true,
    body: { id: 'other-chatter-set', pushed: [pushed('e2', 'OtherEmote')], pulled: [], updated: [] },
  } });

  expect(useChatStore.getState().personalEmoteSets[0].emotes).toEqual([]);
  expect(spans.getFinishedSpans().filter((span) => span.name === 'seventv.emote_set_update')).toEqual([]);
});
