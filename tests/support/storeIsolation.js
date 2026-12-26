// Stubs the startup services the real ChatProvider store pulls in, so store
// integration tests exercise only the store. Import this module before the
// store is imported: its vi.mock calls apply to imports evaluated after it.
import { vi } from 'vitest';

vi.mock('../../utils/fetchQueue', () => ({ default: vi.fn() }));
vi.mock('../../utils/services/connectionManager', () => ({
  default: vi.fn(function () {
    this.chatrooms = new Map();
    this.initializeConnections = vi.fn(async () => {});
    this.syncTwitchStvRooms = vi.fn();
    this.cleanup = vi.fn();
    this.removeChatroom = vi.fn();
  }),
}));
vi.mock('../../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn() }));
