import { describe, expect, it } from 'vitest';
import { createChatPipelineWatchdog } from '../src/renderer/src/telemetry/chatPipeline.js';

const setup = () => {
  let time = 0;
  const events = [];
  const watchdog = createChatPipelineWatchdog({
    emit: (name, attributes) => events.push({ name, attributes }),
    context: () => ({ 'app.window.visibility': 'hidden' }),
    now: () => time,
    stallMs: 1000,
    minPending: 3,
  });
  return { watchdog, events, advance: (ms) => { time += ms; } };
};

describe('chat pipeline watchdog', () => {
  it('stays silent while dispatched messages keep reaching the store', () => {
    const { watchdog, events, advance } = setup();
    for (let i = 0; i < 20; i += 1) {
      watchdog.dispatched(7);
      advance(400);
      watchdog.applied(7);
    }
    expect(events).toEqual([]);
  });

  it('does not treat a quiet room or a short burst as a stall', () => {
    const { watchdog, events, advance } = setup();
    watchdog.dispatched(7);
    advance(600_000);
    watchdog.dispatched(7);
    expect(events).toEqual([]);

    const burst = setup();
    for (let i = 0; i < 10; i += 1) {
      burst.watchdog.dispatched(8);
      burst.advance(50);
    }
    expect(burst.events).toEqual([]);
  });

  it('reports one stall and one recovery when messages stop reaching the store', () => {
    const { watchdog, events, advance } = setup();
    watchdog.dispatched(7);
    advance(1);
    watchdog.applied(7);
    for (let i = 0; i < 6; i += 1) {
      watchdog.dispatched(7);
      advance(500);
    }
    expect(events).toEqual([{
      name: 'chat.pipeline.stalled',
      attributes: {
        'chatroom.id': 7, 'pipeline.stage': 'store', 'pipeline.pending_messages': 3, 'pipeline.pending_ms': 1000,
        'pipeline.ms_since_apply': 1000, 'app.window.visibility': 'hidden',
      },
    }]);
    expect(watchdog.snapshot()).toEqual({ rooms: 1, stalled: 1 });

    watchdog.applied(7);
    expect(events[1]).toEqual({
      name: 'chat.pipeline.recovered',
      attributes: {
        'chatroom.id': 7, 'pipeline.stage': 'store', 'pipeline.outcome': 'applied', 'pipeline.stalled_ms': 2000,
        'pipeline.pending_messages': 6, 'app.window.visibility': 'hidden',
      },
    });
    expect(watchdog.snapshot()).toEqual({ rooms: 1, stalled: 0 });
  });

  it('closes a stall when its room is removed', () => {
    const { watchdog, events, advance } = setup();
    for (let i = 0; i < 3; i += 1) {
      watchdog.dispatched('9');
      advance(600);
    }
    watchdog.removed(9);
    expect(events.map((event) => event.name)).toEqual(['chat.pipeline.stalled', 'chat.pipeline.recovered']);
    expect(events[1].attributes['pipeline.outcome']).toBe('room_closed');
    expect(watchdog.snapshot()).toEqual({ rooms: 0, stalled: 0 });
  });
});
