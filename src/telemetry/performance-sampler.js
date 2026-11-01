// One shared, bounded sampler for per-process-role CPU and memory, the NVIDIA source and native window state.
// It runs one timer while telemetry consent is on. stop() clears that timer, cancels in-flight GPU queries,
// releases the sink's observers and discards in-flight results, so nothing is collected or exported after opt-out or exit.

const ROLE_BY_PROCESS_TYPE = { Browser: 'main', Tab: 'renderer', GPU: 'gpu', Utility: 'utility' };
const PROCESS_ROLES = ['main', 'renderer', 'gpu', 'utility', 'other'];
const WINDOW_STATES = ['visible_focused', 'visible_unfocused', 'minimized', 'hidden', 'closed'];
const DEFAULT_INTERVAL_MS = 10000;

const windowStateOf = (win) => {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return 'closed';
  if (win.isMinimized()) return 'minimized';
  if (!win.isVisible()) return 'hidden';
  return win.isFocused() ? 'visible_focused' : 'visible_unfocused';
};

const emptyTotals = () => Object.fromEntries(PROCESS_ROLES.map((role) => [role, {
  instances: 0,
  cpuPercent: 0,
  cpuSamples: 0,
  workingSetBytes: 0,
}]));

const createPerformanceSampler = ({
  getAppMetrics,
  gpuSource = null,
  getWindow = () => null,
  sink,
  isEnabled,
  intervalMs = DEFAULT_INTERVAL_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
  now = () => Date.now(),
}) => {
  let timer = null;
  let generation = 0;
  let inFlightGeneration = null;
  // Last cumulative CPU seconds and sample time per process instance. Percent is the delta over this sampler's own
  // interval, so it uses the same counter as the CPU seconds metric. The first sighting is a baseline only, so CPU
  // spent before consent (or before a restart) is never attributed to telemetry.
  const lastCpu = new Map();

  const collectProcesses = (at) => {
    const totals = emptyTotals();
    const seen = new Set();
    let gpuPid = null;

    for (const proc of getAppMetrics() ?? []) {
      const role = ROLE_BY_PROCESS_TYPE[proc.type] || 'other';
      const key = `${proc.pid}:${proc.creationTime}`;
      seen.add(key);

      const total = totals[role];
      total.instances += 1;
      const cumulative = proc.cpu?.cumulativeCPUUsage;
      if (Number.isFinite(cumulative)) {
        const previous = lastCpu.get(key);
        if (previous && cumulative >= previous.seconds && at > previous.at) {
          const seconds = cumulative - previous.seconds;
          sink.addProcessCpuSeconds(role, seconds);
          total.cpuPercent += (seconds / ((at - previous.at) / 1000)) * 100;
          total.cpuSamples += 1;
        }
        lastCpu.set(key, { seconds: cumulative, at });
      }

      // Electron reports workingSetSize in KiB.
      if (Number.isFinite(proc.memory?.workingSetSize)) total.workingSetBytes += proc.memory.workingSetSize * 1024;
      if (proc.type === 'GPU') gpuPid = proc.pid;
    }

    for (const key of lastCpu.keys()) {
      if (!seen.has(key)) lastCpu.delete(key);
    }
    return { totals, gpuPid };
  };

  const toGpuSnapshot = (gpu, gpuPid) => {
    if (!gpu?.available) return { available: false, source: gpuSource?.source ?? 'none', reason: gpu?.reason ?? 'disabled' };
    const appProcess = gpuPid !== null && gpu.processes
      ? {
        memoryMiB: gpu.processes.memoryMiB.get(gpuPid),
        smPercent: gpu.processes.smPercent.get(gpuPid),
      }
      : null;
    return { available: true, source: gpu.source, device: gpu.device, app: appProcess };
  };

  const sample = async () => {
    if (!timer || inFlightGeneration === generation || !isEnabled()) return;
    const current = generation;
    inFlightGeneration = current;
    try {
      const { totals, gpuPid } = collectProcesses(now());
      sink.setProcessSnapshot(totals);
      sink.setWindowState(windowStateOf(getWindow()));

      if (gpuSource) {
        const gpu = await gpuSource.sample();
        if (current !== generation) return; // stopped while the GPU query was running
        sink.setGpuSnapshot(toGpuSnapshot(gpu, gpuPid));
      }
    } catch (error) {
      console.warn('[Telemetry]: Performance sample failed:', error?.message || error);
    } finally {
      // A sample from a stopped generation must not hold the guard for the restarted one
      if (inFlightGeneration === current) inFlightGeneration = null;
    }
  };

  const start = () => {
    if (timer || !isEnabled()) return;
    sink.onStart?.();
    timer = setTimer(() => { void sample(); }, intervalMs);
    timer.unref?.();
    void sample();
  };

  const stop = () => {
    clearTimer(timer);
    timer = null;
    generation += 1;
    lastCpu.clear();
    gpuSource?.cancel?.();
    sink.onStop?.();
  };

  const sync = () => {
    if (isEnabled()) start();
    else stop();
  };

  return { start, stop, sync, sample, isRunning: () => timer !== null };
};

module.exports = { createPerformanceSampler, windowStateOf, ROLE_BY_PROCESS_TYPE, PROCESS_ROLES, WINDOW_STATES };
