import { afterEach, describe, expect, it } from 'vitest';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  InstrumentType,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { createConsentGatedMetricReader } from '../src/telemetry/metric-reader.js';

let provider = null;

afterEach(async () => {
  await provider?.shutdown();
  provider = null;
});

// Real MeterProvider and PeriodicExportingMetricReader; only the exporter is in memory.
const setup = ({ consented = () => true } = {}) => {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = createConsentGatedMetricReader({
    PeriodicExportingMetricReader,
    AggregationTemporality,
    InstrumentType,
    exporter,
    isConsented: consented,
    exportIntervalMillis: 60000,
    exportTimeoutMillis: 30000,
  });
  provider = new MeterProvider({ readers: [reader] });
  return { exporter, reader, meter: provider.getMeter('test') };
};

// Metrics of the most recent export, keyed by name
const lastExport = (exporter) => {
  const metrics = new Map();
  for (const scope of exporter.getMetrics().at(-1)?.scopeMetrics ?? []) {
    for (const metric of scope.metrics) metrics.set(metric.descriptor.name, metric);
  }
  return metrics;
};

const seriesOf = (metric) => (metric?.dataPoints ?? []).map((point) => ({ ...point.attributes, value: point.value }));

describe('consent-gated metric reader through the real SDK', () => {
  it('stops exporting a gauge series once its callback omits it, and restores it on recovery', async () => {
    const { exporter, reader, meter } = setup();
    const gpu = { available: true, utilization: 50, reason: null };
    meter.createObservableGauge('kicktalk_gpu_utilization_percent').addCallback((result) => {
      if (gpu.available) result.observe(gpu.utilization, { scope: 'device' });
    });
    meter.createObservableGauge('kicktalk_gpu_source_up_ratio').addCallback((result) => {
      if (gpu.available) result.observe(1, { source: 'nvidia_smi' });
      else result.observe(0, { source: 'nvidia_smi', reason: gpu.reason });
    });

    await reader.forceFlush();
    let exported = lastExport(exporter);
    expect(seriesOf(exported.get('kicktalk_gpu_utilization_percent'))).toEqual([{ scope: 'device', value: 50 }]);
    expect(seriesOf(exported.get('kicktalk_gpu_source_up_ratio'))).toEqual([{ source: 'nvidia_smi', value: 1 }]);

    gpu.available = false;
    gpu.reason = 'timeout';
    await reader.forceFlush();
    exported = lastExport(exporter);
    expect(seriesOf(exported.get('kicktalk_gpu_utilization_percent'))).toEqual([]);
    expect(seriesOf(exported.get('kicktalk_gpu_source_up_ratio'))).toEqual([
      { source: 'nvidia_smi', reason: 'timeout', value: 0 },
    ]);

    gpu.available = true;
    gpu.utilization = 60;
    await reader.forceFlush();
    expect(seriesOf(lastExport(exporter).get('kicktalk_gpu_utilization_percent'))).toEqual([{ scope: 'device', value: 60 }]);
  });

  it('stops exporting a process role whose instances exited, while other roles keep exporting', async () => {
    const { exporter, reader, meter } = setup();
    const cpu = new Map([['renderer', 35], ['gpu', 4]]);
    meter.createObservableGauge('kicktalk_process_cpu_utilization_percent').addCallback((result) => {
      for (const [role, percent] of cpu) result.observe(percent, { process_role: role });
    });
    const roles = () => seriesOf(lastExport(exporter).get('kicktalk_process_cpu_utilization_percent'));

    await reader.forceFlush();
    expect(roles()).toEqual([{ process_role: 'renderer', value: 35 }, { process_role: 'gpu', value: 4 }]);

    cpu.delete('gpu');
    await reader.forceFlush();
    expect(roles()).toEqual([{ process_role: 'renderer', value: 35 }]);
  });

  it('keeps counters cumulative and exports nothing while consent is off', async () => {
    let consented = true;
    const { exporter, reader, meter } = setup({ consented: () => consented });
    const cpuSeconds = meter.createCounter('kicktalk_process_cpu_seconds_total');

    cpuSeconds.add(2, { process_role: 'renderer' });
    await reader.forceFlush();
    cpuSeconds.add(3, { process_role: 'renderer' });
    await reader.forceFlush();
    const counter = lastExport(exporter).get('kicktalk_process_cpu_seconds_total');
    expect(counter.aggregationTemporality).toBe(AggregationTemporality.CUMULATIVE);
    expect(seriesOf(counter)).toEqual([{ process_role: 'renderer', value: 5 }]);

    consented = false;
    const exportsBefore = exporter.getMetrics().length;
    cpuSeconds.add(1, { process_role: 'renderer' });
    await reader.forceFlush();
    expect(exporter.getMetrics()).toHaveLength(exportsBefore);
  });
});
