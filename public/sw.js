const CACHE_NAME = 'awkum-classhub-cache-v8';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/pwa-badge-96x96.png',
];

const DYNAMIC_PWA_BRANDING_PATHS = new Set([
  '/manifest.json',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/favicon.png',
]);

function isDynamicPwaBrandingRequest(url) {
  if (!url || url.origin !== self.location.origin) return false;
  return (
    DYNAMIC_PWA_BRANDING_PATHS.has(url.pathname) ||
    url.pathname.startsWith('/api/pwa-icons/')
  );
}

function isGoogleFontAsset(url) {
  if (!url) return false;
  return (
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com'
  );
}

/**
 * Extracts same-origin hashed script/stylesheet asset paths referenced in an HTML shell
 * so background revalidation pre-warms all new chunks BEFORE atomically swapping /index.html.
 */
function extractSameOriginShellAssets(htmlText) {
  if (typeof htmlText !== 'string' || !htmlText) return [];
  const assetSet = new Set();
  const attrRegex = /(?:src|href)=["'](\/assets\/[^"'?#]+(?:\?[^"']*)?)["']/gi;
  let match;
  while ((match = attrRegex.exec(htmlText)) !== null) {
    if (match[1]) {
      assetSet.add(match[1]);
    }
  }
  return Array.from(assetSet);
}

/**
 * Silently fetches fresh HTML + all newly referenced hashed JS/CSS chunks in the background,
 * then updates the cached app shell atomically so the NEXT launch opens the updated version
 * instantaneously without interrupting the current active session.
 */
async function revalidateAppShellInBackground(request) {
  try {
    const networkResponse = await fetch('/index.html', { cache: 'no-cache' });
    if (!networkResponse || networkResponse.status !== 200) {
      return null;
    }

    const responseForText = networkResponse.clone();
    const htmlText = await responseForText.text();
    const referencedAssets = extractSameOriginShellAssets(htmlText);
    const cache = await caches.open(CACHE_NAME);

    // Pre-warm all referenced JS/CSS chunks first so an immediate offline reopen never misses a bundle
    await Promise.all(
      referencedAssets.map(async (assetPath) => {
        try {
          const existing = await cache.match(assetPath);
          if (existing) return;
          const assetRes = await fetch(assetPath);
          if (assetRes && assetRes.status === 200) {
            await cache.put(assetPath, assetRes);
          }
        } catch {
          // Non-fatal individual chunk pre-warm failure
        }
      })
    );

    await cache.put('/index.html', networkResponse.clone());
    await cache.put('/', networkResponse.clone());
    if (request && request.url) {
      await cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch {
    return null;
  }
}

async function purgePwaBrandingCacheEntries() {
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    await Promise.all(
      keys.map((req) => {
        try {
          const parsed = new URL(req.url);
          if (isDynamicPwaBrandingRequest(parsed)) {
            return cache.delete(req);
          }
        } catch {
          // Ignore malformed cache key URL
        }
        return Promise.resolve(false);
      })
    );
  } catch {
    // Non-fatal cache cleanup failure
  }
}

// IndexedDB configuration owned by the Service Worker for offline campus access
const OFFLINE_DB_NAME = 'awkum-classhub-offline-db';
const OFFLINE_DB_VERSION = 1;
const STORE_WEEKLY_SCHEDULES = 'weeklySchedules';
const STORE_ANNOUNCEMENTS = 'announcements';
const STORE_OFFLINE_META = 'offlineMeta';

let dbPromise = null;

function openOfflineDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    try {
      const request = self.indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_WEEKLY_SCHEDULES)) {
          const scheduleStore = db.createObjectStore(STORE_WEEKLY_SCHEDULES, {
            keyPath: 'scopeKey',
          });
          scheduleStore.createIndex('byUid', 'uid', { unique: false });
          scheduleStore.createIndex('byCachedAt', 'cachedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_ANNOUNCEMENTS)) {
          const announcementsStore = db.createObjectStore(STORE_ANNOUNCEMENTS, {
            keyPath: 'scopeKey',
          });
          announcementsStore.createIndex('byUid', 'uid', { unique: false });
          announcementsStore.createIndex('byCachedAt', 'cachedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_OFFLINE_META)) {
          db.createObjectStore(STORE_OFFLINE_META, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        reject(request.error || new Error('Failed to open offline IndexedDB'));
      };
    } catch (err) {
      dbPromise = null;
      reject(err);
    }
  });
  return dbPromise;
}

async function idbPut(storeName, record) {
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error || new Error(`Failed writing to ${storeName}`));
  });
}

