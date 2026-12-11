import { afterEach, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import User from '../src/renderer/src/components/Dialogs/User';

vi.mock('../src/renderer/src/components/Messages/Message', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  delete window.app;
  vi.unstubAllGlobals();
});

// Kick channel URLs use the slug: kick.com/api/v2/channels/sino-tf returns 200 and /sino_tf 404 (read-only probe,
// 2026-12-12). Username/slug pairs come from captured payloads in scripts/event-collection/.
it.each([
  ['uses the slug from the payload', { id: 7, username: 'sino_tf', slug: 'sino-tf' }, 'https://kick.com/sino-tf'],
  ['derives the slug when the payload has none', { id: 8, username: 'MF_G00N' }, 'https://kick.com/mf-g00n'],
])('Open Channel %s', async (_, sender, url) => {
  let deliverDialogData;
  window.app = {
    store: { get: async () => ({}) },
    logs: { get: async () => [], onUpdate: () => () => {} },
    userDialog: {
      onData: (callback) => {
        deliverDialogData = callback;
        return () => {};
      },
      pin: async () => {},
    },
  };
  const open = vi.fn();
  vi.stubGlobal('open', open);

  render(<User />);
  await act(async () => {
    await deliverDialogData({ sender, fetchedUser: { ...sender }, chatroomId: 1, subscriberBadges: [] });
  });
  fireEvent.click(screen.getByRole('button', { name: 'Open Channel' }));

  expect(open.mock.calls).toEqual([[url, '_blank', 'noopener,noreferrer']]);
});
