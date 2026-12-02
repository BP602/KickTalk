// @vitest-environment node
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { metrics: metricsAPI } = require('@opentelemetry/api');
const { MeterProvider, MetricReader } = require('@opentelemetry/sdk-metrics');

class CollectingReader extends MetricReader {
  async onForceFlush() {}
  async onShutdown() {}
}

const reader = new CollectingReader();
const provider = new MeterProvider({ readers: [reader] });
let helper;

beforeAll(() => {
  metricsAPI.setGlobalMeterProvider(provider);
  ({ MetricsHelper: helper } = require('../src/telemetry/metrics.js'));
});

afterAll(async () => {
  await provider.shutdown();
  metricsAPI.disable();
});

async function collect() {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);
  return resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics);
}

function instrument(all, name) {
  return all.find(metric => metric.descriptor.name === name);
}

function count(metric, outcome, type = 'regular') {
  return (metric?.dataPoints ?? []).filter(point => point.attributes.outcome === outcome && point.attributes.message_type === type)
    .reduce((total, point) => total + point.value, 0);
}

test('real SDK collection separates attempt, API acceptance, rejection, confirmation and no echo', async () => {
  const before = await collect();
  const previousOutcomes = instrument(before, 'kicktalk_message_send_outcomes_total');
  const transitions = [
    { outcome: 'attempted', messageType: 'regular', duration: 0 },
    { outcome: 'rejected', messageType: 'regular', duration: 0.25, cause: 'Unauthorized' },
    { outcome: 'attempted', messageType: 'reply', duration: 0 },
    { outcome: 'api_accepted', messageType: 'reply', duration: 0.5 },
    { outcome: 'unconfirmed', messageType: 'reply', duration: 30, cause: 'SEND_TIMEOUT' },
    { outcome: 'confirmed', messageType: 'reply', duration: 31 },
  ];
  for (const transition of transitions) helper.recordSendOutcome(transition);
  const all = await collect();
  const outcomes = instrument(all, 'kicktalk_message_send_outcomes_total');
  expect(count(outcomes, 'attempted') - count(previousOutcomes, 'attempted')).toBe(1);
  expect(count(outcomes, 'rejected') - count(previousOutcomes, 'rejected')).toBe(1);
  expect(count(outcomes, 'api_accepted') - count(previousOutcomes, 'api_accepted')).toBe(0);
  expect(count(outcomes, 'confirmed') - count(previousOutcomes, 'confirmed')).toBe(0);
  for (const outcome of ['attempted', 'api_accepted', 'unconfirmed', 'confirmed']) {
    expect(count(outcomes, outcome, 'reply') - count(previousOutcomes, outcome, 'reply')).toBe(1);
  }
  const durations = instrument(all, 'kicktalk_message_send_transition_duration_seconds');
  for (const transition of transitions) {
    const point = durations.dataPoints.find(point => point.attributes.outcome === transition.outcome &&
      point.attributes.message_type === transition.messageType);
    const previous = instrument(before, 'kicktalk_message_send_transition_duration_seconds')?.dataPoints
      .find(point => point.attributes.outcome === transition.outcome &&
        point.attributes.message_type === transition.messageType);
    expect(point.value.count - (previous?.value.count ?? 0)).toBe(1);
    expect(point.value.sum - (previous?.value.sum ?? 0)).toBeCloseTo(transition.duration);
    expect(point.attributes).toEqual({ outcome: transition.outcome, message_type: transition.messageType,
      ...(transition.cause ? { cause: transition.cause } : {}) });
  }
});
