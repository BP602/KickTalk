import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPerformanceSampler, windowStateOf, ROLE_BY_PROCESS_TYPE } from '../src/telemetry/performance-sampler.js';
import {
  createNvidiaSmiSource,
  parseDevice,
  parseComputeApps,
  parseEngines,
} from '../src/telemetry/gpu-source.js';
import { sanitizeRendererSnapshot } from '../src/telemetry/metrics.js';

afterEach(() => {
  vi.useRealTimers();
});

const makeSink = () => ({
  addProcessCpuSeconds: vi.fn(),
  setProcessSnapshot: vi.fn(),
  setGpuSnapshot: vi.fn(),
  setWindowState: vi.fn(),
  onStart: vi.fn(),
  onStop: vi.fn(),
});

const proc = (pid, type, cumulativeCPUUsage, creationTime = 1, workingSetSize = 1024) => ({
  pid,
  type,
  creationTime,
  cpu: { cumulativeCPUUsage, percentCPUUsage: 10 },
  memory: { workingSetSize },
});

describe('performance sampler CPU semantics', () => {
  it('reports CPU seconds as deltas per process role, baselining the first sighting', async () => {
    vi.useFakeTimers();
    let procs = [proc(10, 'Tab', 5)];
    const sink = makeSink();
    const sampler = createPerformanceSampler({ getAppMetrics: () => procs, sink, isEnabled: () => true, intervalMs: 1000 });

    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.addProcessCpuSeconds).not.toHaveBeenCalled();

    procs = [proc(10, 'Tab', 7.5)];
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.addProcessCpuSeconds).toHaveBeenCalledTimes(1);
    expect(sink.addProcessCpuSeconds).toHaveBeenCalledWith('renderer', 2.5);
    sampler.stop();
  });

  it('handles child exit and restart without attributing old CPU time to the new process', async () => {
    vi.useFakeTimers();
    let procs = [proc(20, 'GPU', 100, 1)];
    const sink = makeSink();
    const sampler = createPerformanceSampler({ getAppMetrics: () => procs, sink, isEnabled: () => true, intervalMs: 1000 });

    sampler.start();
    await vi.advanceTimersByTimeAsync(0);

    procs = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.setProcessSnapshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ gpu: expect.objectContaining({ instances: 0 }) }),
    );

    // A restarted GPU process has a new creationTime and a new cumulative counter.
    procs = [proc(21, 'GPU', 3, 2)];
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.addProcessCpuSeconds).not.toHaveBeenCalled();

    procs = [proc(21, 'GPU', 4, 2)];
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.addProcessCpuSeconds).toHaveBeenCalledWith('gpu', 1);
    sampler.stop();
  });

  it('aggregates multiple renderers into one role total and maps unknown types to other', async () => {
    vi.useFakeTimers();
    const procs = [
      proc(30, 'Tab', 1, 1, 2048),
      proc(31, 'Tab', 1, 2, 4096),
      proc(32, 'Utility', 1, 3),
      proc(33, 'Zygote', 1, 4),
    ];
    const sink = makeSink();
    const sampler = createPerformanceSampler({ getAppMetrics: () => procs, sink, isEnabled: () => true, intervalMs: 1000 });
    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    // Each renderer adds 0.1 CPU s over the next 1 s: 10% each, 20% for the role total.
    for (const entry of procs) entry.cpu.cumulativeCPUUsage += 0.1;
    await vi.advanceTimersByTimeAsync(1000);

    const totals = sink.setProcessSnapshot.mock.calls.at(-1)[0];
    expect(totals.renderer).toMatchObject({ instances: 2, workingSetBytes: (2048 + 4096) * 1024, cpuSamples: 2 });
    expect(totals.renderer.cpuPercent).toBeCloseTo(20, 6);
    expect(totals.utility.instances).toBe(1);
    expect(totals.other.instances).toBe(1);
    expect(ROLE_BY_PROCESS_TYPE.Browser).toBe('main');
    sampler.stop();
  });
});