async function idbGet(storeName, key) {
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error(`Failed reading from ${storeName}`));
  });
}

async function idbGetLatestByUid(storeName, uid) {
  if (!uid) return null;
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    if (!store.indexNames.contains('byUid')) {
      resolve(null);
      return;
    }
    const req = store.index('byUid').getAll(uid);
    req.onsuccess = () => {
      const results = Array.isArray(req.result) ? req.result : [];
      if (results.length === 0) {
        resolve(null);
        return;
      }
      results.sort((a, b) => Number(b.cachedAt || 0) - Number(a.cachedAt || 0));
      resolve(results[0]);
    };
    req.onerror = () => reject(req.error || new Error(`Failed querying ${storeName} by uid`));
  });
}

async function idbClearAll() {
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORE_WEEKLY_SCHEDULES, STORE_ANNOUNCEMENTS, STORE_OFFLINE_META],
      'readwrite'
    );
    tx.objectStore(STORE_WEEKLY_SCHEDULES).clear();
    tx.objectStore(STORE_ANNOUNCEMENTS).clear();
    tx.objectStore(STORE_OFFLINE_META).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Failed clearing offline IndexedDB'));
  });
}

function replyToPort(event, payload) {
  if (event.ports && event.ports[0]) {
    event.ports[0].postMessage(payload);
  }
}

async function broadcastCacheUpdate(kind, scopeKey, cachedAt) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({
        type: 'OFFLINE_CACHE_UPDATED',
        kind,
        scopeKey,
        cachedAt,
      });
    }
  } catch {
    // Non-fatal notification failure
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then((cache) => {
        return cache.addAll(ASSETS_TO_CACHE).catch((err) => {
          console.info('ServiceWorker cache addAll notice:', err);
        });
      }),
      revalidateAppShellInBackground(null).catch(() => {}),
      openOfflineDatabase().catch((err) => {
        console.info('ServiceWorker IndexedDB init notice:', err);
      }),
    ])
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => {
        return Promise.all(
          keys.map((key) => {
            if (key !== CACHE_NAME) {
              return caches.delete(key);
            }
            return Promise.resolve();
          })
        );
      }),
      openOfflineDatabase().catch(() => {}),
    ])
  );
  self.clients.claim();
});

