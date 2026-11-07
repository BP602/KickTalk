// Stubs message parsing and timestamp formatting with fixed, content-echoing
// behaviour for store tests. Import before the store, like storeIsolation.js.
import { vi } from 'vitest';

vi.mock('../../src/renderer/src/utils/MessageParser', () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));
vi.mock('../../src/renderer/src/utils/ChatUtils', () => ({ getTimestampFormat: () => '' }));