describe('performance sampler consent lifecycle', () => {
  it('never calls Electron metrics or starts a timer while consent is off', async () => {
    vi.useFakeTimers();
    const getAppMetrics = vi.fn(() => [proc(40, 'Tab', 1)]);
    const sink = makeSink();
    const sampler = createPerformanceSampler({ getAppMetrics, sink, isEnabled: () => false });

    sampler.start();
    sampler.sync();
    await vi.advanceTimersByTimeAsync(60000);

    expect(sampler.isRunning()).toBe(false);
    expect(getAppMetrics).not.toHaveBeenCalled();
    expect(sink.onStart).not.toHaveBeenCalled();
  });

  it('stops sampling after opt-out and discards a GPU query that was still in flight', async () => {
    vi.useFakeTimers();
    let consented = true;
    let resolveGpu;
    const gpuSource = {
      source: 'nvidia_smi',
      sample: vi.fn(() => new Promise((resolve) => { resolveGpu = resolve; })),
    };
    const getAppMetrics = vi.fn(() => []);
    const sink = makeSink();
    const sampler = createPerformanceSampler({
      getAppMetrics, gpuSource, sink, isEnabled: () => consented, intervalMs: 1000,
    });

    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    consented = false;
    sampler.sync();
    resolveGpu({ available: true, source: 'nvidia_smi', device: { utilizationPercent: 50 }, processes: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(sink.setGpuSnapshot).not.toHaveBeenCalled();
    expect(sink.onStop).toHaveBeenCalledTimes(1);
    const callsAfterStop = getAppMetrics.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(getAppMetrics.mock.calls.length).toBe(callsAfterStop);
  });

  it('releases the timer on stop and restarts cleanly on re-consent', async () => {
    vi.useFakeTimers();
    const getAppMetrics = vi.fn(() => []);
    const sampler = createPerformanceSampler({ getAppMetrics, sink: makeSink(), isEnabled: () => true, intervalMs: 1000 });

    sampler.start();
    sampler.stop();
    sampler.stop();
    expect(sampler.isRunning()).toBe(false);
    getAppMetrics.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(getAppMetrics).not.toHaveBeenCalled();

    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sampler.isRunning()).toBe(true);
    sampler.stop();
  });
});

describe('GPU query cancellation', () => {
  it('stop() kills in-flight nvidia-smi children and discards their results; sampling resumes after re-consent', async () => {
    vi.useFakeTimers();
    const queries = [];
    const exec = vi.fn((file, args, options, callback) => {
      const query = { child: { kill: vi.fn() }, callback };
      queries.push(query);
      return query.child;
    });
    const gpuSource = createNvidiaSmiSource({ exec, platform: 'linux' });
    const sink = makeSink();
    const sampler = createPerformanceSampler({
      getAppMetrics: () => [], gpuSource, sink, isEnabled: () => true, intervalMs: 1000,
    });

    sampler.start();
    expect(queries).toHaveLength(3);
    sampler.stop();
    for (const { child } of queries) expect(child.kill).toHaveBeenCalledTimes(1);

    // A killed child may still call back; its output must not reach the sink
    for (const { callback } of queries) callback(null, '50, 1024, 8192');
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.setGpuSnapshot).not.toHaveBeenCalled();

    sampler.start();
    expect(queries).toHaveLength(6);
    for (const { callback } of queries.slice(3)) callback(null, '50, 1024, 8192');
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.setGpuSnapshot).toHaveBeenCalledTimes(1);
    sampler.stop();
  });
});

describe('window state classification', () => {
  const win = (overrides = {}) => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => true,
    ...overrides,
  });

  it('maps native window states to the fixed enum', () => {
    expect(windowStateOf(null)).toBe('closed');
    expect(windowStateOf(win({ isDestroyed: () => true }))).toBe('closed');
    expect(windowStateOf(win({ isMinimized: () => true }))).toBe('minimized');
    expect(windowStateOf(win({ isVisible: () => false }))).toBe('hidden');
    expect(windowStateOf(win({ isFocused: () => false }))).toBe('visible_unfocused');
    expect(windowStateOf(win())).toBe('visible_focused');
  });
});