// Handle structured IndexedDB persistence RPC calls from controlled client windows
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data.type !== 'string') return;

  const handleMessage = async () => {
    switch (data.type) {
      case 'PING_OFFLINE_DB': {
        await openOfflineDatabase();
        return { ok: true, dbName: OFFLINE_DB_NAME, version: OFFLINE_DB_VERSION };
      }

      case 'CACHE_WEEKLY_SCHEDULE': {
        const payload = data.payload || {};
        if (!payload.scopeKey || !payload.uid) {
          return { ok: false, error: 'Missing scopeKey or uid for weekly schedule cache.' };
        }
        const record = {
          scopeKey: String(payload.scopeKey),
          uid: String(payload.uid),
          classId: String(payload.classId || ''),
          schedule: payload.schedule || null,
          overrides: Array.isArray(payload.overrides) ? payload.overrides : [],
          cachedAt: typeof payload.cachedAt === 'number' ? payload.cachedAt : Date.now(),
        };
        await idbPut(STORE_WEEKLY_SCHEDULES, record);
        await broadcastCacheUpdate('weeklySchedule', record.scopeKey, record.cachedAt);
        return { ok: true, data: record };
      }

      case 'GET_WEEKLY_SCHEDULE': {
        const payload = data.payload || {};
        let record = payload.scopeKey
          ? await idbGet(STORE_WEEKLY_SCHEDULES, String(payload.scopeKey))
          : null;
        if (!record && payload.uid) {
          record = await idbGetLatestByUid(STORE_WEEKLY_SCHEDULES, String(payload.uid));
        }
        return { ok: true, data: record };
      }

      case 'CACHE_ANNOUNCEMENTS': {
        const payload = data.payload || {};
        if (!payload.scopeKey || !payload.uid) {
          return { ok: false, error: 'Missing scopeKey or uid for announcements cache.' };
        }
        const record = {
          scopeKey: String(payload.scopeKey),
          uid: String(payload.uid),
          classId: String(payload.classId || ''),
          items: Array.isArray(payload.items) ? payload.items : [],
          cachedAt: typeof payload.cachedAt === 'number' ? payload.cachedAt : Date.now(),
        };
        await idbPut(STORE_ANNOUNCEMENTS, record);
        await broadcastCacheUpdate('announcements', record.scopeKey, record.cachedAt);
        return { ok: true, data: record };
      }

      case 'GET_ANNOUNCEMENTS': {
        const payload = data.payload || {};
        let record = payload.scopeKey
          ? await idbGet(STORE_ANNOUNCEMENTS, String(payload.scopeKey))
          : null;
        if (!record && payload.uid) {
          record = await idbGetLatestByUid(STORE_ANNOUNCEMENTS, String(payload.uid));
        }
        return { ok: true, data: record };
      }

      case 'CACHE_OFFLINE_SESSION': {
        const payload = data.payload || {};
        if (!payload.uid || !payload.email) {
          return { ok: false, error: 'Missing uid or email for offline student session.' };
        }
        // Strictly store read-only student display metadata; never persist elevated roles
        const record = {
          key: 'lastStudentSession',
          uid: String(payload.uid),
          email: String(payload.email),
          name: String(payload.name || 'Student'),
          studentId: String(payload.studentId || ''),
          department: String(payload.department || ''),
          semester: String(payload.semester || ''),
          assignedClass: String(payload.assignedClass || ''),
          classId: String(payload.classId || ''),
          className: String(payload.className || ''),
          sectionId: String(payload.sectionId || ''),
          sectionName: String(payload.sectionName || ''),
          academicSession: String(payload.academicSession || ''),
          cachedAt: typeof payload.cachedAt === 'number' ? payload.cachedAt : Date.now(),
        };
        await idbPut(STORE_OFFLINE_META, record);
        return { ok: true, data: record };
      }

      case 'GET_OFFLINE_SESSION': {
        const record = await idbGet(STORE_OFFLINE_META, 'lastStudentSession');
        return { ok: true, data: record };
      }

      case 'CLEAR_OFFLINE_CACHE': {
        await idbClearAll();
        return { ok: true };
      }

      case 'INVALIDATE_PWA_BRANDING_CACHE': {
        await purgePwaBrandingCacheEntries();
        return { ok: true };
      }

      default:
        return null;
    }
  };

  event.waitUntil(
    handleMessage()
      .then((result) => {
        if (result !== null) {
          replyToPort(event, result);
        }
      })
      .catch((err) => {
        replyToPort(event, {
          ok: false,
          error: err && err.message ? err.message : 'Service Worker IndexedDB operation failed.',
        });
      })
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Skip chrome-extension, non-http, or non-GET requests (Cache API strictly requires GET)
  if (!url.protocol.startsWith('http') || event.request.method !== 'GET') return;

  // Virtual Service Worker IndexedDB endpoints for offline Weekly Schedule & Latest Announcements
  if (url.origin === self.location.origin && url.pathname.startsWith('/__sw_cache__/')) {
    event.respondWith(
      (async () => {
        try {
          const scopeKey = url.searchParams.get('scopeKey') || '';
          const uid = url.searchParams.get('uid') || '';
          let record = null;

          if (url.pathname === '/__sw_cache__/weekly-schedule') {
            record = scopeKey ? await idbGet(STORE_WEEKLY_SCHEDULES, scopeKey) : null;
            if (!record && uid) {
              record = await idbGetLatestByUid(STORE_WEEKLY_SCHEDULES, uid);
            }
          } else if (url.pathname === '/__sw_cache__/announcements') {
            record = scopeKey ? await idbGet(STORE_ANNOUNCEMENTS, scopeKey) : null;
            if (!record && uid) {
              record = await idbGetLatestByUid(STORE_ANNOUNCEMENTS, uid);
            }
          } else {
            return new Response(JSON.stringify({ ok: false, error: 'Unknown cache endpoint' }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          return new Response(JSON.stringify({ ok: true, data: record }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'X-AWKUM-Cache-Source': 'service-worker-indexeddb',
            },
          });
        } catch (err) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: err && err.message ? err.message : 'Offline cache read failed',
            }),
            {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      })()
    );
    return;
  }

  // Dynamic PWA Manifest & Branding Icons MUST always be Network-First (bypassing HTTP disk cache
  // for /manifest.json & unversioned icons) so newly published logos take immediate real-time effect
  if (isDynamicPwaBrandingRequest(url)) {
    const bypassHttpCache = url.pathname === '/manifest.json' || !url.searchParams.has('v');
    event.respondWith(
      fetch(event.request.url, bypassHttpCache ? { cache: 'no-store' } : undefined)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone);
            });
          }
          return networkResponse;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          return new Response('', { status: 503, statusText: 'Offline' });
        })
    );
    return;
  }

  // Google Fonts: Cache-First with silent background refresh for zero repeat typography delay
  if (isGoogleFontAsset(url)) {
    event.respondWith(
      caches.match(event.request).then((cachedResponse) => {
        const networkFetch = fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && (networkResponse.status === 200 || networkResponse.type === 'opaque')) {
              const clone = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return networkResponse;
          })
          .catch(() => null);

        if (cachedResponse) {
          event.waitUntil(networkFetch);
          return cachedResponse;
        }
        return networkFetch.then((res) => res || new Response('', { status: 503, statusText: 'Offline' }));
      })
    );
    return;
  }

  // Skip API endpoints, Vite dev/source modules, Cloudinary, and Firebase / Google API requests from SW HTTP caching
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/sw.js' ||
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/node_modules/') ||
    url.pathname.startsWith('/@') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('firebase') ||
    url.hostname.includes('cloudinary.com')
  ) {
    return;
  }

  // Navigation requests (HTML app shell): Stale-While-Revalidate for INSTANT repeat opens!
  // Visit #1 fetches from network and warms the cache; Visit #2+ renders cached shell in <50ms
  // while silently downloading any updated version in the background for the next launch.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cachedShell =
          (await caches.match('/index.html')) ||
          (await caches.match(event.request)) ||
          (await caches.match('/'));

        if (cachedShell) {
          const bgRevalidation = revalidateAppShellInBackground(event.request).catch(() => {});
          try {
            if (typeof event.waitUntil === 'function') {
              event.waitUntil(bgRevalidation);
            }
          } catch {
            // Non-fatal if waitUntil window already settled
          }
          return cachedShell;
        }

        // First-ever visit (cache cold): fetch live and warm shell + hashed chunks
        const fresh = await revalidateAppShellInBackground(event.request);
        if (fresh) return fresh;

        try {
          const direct = await fetch(event.request);
          if (direct && direct.status === 200) {
            const clone = direct.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put('/index.html', clone.clone());
              cache.put(event.request, clone);
            });
          }
          return direct;
        } catch {
          return new Response('Offline — cached app shell not yet available.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // For static assets (hashed JS/CSS chunks, local images): Cache-First with silent background revalidation
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        const bgAssetUpdate = fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              return caches.open(CACHE_NAME).then((cache) => {
                return cache.put(event.request, networkResponse);
              });
            }
            return undefined;
          })
          .catch(() => {});
        try {
          if (typeof event.waitUntil === 'function') {
            event.waitUntil(bgAssetUpdate);
          }
        } catch {
          // Non-fatal if waitUntil window already settled
        }
        return cachedResponse;
      }

      return fetch(event.request)
        .then((networkResponse) => {
          if (!networkResponse || networkResponse.status !== 200 || networkResponse.type === 'error') {
            return networkResponse;
          }
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
          return networkResponse;
        })
        .catch(() => {
          return new Response('', { status: 503, statusText: 'Offline' });
        });
    })
  );
});

