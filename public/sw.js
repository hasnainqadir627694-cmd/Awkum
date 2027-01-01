const CACHE_NAME = 'awkum-classhub-cache-v11';
const NOTES_CACHE_NAME = 'awkum-classhub-notes-v1';
const SW_SCHEMA_VERSION = 'fixed-crest-v1';
const OFFLINE_NOTES_MAX_BYTES = 100 * 1024 * 1024; // 100 MB automatic LRU cap
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/pwa-badge-96x96.png',
  '/assets/developer-portrait.jpg',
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

async function broadcastAppUpdateMessage(type, payload = {}) {
  try {
    if (!self.clients || typeof self.clients.matchAll !== 'function') return;
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (client && typeof client.postMessage === 'function') {
        client.postMessage({
          type,
          cacheName: CACHE_NAME,
          schemaVersion: SW_SCHEMA_VERSION,
          ...payload,
        });
      }
    }
  } catch {
    // Non-fatal client notification failure
  }
}

function isImmutableHashedAsset(url) {
  if (!url || url.origin !== self.location.origin) return false;
  return /^\/assets\/.+-[a-zA-Z0-9_-]{6,}\.(?:js|mjs|css|woff2?|png|jpe?g|webp|svg)$/i.test(
    url.pathname
  );
}

let activePrecachePromise = null;

/**
 * Downloads and caches all Vite-emitted chunks + static PWA assets listed in /app-precache-manifest.json
 * in small batches so first visit or PWA installation warms 100% of portals/tabs for instant offline use.
 */
async function precacheAllAppAssets() {
  if (activePrecachePromise) {
    return activePrecachePromise;
  }
  activePrecachePromise = (async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const urlsToWarm = new Set([
        ...ASSETS_TO_CACHE,
        '/manifest.json',
        '/pwa-192x192.png',
        '/pwa-512x512.png',
        '/pwa-maskable-512x512.png',
        '/apple-touch-icon.png',
        '/favicon.png',
      ]);

      try {
        const manifestRes = await fetch('/app-precache-manifest.json', { cache: 'no-cache' });
        if (manifestRes && manifestRes.ok) {
          const manifestJson = await manifestRes.json().catch(() => null);
          if (manifestJson && Array.isArray(manifestJson.assets)) {
            for (const item of manifestJson.assets) {
              if (typeof item === 'string' && item.startsWith('/')) {
                urlsToWarm.add(item);
              }
            }
          }
        }
      } catch {
        // Non-fatal if precache manifest is unavailable in offline/test sandbox
      }

      let indexCached = await cache.match('/index.html');
      if (!indexCached) {
        try {
          const freshIndex = await fetch('/index.html', { cache: 'no-cache' });
          if (freshIndex && freshIndex.status === 200) {
            await cache.put('/index.html', freshIndex.clone());
            await cache.put('/', freshIndex.clone());
            indexCached = freshIndex;
          }
        } catch {
          // Non-fatal if offline during warmup
        }
      }
      if (indexCached && typeof indexCached.clone === 'function') {
        try {
          const htmlText = await indexCached.clone().text();
          for (const assetPath of extractSameOriginShellAssets(htmlText)) {
            urlsToWarm.add(assetPath);
          }
          const brandingHrefRegex = /href=["'](\/(?:manifest\.json(?:\?[^"']*)?|api\/pwa-icons\/[^"']+))["']/gi;
          let bMatch;
          while ((bMatch = brandingHrefRegex.exec(htmlText)) !== null) {
            if (bMatch[1]) {
              urlsToWarm.add(bMatch[1]);
            }
          }
        } catch {
          // ignore
        }
      }

      const targets = Array.from(urlsToWarm);
      const BATCH_SIZE = 6;
      let newlyCached = 0;

      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const batch = targets.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (assetPath) => {
            try {
              const existing = await cache.match(assetPath);
              if (existing) return;
              const res = await fetch(assetPath);
              if (res && res.status === 200) {
                await cache.put(assetPath, res);
                newlyCached += 1;
              }
            } catch {
              // Non-fatal individual chunk warm failure
            }
          })
        );
      }

      return { ok: true, total: targets.length, newlyCached };
    } catch {
      return { ok: false, total: 0, newlyCached: 0 };
    } finally {
      activePrecachePromise = null;
    }
  })();
  return activePrecachePromise;
}

