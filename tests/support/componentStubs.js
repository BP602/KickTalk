// Replaces chat badge and mod-action components with inert stubs for store tests
// that render no chat chrome. Import before the store, like storeIsolation.js.
import { vi } from 'vitest';

vi.mock('../../src/renderer/src/components/Cosmetics/Badges', () => ({
  KickBadges: () => null, KickTalkBadges: () => null, StvBadges: () => null,
}));
vi.mock('../../src/renderer/src/components/Messages/ModActions', () => ({ default: () => null }));
