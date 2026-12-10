import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import type { Connect, Plugin } from 'vite';
import { buildVersionPlugin } from './scripts/buildVersion';

/**
 * /config.js for `pnpm dev` and `pnpm preview`, which have no nginx to write
 * it. Space refuses to start without one. Staging, so local work never touches
 * production data. Not part of the build: the image serves its own.
 */
function devRuntimeConfig(): Plugin {
  const domain = 'staging.cloistr.xyz';
  const body = `window.__CLOISTR_CONFIG__=${JSON.stringify({
    relayUrl: `wss://relay.${domain}`,
    blossomUrl: `https://files.${domain}`,
    discoveryUrl: `https://discover.${domain}`,
    signerUrl: `https://signer.${domain}`,
    environment: 'staging',
    baseDomain: domain,
    services: {
      files: `https://stash.${domain}`,
      tasks: `https://tasks.${domain}`,
      docs: `https://docs.${domain}`,
      'docs-api': `https://docs-api.${domain}`,
    },
  })};`;
  const serve = (middlewares: Connect.Server) => {
    middlewares.use('/config.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript');
      res.setHeader('Cache-Control', 'no-store');
      res.end(body);
    });
  };
  return {
    name: 'cloistr-dev-runtime-config',
    configureServer: (server) => serve(server.middlewares),
    configurePreviewServer: (server) => serve(server.middlewares),
  };
}

export default defineConfig({
  plugins: [react(), devRuntimeConfig(), buildVersionPlugin()],
  resolve: {
    dedupe: ['react', 'react-dom', '@cloistr/auth'],
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@components': path.resolve(__dirname, './src/components'),
      '@hooks': path.resolve(__dirname, './src/hooks'),
      '@stores': path.resolve(__dirname, './src/stores'),
      '@services': path.resolve(__dirname, './src/services'),
      '@lib': path.resolve(__dirname, './src/lib'),
      '@types': path.resolve(__dirname, './src/types'),
    },
  },
  server: {
    port: 5173,
    host: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: {
          // React core
          react: ['react', 'react-dom'],
          // State management
          zustand: ['zustand'],
          // Nostr libraries
          nostr: ['@nostr-dev-kit/ndk', 'nostr-tools'],
        },
      },
    },
  },
});