/**
 * Silently fetches fresh HTML + all newly referenced hashed JS/CSS chunks in the background,
 * then updates the cached app shell atomically so the NEXT launch opens the updated version
 * instantaneously without interrupting the current active session, and notifies open clients
 * when a new app bundle signature is ready.
 */
async function revalidateAppShellInBackground(request) {
  try {
    const cache = await caches.open(CACHE_NAME);
    const prevCached = await cache.match('/index.html');
    let prevHtml = '';
    if (prevCached && typeof prevCached.clone === 'function') {
      try {
        prevHtml = await prevCached.clone().text();
      } catch {
        prevHtml = '';
      }
    } else if (prevCached && typeof prevCached.text === 'function') {
      try {
        prevHtml = await prevCached.text();
      } catch {
        prevHtml = '';
      }
    }
    const prevAssetsSignature = prevHtml ? extractSameOriginShellAssets(prevHtml).join('|') : '';

    const networkResponse = await fetch('/index.html', { cache: 'no-cache' });
    if (!networkResponse || networkResponse.status !== 200 || networkResponse.redirected) {
      return null;
    }

    const responseForText = networkResponse.clone();
    const htmlText = await responseForText.text();
    const referencedAssets = extractSameOriginShellAssets(htmlText);
    const nextAssetsSignature = referencedAssets.join('|');

    // Pre-warm all referenced JS/CSS chunks first so an immediate offline reopen never misses a bundle
    await Promise.all(
      referencedAssets.map(async (assetPath) => {
        try {
          const existing = await cache.match(assetPath);
          if (existing) return;
          const assetRes = await fetch(assetPath);
          if (assetRes && assetRes.status === 200 && !assetRes.redirected) {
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

    const bundleChanged = Boolean(
      prevHtml &&
        ((prevAssetsSignature && nextAssetsSignature && nextAssetsSignature !== prevAssetsSignature) ||
          (!prevAssetsSignature && !nextAssetsSignature && htmlText !== prevHtml))
    );
    if (bundleChanged) {
      await precacheAllAppAssets().catch(() => {});
      await broadcastAppUpdateMessage('APP_UPDATE_AVAILABLE', {
        signature: nextAssetsSignature || String(htmlText.length),
      });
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
const OFFLINE_DB_VERSION = 2;
const STORE_WEEKLY_SCHEDULES = 'weeklySchedules';
const STORE_PENDING_ASSIGNMENTS = 'pendingAssignments';
const STORE_DOWNLOADED_NOTES = 'downloadedNotes';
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
        if (!db.objectStoreNames.contains(STORE_PENDING_ASSIGNMENTS)) {
          const assignmentsStore = db.createObjectStore(STORE_PENDING_ASSIGNMENTS, {
            keyPath: 'scopeKey',
          });
          assignmentsStore.createIndex('byUid', 'uid', { unique: false });
          assignmentsStore.createIndex('byCachedAt', 'cachedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_DOWNLOADED_NOTES)) {
          const notesStore = db.createObjectStore(STORE_DOWNLOADED_NOTES, {
            keyPath: 'noteKey',
          });
          notesStore.createIndex('byUid', 'uid', { unique: false });
          notesStore.createIndex('byCachedAt', 'cachedAt', { unique: false });
          notesStore.createIndex('byLastAccessedAt', 'lastAccessedAt', { unique: false });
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

async function idbDelete(storeName, key) {
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error(`Failed deleting from ${storeName}`));
  });
}

async function idbGetAllByUid(storeName, uid) {
  if (!uid) return [];
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    if (!store.indexNames.contains('byUid')) {
      resolve([]);
      return;
    }
    const req = store.index('byUid').getAll(uid);
    req.onsuccess = () => {
      resolve(Array.isArray(req.result) ? req.result : []);
    };
    req.onerror = () => reject(req.error || new Error(`Failed querying ${storeName} by uid`));
  });
}

async function idbGetAll(storeName) {
  const db = await openOfflineDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error || new Error(`Failed listing ${storeName}`));
  });
}

async function idbGetLatestByUid(storeName, uid) {
  if (!uid) return null;
  const results = await idbGetAllByUid(storeName, uid);
  if (results.length === 0) return null;
  results.sort((a, b) => Number(b.cachedAt || 0) - Number(a.cachedAt || 0));
  return results[0];
}

function buildNoteKey(uid, docId) {
  return `${String(uid || '').trim()}::${String(docId || '').trim()}`;
}

function buildVirtualNoteCacheUrl(uid, docId) {
  const safeUid = encodeURIComponent(String(uid || '').trim());
  const safeDocId = encodeURIComponent(String(docId || '').trim());
  return `${self.location.origin}/__sw_cache__/note-file?uid=${safeUid}&docId=${safeDocId}`;
}

function isApprovedStudyMaterialUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin === self.location.origin) {
      if (
        parsed.pathname.startsWith('/api/admin') ||
        parsed.pathname.startsWith('/api/auth') ||
        parsed.pathname.startsWith('/api/profile-image')
      ) {
        return false;
      }
      return true;
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'res.cloudinary.com' ||
      host.endsWith('.cloudinary.com') ||
      host === 'firebasestorage.googleapis.com' ||
      host === 'storage.googleapis.com'
    );
  } catch {
    return false;
  }
}

