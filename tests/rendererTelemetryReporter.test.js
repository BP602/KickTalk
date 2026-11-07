import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

const raf = vi.fn();
const cancelRaf = vi.fn();
const addEventListener = vi.fn();
const removeEventListener = vi.fn();
const recordRendererSnapshot = vi.fn(() => Promise.resolve());
let createRendererTelemetryReporter;

// The rendered frame callback is run by hand, so a frame can run after cancelAnimationFrame, as a racing frame would
const scrollListener = () => addEventListener.mock.calls.find(([type]) => type === 'scroll')[1];

beforeEach(async () => {
  vi.useFakeTimers();
  raf.mockReset();
  raf.mockImplementation(() => raf.mock.calls.length);
  cancelRaf.mockReset();
  addEventListener.mockClear();
  removeEventListener.mockClear();
  recordRendererSnapshot.mockClear();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      kick: { sendMessage: vi.fn(), sendReply: vi.fn() },
      store: { get: vi.fn(async () => ({ enabled: false })) },
      telemetry: { recordRendererSnapshot },
    },
  });
  vi.stubGlobal('document', {
    querySelectorAll: () => [],
    images: [],
    addEventListener,
    removeEventListener,
  });
  vi.stubGlobal('PerformanceObserver', class {
    static supportedEntryTypes = [];
  });
  vi.stubGlobal('requestAnimationFrame', raf);
  vi.stubGlobal('cancelAnimationFrame', cancelRaf);
  ({ createRendererTelemetryReporter } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('renderer telemetry reporter frame handling', () => {
  it('cancels the pending scroll frame on stop and ignores a frame from an earlier generation', async () => {
    const reporter = createRendererTelemetryReporter();
    reporter.sync(true);
    scrollListener()();
    const staleFrame = raf.mock.calls[0][0];
    reporter.sync(false);
    expect(cancelRaf).toHaveBeenCalledWith(1);

    reporter.sync(true);
    staleFrame(); // a frame the browser ran despite the cancel must not write into the new generation
    scrollListener()();
    raf.mock.calls.at(-1)[0]();
    await vi.advanceTimersByTimeAsync(10000);

    expect(recordRendererSnapshot).toHaveBeenCalledTimes(1);
    expect(recordRendererSnapshot.mock.calls[0][0].scrollResponseMs).toHaveLength(1);
    reporter.sync(false);
  });
});