function normalizeNotificationTargetUrl(rawUrl) {
  const clean = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!clean || clean === '/notifications' || clean === '/notifications/') {
    return '/home';
  }
  // Strictly permit relative same-origin paths only; block external URLs, protocol-relative //host, backslashes, and control chars.
  if (!clean.startsWith('/') || clean.startsWith('//') || clean.includes('\\') || /[\r\n\0]/.test(clean)) {
    return '/home';
  }
  if (clean.startsWith('/teacher/')) {
    return '/';
  }
  try {
    const resolved = new URL(clean, self.location.origin);
    if (resolved.origin !== self.location.origin) {
      return '/home';
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}` || '/home';
  } catch {
    return '/home';
  }
}

function sanitizeSwAssetPath(rawPath, fallbackPath) {
  const clean = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!clean || !clean.startsWith('/') || clean.startsWith('//') || clean.includes('\\') || /[\r\n\0]/.test(clean)) {
    return fallbackPath;
  }
  return clean;
}

function parsePushEventPayload(event) {
  const fallback = {
    title: 'AWKUM ClassHub',
    body: 'You have a new campus update.',
    url: '/home',
    category: 'announcements',
    eventId: `push_${Date.now()}`,
    announcementId: null,
    icon: '/pwa-192x192.png',
    badge: '/pwa-badge-96x96.png',
    tag: '',
  };

  if (!event || !event.data) {
    return fallback;
  }

  let parsed = null;
  try {
    parsed = event.data.json();
  } catch {
    try {
      const text = typeof event.data.text === 'function' ? String(event.data.text() || '').trim() : '';
      if (text) {
        fallback.body = text.slice(0, 260);
      }
    } catch {
      // Malformed or binary push payload: retain safe fallback copy
    }
    return fallback;
  }

  if (!parsed || typeof parsed !== 'object') {
    return fallback;
  }

  // Support canonical flat backend format AND nested legacy { notification, data } format
  const nestedNotif =
    parsed.notification && typeof parsed.notification === 'object' ? parsed.notification : null;
  const nestedData =
    parsed.data && typeof parsed.data === 'object'
      ? parsed.data
      : nestedNotif && nestedNotif.data && typeof nestedNotif.data === 'object'
        ? nestedNotif.data
        : null;

  const rawTitle = parsed.title ?? (nestedNotif ? nestedNotif.title : undefined);
  const rawBody =
    parsed.body ??
    parsed.message ??
    (nestedNotif ? nestedNotif.body : undefined) ??
    (nestedData ? nestedData.body : undefined);
  const rawUrl =
    parsed.url ??
    (nestedData ? nestedData.url : undefined) ??
    (nestedNotif ? nestedNotif.url : undefined);
  const rawCategory =
    parsed.category ??
    (nestedData ? nestedData.category : undefined) ??
    fallback.category;
  const rawEventId =
    parsed.eventId ??
    (nestedData ? nestedData.eventId : undefined) ??
    fallback.eventId;
  const rawAnnouncementId =
    parsed.announcementId ??
    (nestedData ? nestedData.announcementId : undefined) ??
    null;
  const rawIcon = parsed.icon ?? (nestedNotif ? nestedNotif.icon : undefined);
  const rawBadge = parsed.badge ?? (nestedNotif ? nestedNotif.badge : undefined);
  const rawTag = parsed.tag ?? (nestedNotif ? nestedNotif.tag : undefined);

  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 120) : fallback.title;
  const body = typeof rawBody === 'string' && rawBody.trim() ? rawBody.trim().slice(0, 260) : fallback.body;
  const category =
    typeof rawCategory === 'string' && rawCategory.trim() ? rawCategory.trim().slice(0, 40) : fallback.category;
  const eventId =
    typeof rawEventId === 'string' && rawEventId.trim() ? rawEventId.trim().slice(0, 120) : fallback.eventId;
  const announcementId =
    typeof rawAnnouncementId === 'string' && rawAnnouncementId.trim() ? rawAnnouncementId.trim().slice(0, 120) : null;
  const tag =
    typeof rawTag === 'string' && rawTag.trim()
      ? rawTag.trim().slice(0, 120)
      : eventId || `awkum_${category}_${Date.now()}`;

  return {
    title,
    body,
    url: normalizeNotificationTargetUrl(rawUrl),
    category,
    eventId,
    announcementId,
    icon: sanitizeSwAssetPath(rawIcon, fallback.icon),
    badge: sanitizeSwAssetPath(rawBadge, fallback.badge),
    tag,
  };
}

// Web Push Notification handler (background & closed-tab OS delivery)
self.addEventListener('push', (event) => {
  const payload = parsePushEventPayload(event);

  const displayPromise = Promise.resolve()
    .then(() =>
      self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: payload.icon,
        badge: payload.badge,
        tag: payload.tag,
        renotify: true,
        data: {
          url: payload.url,
          category: payload.category,
          eventId: payload.eventId,
          announcementId: payload.announcementId,
        },
      })
    )
    .catch((err) => {
      console.error('[AWKUM SW] OS notification display error:', (err && err.message) || 'unknown');
    });

  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(displayPromise);
  }
});

// Focus existing ClassHub window or open target same-origin portal route on notification tap
self.addEventListener('notificationclick', (event) => {
  if (event && event.notification && typeof event.notification.close === 'function') {
    event.notification.close();
  }
  const rawUrl =
    (event && event.notification && event.notification.data && event.notification.data.url) ||
    '/home';
  const targetUrl = normalizeNotificationTargetUrl(rawUrl);

  const clickPromise = self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((clientList) => {
      for (const client of clientList) {
        if (client && 'focus' in client && typeof client.focus === 'function') {
          return Promise.resolve(client.focus())
            .then(() => {
              if ('navigate' in client && typeof client.navigate === 'function') {
                return client.navigate(targetUrl).catch(() => undefined);
              }
              return undefined;
            })
            .catch(() => undefined);
        }
      }
      if (self.clients && typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
    .catch(() => undefined);

  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(clickPromise);
  }
});