async function computeNotesUsageStats(uid) {
  const entries = uid
    ? await idbGetAllByUid(STORE_DOWNLOADED_NOTES, String(uid))
    : await idbGetAll(STORE_DOWNLOADED_NOTES);
  const usedBytes = entries.reduce((sum, item) => sum + Math.max(0, Number(item.fileSizeBytes || 0)), 0);
  entries.sort((a, b) => Number(b.lastAccessedAt || b.cachedAt || 0) - Number(a.lastAccessedAt || a.cachedAt || 0));
  return {
    entries,
    usedBytes,
    maxBytes: OFFLINE_NOTES_MAX_BYTES,
    count: entries.length,
  };
}

async function evictOfflineNotesToFit(incomingBytes, incomingNoteKey) {
  const allEntries = await idbGetAll(STORE_DOWNLOADED_NOTES);
  const filtered = allEntries.filter((e) => e.noteKey !== incomingNoteKey);
  let totalBytes = filtered.reduce((sum, item) => sum + Math.max(0, Number(item.fileSizeBytes || 0)), 0);

  if (totalBytes + incomingBytes <= OFFLINE_NOTES_MAX_BYTES) {
    return;
  }

  // Evict least-recently-used unpinned auto-cached notes first, then pinned notes only if still over 100 MB
  filtered.sort((a, b) => {
    const pinA = a.pinnedOffline ? 1 : 0;
    const pinB = b.pinnedOffline ? 1 : 0;
    if (pinA !== pinB) return pinA - pinB;
    return Number(a.lastAccessedAt || a.cachedAt || 0) - Number(b.lastAccessedAt || b.cachedAt || 0);
  });

  const notesCache = await caches.open(NOTES_CACHE_NAME);
  for (const victim of filtered) {
    if (totalBytes + incomingBytes <= OFFLINE_NOTES_MAX_BYTES) break;
    await idbDelete(STORE_DOWNLOADED_NOTES, victim.noteKey).catch(() => {});
    if (victim.cacheUrl) {
      await notesCache.delete(victim.cacheUrl).catch(() => {});
    }
    totalBytes -= Math.max(0, Number(victim.fileSizeBytes || 0));
  }
}

