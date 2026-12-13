import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

let useChatStore;
let getLatestPrediction;

const NOW = 1_000_000;
const prediction = (overrides = {}) => ({
  id: 'pred-1',
  title: 'fixture prediction',
  state: 'ACTIVE',
  duration: 120,
  created_at: new Date(NOW).toISOString(),
  updated_at: new Date(NOW).toISOString(),
  winning_outcome_id: null,
  outcomes: [
    { id: 'yes', title: 'Yes', total_vote_amount: 0, return_rate: 1 },
    { id: 'no', title: 'No', total_vote_amount: 0, return_rate: 1 },
  ],
  ...overrides,
});
const pool = (yes, no) => [
  { id: 'yes', title: 'Yes', total_vote_amount: yes, return_rate: 1 },
  { id: 'no', title: 'No', total_vote_amount: no, return_rate: 1 },
];
const room = () => useChatStore.getState().chatrooms[0];
const broadcast = (event, value) =>
  useChatStore.getState().handleKickChannel(7, { event, data: JSON.stringify({ prediction: value }) });

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  getLatestPrediction = vi.fn();
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      store: { get: vi.fn(async () => ({})) },
      logs: { add: vi.fn() },
      telemetry: { recordError: vi.fn() },
      kick: { getLatestPrediction },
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

it('keeps the account bet across broadcasts and drops it for a newly created prediction', async () => {
  getLatestPrediction.mockResolvedValue({ data: { prediction: prediction(), user_vote: { outcome_id: 'yes', total_vote_amount: 50 } } });
  await useChatStore.getState().refreshPrediction(7, 'fixture');
  await broadcast('PredictionUpdated', prediction({ outcomes: pool(80, 20) }));

  expect(room().predictionDetails.userVote).toEqual({ outcome_id: 'yes', total_vote_amount: 50 });
  expect(room().predictionDetails.prediction.outcomes[0].total_vote_amount).toBe(80);

  const shownAt = room().predictionDetails.shownAt;
  vi.advanceTimersByTime(1_000);
  await broadcast('PredictionCreated', prediction({ id: 'pred-2' }));
  expect(room().predictionDetails).toMatchObject({ userVote: null, prediction: { id: 'pred-2' } });
  expect(room().predictionDetails.shownAt).not.toBe(shownAt);
});

it('shows a resolved prediction for 30 seconds after Kick resolved it', async () => {
  await broadcast('PredictionCreated', prediction());
  vi.advanceTimersByTime(10_000);
  await broadcast('PredictionUpdated', prediction({ state: 'RESOLVED', winning_outcome_id: 'no', updated_at: new Date(NOW + 5_000).toISOString() }));

  vi.advanceTimersByTime(24_999);
  expect(room().predictionDetails.prediction.state).toBe('RESOLVED');
  vi.advanceTimersByTime(1);
  expect(room().predictionDetails).toBeNull();
});

it('does not show a prediction resolved long ago or one that was cancelled', async () => {
  getLatestPrediction.mockResolvedValue({
    data: { prediction: prediction({ state: 'RESOLVED', winning_outcome_id: 'yes', updated_at: new Date(NOW - 60_000).toISOString() }) },
  });
  await useChatStore.getState().refreshPrediction(7, 'fixture');
  expect(room().predictionDetails).toBeUndefined();

  await broadcast('PredictionCreated', prediction());
  await broadcast('PredictionUpdated', prediction({ state: 'CANCELLED' }));
  expect(room().predictionDetails).toBeNull();
});

it('drops a refresh answer that is older than a broadcast received while it was in flight', async () => {
  await broadcast('PredictionCreated', prediction());
  let respond;
  getLatestPrediction.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
  vi.advanceTimersByTime(1_000);
  const refresh = useChatStore.getState().refreshPrediction(7, 'fixture');
  vi.advanceTimersByTime(1_000);
  await broadcast('PredictionUpdated', prediction({ state: 'LOCKED', outcomes: pool(300, 100) }));
  respond({ data: { prediction: prediction({ outcomes: pool(200, 100) }), user_vote: null } });
  await refresh;

  expect(room().predictionDetails.prediction).toMatchObject({ state: 'LOCKED', outcomes: pool(300, 100) });
});

it('records an accepted bet without replacing a newer broadcast pool', async () => {
  await broadcast('PredictionCreated', prediction({ outcomes: pool(500, 400) }));
  useChatStore.getState().recordPredictionVote(7, {
    prediction: prediction({ outcomes: pool(450, 400) }),
    user_vote: { outcome_id: 'no', total_vote_amount: 100 },
  });

  expect(room().predictionDetails.userVote).toEqual({ outcome_id: 'no', total_vote_amount: 100 });
  expect(room().predictionDetails.prediction.outcomes).toEqual(pool(500, 400));
});
