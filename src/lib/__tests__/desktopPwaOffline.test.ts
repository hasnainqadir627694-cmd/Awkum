import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { requestPersistentOfflineStorage } from '../offlineCacheService';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(ROOT, relPath), 'utf8');
}

function createSwDesktopSandbox(options?: {
  onlineRoutes?: Record<string, { body: string; status?: number; contentType?: string }>;
  goOffline?: boolean;
}) {
  const swCode = readRepoFile('public/sw.js');
  const listeners = new Map<string, Array<(event: any) => void>>();
  const cacheStorage = new Map<string, Map<string, Response>>();
  const broadcasts: any[] = [];
  let isOffline = Boolean(options?.goOffline);

  const keyFor = (req: string | Request): string => {
    const raw = typeof req === 'string' ? req : req.url;
    const u = new URL(raw, 'https://classhub.awkum.edu.pk');
    return `${u.pathname}${u.search}`;
  };

  const mockCaches = {
    async open(name: string) {
      if (!cacheStorage.has(name)) cacheStorage.set(name, new Map());
      const bucket = cacheStorage.get(name)!;
      return {
        async addAll(urls: string[]) {
          for (const u of urls) {
            bucket.set(
              keyFor(u),
              new Response(`static:${u}`, {
                status: 200,
                headers: { 'content-type': u.endsWith('.png') ? 'image/png' : 'text/plain' },
              })
            );
          }
        },
        async put(req: string | Request, res: Response) {
          bucket.set(keyFor(req), res);
        },
        async match(req: string | Request) {
          const k = keyFor(req);
          return bucket.get(k)?.clone();
        },
      };
    },
    async keys() {
      return Array.from(cacheStorage.keys());
    },
    async delete(key: string) {
      return cacheStorage.delete(key);
    },
    async match(req: string | Request) {
      const k = keyFor(req);
      for (const bucket of cacheStorage.values()) {
        if (bucket.has(k)) return bucket.get(k)!.clone();
      }
      return undefined;
    },
  };

  const mockFetch = async (input: string | Request) => {
    if (isOffline) {
      throw new Error('Offline network error');
    }
    const k = keyFor(input);
    const route = options?.onlineRoutes?.[k];
    if (!route) {
      return new Response('Not found', { status: 404 });
    }
    return new Response(route.body, {
      status: route.status ?? 200,
      headers: { 'content-type': route.contentType ?? 'text/plain' },
    });
  };

  const sandboxSelf: any = {
    caches: mockCaches,
    location: new URL('https://classhub.awkum.edu.pk/sw.js'),
    skipWaiting: () => Promise.resolve(),
    clients: {
      claim: () => Promise.resolve(),
      matchAll: async () => [
        {
          postMessage: (msg: any) => broadcasts.push(msg),
        },
      ],
    },
    addEventListener(type: string, handler: (event: any) => void) {
      const list = listeners.get(type) || [];
      list.push(handler);
      listeners.set(type, list);
    },
    fetch: mockFetch,
  };

  const context = vm.createContext({
    self: sandboxSelf,
    caches: mockCaches,
    fetch: mockFetch,
    URL,
    Response,
    Request,
    Headers,
    Promise,
    Date,
    Number,
    String,
    Array,
    Set,
    console,
  });

  vm.runInContext(swCode, context, { filename: 'public/sw.js' });

  const dispatchMessage = async (data: any) => {
    const handlers = listeners.get('message') || [];
    const replies: any[] = [];
    for (const h of handlers) {
      const waits: Promise<any>[] = [];
      h({
        data,
        ports: [
          {
            postMessage: (msg: any) => replies.push(msg),
          },
        ],
        waitUntil(p: Promise<any>) {
          waits.push(p);
        },
      });
      await Promise.all(waits);
    }
    return replies;
  };

  const dispatchFetch = async (
    url: string,
    opts?: { mode?: string; method?: string }
  ): Promise<Response> => {
    const handlers = listeners.get('fetch') || [];
    const req = new Request(url, { method: opts?.method || 'GET' });
    Object.defineProperty(req, 'mode', { value: opts?.mode || 'cors' });
    const captured: Array<Promise<Response>> = [];
    for (const h of handlers) {
      h({
        request: req,
        respondWith(p: Promise<Response>) {
          captured.push(p);
        },
      });
    }
    assert.ok(captured.length > 0, `Expected SW fetch handler to respond for ${url}`);
    return await captured[0];
  };

  return {
    cacheStorage,
    broadcasts,
    setOffline(next: boolean) {
      isOffline = next;
    },
    dispatchMessage,
    dispatchFetch,
  };
}

