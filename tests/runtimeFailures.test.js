import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createRuntimeFailureReporter } from '../src/renderer/src/telemetry/runtimeFailures.js';

describe('renderer runtime failure reporter', () => {
  it('adds hot-update context only after a Vite update', () => {
    const hot = new EventEmitter();
    let clock = 1000;
    const sent = [];
    const record = createRuntimeFailureReporter({ hot, now: () => clock, report: (...args) => { sent.push(args); } });

    record('renderer_exception', new TypeError('synthetic'));
    hot.emit('vite:beforeUpdate', { updates: [] });
    clock = 1500;
    hot.emit('vite:beforeUpdate', { updates: [] });
    clock = 1750.4;
    record('react_render', new ReferenceError('synthetic'));
    record('renderer_rejection', undefined);

    expect(sent).toEqual([
      ['renderer_exception', 'TypeError', undefined],
      ['react_render', 'ReferenceError', { updates: 2, msSinceUpdate: 250 }],
      ['renderer_rejection', undefined, { updates: 2, msSinceUpdate: 250 }],
    ]);
  });
});
