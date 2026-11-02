// Main-side NVIDIA source. It reads the driver's NVML data through the nvidia-smi query interface that the
// NVIDIA driver already installs. It needs no helper, no privileged access and no new dependency.
// Values are either measured or omitted with a reason; a missing value is never reported as zero.
const { execFile: execFileCallback } = require('child_process');

const SOURCE = 'nvidia_smi';
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_BUFFER_BYTES = 256 * 1024;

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

const createNvidiaSmiSource = ({
  exec = execFileCallback,
  platform = process.platform,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) => {
  // Queries in flight. cancel() kills their children and settles them, so a stopped sampler leaves no nvidia-smi behind.
  const pending = new Set();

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
      for (const query of [...pending]) {
        query.child?.kill?.();
        query.settle({ ok: false, reason: 'cancelled' });
      }
    },
    async sample() {
      // macOS has no NVIDIA driver path; other platforms rely on nvidia-smi being on PATH.
      if (platform === 'darwin') return unavailable('unsupported_platform');

      const [device, apps, engines] = await Promise.all([
        runSmi(COMMANDS.device),
        runSmi(COMMANDS.apps),
        runSmi(COMMANDS.engines),
      ]);
      if (!device.ok) return unavailable(device.reason);

      let parsedDevice;
      try {
        parsedDevice = parseDevice(device.stdout);
      } catch {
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

      return { available: true, source: SOURCE, device: parsedDevice, processes, processReason };
    },
  };
};

module.exports = { createNvidiaSmiSource, parseDevice, parseComputeApps, parseEngines, classifyExecError, SOURCE };
