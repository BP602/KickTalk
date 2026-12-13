import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

let useChatStore;
let getInitialPollInfo;

const poll = (overrides = {}) => ({
  title: 'fixture poll',
  options: [{ id: 0, label: 'A', votes: 0 }, { id: 1, label: 'B', votes: 0 }],
  duration: 60,
  remaining: 60,
  result_display_duration: 15,
  has_voted: false,
  voted_option_id: null,
  ...overrides,
});
const room = () => useChatStore.getState().chatrooms[0];

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: 1_000_000 });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  getInitialPollInfo = vi.fn();
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      store: { get: vi.fn(async () => ({})) },
      logs: { add: vi.fn() },
      telemetry: { recordError: vi.fn() },
      kick: { getInitialPollInfo },
    },
  });
  ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  useChatStore.setState({ chatrooms: [{ id: 7, username: 'fixture' }] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the recorded vote when the public broadcast of the same poll arrives', () => {
  const { handlePollUpdate, markPollVoted } = useChatStore.getState();
  handlePollUpdate('7', poll());
  markPollVoted(7, 1);
  vi.advanceTimersByTime(10_000);
  handlePollUpdate(7, poll({ remaining: 50, options: [{ id: 0, label: 'A', votes: 3 }, { id: 1, label: 'B', votes: 5 }] }));

  expect(room().pollDetails).toMatchObject({ has_voted: true, voted_option_id: 1, endsAt: 1_060_000 });
  expect(room().pollDetails.options.map((option) => option.votes)).toEqual([3, 5]);
});

it('treats the same question asked again after the last one ended as a new poll', () => {
  const { handlePollUpdate, markPollVoted } = useChatStore.getState();
  handlePollUpdate(7, poll({ result_display_duration: 300 }));
  markPollVoted(7, 0);
  const firstShownAt = room().pollDetails.shownAt;
  vi.advanceTimersByTime(61_000);
  handlePollUpdate(7, poll());

  expect(room().pollDetails).toMatchObject({ has_voted: false, voted_option_id: null, endsAt: 1_121_000 });
  expect(room().pollDetails.shownAt).not.toBe(firstShownAt);
});

it('hides an ended poll after the results time Kick reports as left', () => {
  useChatStore.getState().handlePollUpdate(7, poll({ remaining: 0, result_display_duration: 20 }));
  vi.advanceTimersByTime(19_999);
  expect(room().pollDetails).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(room().pollDetails).toBeNull();
});

it('does not bring back a poll deleted while its refresh was in flight', async () => {
  let respond;
  getInitialPollInfo.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
  const { handlePollUpdate, handlePollDelete, refreshPoll } = useChatStore.getState();
  handlePollUpdate(7, poll());
  const refresh = refreshPoll(7, 'fixture');
  handlePollDelete(7);
  respond({ status: 200, data: { status: { code: 200 }, data: { poll: poll({ remaining: 40 }) } } });
  await refresh;

  expect(room().pollDetails).toBeNull();
});