async function cacheNoteFileInSw(payload) {
  const uid = String(payload.uid || '').trim();
  const docId = String(payload.docId || '').trim();
  const fileUrl = String(payload.fileUrl || '').trim();
  if (!uid || !docId || !fileUrl) {
    return { ok: false, error: 'Missing uid, docId, or fileUrl for offline note cache.' };
  }
  if (!isApprovedStudyMaterialUrl(fileUrl)) {
    return { ok: false, error: 'This file URL is outside the approved study-material hosts.' };
  }

  let networkRes = null;
  try {
    networkRes = await fetch(fileUrl, { mode: 'cors', credentials: 'omit' });
  } catch {
    networkRes = null;
  }

  if (!networkRes || !networkRes.ok) {
    return { ok: false, error: 'Unable to download study file for offline viewing.' };
  }

  const blob = await networkRes.clone().blob();
  const actualBytes = blob.size || Math.max(0, Number(payload.estimatedBytes || 0));
  if (actualBytes > OFFLINE_NOTES_MAX_BYTES) {
    return { ok: false, error: 'File exceeds the 100 MB offline cache budget.' };
  }

  const noteKey = buildNoteKey(uid, docId);
  const cacheUrl = buildVirtualNoteCacheUrl(uid, docId);
  const existing = await idbGet(STORE_DOWNLOADED_NOTES, noteKey);

  await evictOfflineNotesToFit(actualBytes, noteKey);

  const headers = new Headers();
  const rawType = (networkRes.headers.get('Content-Type') || blob.type || '').split(';')[0].trim().toLowerCase();
  const extMatch = String(payload.fileName || payload.fileType || '').toLowerCase().match(/([a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  const swMimeFallback = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    odt: 'application/vnd.oasis.opendocument.text',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    xml: 'application/xml',
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    js: 'text/javascript',
    ts: 'text/typescript',
    py: 'text/x-python',
    cpp: 'text/x-c++src',
    c: 'text/x-c',
    java: 'text/x-java-source',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    tar: 'application/x-tar',
    gz: 'application/gzip',
  };
  const contentType =
    !rawType || rawType === 'application/octet-stream'
      ? swMimeFallback[ext] || rawType || 'application/octet-stream'
      : rawType;
  const typedBlob = blob.type === contentType ? blob : new Blob([blob], { type: contentType });
  headers.set('Content-Type', contentType);
  headers.set('Content-Length', String(typedBlob.size));
  headers.set('Cache-Control', 'private, max-age=31536000');
  if (payload.fileName) {
    const safeName = String(payload.fileName).replace(/["\r\n\\]/g, '_');
    headers.set('Content-Disposition', `inline; filename="${safeName}"`);
  }

  const cacheResponse = new Response(typedBlob, {
    status: 200,
    headers,
  });

  const notesCache = await caches.open(NOTES_CACHE_NAME);
  await notesCache.put(cacheUrl, cacheResponse);

  const now = Date.now();
  const record = {
    noteKey,
    uid,
    docId,
    subjectId: String(payload.subjectId || ''),
    subjectName: String(payload.subjectName || ''),
    title: String(payload.title || 'Course Material'),
    fileName: String(payload.fileName || ''),
    fileType: String(payload.fileType || 'pdf'),
    fileUrl,
    cacheUrl,
    contentType,
    fileSizeBytes: actualBytes,
    sourceType: payload.sourceType === 'assignment_attachment' ? 'assignment_attachment' : 'document',
    pinnedOffline:
      typeof payload.pinnedOffline === 'boolean'
        ? payload.pinnedOffline
        : Boolean(existing?.pinnedOffline),
    cachedAt: existing?.cachedAt || now,
    lastAccessedAt: now,
  };

  await idbPut(STORE_DOWNLOADED_NOTES, record);
  const stats = await computeNotesUsageStats(uid);
  await broadcastCacheUpdate('downloadedNote', noteKey, now);
  return { ok: true, data: { record, stats } };
}

async function idbClearAll() {
  const db = await openOfflineDatabase();
  await caches.delete(NOTES_CACHE_NAME).catch(() => {});
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORE_WEEKLY_SCHEDULES, STORE_PENDING_ASSIGNMENTS, STORE_DOWNLOADED_NOTES, STORE_OFFLINE_META],
      'readwrite'
    );
    tx.objectStore(STORE_WEEKLY_SCHEDULES).clear();
    tx.objectStore(STORE_PENDING_ASSIGNMENTS).clear();
    tx.objectStore(STORE_DOWNLOADED_NOTES).clear();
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
      precacheAllAppAssets().catch(() => {}),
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
            if (key !== CACHE_NAME && key !== NOTES_CACHE_NAME) {
              return caches.delete(key);
            }
            return Promise.resolve();
          })
        );
      }),
      precacheAllAppAssets().catch(() => {}),
      openOfflineDatabase().catch(() => {}),
    ]).then(() => {
      if (self.clients && typeof self.clients.claim === 'function') {
        return Promise.resolve(self.clients.claim()).then(() =>
          broadcastAppUpdateMessage('SW_ACTIVATED_NEW_VERSION', {
            signature: CACHE_NAME,
          })
        );
      }
      return undefined;
    })
  );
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
        const hasRequestedScope = Boolean(payload.scopeKey || (payload.classId && String(payload.classId).trim()));
        let record = payload.scopeKey
          ? await idbGet(STORE_WEEKLY_SCHEDULES, String(payload.scopeKey))
          : null;
        if (!record && !hasRequestedScope && payload.uid) {
          record = await idbGetLatestByUid(STORE_WEEKLY_SCHEDULES, String(payload.uid));
        }
        return { ok: true, data: record };
      }

      case 'CACHE_PENDING_ASSIGNMENTS': {
        const payload = data.payload || {};
        if (!payload.scopeKey || !payload.uid) {
          return { ok: false, error: 'Missing scopeKey or uid for pending assignments cache.' };
        }
        const record = {
          scopeKey: String(payload.scopeKey),
          uid: String(payload.uid),
          classId: String(payload.classId || ''),
          assignments: Array.isArray(payload.assignments) ? payload.assignments : [],
          cachedAt: typeof payload.cachedAt === 'number' ? payload.cachedAt : Date.now(),
        };
        await idbPut(STORE_PENDING_ASSIGNMENTS, record);
        await broadcastCacheUpdate('pendingAssignments', record.scopeKey, record.cachedAt);
        return { ok: true, data: record };
      }

      case 'GET_PENDING_ASSIGNMENTS': {
        const payload = data.payload || {};
        const hasRequestedScope = Boolean(payload.scopeKey || (payload.classId && String(payload.classId).trim()));
        let record = payload.scopeKey
          ? await idbGet(STORE_PENDING_ASSIGNMENTS, String(payload.scopeKey))
          : null;
        if (!record && !hasRequestedScope && payload.uid) {
          record = await idbGetLatestByUid(STORE_PENDING_ASSIGNMENTS, String(payload.uid));
        }
        return { ok: true, data: record };
      }

      case 'CACHE_NOTE_FILE': {
        return cacheNoteFileInSw(data.payload || {});
      }

      case 'LIST_DOWNLOADED_NOTES': {
        const payload = data.payload || {};
        const uid = String(payload.uid || '').trim();
        if (!uid) {
          return {
            ok: true,
            data: { entries: [], usedBytes: 0, maxBytes: OFFLINE_NOTES_MAX_BYTES, count: 0 },
          };
        }
        const stats = await computeNotesUsageStats(uid);
        return { ok: true, data: stats };
      }

      case 'GET_NOTE_FILE_META': {
        const payload = data.payload || {};
        const uid = String(payload.uid || '').trim();
        const docId = String(payload.docId || '').trim();
        if (!uid || !docId) return { ok: true, data: null };
        const record = await idbGet(STORE_DOWNLOADED_NOTES, buildNoteKey(uid, docId));
        return { ok: true, data: record };
      }

      case 'REMOVE_DOWNLOADED_NOTE': {
        const payload = data.payload || {};
        const uid = String(payload.uid || '').trim();
        const docId = String(payload.docId || '').trim();
        if (!uid || !docId) return { ok: false, error: 'Missing uid or docId.' };
        const noteKey = buildNoteKey(uid, docId);
        const existing = await idbGet(STORE_DOWNLOADED_NOTES, noteKey);
        await idbDelete(STORE_DOWNLOADED_NOTES, noteKey);
        const notesCache = await caches.open(NOTES_CACHE_NAME);
        await notesCache.delete(existing?.cacheUrl || buildVirtualNoteCacheUrl(uid, docId));
        const stats = await computeNotesUsageStats(uid);
        return { ok: true, data: stats };
      }

      case 'CLEAR_DOWNLOADED_NOTES': {
        const payload = data.payload || {};
        const uid = String(payload.uid || '').trim();
        const entries = uid
          ? await idbGetAllByUid(STORE_DOWNLOADED_NOTES, uid)
          : await idbGetAll(STORE_DOWNLOADED_NOTES);
        const notesCache = await caches.open(NOTES_CACHE_NAME);
        for (const item of entries) {
          await idbDelete(STORE_DOWNLOADED_NOTES, item.noteKey).catch(() => {});
          if (item.cacheUrl) {
            await notesCache.delete(item.cacheUrl).catch(() => {});
          }
        }
        return {
          ok: true,
          data: { entries: [], usedBytes: 0, maxBytes: OFFLINE_NOTES_MAX_BYTES, count: 0 },
        };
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

      case 'PRECACHE_FULL_APP': {
        return precacheAllAppAssets();
      }

      case 'GET_SEEN_PUSH_EVENT_IDS': {
        const existing = await idbGet(STORE_OFFLINE_META, 'seenPushEventIds').catch(() => null);
        const ids = Array.isArray(existing?.ids) ? existing.ids.map(String) : [];
        return { ok: true, data: ids };
      }

      case 'MARK_SEEN_PUSH_EVENT_IDS': {
        const incoming = Array.isArray(data.payload?.eventIds) ? data.payload.eventIds : [];
        const merged = await recordSeenNotificationEventIds(incoming);
        return { ok: true, data: merged };
      }

      case 'CHECK_FOR_APP_UPDATE': {
        const refreshed = await revalidateAppShellInBackground(null);
        await precacheAllAppAssets().catch(() => {});
        return {
          ok: Boolean(refreshed),
          cacheName: CACHE_NAME,
          schemaVersion: SW_SCHEMA_VERSION,
        };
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

  // Virtual Service Worker IndexedDB & Note Cache endpoints
  if (url.origin === self.location.origin && url.pathname.startsWith('/__sw_cache__/')) {
    event.respondWith(
      (async () => {
        try {
          const scopeKey = url.searchParams.get('scopeKey') || '';
          const uid = url.searchParams.get('uid') || '';
          const docId = url.searchParams.get('docId') || '';

          if (url.pathname === '/__sw_cache__/note-file') {
            if (!uid || !docId) {
              return new Response('Missing uid or docId', { status: 400 });
            }
            const notesCache = await caches.open(NOTES_CACHE_NAME);
            const virtualUrl = buildVirtualNoteCacheUrl(uid, docId);
            const cachedFile = await notesCache.match(virtualUrl);
            if (!cachedFile) {
              return new Response('Note is not cached for offline reading.', { status: 404 });
            }
            const noteKey = buildNoteKey(uid, docId);
            const meta = await idbGet(STORE_DOWNLOADED_NOTES, noteKey).catch(() => null);
            if (meta) {
              idbPut(STORE_DOWNLOADED_NOTES, { ...meta, lastAccessedAt: Date.now() }).catch(() => {});
            }
            return cachedFile;
          }

          let record = null;
          if (url.pathname === '/__sw_cache__/weekly-schedule') {
            record = scopeKey ? await idbGet(STORE_WEEKLY_SCHEDULES, scopeKey) : null;
            if (!record && uid) {
              record = await idbGetLatestByUid(STORE_WEEKLY_SCHEDULES, uid);
            }
          } else if (url.pathname === '/__sw_cache__/pending-assignments') {
            record = scopeKey ? await idbGet(STORE_PENDING_ASSIGNMENTS, scopeKey) : null;
            if (!record && uid) {
              record = await idbGetLatestByUid(STORE_PENDING_ASSIGNMENTS, uid);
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
  // for /manifest.json & unversioned icons) so newly published logos take immediate real-time effect,
  // while falling back cleanly to cached unversioned / static icons when opened offline on PC or mobile.
  if (isDynamicPwaBrandingRequest(url)) {
    const bypassHttpCache = url.pathname === '/manifest.json' || !url.searchParams.has('v');
    event.respondWith(
      fetch(event.request.url, bypassHttpCache ? { cache: 'no-store' } : undefined)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const exactClone = networkResponse.clone();
            const pathClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, exactClone);
              if (url.search) {
                cache.put(url.pathname, pathClone);
              }
            });
          }
          return networkResponse;
        })
        .catch(async () => {
          const exact = await caches.match(event.request);
          if (exact) return exact;
          const byPathname = await caches.match(url.pathname);
          if (byPathname) return byPathname;
          if (url.pathname.startsWith('/api/pwa-icons/')) {
            const fallbackIconMap = {
              '/api/pwa-icons/any-192.png': '/pwa-192x192.png',
              '/api/pwa-icons/any-512.png': '/pwa-512x512.png',
              '/api/pwa-icons/maskable-512.png': '/pwa-maskable-512x512.png',
              '/api/pwa-icons/apple-touch-icon.png': '/apple-touch-icon.png',
            };
            const staticFallback = fallbackIconMap[url.pathname];
            if (staticFallback) {
              const staticHit = await caches.match(staticFallback);
              if (staticHit) return staticHit;
            }
          }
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

  // Skip API endpoints, precache manifest, Vite dev/source modules, AI Studio preview/auth proxy routes,
  // Cloudinary, and Firebase / Google API requests from SW HTTP caching
  const isAiStudioPreviewHost = /^ais-dev-/i.test(url.hostname);
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/sw.js' ||
    url.pathname === '/app-precache-manifest.json' ||
    url.pathname === '/__cookie_check.html' ||
    url.pathname === '/_aistudio-iframe.js' ||
    url.pathname.startsWith('/__aistudio_') ||
    url.pathname.startsWith('/__vite') ||
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/node_modules/') ||
    url.pathname.startsWith('/@') ||
    url.searchParams.has('__session_index') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('firebase') ||
    url.hostname.includes('cloudinary.com')
  ) {
    return;
  }

  // Never intercept navigations on AI Studio dev preview hosts (Cloud Run proxy handles 302 auth/cookie redirects)
  if (event.request.mode === 'navigate' && isAiStudioPreviewHost) {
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

        if (cachedShell && !cachedShell.redirected) {
          // Local Vite modules are unversioned. Their React preamble must come from
          // the same server revision, even on the first visit after a restart.
          if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
            const latest = await revalidateAppShellInBackground(event.request).catch(() => null);
            return latest && !latest.redirected ? latest : cachedShell;
          }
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
        if (fresh && !fresh.redirected) return fresh;

        try {
          const direct = await fetch(event.request);
          // Chrome rejects returning a `redirected: true` Response for `mode: 'navigate'` with ERR_FAILED.
          if (direct && direct.redirected) {
            return Response.redirect(direct.url, 302);
          }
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

  // For static assets: immutable content-hashed Vite bundles return immediately from Cache-First
  // with zero redundant network traffic; non-hashed static assets also refresh silently in background.
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse && !cachedResponse.redirected) {
        if (!isImmutableHashedAsset(url)) {
          const bgAssetUpdate = fetch(event.request)
            .then((networkResponse) => {
              if (networkResponse && networkResponse.status === 200 && !networkResponse.redirected) {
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
        }
        return cachedResponse;
      }

      return fetch(event.request)
        .then((networkResponse) => {
          if (
            !networkResponse ||
            networkResponse.status !== 200 ||
            networkResponse.type === 'error' ||
            networkResponse.redirected
          ) {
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
    category: 'scheduleReminders',
    eventId: `push_${Date.now()}`,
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
  const rawIcon = parsed.icon ?? (nestedNotif ? nestedNotif.icon : undefined);
  const rawBadge = parsed.badge ?? (nestedNotif ? nestedNotif.badge : undefined);
  const rawTag = parsed.tag ?? (nestedNotif ? nestedNotif.tag : undefined);

  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 120) : fallback.title;
  const body = typeof rawBody === 'string' && rawBody.trim() ? rawBody.trim().slice(0, 260) : fallback.body;
  const category =
    typeof rawCategory === 'string' && rawCategory.trim() ? rawCategory.trim().slice(0, 40) : fallback.category;
  const eventId =
    typeof rawEventId === 'string' && rawEventId.trim() ? rawEventId.trim().slice(0, 120) : fallback.eventId;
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
    icon: sanitizeSwAssetPath(rawIcon, fallback.icon),
    badge: sanitizeSwAssetPath(rawBadge, fallback.badge),
    tag,
  };
}

async function recordSeenNotificationEventIds(rawEventIds) {
  const cleanIncoming = (Array.isArray(rawEventIds) ? rawEventIds : [])
    .map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : ''))
    .filter(Boolean);
  if (cleanIncoming.length === 0) {
    const cur = await idbGet(STORE_OFFLINE_META, 'seenPushEventIds').catch(() => null);
    return Array.isArray(cur?.ids) ? cur.ids.map(String) : [];
  }
  const existing = await idbGet(STORE_OFFLINE_META, 'seenPushEventIds').catch(() => null);
  const existingIds = Array.isArray(existing?.ids) ? existing.ids.map(String) : [];
  const merged = existingIds.filter((id) => !cleanIncoming.includes(id));
  for (const id of cleanIncoming) {
    merged.push(id);
  }
  const trimmed = merged.slice(-250);
  await idbPut(STORE_OFFLINE_META, {
    key: 'seenPushEventIds',
    ids: trimmed,
    updatedAt: Date.now(),
  }).catch(() => {});
  return trimmed;
}

// Web Push Notification handler (background & closed-tab OS delivery)
self.addEventListener('push', (event) => {
  const payload = parsePushEventPayload(event);

  const displayPromise = Promise.resolve()
    .then(() =>
      Promise.all([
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
          },
        }),
        recordSeenNotificationEventIds([payload.eventId, payload.tag]).catch(() => {}),
      ])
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


