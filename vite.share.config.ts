import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Page for guests of a shared terminal: share.html -> dist/share-assets/{share.html,share.js,share.css}.
// Built after the main app (which empties dist). The app's share server serves these fixed names
// under a strict CSP, so: one script, one stylesheet, nothing inline, no other origin.
//
// To look at the page without a server: npx vite --config vite.share.config.ts, then
// http://127.0.0.1:5176/share-dev.html (made-up output; share-dev.html is not part of the build).
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/share-assets/' : '/',
  publicDir: false,
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom'] },
  server: { host: '127.0.0.1', port: 5176, strictPort: true, watch: { ignored: ['**/src-tauri/**', '**/bbarit-agent/**', '**/.octo-tmp/**'] } },
  optimizeDeps: { entries: ['share-dev.html'] },
  build: {
    outDir: 'dist/share-assets',
    emptyOutDir: true,
    modulePreload: false,
    // An asset turned into a data: URL would be blocked by the CSP.
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 700, // React and xterm in one file, on purpose
    rollupOptions: {
      input: 'share.html',
      output: {
        inlineDynamicImports: true,
        entryFileNames: 'share.js',
        assetFileNames: 'share[extname]',
      },
    },
  },
}))
