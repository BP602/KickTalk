import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { phosphorImports } from './scripts/lib/phosphor-imports.mjs';

// Test files that need a DOM. Every other test file runs in the node project.
// Add a new DOM test here; it is excluded from the node project automatically.
const jsdomTests = [
  'tests/addPairedChat.test.jsx',
  'tests/chatPageThemeSwitch.test.jsx',
  'tests/chatroomTabUnread.test.jsx',
  'tests/idleStills.test.jsx',
  'tests/idleChatPane.test.jsx',
  'tests/navbarRenders.test.jsx',
  'tests/consoleTheme.test.jsx',
  'tests/webTracing.test.js',
  'tests/liquidGlassTheme.test.jsx',
  'tests/settingsOpenRequest.test.jsx',
  'tests/streamerInfoThemeMarkup.test.jsx',
  'tests/platformComposer.test.jsx',
  'tests/twitchHeader.test.jsx',
  'tests/swissLiveStatus.test.jsx',
  'tests/chattersTwitchUser.test.jsx',
  'tests/chattersSync.test.jsx',
  'tests/twitchRows.test.jsx',
  'tests/twitchModeration.test.jsx',
  'tests/infoBar.test.jsx',
  'tests/emoteImageLifecycle.test.jsx',
  'tests/emoteInput.test.jsx',
  'tests/profileImageFallback.test.jsx',
  'tests/networkRecovery.test.jsx',
  'tests/chatFilter.test.js',
  'tests/messagesHandler.test.jsx',
  'tests/followLatest.test.jsx',
  'tests/followStopped.test.jsx',
  'tests/cosmeticFailure.test.jsx',
  'tests/mentionsDialog.test.jsx',
  'tests/kickModerationFeedback.test.jsx',
  'tests/kickMessageMenu.test.jsx',
  'tests/mutedUsersSettings.test.jsx',
  'tests/replyComposers.test.jsx',
  'tests/searchDialog.test.jsx',
  'tests/staticBadges.test.jsx',
  'tests/stvChannelPresence.test.jsx',
  'tests/streamerCardImage.test.jsx',
  'tests/tabAvatar.test.jsx',
  'tests/useAccessibleKickEmotes.test.jsx',
  'tests/useTwitchPin.test.jsx',
  'tests/userDialogChannelLink.test.jsx',
  'tests/viewerCount.test.jsx',
];

const exclude = [...configDefaults.exclude, '.worktrees/**', '.scratch/**'];

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**', 'utils/**'],
      reporter: ['text-summary', 'html', 'json-summary'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          exclude: [...exclude, ...jsdomTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: jsdomTests,
          exclude,
        },
      },
    ],
  },
  plugins: [phosphorImports(), react()],
  resolve: {
    alias: {
      '@utils': fileURLToPath(new URL('./utils', import.meta.url)),
      '@renderer': fileURLToPath(new URL('./src/renderer/src', import.meta.url)),
      '@assets': fileURLToPath(new URL('./src/renderer/src/assets', import.meta.url)),
      '@components': fileURLToPath(new URL('./src/renderer/src/components', import.meta.url)),
    },
  },
});
