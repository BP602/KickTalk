import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '.worktrees/**', '.scratch/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**', 'utils/**'],
      reporter: ['text-summary', 'html', 'json-summary'],
    },
  },
  plugins: [react()],
  resolve: {
    alias: {
      '@utils': fileURLToPath(new URL('./utils', import.meta.url)),
      '@renderer': fileURLToPath(new URL('./src/renderer/src', import.meta.url)),
      '@assets': fileURLToPath(new URL('./src/renderer/src/assets', import.meta.url)),
      '@components': fileURLToPath(new URL('./src/renderer/src/components', import.meta.url)),
    },
  },
});