test('Desktop & Laptop PWA manifest supports arbitrary window orientation and desktop display modes', () => {
  const staticManifest = JSON.parse(readRepoFile('public/manifest.json'));
  assert.equal(staticManifest.orientation, 'any');
  assert.equal(staticManifest.display, 'standalone');
  assert.ok(Array.isArray(staticManifest.display_override));
  assert.ok(staticManifest.display_override.includes('standalone'));
  assert.ok(staticManifest.display_override.includes('minimal-ui'));

});

test('Service worker cold PRECACHE_FULL_APP fetches /index.html, lazy desktop portal chunks, manifest, and dynamic icons for offline launch', async () => {
  const htmlBody = [
    '<!doctype html><html><head>',
    '<link rel="manifest" href="/manifest.json?v=brand-abc" />',
    '<link rel="icon" href="/api/pwa-icons/any-192.png?v=brand-abc" />',
    '<link rel="stylesheet" href="/assets/index-123.css" />',
    '<script type="module" src="/assets/index-123.js"></script>',
    '</head><body></body></html>',
  ].join('');

  const sandbox = createSwDesktopSandbox({
    onlineRoutes: {
      '/index.html': { body: htmlBody, contentType: 'text/html' },
      '/manifest.json': { body: '{"name":"AWKUM ClassHub"}', contentType: 'application/manifest+json' },
      '/manifest.json?v=brand-abc': {
        body: '{"name":"AWKUM ClassHub Branded"}',
        contentType: 'application/manifest+json',
      },
      '/api/pwa-icons/any-192.png?v=brand-abc': {
        body: 'png-bytes',
        contentType: 'image/png',
      },
      '/assets/index-123.css': { body: 'body{}', contentType: 'text/css' },
      '/assets/index-123.js': { body: 'console.log(1)', contentType: 'application/javascript' },
      '/app-precache-manifest.json': {
        body: JSON.stringify({
          assets: [
            '/assets/TeacherLayout-xyz.js',
            '/assets/AdminLayout-xyz.js',
            '/assets/CRLayout-xyz.js',
            '/pwa-192x192.png',
          ],
        }),
        contentType: 'application/json',
      },
      '/assets/TeacherLayout-xyz.js': {
        body: 'export const TeacherLayout = 1;',
        contentType: 'application/javascript',
      },
      '/assets/AdminLayout-xyz.js': {
        body: 'export const AdminLayout = 1;',
        contentType: 'application/javascript',
      },
      '/assets/CRLayout-xyz.js': {
        body: 'export const CRLayout = 1;',
        contentType: 'application/javascript',
      },
      '/pwa-192x192.png': { body: 'static-png', contentType: 'image/png' },
    },
  });

  const precacheReplies = await sandbox.dispatchMessage({ type: 'PRECACHE_FULL_APP' });
  const cacheBucket = sandbox.cacheStorage.get('awkum-classhub-cache-v11');
  assert.ok(cacheBucket, 'Expected versioned app shell cache bucket');
  assert.ok(cacheBucket.has('/index.html'));
  assert.ok(cacheBucket.has('/assets/TeacherLayout-xyz.js'));
  assert.ok(cacheBucket.has('/assets/AdminLayout-xyz.js'));
  assert.ok(cacheBucket.has('/assets/CRLayout-xyz.js'));
  assert.ok(cacheBucket.has('/manifest.json?v=brand-abc'));
  assert.ok(cacheBucket.has('/api/pwa-icons/any-192.png?v=brand-abc'));
  assert.equal(precacheReplies[0]?.ok, true, 'Expected PRECACHE_FULL_APP RPC reply ok: true');

  // Switch completely offline and verify desktop PWA navigation, lazy chunks, and branding fallbacks work
  sandbox.setOffline(true);

  const navRes = await sandbox.dispatchFetch('https://classhub.awkum.edu.pk/teacher/dashboard', {
    mode: 'navigate',
  });
  assert.equal(navRes.status, 200);
  assert.ok((await navRes.text()).includes('index-123.js'));

  const teacherChunkRes = await sandbox.dispatchFetch(
    'https://classhub.awkum.edu.pk/assets/TeacherLayout-xyz.js'
  );
  assert.equal(teacherChunkRes.status, 200);
  assert.ok((await teacherChunkRes.text()).includes('TeacherLayout'));

  // Branded manifest query cache hit
  const manifestRes = await sandbox.dispatchFetch(
    'https://classhub.awkum.edu.pk/manifest.json?v=brand-abc'
  );
  assert.equal(manifestRes.status, 200);
  assert.ok((await manifestRes.text()).includes('AWKUM ClassHub'));

  // Even an uncached version query for manifest/icon falls back cleanly offline instead of 503
  const newQueryManifestRes = await sandbox.dispatchFetch(
    'https://classhub.awkum.edu.pk/manifest.json?v=newer-token'
  );
  assert.equal(newQueryManifestRes.status, 200);

  const newQueryIconRes = await sandbox.dispatchFetch(
    'https://classhub.awkum.edu.pk/api/pwa-icons/any-192.png?v=newer-token'
  );
  assert.equal(newQueryIconRes.status, 200);
});

