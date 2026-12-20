import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, type Plugin } from 'vite';

function emitAppPrecacheManifestPlugin(): Plugin {
  return {
    name: 'awkum-app-precache-manifest',
    apply: 'build',
    generateBundle(_outputOptions, bundle) {
      const assets = new Set<string>(['/', '/index.html']);
      for (const fileName of Object.keys(bundle)) {
        if (!fileName || fileName.endsWith('.map')) continue;
        if (/\.(?:js|mjs|css|woff2?|png|jpe?g|webp|svg|ico)$/i.test(fileName)) {
          assets.add(fileName.startsWith('/') ? fileName : `/${fileName}`);
        }
      }
      const assetList = Array.from(assets).sort();
      const manifestPayload = {
        version: `${Date.now()}-${assetList.length}`,
        generatedAt: new Date().toISOString(),
        assets: assetList,
      };
      this.emitFile({
        type: 'asset',
        fileName: 'app-precache-manifest.json',
        source: JSON.stringify(manifestPayload, null, 2),
      });
    },
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), emitAppPrecacheManifestPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (id.includes('preload-helper')) return 'vendor-core';
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('firebase')) return 'vendor-firebase';
            if (id.includes('jspdf') || id.includes('html2canvas')) return 'vendor-pdf';
            if (id.includes('motion') || id.includes('framer-motion')) return 'vendor-motion';
            if (id.includes('lucide-react')) return 'vendor-icons';
            return 'vendor-core';
          },
        },
      },
    },
    server: {
      port: 3000,
      host: '0.0.0.0',
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
