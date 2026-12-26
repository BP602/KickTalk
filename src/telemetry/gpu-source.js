// Main-side NVIDIA source. It reads the driver's NVML data through the nvidia-smi query interface that the
// NVIDIA driver already installs. It needs no helper, no privileged access and no new dependency.
// Values are either measured or omitted with a reason; a missing value is never reported as zero.
const { execFile: execFileCallback } = require('child_process');

const SOURCE = 'nvidia_smi';
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_BUFFER_BYTES = 256 * 1024;
// Persistent complete failures (missing binary or a failing driver) back off between scheduled samples.
// An isolated failure is retried immediately; the maximum delay bounds recovery to two minutes.
const BACKOFF_BASE_MS = 30 * 1000;
const MAX_BACKOFF_DELAY_MS = 120 * 1000;

const COMMANDS = {
  device: ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
  apps: ['--query-compute-apps=pid,used_gpu_memory', '--format=csv,noheader,nounits'],
  // `pmon` prints one row per process: gpu, pid, type, sm, mem, enc, dec, jpg, ofa, command.
  engines: ['pmon', '-c', '1'],
};

const parseNumber = (value) => {
  const trimmed = String(value ?? '').trim();
  return /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : undefined;
};

// First GPU only; multi-GPU hosts report the first device row.
const parseDevice = (stdout) => {
  const line = String(stdout).split('\n').find((entry) => entry.trim());
  if (!line) throw new Error('empty_device_output');
  const [utilization, used, total] = line.split(',').map(parseNumber);
  if (utilization === undefined && used === undefined && total === undefined) {
    throw new Error('unparseable_device_output');
  }
  return { utilizationPercent: utilization, memoryUsedMiB: used, memoryTotalMiB: total };
};

const parseComputeApps = (stdout) => {
  const memoryMiB = new Map();
  for (const line of String(stdout).split('\n')) {
    const [pid, used] = line.split(',').map((part) => part.trim());
    const id = parseNumber(pid);
    if (id !== undefined) memoryMiB.set(id, parseNumber(used));
  }
  return memoryMiB;
};

const parseEngines = (stdout) => {
  const smPercent = new Map();
  for (const line of String(stdout).split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const tokens = line.trim().split(/\s+/);
    const pid = parseNumber(tokens[1]);
    if (pid !== undefined) smPercent.set(pid, parseNumber(tokens[3]));
  }
  return smPercent;
};

const classifyExecError = (error) => {
  if (error?.code === 'ENOENT') return 'not_installed';
  if (error?.killed || error?.signal) return 'timeout';
  return 'failed';
};

const unavailable = (reason) => ({ available: false, source: SOURCE, reason });

const isCompleteFailure = (reason) => reason === 'not_installed' || reason === 'failed';

const createNvidiaSmiSource = ({
  exec = execFileCallback,
  platform = process.platform,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) => {
  // Queries in flight. cancel() kills their children and settles them, so a stopped sampler leaves no nvidia-smi behind.
  const pending = new Set();
  // Backoff uses the sampler's existing cadence: a gated sample returns the last complete-failure reason without spawning.
  let epoch = 0;
  let completeFailures = 0;
  let retryAt = 0;
  let backoffReason = null;
  const clearBackoff = () => {
    completeFailures = 0;
    retryAt = 0;
    backoffReason = null;
  };
  const recordCompleteFailure = (reason, startedAt) => {
    completeFailures += 1;
    if (completeFailures === 1) {
      retryAt = startedAt;
      backoffReason = null;
      return;
    }
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (completeFailures - 2), MAX_BACKOFF_DELAY_MS);
    retryAt = startedAt + delay;
    backoffReason = reason;
  };

  const runSmi = (args) => new Promise((resolve) => {
    const query = { child: null, settle: null };
    query.settle = (result) => {
      if (!pending.delete(query)) return;
      resolve(result);
    };
    pending.add(query);
    try {
      query.child = exec('nvidia-smi', args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER_BYTES, windowsHide: true }, (error, stdout) => {
        if (error) query.settle({ ok: false, reason: classifyExecError(error) });
        else query.settle({ ok: true, stdout: String(stdout) });
      });
    } catch {
      query.settle({ ok: false, reason: 'failed' });
    }
  });

  return {
    source: SOURCE,
    cancel() {
      // Stopping the sampler resets backoff so re-enabling telemetry samples on its first tick.
      epoch += 1;
      clearBackoff();
      for (const query of [...pending]) {
        query.child?.kill?.();
        query.settle({ ok: false, reason: 'cancelled' });
      }
    },
    async sample() {
      // macOS has no NVIDIA driver path; other platforms rely on nvidia-smi being on PATH.
      if (platform === 'darwin') return unavailable('unsupported_platform');
      if (backoffReason && now() < retryAt) return unavailable(backoffReason);
      const startedAt = now();
      const sampleEpoch = epoch;

      const [device, apps, engines] = await Promise.all([
        runSmi(COMMANDS.device),
        runSmi(COMMANDS.apps),
        runSmi(COMMANDS.engines),
      ]);
      // A cancelled sample can still resolve with a query that finished before cancel; it must not touch new state.
      if (sampleEpoch !== epoch) return unavailable('cancelled');
      if (!device.ok) {
        // Back off only when the whole read fails: a failed device query with working process queries means the
        // driver is responsive, so the next sample retries immediately.
        if (!apps.ok && !engines.ok && isCompleteFailure(device.reason)) {
          recordCompleteFailure(device.reason, startedAt);
        } else {
          clearBackoff();
        }
        return unavailable(device.reason);
      }

      let parsedDevice;
      try {
        parsedDevice = parseDevice(device.stdout);
      } catch {
        clearBackoff();
        return unavailable('parse_error');
      }

      // Per-process values are optional: a failed secondary query omits only process scope.
      let processes = null;
      let processReason = null;
      if (apps.ok && engines.ok) {
        processes = { memoryMiB: parseComputeApps(apps.stdout), smPercent: parseEngines(engines.stdout) };
      } else {
        processReason = !apps.ok ? apps.reason : engines.reason;
      }

      clearBackoff();
      return { available: true, source: SOURCE, device: parsedDevice, processes, processReason };
    },
  };
};

module.exports = { createNvidiaSmiSource, parseDevice, parseComputeApps, parseEngines, classifyExecError, SOURCE };
