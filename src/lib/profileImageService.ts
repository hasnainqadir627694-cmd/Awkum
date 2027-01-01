import { apiFetch as fetch } from './apiFetch';
import { db, auth } from './firebase';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  doc,
  getDoc,
  runTransaction,
  setDoc,
  serverTimestamp,
  deleteField,
} from 'firebase/firestore';
import { AdminUser, ProfileImageMetadata } from '../data/adminData';
import {
  AllowedOutputMimeType,
  AvatarPortalContext,
  HIGH_QUALITY_WEBP_QUALITIES,
  MAX_OPTIMIZED_IMAGE_BYTES,
  TARGET_AVATAR_DIMENSION,
  TeacherScopeSubject,
  buildProfileImageCloudinaryTarget,
  computeAvatarOutputDimension,
  evaluateProfileImageVisibility,
  extractProfileImageOwnerUid,
  isNextVersionValid,
  isValidProfileImagePublicIdForUid,
  validateProfileImageFileMeta,
} from './profileImagePolicy';

export type ProfileImageOperationState =
  | 'idle'
  | 'validating'
  | 'preparing'
  | 'uploading'
  | 'savingMetadata'
  | 'success'
  | 'error';

export interface CropParams {
  zoom: number; // 1.0 to 3.0
  offsetX: number; // -1.0 to 1.0 relative shift within crop overflow
  offsetY: number; // -1.0 to 1.0 relative shift within crop overflow
}

export interface DecodedImageSource {
  source: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  cleanup: () => void;
}

export interface PreparedAvatarResult {
  blob: Blob;
  contentType: AllowedOutputMimeType;
  format: 'webp' | 'jpg';
  bytes: number;
  prepDurationMs: number;
}

export interface UploadProfileImageStats {
  prepDurationMs: number;
  uploadDurationMs: number;
  firestoreDurationMs: number;
  totalDurationMs: number;
  optimizedBytes: number;
}

export interface UploadProfileImageResult {
  success: boolean;
  stage?: ProfileImageOperationState;
  metadata?: ProfileImageMetadata;
  stats?: UploadProfileImageStats;
  error?: string;
  cleanupWarning?: string;
  aborted?: boolean;
}

export interface RemoveProfileImageResult {
  success: boolean;
  error?: string;
  cleanupWarning?: string;
}

export type AvatarLoadStatus = 'empty' | 'loading' | 'loaded' | 'denied' | 'error';

export interface AvatarResolveResult {
  status: AvatarLoadStatus;
  url: string | null;
  version?: number;
}

export interface ValidatedCloudinaryResponse {
  publicId: string;
  assetId: string;
  cloudinaryVersion: number;
  format: 'webp' | 'jpg' | 'jpeg' | 'png';
  bytes: number;
  secureUrl: string;
}

interface CacheEntry {
  objectUrl: string;
  version: number;
  publicId: string;
  accessedAt: number;
}

interface OptimisticAvatarEntry {
  objectUrl: string;
  version: number;
  publicId: string;
  opSeq: number;
  previousProfileImage: ProfileImageMetadata | null;
}

export interface PersistedAvatarBlobRecord {
  cacheKey: string;
  viewerUid: string;
  targetUid: string;
  version: number;
  publicId: string;
  contentType: string;
  blob: Blob;
  savedAt: number;
}

export interface BackgroundUploadNotice {
  id: string;
  uid: string;
  status: 'success' | 'error';
  message: string;
  createdAt: number;
}

export interface ProfileImageSyncEvent {
  uid: string;
  profileImage: ProfileImageMetadata | null;
  isOptimistic: boolean;
  reverted?: boolean;
  cleanupWarning?: string;
}

const MAX_CACHE_ENTRIES = 160;
const MAX_PERSISTENT_CACHE_ENTRIES = 80;
const PERSISTENT_AVATAR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const AVATAR_IDB_NAME = 'awkum_avatar_blob_cache_v1';
const AVATAR_IDB_VERSION = 1;
const AVATAR_IDB_STORE = 'avatars';
const SIGNATURE_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 25_000;
const FIRESTORE_TIMEOUT_MS = 15_000;
const VIEW_FETCH_TIMEOUT_MS = 15_000;
const AUTH_READY_WAIT_MS = 3_500;

const avatarBlobCache = new Map<string, CacheEntry>();
const inFlightFetches = new Map<string, Promise<AvatarResolveResult>>();
const optimisticAvatarMap = new Map<string, OptimisticAvatarEntry>();
const activeUploadControllers = new Map<string, AbortController>();
const latestOpSeqByUid = new Map<string, number>();

const avatarSubscribers = new Set<() => void>();
const noticeSubscribers = new Set<(notice: BackgroundUploadNotice) => void>();
const profileSyncSubscribers = new Set<(event: ProfileImageSyncEvent) => void>();

let lastAuthenticatedViewerKey: string | null = null;
let authWatcherInitialized = false;
let lastObservedAuthUid: string | null = null;
let avatarIdbPromise: Promise<IDBDatabase | null> | null = null;

function makeCacheKey(
  viewerUid: string,
  targetUid: string,
  version: number,
  publicId: string
): string {
  return `${viewerUid || 'anon'}::${targetUid}::v${version}::${publicId}`;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function notifyAvatarSubscribers(): void {
  avatarSubscribers.forEach((cb) => {
    try {
      cb();
    } catch {}
  });
}

export function subscribeToAvatarUpdates(listener: () => void): () => void {
  ensureAuthAndNetworkWatchers();
  avatarSubscribers.add(listener);
  return () => {
    avatarSubscribers.delete(listener);
  };
}

export function subscribeToBackgroundUploadNotices(
  listener: (notice: BackgroundUploadNotice) => void
): () => void {
  noticeSubscribers.add(listener);
  return () => {
    noticeSubscribers.delete(listener);
  };
}

export function subscribeToProfileImageSync(
  listener: (event: ProfileImageSyncEvent) => void
): () => void {
  profileSyncSubscribers.add(listener);
  return () => {
    profileSyncSubscribers.delete(listener);
  };
}

function emitBackgroundNotice(notice: BackgroundUploadNotice): void {
  noticeSubscribers.forEach((cb) => {
    try {
      cb(notice);
    } catch {}
  });
}

function emitProfileImageSync(event: ProfileImageSyncEvent): void {
  profileSyncSubscribers.forEach((cb) => {
    try {
      cb(event);
    } catch {}
  });
}

function ensureAuthAndNetworkWatchers(): void {
  if (authWatcherInitialized || typeof window === 'undefined') return;
  authWatcherInitialized = true;

  if (auth) {
    lastObservedAuthUid = auth.currentUser?.uid || null;
    try {
      onAuthStateChanged(auth, (user) => {
        const nextUid = user?.uid || null;
        if (nextUid !== lastObservedAuthUid) {
          lastObservedAuthUid = nextUid;
          if (nextUid) {
            notifyAvatarSubscribers();
          }
        }
      });
    } catch {}
  }

  try {
    window.addEventListener('online', () => {
      notifyAvatarSubscribers();
    });
  } catch {}
}

export async function waitForAuthReadiness(timeoutMs: number = AUTH_READY_WAIT_MS): Promise<User | null> {
  if (!auth) return null;
  if (auth.currentUser) return auth.currentUser;

  ensureAuthAndNetworkWatchers();

  // Prefer Firebase v10+ authStateReady() when available
  const authAny = auth as unknown as { authStateReady?: () => Promise<void> };
  if (typeof authAny.authStateReady === 'function') {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        authAny.authStateReady(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } catch {
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (auth.currentUser) return auth.currentUser;
  }

  return new Promise<User | null>((resolve) => {
    let settled = false;
    let unsub: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        unsub?.();
      } catch {}
      resolve(auth?.currentUser || null);
    }, timeoutMs);

    try {
      unsub = onAuthStateChanged(auth!, (user) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          unsub?.();
        } catch {}
        resolve(user || null);
      });
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(auth?.currentUser || null);
      }
    }
  });
}

function openPersistentAvatarDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof window.indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (avatarIdbPromise) return avatarIdbPromise;

  avatarIdbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = window.indexedDB.open(AVATAR_IDB_NAME, AVATAR_IDB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(AVATAR_IDB_STORE)) {
          const store = database.createObjectStore(AVATAR_IDB_STORE, { keyPath: 'cacheKey' });
          store.createIndex('byTargetUid', 'targetUid', { unique: false });
          store.createIndex('bySavedAt', 'savedAt', { unique: false });
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          avatarIdbPromise = null;
        };
        resolve(database);
      };
      request.onerror = () => {
        avatarIdbPromise = null;
        resolve(null);
      };
    } catch {
      avatarIdbPromise = null;
      resolve(null);
    }
  });

  return avatarIdbPromise;
}

async function readPersistedAvatarBlob(
  cacheKey: string,
  nowFn: () => number = Date.now
): Promise<PersistedAvatarBlobRecord | null> {
  const database = await openPersistentAvatarDb();
  if (!database) return null;

  return new Promise<PersistedAvatarBlobRecord | null>((resolve) => {
    try {
      const tx = database.transaction(AVATAR_IDB_STORE, 'readonly');
      const req = tx.objectStore(AVATAR_IDB_STORE).get(cacheKey);
      req.onsuccess = () => {
        const record = req.result as PersistedAvatarBlobRecord | undefined;
        if (!record || !record.blob || record.blob.size <= 0) {
          resolve(null);
          return;
        }
        if (nowFn() - Number(record.savedAt || 0) > PERSISTENT_AVATAR_MAX_AGE_MS) {
          resolve(null);
          return;
        }
        resolve(record);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writePersistedAvatarBlob(record: PersistedAvatarBlobRecord): Promise<void> {
  const database = await openPersistentAvatarDb();
  if (!database) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction(AVATAR_IDB_STORE, 'readwrite');
      const store = tx.objectStore(AVATAR_IDB_STORE);
      store.put(record);

      // Keep persistent cache bounded using savedAt LRU eviction
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const items = Array.isArray(getAllReq.result)
          ? (getAllReq.result as PersistedAvatarBlobRecord[])
          : [];
        if (items.length > MAX_PERSISTENT_CACHE_ENTRIES) {
          items.sort((a, b) => Number(a.savedAt || 0) - Number(b.savedAt || 0));
          const excess = items.length - MAX_PERSISTENT_CACHE_ENTRIES;
          for (let i = 0; i < excess; i++) {
            if (items[i]?.cacheKey && items[i].cacheKey !== record.cacheKey) {
              store.delete(items[i].cacheKey);
            }
          }
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function invalidatePersistedAvatarForTarget(
  targetUid: string,
  preserveKey?: string
): Promise<void> {
  const database = await openPersistentAvatarDb();
  if (!database || !targetUid) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction(AVATAR_IDB_STORE, 'readwrite');
      const store = tx.objectStore(AVATAR_IDB_STORE);
      const index = store.index('byTargetUid');
      const req = index.getAllKeys(targetUid);
      req.onsuccess = () => {
        const keys = Array.isArray(req.result) ? req.result : [];
        for (const key of keys) {
          if (String(key) !== preserveKey) {
            store.delete(key);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function clearPersistedAvatarCache(): Promise<void> {
  const database = await openPersistentAvatarDb();
  if (!database) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction(AVATAR_IDB_STORE, 'readwrite');
      tx.objectStore(AVATAR_IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    const abortErr = new Error('Operation was cancelled.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(timeoutMessage));
        }, ms);
        if (signal) {
          onAbort = () => {
            const abortErr = new Error('Operation was cancelled.');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Revokes cached ObjectURLs, cancels pending background uploads, and clears
 * both in-memory and persistent IndexedDB avatar caches.
 * Must be called on logout and authenticated account switches.
 */
export function clearProfileImageCache(): void {
  activeUploadControllers.forEach((controller) => {
    try {
      controller.abort();
    } catch {}
  });
  activeUploadControllers.clear();
  latestOpSeqByUid.clear();

  optimisticAvatarMap.forEach((entry) => {
    try {
      URL.revokeObjectURL(entry.objectUrl);
    } catch {}
  });
  optimisticAvatarMap.clear();

  avatarBlobCache.forEach((entry) => {
    try {
      URL.revokeObjectURL(entry.objectUrl);
    } catch {}
  });
  avatarBlobCache.clear();
  inFlightFetches.clear();
  lastAuthenticatedViewerKey = null;

  void clearPersistedAvatarCache().catch(() => {});
}

/**
 * Invalidates cached entries belonging to a specific user UID (optionally preserving one key).
 */
export function invalidateProfileImageCacheForUid(uid: string, preserveKey?: string): void {
  if (!uid) return;
  const targetMarker = `::${uid}::`;
  for (const [key, entry] of avatarBlobCache.entries()) {
    if ((key.includes(targetMarker) || key.startsWith(`${uid}::`)) && key !== preserveKey) {
      try {
        URL.revokeObjectURL(entry.objectUrl);
      } catch {}
      avatarBlobCache.delete(key);
    }
  }
  void invalidatePersistedAvatarForTarget(uid, preserveKey).catch(() => {});
}

function evictOldestIfNeeded(): void {
  if (avatarBlobCache.size < MAX_CACHE_ENTRIES) return;
  let oldestKey: string | null = null;
  let oldestTime = Infinity;
  for (const [key, entry] of avatarBlobCache.entries()) {
    if (entry.accessedAt < oldestTime) {
      oldestTime = entry.accessedAt;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    const entry = avatarBlobCache.get(oldestKey);
    if (entry) {
      try {
        URL.revokeObjectURL(entry.objectUrl);
      } catch {}
    }
    avatarBlobCache.delete(oldestKey);
  }
}

/**
 * Synchronously checks optimistic preview and in-memory ObjectURL cache for zero-flicker renders.
 */
export function peekCachedAvatarUrl(params: {
  viewerUid?: string | null;
  targetUid?: string | null;
  publicId?: string | null;
  version?: number | null;
  isOwner?: boolean;
}): string | null {
  const viewerUid = (params.viewerUid || '').trim();
  const targetUid = (params.targetUid || '').trim();
  if (!targetUid) return null;

  if (params.isOwner) {
    const opt = optimisticAvatarMap.get(targetUid);
    if (opt?.objectUrl) {
      return opt.objectUrl;
    }
  }

  if (!params.publicId) return null;
  const cacheKey = makeCacheKey(viewerUid || targetUid, targetUid, params.version || 1, params.publicId);
  const cached = avatarBlobCache.get(cacheKey);
  if (cached) {
    cached.accessedAt = Date.now();
    return cached.objectUrl;
  }
  return null;
}

/**
 * Validates raw Cloudinary Upload API response payload before committing metadata.
 */
export function validateCloudinaryUploadResponse(
  payload: any,
  expectedPublicId?: string
): ValidatedCloudinaryResponse {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Cloudinary returned an empty or malformed response.');
  }

  if (payload.error?.message) {
    throw new Error(`Upload was rejected by Cloudinary: ${String(payload.error.message)}`);
  }

  const publicId = typeof payload.public_id === 'string' ? payload.public_id.trim() : '';
  const assetId = typeof payload.asset_id === 'string' ? payload.asset_id.trim() : '';
  const resourceType = typeof payload.resource_type === 'string' ? payload.resource_type : '';
  const format = typeof payload.format === 'string' ? payload.format.toLowerCase() : '';
  const cloudinaryVersion = Number(payload.version);
  const bytes = Number(payload.bytes);
  const secureUrl = typeof payload.secure_url === 'string' ? payload.secure_url.trim() : '';

  if (!publicId || (expectedPublicId && publicId !== expectedPublicId)) {
    throw new Error('Cloudinary response did not match the expected profile asset identifier.');
  }
  if (!assetId) {
    throw new Error('Cloudinary did not confirm an immutable asset ID.');
  }
  if (resourceType !== 'image') {
    throw new Error('Cloudinary rejected the asset because it was not recognized as an image.');
  }
  if (format !== 'webp' && format !== 'jpg' && format !== 'jpeg' && format !== 'png') {
    throw new Error(`Unsupported Cloudinary output format (${format || 'unknown'}).`);
  }
  if (!Number.isFinite(cloudinaryVersion) || cloudinaryVersion <= 0) {
    throw new Error('Cloudinary response was missing a valid asset version.');
  }
  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new Error('Cloudinary confirmed a zero-byte upload.');
  }
  if (!secureUrl) {
    throw new Error('Cloudinary response was incomplete.');
  }

  return {
    publicId,
    assetId,
    cloudinaryVersion,
    format,
    bytes,
    secureUrl,
  };
}

/**
 * Reads header bytes, validates image safety/format, and decodes the image with EXIF orientation support.
 */
export async function validateAndDecodeProfileImage(file: File): Promise<DecodedImageSource> {
  const headerSlice = await file.slice(0, 64).arrayBuffer();
  const headerBytes = new Uint8Array(headerSlice);

  const metaCheck = validateProfileImageFileMeta({
    name: file.name,
    type: file.type,
    size: file.size,
    bytes: headerBytes,
  });

  if (!metaCheck.valid) {
    throw new Error(metaCheck.error || 'Invalid image file.');
  }

  // Prefer createImageBitmap with EXIF orientation normalization
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, {
        imageOrientation: 'from-image',
      } as ImageBitmapOptions);
      if (bitmap.width <= 0 || bitmap.height <= 0) {
        bitmap.close();
        throw new Error('Image dimensions are invalid.');
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          try {
            bitmap.close();
          } catch {}
        },
      };
    } catch {
      // Fall through to HTMLImageElement decoder
    }
  }

  return new Promise<DecodedImageSource>((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width <= 0 || height <= 0) {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Image could not be prepared. Please select another image.'));
        return;
      }
      resolve({
        source: img,
        width,
        height,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Image could not be prepared. Please select another image.'));
    };
    img.src = objectUrl;
  });
}

/**
 * Computes source crop rectangle inside natural image coordinates for square output.
 */
export function computeSquareCropRect(
  naturalWidth: number,
  naturalHeight: number,
  crop: CropParams
): { sx: number; sy: number; sSize: number } {
  const baseSide = Math.min(naturalWidth, naturalHeight);
  const clampedZoom = Math.min(3, Math.max(1, Number.isFinite(crop.zoom) ? crop.zoom : 1));
  const cropSide = baseSide / clampedZoom;

  const maxOffsetX = Math.max(0, (naturalWidth - cropSide) / 2);
  const maxOffsetY = Math.max(0, (naturalHeight - cropSide) / 2);

  const clampedX = Math.min(1, Math.max(-1, Number.isFinite(crop.offsetX) ? crop.offsetX : 0));
  const clampedY = Math.min(1, Math.max(-1, Number.isFinite(crop.offsetY) ? crop.offsetY : 0));

  const centerX = naturalWidth / 2 - clampedX * maxOffsetX;
  const centerY = naturalHeight / 2 - clampedY * maxOffsetY;

  const sx = Math.max(0, Math.min(naturalWidth - cropSide, centerX - cropSide / 2));
  const sy = Math.max(0, Math.min(naturalHeight - cropSide, centerY - cropSide / 2));

  return { sx, sy, sSize: cropSide };
}

/**
 * Computes clamped [-1, 1] crop offsets from a pointer drag gesture snapshot.
 * Kept pure so UI components compute offsets synchronously before queuing React state updates.
 */
export function computeDraggedCropOffsets(
  dragStart: { x: number; y: number; offsetX: number; offsetY: number },
  clientX: number,
  clientY: number,
  previewSize: number
): { offsetX: number; offsetY: number } {
  const scale = previewSize > 0 ? previewSize * 0.45 : 1;
  const dx = (clientX - dragStart.x) / scale;
  const dy = (clientY - dragStart.y) / scale;
  return {
    offsetX: Math.min(1, Math.max(-1, dragStart.offsetX + dx)),
    offsetY: Math.min(1, Math.max(-1, dragStart.offsetY + dy)),
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Renders the cropped square avatar up to 1024x1024 and compresses primarily as high-quality .webp (90-92% quality)
 * to preserve original visual sharpness while staying safely within the 512 KB upload ceiling.
 * Preserves alpha transparency for WebP output and composites cleanly on #FFF9F1 only for legacy JPEG fallback.
 */
export async function renderOptimizedAvatarBlob(
  decoded: DecodedImageSource,
  crop: CropParams
): Promise<PreparedAvatarResult> {
  const startedAt = nowMs();
  const { sx, sy, sSize } = computeSquareCropRect(decoded.width, decoded.height, crop);
  const primaryDim = computeAvatarOutputDimension(sSize, TARGET_AVATAR_DIMENSION);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Image could not be prepared. Please select another image.');
  }

  const renderAtDimension = (dim: number, opaqueBackground: boolean) => {
    canvas.width = dim;
    canvas.height = dim;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (opaqueBackground) {
      ctx.fillStyle = '#FFF9F1';
      ctx.fillRect(0, 0, dim, dim);
    } else {
      ctx.clearRect(0, 0, dim, dim);
    }
    ctx.drawImage(decoded.source, sx, sy, sSize, sSize, 0, 0, dim, dim);
  };

  renderAtDimension(primaryDim, false);

  // High-quality WebP pass (92% -> 90% -> 86%) at up to 1024x1024
  let webpSupported = false;
  for (const q of HIGH_QUALITY_WEBP_QUALITIES) {
    const webpBlob = await canvasToBlob(canvas, 'image/webp', q);
    if (webpBlob && webpBlob.type === 'image/webp' && webpBlob.size > 0) {
      webpSupported = true;
      if (webpBlob.size <= MAX_OPTIMIZED_IMAGE_BYTES) {
        return {
          blob: webpBlob,
          contentType: 'image/webp',
          format: 'webp',
          bytes: webpBlob.size,
          prepDurationMs: Math.round(nowMs() - startedAt),
        };
      }
    } else {
      break;
    }
  }

  // If ultra-high-entropy 1024px WebP exceeded 512 KB, step dimensions down cleanly while keeping crisp WebP quality
  if (webpSupported) {
    const fallbackSteps: Array<{ dim: number; qualities: number[] }> = [
      ...(primaryDim > 768 ? [{ dim: 768, qualities: [0.9, 0.85] }] : []),
      { dim: 512, qualities: [0.9, 0.84, 0.74] },
    ];
    for (const step of fallbackSteps) {
      renderAtDimension(step.dim, false);
      for (const q of step.qualities) {
        const webpBlob = await canvasToBlob(canvas, 'image/webp', q);
        if (
          webpBlob &&
          webpBlob.type === 'image/webp' &&
          webpBlob.size > 0 &&
          webpBlob.size <= MAX_OPTIMIZED_IMAGE_BYTES
        ) {
          return {
            blob: webpBlob,
            contentType: 'image/webp',
            format: 'webp',
            bytes: webpBlob.size,
            prepDurationMs: Math.round(nowMs() - startedAt),
          };
        }
      }
    }
  }

  // Legacy browser fallback when canvas WebP encoding is unavailable
  const jpegDim = Math.min(512, primaryDim);
  renderAtDimension(jpegDim, true);
  for (const q of [0.9, 0.82, 0.7, 0.56]) {
    const jpegBlob = await canvasToBlob(canvas, 'image/jpeg', q);
    if (jpegBlob && jpegBlob.size > 0 && jpegBlob.size <= MAX_OPTIMIZED_IMAGE_BYTES) {
      return {
        blob: jpegBlob,
        contentType: 'image/jpeg',
        format: 'jpg',
        bytes: jpegBlob.size,
        prepDurationMs: Math.round(nowMs() - startedAt),
      };
    }
  }

  throw new Error('Processed image is still larger than 512 KB. Please choose a simpler or smaller photo.');
}

async function syncEmailMirrorIfPresent(
  email: string | undefined,
  patch: Record<string, any>
): Promise<void> {
  if (!db || !email) return;
  const slug = email.trim().toLowerCase().replace(/[@.]/g, '_');
  if (!slug) return;
  try {
    const mirrorRef = doc(db, 'users', slug);
    const snap = await getDoc(mirrorRef);
    if (snap.exists()) {
      await setDoc(mirrorRef, patch, { merge: true });
    }
  } catch {
    // Primary users/{uid} document remains canonical; non-fatal if mirror sync is skipped
  }
}

async function syncTeacherProfileDirectory(params: {
  authUid: string;
  metadata: ProfileImageMetadata | null;
  displayName?: string;
  department?: string;
  teacherStatus?: 'active' | 'revoked' | 'none';
}): Promise<{ synced: boolean; warning?: string }> {
  if (!db) return { synced: false };
  const teacherProfileRef = doc(db, 'teacherProfiles', params.authUid);

  try {
    await withTimeout(
      runTransaction(db, async (tx) => {
        const teacherSnap = await tx.get(teacherProfileRef);
        const existingData = teacherSnap.exists() ? teacherSnap.data() : null;
        const existingMeta = existingData?.profileImage as ProfileImageMetadata | null | undefined;

        if (params.metadata && !isNextVersionValid(existingMeta?.version, params.metadata.version)) {
          return;
        }

        const payload: Record<string, any> = {
          uid: params.authUid,
          name:
            params.displayName?.trim() ||
            String(existingData?.name || 'Faculty Instructor').trim(),
          department:
            params.department?.trim() ||
            String(
              existingData?.department || 'Department of Computer Science & Software Engineering'
            ).trim(),
          teacherStatus: params.teacherStatus === 'revoked' ? 'revoked' : 'active',
          profileImage: params.metadata,
          updatedAt: new Date().toISOString(),
        };

        tx.set(teacherProfileRef, payload, { merge: true });
      }),
      FIRESTORE_TIMEOUT_MS,
      'Syncing faculty directory timed out.'
    );
    return { synced: true };
  } catch (err: any) {
    const code = String(err?.code || '');
    console.warn(
      '[ProfileImageService] teacherProfiles directory sync notice:',
      code,
      err?.message || err
    );
    const isPermissionError =
      code === 'permission-denied' ||
      String(err?.message || '').toLowerCase().includes('permission');
    return {
      synced: false,
      warning: isPermissionError
        ? 'Profile photo saved to your account, though student-facing directory sync requires deploying updated firestore.rules.'
        : 'Profile photo saved to your account, though student-facing directory sync is still pending.',
    };
  }
}

async function fetchUploadSignature(params: {
  idToken: string;
  version: number;
  contentType: AllowedOutputMimeType;
  bytes: number;
  signal?: AbortSignal;
}): Promise<{
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
  publicId: string;
  fullPublicId: string;
  overwrite: string;
  type: string;
  uploadUrl: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIGNATURE_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const res = await fetch('/api/profile-image/signature', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.idToken}`,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        version: params.version,
        contentType: params.contentType,
        bytes: params.bytes,
      }),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(
        data?.error || `Upload authorization failed (HTTP ${res.status}).`
      ) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = data?.code;
      throw err;
    }

    if (!data?.signature || !data?.uploadUrl || !data?.apiKey || !data?.fullPublicId) {
      throw new Error('Incomplete upload authorization payload from server.');
    }

    return data;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      if (params.signal?.aborted) {
        const cancelErr = new Error('Upload cancelled.');
        cancelErr.name = 'AbortError';
        throw cancelErr;
      }
      throw new Error('Upload authorization timed out. Please check your connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onParentAbort);
  }
}

function uploadFormDataToCloudinary(params: {
  uploadUrl: string;
  formData: FormData;
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
}): Promise<any> {
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) {
      const abortErr = new Error('Upload cancelled.');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', params.uploadUrl, true);
    xhr.timeout = UPLOAD_TIMEOUT_MS;

    const cleanupSignal = () => {
      params.signal?.removeEventListener('abort', handleAbort);
    };

    const handleAbort = () => {
      try {
        xhr.abort();
      } catch {}
    };
    params.signal?.addEventListener('abort', handleAbort, { once: true });

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0 && params.onProgress) {
        const pct = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
        params.onProgress(pct);
      }
    };

    xhr.onload = () => {
      cleanupSignal();
      let parsed: any = null;
      try {
        parsed = JSON.parse(xhr.responseText || '{}');
      } catch {
        parsed = null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed);
        return;
      }

      const msg =
        parsed?.error?.message ||
        (xhr.status === 401 || xhr.status === 403
          ? 'Upload was rejected by Cloudinary. Please try again.'
          : `Cloudinary upload failed (HTTP ${xhr.status}).`);
      reject(new Error(msg));
    };

    xhr.onerror = () => {
      cleanupSignal();
      reject(new Error('Network connection was interrupted. Your previous profile image is unchanged.'));
    };

    xhr.ontimeout = () => {
      cleanupSignal();
      reject(new Error('Upload timed out due to slow network. Your previous profile image is unchanged.'));
    };

    xhr.onabort = () => {
      cleanupSignal();
      const abortErr = new Error('Upload was cancelled.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    xhr.send(params.formData);
  });
}

async function cleanupCloudinaryAsset(
  publicId: string,
  reason: 'replaced' | 'removed' | 'orphan_rollback',
  idToken: string
): Promise<{ ok: boolean; warning?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('/api/profile-image/cleanup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ publicId, reason }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return {
        ok: false,
        warning: data?.error || `Cleanup pending (${res.status})`,
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      warning: 'Previous Cloudinary asset cleanup is pending.',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Centralized profile image pipeline:
 * 1. Prepares/validates optimized up-to-1024px high-quality WebP once.
 * 2. Obtains authenticated signed Cloudinary parameters for the current Firebase UID.
 * 3. Uploads binary multipart FormData directly to Cloudinary with timeout & progress.
 * 4. Validates Cloudinary response and commits canonical metadata atomically in Firestore users/{uid}.
 * 5. Rolls back orphaned Cloudinary uploads on Firestore failure; destroys old asset only after Firestore success.
 */
export async function uploadProfileImage(
  input: File | PreparedAvatarResult,
  uid: string,
  options: {
    crop?: CropParams;
    previousProfileImage?: ProfileImageMetadata | null;
    portalContext?: AvatarPortalContext;
    displayName?: string;
    department?: string;
    fixedVersion?: number;
    signal?: AbortSignal;
    onStateChange?: (state: ProfileImageOperationState) => void;
    onProgress?: (percent: number) => void;
  } = {}
): Promise<UploadProfileImageResult> {
  const totalStart = nowMs();
  const {
    crop = { zoom: 1, offsetX: 0, offsetY: 0 },
    previousProfileImage,
    portalContext,
    displayName,
    department,
    fixedVersion,
    signal,
    onStateChange,
    onProgress,
  } = options;

  const liveAuthUser = auth?.currentUser || (await waitForAuthReadiness(2500));
  if (!liveAuthUser?.uid) {
    return {
      success: false,
      stage: 'error',
      error: 'You must be signed in to update your profile photo.',
    };
  }

  if (uid && liveAuthUser.uid !== uid) {
    return {
      success: false,
      stage: 'error',
      error: 'Account mismatch detected. Please refresh and sign in again.',
    };
  }

  if (!db) {
    return {
      success: false,
      stage: 'error',
      error: 'Database connection is not initialized.',
    };
  }

  const authUid = liveAuthUser.uid;
  let prepared: PreparedAvatarResult;

  // Step 1: Validate & prepare once if caller supplied a raw File, otherwise reuse pre-prepared Blob
  if (input instanceof File) {
    onStateChange?.('validating');
    onProgress?.(3);
    let decoded: DecodedImageSource | null = null;
    try {
      decoded = await validateAndDecodeProfileImage(input);
      onStateChange?.('preparing');
      onProgress?.(8);
      prepared = await renderOptimizedAvatarBlob(decoded, crop);
    } catch (prepErr: any) {
      onStateChange?.('error');
      return {
        success: false,
        stage: 'validating',
        error: prepErr?.message || 'Image could not be prepared. Please select another image.',
      };
    } finally {
      decoded?.cleanup();
    }
  } else {
    prepared = input;
  }

  if (prepared.bytes <= 0 || prepared.bytes > MAX_OPTIMIZED_IMAGE_BYTES) {
    onStateChange?.('error');
    return {
      success: false,
      stage: 'preparing',
      error: 'Optimized image exceeds the 512 KB upload limit.',
    };
  }

  // Step 2: Obtain signed Cloudinary authorization & upload multipart FormData
  onStateChange?.('uploading');
  onProgress?.(12);
  const uploadStart = nowMs();

  const nextVersion =
    typeof fixedVersion === 'number' && Number.isFinite(fixedVersion) && fixedVersion > 0
      ? Math.floor(fixedVersion)
      : Math.max(Date.now(), (previousProfileImage?.version || 0) + 1);
  let idToken = '';
  let validatedCloudinary: ValidatedCloudinaryResponse;

  try {
    idToken = await liveAuthUser.getIdToken();
    const sig = await fetchUploadSignature({
      idToken,
      version: nextVersion,
      contentType: prepared.contentType,
      bytes: prepared.bytes,
      signal,
    });

    const fileName = `${sig.publicId}.${prepared.format}`;
    const formData = new FormData();
    formData.append('file', prepared.blob, fileName);
    formData.append('api_key', sig.apiKey);
    formData.append('timestamp', String(sig.timestamp));
    formData.append('signature', sig.signature);
    formData.append('folder', sig.folder);
    formData.append('public_id', sig.publicId);
    formData.append('overwrite', sig.overwrite);
    formData.append('type', sig.type);

    const rawResponse = await uploadFormDataToCloudinary({
      uploadUrl: sig.uploadUrl,
      formData,
      signal,
      onProgress: (pct) => {
        onProgress?.(15 + Math.round(pct * 0.7)); // maps 0..100 -> 15..85
      },
    });

    validatedCloudinary = validateCloudinaryUploadResponse(rawResponse, sig.fullPublicId);
  } catch (uploadErr: any) {
    const isAborted = uploadErr?.name === 'AbortError' || signal?.aborted;
    onStateChange?.(isAborted ? 'idle' : 'error');
    return {
      success: false,
      stage: 'uploading',
      aborted: isAborted,
      error: isAborted
        ? 'Upload cancelled.'
        : uploadErr?.message || 'Upload was rejected. Please try again.',
    };
  }

  const uploadDurationMs = Math.round(nowMs() - uploadStart);

  // Step 3: Commit canonical metadata in Firestore users/{authUid} with version monotonicity
  onStateChange?.('savingMetadata');
  onProgress?.(90);
  const firestoreStart = nowMs();

  const metadata: ProfileImageMetadata = {
    publicId: validatedCloudinary.publicId,
    assetId: validatedCloudinary.assetId,
    version: nextVersion,
    cloudinaryVersion: validatedCloudinary.cloudinaryVersion,
    format: validatedCloudinary.format,
    bytes: validatedCloudinary.bytes,
    storageProvider: 'cloudinary',
    updatedAt: new Date().toISOString(),
  };

  const userDocRef = doc(db, 'users', authUid);
  let previousCommittedPublicId = previousProfileImage?.publicId;
  let isTeacherAccount = portalContext === 'teacher_portal';
  let resolvedName =
    displayName?.trim() || String(liveAuthUser.displayName || 'Faculty Instructor').trim();
  let resolvedDept =
    department?.trim() || 'Department of Computer Science & Software Engineering';
  let resolvedTeacherStatus: 'active' | 'revoked' | 'none' = 'active';

  try {
    await withTimeout(
      runTransaction(db, async (tx) => {
        const snap = await tx.get(userDocRef);
        const existingData = snap.exists() ? snap.data() : null;
        const existingMeta = existingData?.profileImage as ProfileImageMetadata | null | undefined;
        if (existingMeta?.publicId) {
          previousCommittedPublicId = existingMeta.publicId;
        }

        if (!isNextVersionValid(existingMeta?.version, nextVersion)) {
          throw new Error('A newer profile photo update already completed. Please try again.');
        }

        if (existingData) {
          isTeacherAccount =
            isTeacherAccount ||
            existingData.role === 'teacher' ||
            (Array.isArray(existingData.roles) && existingData.roles.includes('teacher')) ||
            existingData.teacherStatus === 'active';
          resolvedName =
            displayName?.trim() ||
            String(existingData.name || liveAuthUser.displayName || 'Faculty Instructor').trim();
          resolvedDept =
            department?.trim() ||
            String(
              existingData.department || 'Department of Computer Science & Software Engineering'
            ).trim();
          resolvedTeacherStatus =
            existingData.teacherStatus === 'revoked' ? 'revoked' : 'active';
        }

        if (snap.exists()) {
          tx.update(userDocRef, {
            profileImage: metadata,
            avatarUrl: deleteField(),
            updatedAt: serverTimestamp(),
          });
        } else {
          const createPayload: Record<string, any> = {
            uid: authUid,
            email: (liveAuthUser.email || '').trim().toLowerCase(),
            role: portalContext === 'teacher_portal' ? 'teacher' : 'student',
            status: 'active',
            profileImage: metadata,
            updatedAt: serverTimestamp(),
          };
          if (resolvedName) {
            createPayload.name = resolvedName;
          }
          if (portalContext === 'teacher_portal') {
            createPayload.roles = ['teacher'];
            createPayload.teacherStatus = 'active';
            createPayload.department = resolvedDept;
          }
          tx.set(userDocRef, createPayload, { merge: true });
        }
      }),
      FIRESTORE_TIMEOUT_MS,
      'Saving profile metadata timed out. Your previous profile image is unchanged.'
    );

    await syncEmailMirrorIfPresent(liveAuthUser.email || undefined, {
      profileImage: metadata,
      avatarUrl: deleteField(),
      updatedAt: serverTimestamp(),
    });
  } catch (firestoreErr: any) {
    console.error(
      '[ProfileImageService] Firestore profile commit failed:',
      firestoreErr?.code || '',
      firestoreErr?.message || firestoreErr
    );
    // Roll back orphaned Cloudinary asset safely
    const orphanRes = await cleanupCloudinaryAsset(metadata.publicId, 'orphan_rollback', idToken);
    onStateChange?.('error');
    const isPermissionDenied =
      firestoreErr?.code === 'permission-denied' ||
      String(firestoreErr?.message || '').toLowerCase().includes('permission');
    return {
      success: false,
      stage: 'savingMetadata',
      error:
        firestoreErr?.message && firestoreErr.message.includes('newer profile photo')
          ? firestoreErr.message
          : isPermissionDenied
          ? 'Image uploaded, but database permissions prevented saving to your profile. Please sign out and sign in again, then retry.'
          : 'Image uploaded, but the profile could not be updated. Your previous photo is unchanged. Please retry.',
      cleanupWarning: orphanRes.ok ? undefined : orphanRes.warning,
    };
  }

  const firestoreDurationMs = Math.round(nowMs() - firestoreStart);

  // Best-effort zero-PII faculty directory projection outside canonical users/{uid} transaction
  let directoryWarning: string | undefined;
  if (isTeacherAccount) {
    const dirSync = await syncTeacherProfileDirectory({
      authUid,
      metadata,
      displayName: resolvedName,
      department: resolvedDept,
      teacherStatus: resolvedTeacherStatus,
    });
    if (!dirSync.synced && dirSync.warning) {
      directoryWarning = dirSync.warning;
    }
  }

  // Step 4: Prime local ObjectURL + persistent IndexedDB cache for immediate display across web & PWA
  const newCacheKey = makeCacheKey(authUid, authUid, metadata.version, metadata.publicId);
  evictOldestIfNeeded();
  try {
    const freshObjectUrl = URL.createObjectURL(prepared.blob);
    avatarBlobCache.set(newCacheKey, {
      objectUrl: freshObjectUrl,
      version: metadata.version,
      publicId: metadata.publicId,
      accessedAt: Date.now(),
    });
  } catch {}
  invalidateProfileImageCacheForUid(authUid, newCacheKey);
  void writePersistedAvatarBlob({
    cacheKey: newCacheKey,
    viewerUid: authUid,
    targetUid: authUid,
    version: metadata.version,
    publicId: metadata.publicId,
    contentType: prepared.contentType,
    blob: prepared.blob,
    savedAt: Date.now(),
  }).catch(() => {});

  onProgress?.(100);
  onStateChange?.('success');

  // Step 5: Destroy previous Cloudinary asset ONLY AFTER Firestore commit succeeded
  let cleanupWarning: string | undefined = directoryWarning;
  if (
    previousCommittedPublicId &&
    previousCommittedPublicId !== metadata.publicId &&
    isValidProfileImagePublicIdForUid(previousCommittedPublicId, authUid)
  ) {
    const prevCleanup = await cleanupCloudinaryAsset(previousCommittedPublicId, 'replaced', idToken);
    if (!prevCleanup.ok && !cleanupWarning) {
      cleanupWarning = 'Your new photo is active, though old asset cleanup is still pending.';
    }
  }

  return {
    success: true,
    stage: 'success',
    metadata,
    stats: {
      prepDurationMs: prepared.prepDurationMs,
      uploadDurationMs,
      firestoreDurationMs,
      totalDurationMs: Math.round(nowMs() - totalStart),
      optimizedBytes: prepared.bytes,
    },
    cleanupWarning,
  };
}

export const uploadStudentProfileImage = uploadProfileImage;

/**
 * Queues a profile photo upload to Cloudinary + Firestore completely in the background
 * after the editor closes, immediately showing the cropped .webp locally and reverting cleanly on failure.
 */
export function enqueueBackgroundProfileImageUpload(params: {
  prepared: PreparedAvatarResult;
  uid: string;
  previousProfileImage?: ProfileImageMetadata | null;
  portalContext?: AvatarPortalContext;
  displayName?: string;
  department?: string;
  onOptimisticApplied?: (optimisticMetadata: ProfileImageMetadata) => void;
  onCommitted?: (metadata: ProfileImageMetadata, cleanupWarning?: string) => void;
  onReverted?: (previousMetadata: ProfileImageMetadata | null, errorMessage: string) => void;
}): { operationId: number; optimisticMetadata: ProfileImageMetadata } {
  const cleanUid = (params.uid || auth?.currentUser?.uid || '').trim();
  const previousMeta = params.previousProfileImage ?? null;
  const optimisticVersion = Math.max(Date.now(), (previousMeta?.version || 0) + 1);

  if (!cleanUid) {
    throw new Error('You must be signed in to update your profile photo.');
  }

  const targetIds = buildProfileImageCloudinaryTarget(cleanUid, optimisticVersion);
  const optimisticMetadata: ProfileImageMetadata = {
    publicId: targetIds.fullPublicId,
    assetId: `pending_${optimisticVersion}`,
    version: optimisticVersion,
    format: params.prepared.format,
    bytes: params.prepared.bytes,
    storageProvider: 'cloudinary',
    updatedAt: new Date().toISOString(),
  };

  // Supersede any earlier active background upload for this account
  const prevController = activeUploadControllers.get(cleanUid);
  if (prevController) {
    try {
      prevController.abort();
    } catch {}
  }

  const controller = new AbortController();
  activeUploadControllers.set(cleanUid, controller);

  const nextOpSeq = (latestOpSeqByUid.get(cleanUid) || 0) + 1;
  latestOpSeqByUid.set(cleanUid, nextOpSeq);

  const prevOptimistic = optimisticAvatarMap.get(cleanUid);
  let optimisticUrl = '';
  try {
    optimisticUrl = URL.createObjectURL(params.prepared.blob);
    optimisticAvatarMap.set(cleanUid, {
      objectUrl: optimisticUrl,
      version: optimisticVersion,
      publicId: targetIds.fullPublicId,
      opSeq: nextOpSeq,
      previousProfileImage: previousMeta,
    });
  } catch {}
  if (prevOptimistic?.objectUrl) {
    try {
      URL.revokeObjectURL(prevOptimistic.objectUrl);
    } catch {}
  }

  // Apply optimistic UI immediately across all portals and mounted avatars
  params.onOptimisticApplied?.(optimisticMetadata);
  emitProfileImageSync({
    uid: cleanUid,
    profileImage: optimisticMetadata,
    isOptimistic: true,
  });
  notifyAvatarSubscribers();

  // Execute CDN signature, Cloudinary upload, and Firestore commit in background
  void (async () => {
    try {
      const res = await uploadProfileImage(params.prepared, cleanUid, {
        previousProfileImage: previousMeta,
        portalContext: params.portalContext,
        displayName: params.displayName,
        department: params.department,
        fixedVersion: optimisticVersion,
        signal: controller.signal,
      });

      const isCurrentOp = latestOpSeqByUid.get(cleanUid) === nextOpSeq;
      const isSignedOutOrSwitched = Boolean(auth?.currentUser?.uid && auth.currentUser.uid !== cleanUid);

      if (!isCurrentOp || controller.signal.aborted || isSignedOutOrSwitched) {
        return;
      }

      if (res.success && res.metadata) {
        activeUploadControllers.delete(cleanUid);
        const currentOpt = optimisticAvatarMap.get(cleanUid);
        if (currentOpt && currentOpt.opSeq === nextOpSeq) {
          optimisticAvatarMap.delete(cleanUid);
          try {
            URL.revokeObjectURL(currentOpt.objectUrl);
          } catch {}
        }

        params.onCommitted?.(res.metadata, res.cleanupWarning);
        emitProfileImageSync({
          uid: cleanUid,
          profileImage: res.metadata,
          isOptimistic: false,
          cleanupWarning: res.cleanupWarning,
        });
        notifyAvatarSubscribers();
        emitBackgroundNotice({
          id: `notice_${cleanUid}_${nextOpSeq}`,
          uid: cleanUid,
          status: 'success',
          message: res.cleanupWarning || 'Profile photo updated.',
          createdAt: Date.now(),
        });
        return;
      }

      // Background upload failed -> revert optimistic preview cleanly
      activeUploadControllers.delete(cleanUid);
      const currentOpt = optimisticAvatarMap.get(cleanUid);
      if (currentOpt && currentOpt.opSeq === nextOpSeq) {
        optimisticAvatarMap.delete(cleanUid);
        try {
          URL.revokeObjectURL(currentOpt.objectUrl);
        } catch {}
      }

      const errorMessage =
        res.error || 'Could not upload profile photo. Your previous photo was restored.';
      params.onReverted?.(previousMeta, errorMessage);
      emitProfileImageSync({
        uid: cleanUid,
        profileImage: previousMeta,
        isOptimistic: false,
        reverted: true,
      });
      notifyAvatarSubscribers();
      emitBackgroundNotice({
        id: `notice_${cleanUid}_${nextOpSeq}`,
        uid: cleanUid,
        status: 'error',
        message: errorMessage,
        createdAt: Date.now(),
      });
    } catch (err: any) {
      if (latestOpSeqByUid.get(cleanUid) !== nextOpSeq || controller.signal.aborted) {
        return;
      }
      activeUploadControllers.delete(cleanUid);
      const currentOpt = optimisticAvatarMap.get(cleanUid);
      if (currentOpt && currentOpt.opSeq === nextOpSeq) {
        optimisticAvatarMap.delete(cleanUid);
        try {
          URL.revokeObjectURL(currentOpt.objectUrl);
        } catch {}
      }
      const errorMessage =
        err?.message || 'Could not upload profile photo. Your previous photo was restored.';
      params.onReverted?.(previousMeta, errorMessage);
      emitProfileImageSync({
        uid: cleanUid,
        profileImage: previousMeta,
        isOptimistic: false,
        reverted: true,
      });
      notifyAvatarSubscribers();
      emitBackgroundNotice({
        id: `notice_${cleanUid}_${nextOpSeq}`,
        uid: cleanUid,
        status: 'error',
        message: errorMessage,
        createdAt: Date.now(),
      });
    }
  })();

  return { operationId: nextOpSeq, optimisticMetadata };
}

/**
 * Clears the user's profile photo metadata in Firestore first,
 * syncs teacherProfiles/{uid} best-effort for faculty accounts, invalidates local ObjectURL cache,
 * and destroys the removed Cloudinary asset best-effort.
 */
export async function removeProfileImage(params: {
  previousProfileImage?: ProfileImageMetadata | null;
  portalContext?: AvatarPortalContext;
  displayName?: string;
}): Promise<RemoveProfileImageResult> {
  const liveAuthUser = auth?.currentUser || (await waitForAuthReadiness(2500));
  if (!liveAuthUser?.uid) {
    return {
      success: false,
      error: 'You must be signed in to remove your profile photo.',
    };
  }

  if (!db) {
    return {
      success: false,
      error: 'Database service is not initialized.',
    };
  }

  const authUid = liveAuthUser.uid;
  const activeCtrl = activeUploadControllers.get(authUid);
  if (activeCtrl) {
    try {
      activeCtrl.abort();
    } catch {}
    activeUploadControllers.delete(authUid);
  }
  latestOpSeqByUid.set(authUid, (latestOpSeqByUid.get(authUid) || 0) + 1);
  const optEntry = optimisticAvatarMap.get(authUid);
  if (optEntry) {
    optimisticAvatarMap.delete(authUid);
    try {
      URL.revokeObjectURL(optEntry.objectUrl);
    } catch {}
  }

  const userDocRef = doc(db, 'users', authUid);
  let targetPublicId = params.previousProfileImage?.publicId || null;
  let isTeacherAccount = params.portalContext === 'teacher_portal';
  let resolvedName =
    params.displayName?.trim() || String(liveAuthUser.displayName || 'Faculty Instructor').trim();
  let resolvedTeacherStatus: 'active' | 'revoked' | 'none' = 'active';

  try {
    await withTimeout(
      runTransaction(db, async (tx) => {
        const snap = await tx.get(userDocRef);
        const existingData = snap.exists() ? snap.data() : null;
        const existing = existingData?.profileImage as ProfileImageMetadata | null | undefined;
        if (existing?.publicId) {
          targetPublicId = existing.publicId;
        }
        if (existingData) {
          isTeacherAccount =
            isTeacherAccount ||
            existingData.role === 'teacher' ||
            (Array.isArray(existingData.roles) && existingData.roles.includes('teacher')) ||
            existingData.teacherStatus === 'active';
          resolvedName =
            params.displayName?.trim() ||
            String(existingData.name || liveAuthUser.displayName || 'Faculty Instructor').trim();
          resolvedTeacherStatus =
            existingData.teacherStatus === 'revoked' ? 'revoked' : 'active';
        }
        if (snap.exists()) {
          tx.update(userDocRef, {
            profileImage: null,
            avatarUrl: deleteField(),
            updatedAt: serverTimestamp(),
          });
        }
      }),
      FIRESTORE_TIMEOUT_MS,
      'Removing profile photo timed out. Please try again.'
    );

    await syncEmailMirrorIfPresent(liveAuthUser.email || undefined, {
      profileImage: null,
      avatarUrl: deleteField(),
      updatedAt: serverTimestamp(),
    });
  } catch (err: any) {
    console.error(
      '[ProfileImageService] Firestore profile remove failed:',
      err?.code || '',
      err?.message || err
    );
    return {
      success: false,
      error: err?.message || 'Failed to clear profile image metadata. Please try again.',
    };
  }

  let cleanupWarning: string | undefined;
  if (isTeacherAccount) {
    const dirSync = await syncTeacherProfileDirectory({
      authUid,
      metadata: null,
      displayName: resolvedName,
      teacherStatus: resolvedTeacherStatus,
    });
    if (!dirSync.synced && dirSync.warning) {
      cleanupWarning = dirSync.warning.replace('saved', 'removed');
    }
  }

  invalidateProfileImageCacheForUid(authUid);
  emitProfileImageSync({
    uid: authUid,
    profileImage: null,
    isOptimistic: false,
  });
  notifyAvatarSubscribers();

  if (targetPublicId && isValidProfileImagePublicIdForUid(targetPublicId, authUid)) {
    try {
      const idToken = await liveAuthUser.getIdToken();
      const delRes = await cleanupCloudinaryAsset(targetPublicId, 'removed', idToken);
      if (!delRes.ok && !cleanupWarning) {
        cleanupWarning = 'Default avatar restored, though Cloudinary asset cleanup is pending.';
      }
    } catch {
      if (!cleanupWarning) {
        cleanupWarning = 'Default avatar restored, though Cloudinary asset cleanup is pending.';
      }
    }
  }

  return {
    success: true,
    cleanupWarning,
  };
}

export const removeStudentProfileImage = removeProfileImage;

/**
 * Retrieves an authorized private profile image via optimistic cache, scoped memory cache,
 * scoped IndexedDB persistent cache (for installed PWA & offline continuity), or our
 * RBAC-enforced Cloudinary proxy after ensuring Firebase Auth has finished hydrating.
 */
export async function resolveAuthorizedAvatarUrl(params: {
  viewer: Partial<AdminUser> | null | undefined;
  target: {
    uid?: string;
    id?: string;
    email?: string;
    assignedClass?: string;
    subjectIds?: string[];
    role?: string;
    roles?: string[];
    teacherStatus?: string;
    profileImage?: ProfileImageMetadata | null;
  };
  portalContext: AvatarPortalContext;
  teacherSubjects?: TeacherScopeSubject[];
  studentScopedSubjects?: TeacherScopeSubject[];
}): Promise<AvatarResolveResult> {
  const { viewer, target, portalContext, teacherSubjects, studentScopedSubjects } = params;

  const viewerKey = viewer?.uid || viewer?.email || viewer?.id || null;
  if (lastAuthenticatedViewerKey && viewerKey && lastAuthenticatedViewerKey !== viewerKey) {
    clearProfileImageCache();
  }
  if (viewerKey) {
    lastAuthenticatedViewerKey = viewerKey;
  }

  const decision = evaluateProfileImageVisibility({
    viewer,
    target,
    portalContext,
    teacherSubjects,
    studentScopedSubjects,
  });

  if (!decision.allowed) {
    return { status: 'denied', url: null };
  }

  const meta = target.profileImage;
  const targetUid =
    target.uid || (meta?.publicId ? extractProfileImageOwnerUid(meta.publicId) : '') || target.id || '';

  // 1. Optimistic local preview for owner while background CDN upload is in flight
  if (decision.reason === 'owner' && targetUid) {
    const optimisticEntry = optimisticAvatarMap.get(targetUid);
    if (optimisticEntry?.objectUrl) {
      return {
        status: 'loaded',
        url: optimisticEntry.objectUrl,
        version: optimisticEntry.version,
      };
    }
  }

  if (!meta?.publicId) {
    return { status: 'empty', url: null };
  }

  if (!targetUid) {
    return { status: 'empty', url: null };
  }

  const scopeViewerUid = (viewer?.uid || auth?.currentUser?.uid || viewer?.id || '').trim() || targetUid;
  const cacheKey = makeCacheKey(scopeViewerUid, targetUid, meta.version || 1, meta.publicId);

  // 2. Fast in-memory ObjectURL cache
  const cached = avatarBlobCache.get(cacheKey);
  if (cached) {
    cached.accessedAt = Date.now();
    return { status: 'loaded', url: cached.objectUrl, version: meta.version };
  }

  const existingPromise = inFlightFetches.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const fetchPromise = (async (): Promise<AvatarResolveResult> => {
    // 3. Persistent scoped IndexedDB blob cache (renders immediately on PWA cold launch / offline)
    const persisted = await readPersistedAvatarBlob(cacheKey);
    if (persisted?.blob && persisted.blob.size > 0) {
      try {
        const persistedUrl = URL.createObjectURL(persisted.blob);
        evictOldestIfNeeded();
        avatarBlobCache.set(cacheKey, {
          objectUrl: persistedUrl,
          version: meta.version || 1,
          publicId: meta.publicId,
          accessedAt: Date.now(),
        });
        return { status: 'loaded', url: persistedUrl, version: meta.version };
      } catch {}
    }

    // 4. Wait for Firebase Auth cold-boot restoration before falling back to error
    const liveAuthUser = auth?.currentUser || (await waitForAuthReadiness(AUTH_READY_WAIT_MS));
    if (!liveAuthUser) {
      return { status: 'error', url: null };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VIEW_FETCH_TIMEOUT_MS);
    try {
      const idToken = await liveAuthUser.getIdToken();
      const url = `/api/profile-image/view/${encodeURIComponent(targetUid)}?v=${encodeURIComponent(
        String(meta.version || 1)
      )}&portal=${encodeURIComponent(portalContext)}`;

      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        return { status: 'denied', url: null };
      }
      if (res.status === 404) {
        return { status: 'empty', url: null };
      }
      if (!res.ok) {
        return { status: 'error', url: null };
      }

      const blob = await res.blob();
      if (!blob || blob.size === 0) {
        return { status: 'error', url: null };
      }

      const objectUrl = URL.createObjectURL(blob);
      evictOldestIfNeeded();
      avatarBlobCache.set(cacheKey, {
        objectUrl,
        version: meta.version || 1,
        publicId: meta.publicId,
        accessedAt: Date.now(),
      });
      invalidateProfileImageCacheForUid(targetUid, cacheKey);

      void writePersistedAvatarBlob({
        cacheKey,
        viewerUid: liveAuthUser.uid || scopeViewerUid,
        targetUid,
        version: meta.version || 1,
        publicId: meta.publicId,
        contentType: blob.type || 'image/webp',
        blob,
        savedAt: Date.now(),
      }).catch(() => {});

      return { status: 'loaded', url: objectUrl, version: meta.version };
    } catch {
      return { status: 'error', url: null };
    } finally {
      clearTimeout(timer);
      inFlightFetches.delete(cacheKey);
    }
  })();

  inFlightFetches.set(cacheKey, fetchPromise);
  return fetchPromise;
}
