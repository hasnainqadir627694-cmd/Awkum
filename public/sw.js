const CACHE_NAME = 'awkum-classhub-cache-v5';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
];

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

  // Skip API endpoints, Cloudinary, and Firebase / Google API requests from SW HTTP caching
  if (
    url.pathname.startsWith('/api/') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('firebase') ||
    url.hostname.includes('cloudinary.com')
  ) {
    return;
  }

  // For navigation requests (HTML pages), try network first, cleanly falling back to cached app shell offline
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put('/index.html', responseClone.clone());
              cache.put(event.request, responseClone);
            });
          }
          return networkResponse;
        })
        .catch(async () => {
          const cachedExact = await caches.match(event.request);
          if (cachedExact) return cachedExact;
          const cachedShell = await caches.match('/index.html');
          if (cachedShell) return cachedShell;
          const cachedRoot = await caches.match('/');
          if (cachedRoot) return cachedRoot;
          return new Response('Offline — cached app shell not yet available.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        })
    );
    return;
  }

  // For static assets: cache-first with background revalidation so app scripts & styles load offline after refresh
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              caches.open(CACHE_NAME).then((cache) => {
                cache.put(event.request, networkResponse);
              });
            }
          })
          .catch(() => {});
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

// Web Push Notification handler (background & installed PWA delivery)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'AWKUM ClassHub',
    body: 'You have a new campus update.',
    url: '/home',
    category: 'announcements',
    eventId: `push_${Date.now()}`,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const targetUrl = normalizeNotificationTargetUrl(payload.url);

  event.waitUntil(
    self.registration.showNotification(payload.title || 'AWKUM ClassHub', {
      body: payload.body || 'Open AWKUM ClassHub to view details.',
      icon: payload.icon || '/pwa-192x192.png',
      badge: payload.badge || '/pwa-192x192.png',
      tag: payload.eventId || `awkum_${payload.category}_${Date.now()}`,
      renotify: true,
      data: {
        url: targetUrl,
        category: payload.category || 'announcements',
        eventId: payload.eventId || null,
      },
    })
  );
});

// Focus existing ClassHub window or open target portal route on notification tap
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl =
    (event.notification && event.notification.data && event.notification.data.url) ||
    '/home';
  const targetUrl = normalizeNotificationTargetUrl(rawUrl);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client && typeof client.navigate === 'function') {
            client.navigate(targetUrl).catch(() => {});
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

