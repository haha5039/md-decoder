import { defineConfig } from 'vite';

import { resolve } from 'path';

export default defineConfig({
  base: '/md-decoder/',
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    fs: {
      deny: [
        // Defining deny replaces Vite's defaults.
        '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
        '**/AGENTS.md', '**/.local/**', '*.local', '*.{keystore,jks}',
        '**/{diagnostics,device-verification,adb-logs,crash-reports,screenshots}/**',
      ],
    },
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        play: resolve(import.meta.dirname, 'play.html')
      }
    }
  }
});
