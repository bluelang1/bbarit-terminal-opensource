import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    // Vitest would load the Node build, which does not take what the app passes (`arrayBuffer`).
    alias: { mammoth: 'mammoth/mammoth.browser.js' },
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
    // _analysis holds cloned repos studied for feature ideas — never run their tests.
    exclude: ['**/node_modules/**', '**/_analysis/**', '**/dist/**'],
  },
});
