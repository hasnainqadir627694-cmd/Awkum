import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, loadEnv, type Plugin } from 'vite';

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

function publicSeo(appUrl?: string): Plugin {
  const origin = new URL(!appUrl || appUrl === 'MY_APP_URL' ? 'https://awku-mardan.web.app' : appUrl).origin;
  if (!/^https?:/.test(origin)) throw new Error('APP_URL must use HTTP or HTTPS');
  const files = {
    'robots.txt': `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${origin}/sitemap.xml\n`,
    'sitemap.xml': `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/</loc></url>
</urlset>`,
  };
  return {
    name: 'public-seo',
    transformIndexHtml: html => html.replaceAll('__SITE_ORIGIN__', origin),
    generateBundle() {
      for (const [fileName, source] of Object.entries(files)) {
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
    configureServer(server) {
      for (const [name, body] of Object.entries(files)) {
        server.middlewares.use('/' + name, (_, res) => {
          res.setHeader('Content-Type', name.endsWith('.xml') ? 'application/xml' : 'text/plain');
          res.end(body);
        });
      }
    },
  };
}

// Standalone Vite has no Express routes. Keep the embedded Express server local.
const previewApi: Plugin = {
  name: 'standalone-preview-api',
  apply: 'serve',
  config(config) {
    if (config.server?.middlewareMode) return;
    return {
      server: {
        proxy: {
          '/api/': { target: 'https://awkumclass.ai.studio', changeOrigin: true },
        },
      },
    };
  },
};

export default defineConfig(({ mode }) => {
  const { APP_URL } = loadEnv(mode, __dirname, 'APP_URL');
  return {
    plugins: [previewApi, publicSeo(APP_URL), react(), tailwindcss(), emitAppPrecacheManifestPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            // Keep optional imports such as html2canvas out of the parent library.
            includeDependenciesRecursively: false,
            groups: [
              { name: 'vendor-react', test: /node_modules\/(react|react-dom|scheduler)\// },
              { name: 'vendor-firestore', test: /node_modules\/@firebase\/firestore\// },
              { name: 'vendor-auth', test: /node_modules\/@firebase\/auth\// },
              { name: 'vendor-firebase-core', test: /node_modules\/(idb|tslib|@firebase\/(app|component|logger|util|webchannel-wrapper))\// },
              { name: 'vendor-icons', test: /node_modules\/lucide-react\//, minShareCount: 5 },
              { name: 'vendor-re2', test: /node_modules\/re2js\// },
              { name: 'vendor-motion', test: /node_modules\/(motion|motion-dom|motion-utils|framer-motion)\// },
              // Share common portal logic without pulling PDF and preview tools into login.
              {
                name: 'portal-shared',
                test: /src\/(lib|data)\/(?!pdfReportService|documentParsers|documentFiles)/,
                minShareCount: 9,
              },
            ],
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