test('requestPersistentOfflineStorage guards desktop/laptop CacheStorage and degrades safely when unsupported', async () => {
  const originalNavigator = globalThis.navigator;
  try {
    let persistCalled = false;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        storage: {
          persisted: async () => false,
          persist: async () => {
            persistCalled = true;
            return true;
          },
        },
      },
    });
    const granted = await requestPersistentOfflineStorage();
    assert.equal(persistCalled, true);
    assert.equal(granted, true);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {},
    });
    const unsupported = await requestPersistentOfflineStorage();
    assert.equal(unsupported, false);
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
  }
});

test('Desktop install hook, modal, auth continuity, and multi-portal offline banners are properly implemented', () => {
  const hookSrc = readRepoFile('src/hooks/usePWAInstall.ts');
  assert.ok(hookSrc.includes('(display-mode: minimal-ui)'));
  assert.ok(hookSrc.includes('(display-mode: window-controls-overlay)'));
  assert.ok(hookSrc.includes('isDesktop'));
  assert.ok(hookSrc.includes('desktopPlatform'));

  const modalSrc = readRepoFile('src/components/common/PWAInstallModal.tsx');
  assert.equal(/\balert\s*\(/.test(modalSrc), false, 'PWAInstallModal must never call alert()');
  assert.ok(modalSrc.includes('Desktop / Laptop Installation'));

  const authSrc = readRepoFile('src/lib/authService.ts');
  assert.ok(authSrc.includes('isOffline?: boolean'));
  assert.ok(authSrc.includes('isBrowserNavigatorOffline'));
  assert.ok(authSrc.includes('isOffline: true'));

  const appSrc = readRepoFile('src/App.tsx');
  assert.ok(appSrc.includes('resolution.isOffline || isLikelyOfflineError(resolution.error)'));
  assert.ok(appSrc.includes('preloadPortalBundleForRole(userRole, portalMode)'));

  const teacherCtxSrc = readRepoFile('src/contexts/TeacherSubjectContext.tsx');
  assert.ok(teacherCtxSrc.includes('navigator.onLine === false'));

  const teacherLayoutSrc = readRepoFile('src/components/teacher/TeacherLayout.tsx');
  assert.ok(teacherLayoutSrc.includes('<OfflineBanner'));
  assert.ok(teacherLayoutSrc.includes('useOnlineStatus'));

  const crLayoutSrc = readRepoFile('src/components/cr/CRLayout.tsx');
  assert.ok(crLayoutSrc.includes('<OfflineBanner'));
  assert.ok(crLayoutSrc.includes('useOnlineStatus'));

  const adminLayoutSrc = readRepoFile('src/components/admin/AdminLayout.tsx');
  assert.ok(adminLayoutSrc.includes('<OfflineBanner'));
  assert.ok(adminLayoutSrc.includes('useOnlineStatus'));
  assert.ok(adminLayoutSrc.includes("Offline (Cached)"));
});

test('Local preview refreshes a stale React shell and retains the latest offline fallback', async () => {
  const page = { body: '<html>old shell</html>', contentType: 'text/html' };
  const sandbox = createSwDesktopSandbox({ onlineRoutes: { '/index.html': page } });
  const navigate = () => sandbox.dispatchFetch('http://localhost:5187/home', { mode: 'navigate' });
  assert.match(await (await navigate()).text(), /old shell/);
  page.body = '<html>updated shell</html>';
  assert.match(await (await navigate()).text(), /updated shell/);
  sandbox.setOffline(true);
  assert.match(await (await navigate()).text(), /updated shell/);
});