describe('NVIDIA GPU source parsing', () => {
  const PMON = [
    '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa    command ',
    '# Idx           #    C/G      %      %      %      %      %      %    name ',
    '    0      12115     G      8      1      -      -      -      -    gnome-shell    ',
    '    0    1188504   C+G      2      0      -      -      -      -                   ',
  ].join('\n');

  it('parses device utilization and memory in MiB', () => {
    expect(parseDevice('28, 3011, 10240\n')).toEqual({
      utilizationPercent: 28,
      memoryUsedMiB: 3011,
      memoryTotalMiB: 10240,
    });
  });

  it('attributes per-process SM and memory by pid and leaves dashes unknown', () => {
    const sm = parseEngines(PMON);
    expect(sm.get(1188504)).toBe(2);
    expect(sm.get(12115)).toBe(8);
    expect(parseComputeApps('1188504, 46\n77215, 42\n').get(1188504)).toBe(46);
  });

  it('omits device values that do not parse instead of reporting zero', async () => {
    const exec = (_file, _args, _options, callback) => callback(null, 'N/A, N/A, N/A\n');
    const source = createNvidiaSmiSource({ exec, platform: 'linux' });
    await expect(source.sample()).resolves.toEqual({ available: false, source: 'nvidia_smi', reason: 'parse_error' });
  });

  it('reports a missing binary as not_installed and never as a zero value', async () => {
    const missing = Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' });
    const exec = (_file, _args, _options, callback) => callback(missing, '');
    const source = createNvidiaSmiSource({ exec, platform: 'linux' });
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'not_installed' });
  });

  it('keeps device values when only the per-process query times out', async () => {
    const timeout = Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' });
    const exec = (_file, args, _options, callback) => {
      if (args[0].startsWith('--query-gpu')) callback(null, '28, 3011, 10240\n');
      else callback(timeout, '');
    };
    const source = createNvidiaSmiSource({ exec, platform: 'linux' });
    const result = await source.sample();
    expect(result.available).toBe(true);
    expect(result.device.utilizationPercent).toBe(28);
    expect(result.processes).toBeNull();
    expect(result.processReason).toBe('timeout');
  });

  it('does not query on macOS, where no NVIDIA driver path exists', async () => {
    const exec = vi.fn();
    const source = createNvidiaSmiSource({ exec, platform: 'darwin' });
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'unsupported_platform' });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('NVIDIA GPU source failure backoff', () => {
  const missing = Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' });
  const timeout = Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' });
  const respondHealthy = (args, callback) => {
    if (args[0].startsWith('--query-gpu=utilization')) callback(null, '28, 3011, 10240\n');
    else if (args[0].startsWith('--query-compute-apps')) callback(null, '123, 46\n');
    else callback(null, '# header\n    0    123     C      2      1      -      -      -      -   app\n');
  };

  it('retries an isolated complete failure immediately and caps persistent backoff at 120s', async () => {
    let time = 0;
    const exec = vi.fn((_file, _args, _options, callback) => {
      callback(missing, '');
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => time });

    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'not_installed' });
    expect(exec).toHaveBeenCalledTimes(3);

    time = 10000;
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'not_installed' });
    expect(exec).toHaveBeenCalledTimes(6);

    time = 20000;
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'not_installed' });
    expect(exec).toHaveBeenCalledTimes(6);
    time = 39999;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(6);

    // Second failure backs off 30s; third 60s; later failures are capped at 120s.
    time = 40000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(9);
    time = 99999;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(9);
    time = 100000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(12);
    time = 219999;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(12);
    time = 220000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(15);
    time = 339999;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(15);
    time = 340000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(18);
  });

  it('backs off a failing driver with its reason and resets after a successful read', async () => {
    let time = 0;
    let healthy = false;
    const exec = vi.fn((_file, args, _options, callback) => {
      if (healthy) respondHealthy(args, callback);
      else callback(new Error('NVIDIA-SMI failed'), '');
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => time });

    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'failed' });
    time = 10000;
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'failed' });
    expect(exec).toHaveBeenCalledTimes(6);
    time = 20000;
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'failed' });
    expect(exec).toHaveBeenCalledTimes(6);

    healthy = true;
    time = 40000;
    const recovered = await source.sample();
    expect(recovered).toMatchObject({ available: true, source: 'nvidia_smi', device: { utilizationPercent: 28 } });
    expect(exec).toHaveBeenCalledTimes(9);

    healthy = false;
    time = 40010;
    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'failed' });
    time = 40020;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(15);
    time = 40030;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(15);
  });

  it('keeps partial reads available and resets the complete-failure streak', async () => {
    let time = 0;
    let mode = 'missing';
    const exec = vi.fn((_file, args, _options, callback) => {
      if (mode === 'missing') callback(missing, '');
      else if (args[0].startsWith('--query-gpu=utilization')) callback(null, '28, 3011, 10240\n');
      else callback(timeout, '');
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => time });

    expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'not_installed' });
    mode = 'partial';
    time = 1000;
    const partial = await source.sample();
    expect(partial).toMatchObject({ available: true, processes: null, processReason: 'timeout' });
    expect(exec).toHaveBeenCalledTimes(6);
    time = 2000;
    expect(await source.sample()).toMatchObject({ available: true, processReason: 'timeout' });
    expect(exec).toHaveBeenCalledTimes(9);

    // The partial success cleared the streak, so this failure is retried immediately again.
    mode = 'missing';
    time = 3000;
    await source.sample();
    time = 4000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(15);
    time = 5000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(15);
  });

  it('does not back off when the device query fails but process queries succeed', async () => {
    let time = 0;
    const exec = vi.fn((_file, args, _options, callback) => {
      if (args[0].startsWith('--query-gpu=utilization')) callback(missing, '');
      else respondHealthy(args, callback);
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => time });

    for (let tick = 1; tick <= 4; tick += 1) {
      time = (tick - 1) * 10000;
      expect(await source.sample()).toEqual({ available: false, source: 'nvidia_smi', reason: 'not_installed' });
      expect(exec).toHaveBeenCalledTimes(tick * 3);
    }
  });

  it('measures the retry deadline from sample start so query latency cannot slip a tick', async () => {
    let time = 0;
    const exec = vi.fn((_file, _args, _options, callback) => {
      time += 20;
      callback(missing, '');
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => time });

    await source.sample(); // starts at 0, completes at 60ms
    expect(exec).toHaveBeenCalledTimes(3);
    time = 10000;
    await source.sample(); // starts at 10000, completes at 10060ms; retry at 40000
    expect(exec).toHaveBeenCalledTimes(6);
    time = 40000;
    await source.sample(); // exact deadline still runs despite 60ms completion time
    expect(exec).toHaveBeenCalledTimes(9);
    time = 100000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(12);
  });

  it('ignores a stale completion after cancel when the device query already finished', async () => {
    let time = 0;
    let manual = true;
    const queries = [];
    const exec = vi.fn((_file, args, _options, callback) => {
      if (manual) {
        queries.push({ args, callback });
        return { kill: vi.fn() };
      }
      callback(missing, '');
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => time });

    const stale = source.sample();
    const deviceQuery = queries.find((query) => query.args[0].startsWith('--query-gpu=utilization'));
    const processQueries = queries.filter((query) => query !== deviceQuery);
    deviceQuery.callback(missing, '');
    source.cancel();
    for (const { callback } of processQueries) callback(null, 'late output');
    await expect(stale).resolves.toEqual({ available: false, source: 'nvidia_smi', reason: 'cancelled' });

    manual = false;
    time = 10000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(6);
    time = 20000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(9);
    time = 30000;
    await source.sample();
    expect(exec).toHaveBeenCalledTimes(9);
  });

  it('reports a stale partial success after cancel as cancelled', async () => {
    const queries = [];
    const exec = vi.fn((_file, args, _options, callback) => {
      queries.push({ args, callback });
      return { kill: vi.fn() };
    });
    const source = createNvidiaSmiSource({ exec, platform: 'linux', now: () => 0 });

    const stale = source.sample();
    const deviceQuery = queries.find((query) => query.args[0].startsWith('--query-gpu=utilization'));
    const processQueries = queries.filter((query) => query !== deviceQuery);
    deviceQuery.callback(null, '28, 3011, 10240\n');
    source.cancel();
    for (const { callback } of processQueries) callback(null, 'late output');
    await expect(stale).resolves.toEqual({ available: false, source: 'nvidia_smi', reason: 'cancelled' });
  });

  it('opt-out cancels backoff and re-enable samples immediately on the first tick', async () => {
    vi.useFakeTimers();
    let enabled = true;
    const exec = vi.fn((_file, _args, _options, callback) => {
      callback(missing, '');
      return { kill: vi.fn() };
    });
    const gpuSource = createNvidiaSmiSource({ exec, platform: 'linux' });
    const sink = makeSink();
    const sampler = createPerformanceSampler({
      getAppMetrics: () => [], gpuSource, sink, isEnabled: () => enabled, intervalMs: 1000,
    });

    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(exec).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(exec).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(5000);
    expect(exec).toHaveBeenCalledTimes(6);
    expect(sink.setGpuSnapshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ available: false, reason: 'not_installed' }),
    );

    enabled = false;
    sampler.sync();
    expect(sink.onStop).toHaveBeenCalledTimes(1);
    enabled = true;
    sampler.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(exec).toHaveBeenCalledTimes(9);
    sampler.stop();
  });
});

describe('renderer snapshot sanitizer', () => {
  it('drops non-finite or negative values to unknown and caps sample lists', () => {
    const sample = sanitizeRendererSnapshot({
      jsHeapUsedBytes: -1,
      domNodes: 'many',
      imageElements: 12.7,
      eventDurationsMs: [1, 2, Number.NaN, 1e9, ...Array(100).fill(3)],
      scrollResponseMs: [4],
    });
    expect(sample.jsHeapUsedBytes).toBeNull();
    expect(sample.domNodes).toBeNull();
    expect(sample.imageElements).toBe(12);
    // The cap applies to the first 50 inputs; NaN and the over-limit value are then dropped
    expect(sample.eventDurationsMs).toHaveLength(48);
    expect(sanitizeRendererSnapshot({ eventDurationsMs: Array(100).fill(3) }).eventDurationsMs).toHaveLength(50);
    expect(sample.eventDurationsMs.slice(0, 2)).toEqual([1, 2]);
    expect(sample.scrollResponseMs).toEqual([4]);
  });
});
