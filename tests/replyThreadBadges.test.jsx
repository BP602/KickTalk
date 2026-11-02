// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Real KickTalk badges render here; only the stores, the input and the message parser are stubbed.
vi.mock('../src/renderer/src/providers/ChatProvider', () => ({
  default: (selector) => selector({ getDeleteMessage: () => () => {}, getPinMessage: () => () => {} }),
}));
vi.mock('../src/renderer/src/providers/CosmeticsProvider', () => ({
  default: (selector) => selector({ getUserStyle: () => undefined }),
}));
vi.mock('../src/renderer/src/components/Chat/Input', () => ({ default: () => null }));
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  MessageParser: ({ message }) => message.content,
}));

const { ReplyThreadMessages } = await import('../src/renderer/src/components/Dialogs/ReplyThread.jsx');

const message = (id, username) => ({
  id,
  type: 'message',
  content: `reply from ${username}`,
  created_at: '2026-11-01T10:00:00.000Z',
  sender: { id: id.length, username, identity: { color: '#ffffff', badges: [] } },
});

it('renders only each sender\'s own KickTalk badges in a reply thread', () => {
  // ftk789 has a KickTalk Founder badge in utils/kickTalkBadges.js; nobadge does not.
  const html = renderToStaticMarkup(
    createElement(ReplyThreadMessages, {
      messages: [message('m1', 'ftk789'), message('m2', 'nobadge')],
      dialogData: { chatroomId: 42 },
    }),
  );

  expect(html).not.toContain('undefined.webp');
  expect(html).toContain('https://cdn.kicktalk.app/Founder.webp');
  expect(html.match(/chatroomBadgeIcon/g)).toHaveLength(1);
});
