/**
 * Shared Frontend Firestore Subscription Multiplexer & TTL Metadata Cache
 *
 * Reduces redundant client-side Firestore reads on the Spark tier by:
 * 1. Deduplicating concurrent `onSnapshot` listeners for identical logical keys
 *    across multiple mounted React components/tabs.
 * 2. Replaying the latest cached snapshot immediately to newly mounted subscribers
 *    without opening an extra Firestore listener.
 * 3. Retaining the underlying listener for a short grace period (default 3000ms)
 *    after the last subscriber unmounts so rapid tab switches / React StrictMode
 *    remounts do not close and re-open full collection snapshots.
 * 4. Providing bounded TTL caching for one-shot stable metadata reads.
 * 5. Enforcing strict user-scope isolation: whenever the active authenticated UID
 *    changes or logs out (`setSharedCacheUserScope`), all user-scoped channels and
 *    TTL caches are immediately torn down so cross-user data never leaks on shared devices.
 */

import { recordSharedSubscriptionHit } from './clientFirestoreMetrics';
import { isWithinAcademicHours } from './academicHoursPolicy';

/**
 * Bounded wait for Firebase Auth IndexedDB hydration so cold page refreshes do not
 * attach initial Firestore listeners unauthenticated and fail before auth restores.
 */
export async function waitForFirebaseAuthReady(
  authInstance: { currentUser?: unknown; authStateReady?: () => Promise<void> } | null | undefined,
  timeoutMs = 2500
): Promise<void> {
  if (!authInstance || authInstance.currentUser) return;
  if (typeof authInstance.authStateReady === 'function') {
    try {
      await Promise.race([
        authInstance.authStateReady(),
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(200, timeoutMs))),
      ]);
    } catch {
      // Proceed even if authStateReady rejects in edge runtimes
    }
  }
}

export interface SharedSubscriptionOptions<T = any> {
  /**
   * Milliseconds to keep an idle Firestore listener alive after the last subscriber
   * unsubscribes before tearing it down. Defaults to 3000ms.
   */
  gracePeriodMs?: number;
  /**
   * Marks this subscription as bound to the currently signed-in user session.
   * User-scoped channels are immediately torn down on user switch or logout.
   */
  userScoped?: boolean;
  /**
   * If true, bypasses the academic hours (6 AM - 4 PM) restriction and stays active 24/7
   * (used for critical workflows like teacher invitations, document sync, and registration).
   */
  exemptFromAcademicHours?: boolean;
  /**
   * Optional bounded one-shot Firestore reader executed ONCE per session/TTL window when
   * real-time listeners are paused outside academic hours (e.g., after 4:00 PM).
   */
  fetchOnce?: () => Promise<T>;
  /**
   * Deduplication TTL for off-hours `fetchOnce` across tab switches/remounts.
   * Defaults to 2 minutes (120_000ms).
   */
  fetchOnceTtlMs?: number;
  /**
   * Whether emitted values should be persisted to local storage for instant off-hours /
   * reload hydration. Defaults to true when storage is available.
   */
  persistSnapshot?: boolean;
  /**
   * Delivery strategy for this channel during academic hours:
   * - 'live' (default): subscribes to real-time `onSnapshot` via `subscribeFactory`
   * - 'cached_ttl': fetches once via `fetchOnce` + TTL cache and only refreshes on TTL expiry or manual invalidation
   */
  mode?: 'live' | 'cached_ttl';
  /**
   * If true, pauses active live listeners after the browser tab stays hidden continuously
   * for `hiddenPauseDelayMs` (default 120_000 ms) and automatically re-subscribes on return.
   */
  pauseOnHidden?: boolean;
  /**
   * Delay in ms after `document.visibilityState === 'hidden'` before pausing eligible listeners.
   */
  hiddenPauseDelayMs?: number;
  /**
   * Optional telemetry metadata (strictly PII-free: collection/label/source only).
   */
  metrics?: {
    collection: string;
    label: string;
    source: string;
  };
}

interface SharedChannel<T> {
  logicalKey: string;
  listeners: Set<(value: T) => void>;
  hasValue: boolean;
  latestValue: T | undefined;
  teardown: (() => void) | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  userScoped: boolean;
  ownerScopeUid: string | null;
  persistSnapshot: boolean;
  mode: 'live' | 'cached_ttl';
  pauseOnHidden: boolean;
  pausedByVisibility: boolean;
  subscribeFactory?: (emit: (value: T) => void) => () => void;
  fetchOnce?: () => Promise<T>;
  fetchOnceTtlMs: number;
  emit?: (value: T) => void;
  metrics?: {
    collection: string;
    label: string;
    source: string;
  };
}

const SHARED_SNAPSHOT_STORAGE_PREFIX = 'awkum_shared_snap_v1::';
const SHARED_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SHARED_SNAPSHOT_MAX_BYTES = 450_000;
const DEFAULT_OFFHOURS_FETCH_TTL_MS = 2 * 60 * 1000;

interface StorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

function getStorageAdapter(): StorageAdapter | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage environments
  }
  try {
    const g = globalThis as { localStorage?: StorageAdapter };
    if (g && g.localStorage && typeof g.localStorage.getItem === 'function') {
      return g.localStorage;
    }
  } catch {
    // Ignore
  }
  return null;
}

function hashCacheSegment(input: string): string {
  // Deterministic 64-bit split FNV-1a hex digest so raw UIDs/keys are never stored as plain strings
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

function buildPersistedSnapshotKey(logicalKey: string, scopeUid: string | null): string {
  const scopeTag = scopeUid ? `u_${hashCacheSegment(scopeUid)}` : 'anon';
  const keyTag = hashCacheSegment(logicalKey);
  return `${SHARED_SNAPSHOT_STORAGE_PREFIX}${scopeTag}::${keyTag}`;
}

function readPersistedChannelSnapshot<T>(
  logicalKey: string,
  scopeUid: string | null
): { found: true; value: T } | { found: false } {
  const storage = getStorageAdapter();
  if (!storage) return { found: false };
  const storageKey = buildPersistedSnapshotKey(logicalKey, scopeUid);
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return { found: false };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !('data' in parsed)) {
      storage.removeItem(storageKey);
      return { found: false };
    }
    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || Date.now() - savedAt > SHARED_SNAPSHOT_MAX_AGE_MS) {
      storage.removeItem(storageKey);
      return { found: false };
    }
    return { found: true, value: parsed.data as T };
  } catch {
    try {
      storage.removeItem(storageKey);
    } catch {
      // Ignore cleanup error
    }
    return { found: false };
  }
}

function writePersistedChannelSnapshot<T>(
  logicalKey: string,
  scopeUid: string | null,
  value: T
): void {
  const storage = getStorageAdapter();
  if (!storage) return;
  const storageKey = buildPersistedSnapshotKey(logicalKey, scopeUid);
  try {
    const serialized = JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      data: value,
    });
    if (!serialized || serialized.length > SHARED_SNAPSHOT_MAX_BYTES) {
      return;
    }
    storage.setItem(storageKey, serialized);
  } catch {
    // Quota full or unserializable payload — non-fatal
  }
}

export function clearPersistedSharedSnapshots(): void {
  const storage = getStorageAdapter();
  if (!storage) return;
  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const toRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(SHARED_SNAPSHOT_STORAGE_PREFIX)) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) {
        storage.removeItem(k);
      }
    }
  } catch {
    // Non-fatal
  }
}

const sharedChannels = new Map<string, SharedChannel<any>>();
let activeUserScopeUid: string | null = null;
let hiddenPauseTimer: ReturnType<typeof setTimeout> | null = null;
let visibilityListenerTarget: Document | null = null;
let visibilityListenerHandler: (() => void) | null = null;
let configuredHiddenPauseDelayMs = 120_000;
const DEFAULT_HIDDEN_PAUSE_DELAY_MS = 120_000;

function pauseEligibleHiddenChannels(): void {
  hiddenPauseTimer = null;
  if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
    return;
  }
  for (const channel of Array.from(sharedChannels.values())) {
    if (!channel.pauseOnHidden || channel.mode === 'cached_ttl' || channel.pausedByVisibility) {
      continue;
    }
    if (channel.teardown) {
      try {
        channel.teardown();
      } catch {
        // Ignore teardown errors when pausing hidden tab
      }
      channel.teardown = null;
      channel.pausedByVisibility = true;
    }
  }
}

function resumeVisibilityPausedChannels(): void {
  if (hiddenPauseTimer !== null) {
    clearTimeout(hiddenPauseTimer);
    hiddenPauseTimer = null;
  }
  for (const [namespacedKey, channel] of Array.from(sharedChannels.entries())) {
    if (!channel.pausedByVisibility) continue;
    channel.pausedByVisibility = false;
    if (channel.listeners.size === 0 || !channel.subscribeFactory || !channel.emit) {
      continue;
    }
    try {
      channel.teardown = channel.subscribeFactory(channel.emit);
    } catch {
      if (sharedChannels.get(namespacedKey) === channel) {
        channel.teardown = () => {};
      }
    }
  }
}

function detachVisibilityCoordinator(): void {
  if (hiddenPauseTimer !== null) {
    clearTimeout(hiddenPauseTimer);
    hiddenPauseTimer = null;
  }
  if (visibilityListenerTarget && visibilityListenerHandler) {
    try {
      visibilityListenerTarget.removeEventListener('visibilitychange', visibilityListenerHandler);
    } catch {
      // Ignore cleanup errors
    }
  }
  visibilityListenerTarget = null;
  visibilityListenerHandler = null;
  configuredHiddenPauseDelayMs = DEFAULT_HIDDEN_PAUSE_DELAY_MS;
}

function ensureVisibilityCoordinator(delayMs?: number): void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return;
  }
  if (typeof delayMs === 'number' && Number.isFinite(delayMs)) {
    configuredHiddenPauseDelayMs = Math.max(0, delayMs);
  }
  if (visibilityListenerTarget === document && visibilityListenerHandler) {
    return;
  }
  detachVisibilityCoordinator();
  if (typeof delayMs === 'number' && Number.isFinite(delayMs)) {
    configuredHiddenPauseDelayMs = Math.max(0, delayMs);
  }
  const targetDoc = document;
  const handler = () => {
    if (targetDoc.visibilityState === 'hidden') {
      const hasPausable = Array.from(sharedChannels.values()).some(
        (ch) => ch.pauseOnHidden && ch.mode !== 'cached_ttl' && ch.teardown !== null
      );
      if (!hasPausable) return;
      if (hiddenPauseTimer !== null) clearTimeout(hiddenPauseTimer);
      hiddenPauseTimer = setTimeout(pauseEligibleHiddenChannels, configuredHiddenPauseDelayMs);
    } else if (targetDoc.visibilityState === 'visible') {
      resumeVisibilityPausedChannels();
    }
  };
  targetDoc.addEventListener('visibilitychange', handler);
  visibilityListenerTarget = targetDoc;
  visibilityListenerHandler = handler;
}

/**
 * Updates the active authenticated user scope for the shared frontend cache.
 * When switching accounts or logging out, immediately tears down all user-scoped
 * subscriptions and clears all TTL cache entries to prevent cross-account leakage.
 */
export function setSharedCacheUserScope(uid: string | null | undefined): boolean {
  const normalized = uid ? String(uid).trim() : null;
  const changed = activeUserScopeUid !== normalized;
  if (!changed) {
    return false;
  }

  const hadPreviousUser = activeUserScopeUid !== null;
  activeUserScopeUid = normalized;

  if (hiddenPauseTimer !== null && normalized === null) {
    clearTimeout(hiddenPauseTimer);
    hiddenPauseTimer = null;
  }

  // On logout (normalized === null) or account switch (user A -> user B),
  // purge all user-scoped channels, TTL caches, and persisted snapshots immediately.
  if (normalized === null || hadPreviousUser) {
    for (const [key, channel] of Array.from(sharedChannels.entries())) {
      if (channel.userScoped || normalized === null || channel.ownerScopeUid !== normalized) {
        if (channel.graceTimer !== null) {
          clearTimeout(channel.graceTimer);
        }
        if (channel.teardown) {
          try {
            channel.teardown();
          } catch {
            // Ignore teardown errors during auth transition
          }
        }
        channel.pausedByVisibility = false;
        sharedChannels.delete(key);
      }
    }
    ttlCache.clear();
    inflightFetches.clear();
    clearPersistedSharedSnapshots();
  }

  return true;
}

export function getSharedCacheUserScope(): string | null {
  return activeUserScopeUid;
}

/**
 * Subscribe to a deduplicated live channel identified by `key`.
 * Only ONE underlying `subscribeFactory` is active per key across all mounted
 * consumers; every subscriber receives immediate replay of the last known value
 * plus all future live updates.
 */
export function createSharedSubscription<T>(
  key: string,
  subscribeFactory: (emit: (value: T) => void) => () => void,
  onUpdate: (value: T) => void,
  options?: SharedSubscriptionOptions<T>
): () => void {
  const gracePeriodMs = Math.max(0, options?.gracePeriodMs ?? 3000);
  const isUserScoped = Boolean(options?.userScoped);
  const persistSnapshot = options?.persistSnapshot !== false;
  const mode: 'live' | 'cached_ttl' = options?.mode === 'cached_ttl' ? 'cached_ttl' : 'live';
  const pauseOnHidden = Boolean(options?.pauseOnHidden && mode === 'live');
  const fetchOnceTtlMs = Math.max(
    1000,
    options?.fetchOnceTtlMs ?? (mode === 'cached_ttl' ? 12 * 60 * 1000 : DEFAULT_OFFHOURS_FETCH_TTL_MS)
  );
  const scopeUidAtSubscribe = activeUserScopeUid;
  const namespacedKey = isUserScoped && scopeUidAtSubscribe ? `u:${scopeUidAtSubscribe}:${key}` : key;
  let channel = sharedChannels.get(namespacedKey) as SharedChannel<T> | undefined;

  if (pauseOnHidden) {
    ensureVisibilityCoordinator(options?.hiddenPauseDelayMs);
  }

  if (!channel) {
    channel = {
      logicalKey: key,
      listeners: new Set(),
      hasValue: false,
      latestValue: undefined,
      teardown: null,
      graceTimer: null,
      userScoped: isUserScoped,
      ownerScopeUid: scopeUidAtSubscribe,
      persistSnapshot,
      mode,
      pauseOnHidden,
      pausedByVisibility: false,
      subscribeFactory,
      fetchOnce: options?.fetchOnce,
      fetchOnceTtlMs,
      metrics: options?.metrics,
    };
    if (persistSnapshot) {
      const persisted = readPersistedChannelSnapshot<T>(key, scopeUidAtSubscribe);
      if (persisted.found) {
        channel.hasValue = true;
        channel.latestValue = persisted.value;
      }
    }
    sharedChannels.set(namespacedKey, channel);
  } else {
    channel.mode = mode;
    channel.pauseOnHidden = channel.pauseOnHidden || pauseOnHidden;
    if (options?.fetchOnce) {
      channel.fetchOnce = options.fetchOnce;
      channel.fetchOnceTtlMs = fetchOnceTtlMs;
    }
    channel.subscribeFactory = subscribeFactory;
  }

  // Cancel any pending idle teardown when a new consumer attaches
  if (channel.graceTimer !== null) {
    clearTimeout(channel.graceTimer);
    channel.graceTimer = null;
  }

  channel.listeners.add(onUpdate);

  const runCachedFetch = (activeChannel: SharedChannel<T>, emitFn: (v: T) => void, cacheKeyPrefix: string) => {
    if (typeof activeChannel.fetchOnce !== 'function') return;
    const ttlFetchKey = `${cacheKeyPrefix}:${key}`;
    void getCachedOrFetch<T>(ttlFetchKey, activeChannel.fetchOnce, activeChannel.fetchOnceTtlMs)
      .then((freshValue) => {
        if (activeUserScopeUid !== scopeUidAtSubscribe) return;
        if (activeChannel.persistSnapshot) {
          writePersistedChannelSnapshot(key, activeChannel.ownerScopeUid, freshValue);
        }
        if (sharedChannels.get(namespacedKey) === activeChannel) {
          emitFn(freshValue);
        }
      })
      .catch(() => {
        // Keep hydrated persistent snapshot intact if offline or transient error occurs
      });
  };

  // Start the single underlying Firestore listener or TTL fetch if not already active
  if (!channel.teardown && !channel.pausedByVisibility) {
    if (channel.hasValue) {
      // Synchronously hydrate subscriber from persisted snapshot before any async fetch completes
      try {
        onUpdate(channel.latestValue as T);
      } catch {
        // Ignore consumer error during initial hydration
      }
    }

    const activeChannel = channel;
    const emit = (value: T) => {
      // Ignore late emissions if channel was already invalidated/replaced on user switch
      if (sharedChannels.get(namespacedKey) !== activeChannel) return;
      activeChannel.hasValue = true;
      activeChannel.latestValue = value;
      if (activeChannel.persistSnapshot) {
        writePersistedChannelSnapshot(key, activeChannel.ownerScopeUid, value);
      }
      for (const listener of Array.from(activeChannel.listeners)) {
        try {
          listener(value);
        } catch {
          // Isolate consumer callback errors from sibling subscribers
        }
      }
    };
    activeChannel.emit = emit;

    try {
      const isExempt = Boolean(
        options?.exemptFromAcademicHours ||
        activeChannel.metrics?.collection === 'subjectInvitations' ||
        activeChannel.metrics?.collection === 'academicClasses' ||
        activeChannel.metrics?.collection === 'sections' ||
        activeChannel.metrics?.collection === 'scheduleOverrides' ||
        namespacedKey.includes('academicClasses') ||
        namespacedKey.includes('sections') ||
        namespacedKey.includes('subjectInvitations') ||
        namespacedKey.includes('scheduleOverrides')
      );
      if (mode === 'cached_ttl' && typeof activeChannel.fetchOnce === 'function') {
        activeChannel.teardown = () => {};
        runCachedFetch(activeChannel, emit, 'cached_fetch');
      } else if (!isExempt && !isWithinAcademicHours()) {
        activeChannel.teardown = () => {};
        runCachedFetch(activeChannel, emit, 'offhours_fetch');
      } else {
        activeChannel.teardown = subscribeFactory(emit);
      }
    } catch {
      activeChannel.teardown = () => {};
    }
  } else {
    // Deduplicated reuse of an existing Firestore listener or active cached_ttl channel
    if (options?.metrics || channel.metrics) {
      const m = options?.metrics || channel.metrics!;
      recordSharedSubscriptionHit({
        collection: m.collection,
        label: m.label,
        source: m.source,
      });
    }
    if (channel.hasValue) {
      // Immediately replay the latest cached snapshot to newly attached subscriber
      try {
        onUpdate(channel.latestValue as T);
      } catch {
        // Ignore consumer error during replay
      }
    }
    // If cached_ttl TTL expired while a subscriber kept or re-joined the channel, refresh cleanly
    if (mode === 'cached_ttl' && channel.emit && typeof channel.fetchOnce === 'function') {
      runCachedFetch(channel, channel.emit, 'cached_fetch');
    } else if (
      channel.pausedByVisibility &&
      (typeof document === 'undefined' || document.visibilityState === 'visible')
    ) {
      channel.pausedByVisibility = false;
      if (channel.subscribeFactory && channel.emit) {
        try {
          channel.teardown = channel.subscribeFactory(channel.emit);
        } catch {
          channel.teardown = () => {};
        }
      }
    }
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = sharedChannels.get(namespacedKey) as SharedChannel<T> | undefined;
    if (!current) return;

    current.listeners.delete(onUpdate);
    if (current.listeners.size > 0) return;

    const cleanupNow = () => {
      const latest = sharedChannels.get(namespacedKey);
      if (!latest || latest.listeners.size > 0) return;
      latest.pausedByVisibility = false;
      if (latest.teardown) {
        try {
          latest.teardown();
        } catch {
          // Ignore teardown errors
        }
      }
      sharedChannels.delete(namespacedKey);
    };

    if (gracePeriodMs === 0) {
      cleanupNow();
    } else {
      current.graceTimer = setTimeout(cleanupNow, gracePeriodMs);
    }
  };
}

interface CachedFetchEntry<T> {
  value: T;
  expiresAtMs: number;
  ownerScopeUid: string | null;
}

const ttlCache = new Map<string, CachedFetchEntry<any>>();
const inflightFetches = new Map<string, Promise<any>>();

/**
 * Bounded TTL cache with in-flight promise deduplication for one-shot metadata reads.
 * Entries are tagged with the active user scope so switching users never returns stale
 * cross-user results.
 */
export async function getCachedOrFetch<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs: number = 5 * 60 * 1000
): Promise<T> {
  const now = Date.now();
  const scopeAtStart = activeUserScopeUid;
  const scopedKey = scopeAtStart ? `u:${scopeAtStart}:${key}` : key;
  const cached = ttlCache.get(scopedKey);
  if (cached && cached.expiresAtMs > now && cached.ownerScopeUid === scopeAtStart) {
    return cached.value as T;
  }

  const inflight = inflightFetches.get(scopedKey);
  if (inflight) {
    return inflight as Promise<T>;
  }

  const promise = Promise.resolve()
    .then(() => fetcher())
    .then((value) => {
      if (activeUserScopeUid === scopeAtStart) {
        ttlCache.set(scopedKey, {
          value,
          expiresAtMs: Date.now() + Math.max(1000, ttlMs),
          ownerScopeUid: scopeAtStart,
        });
      }
      inflightFetches.delete(scopedKey);
      return value;
    })
    .catch((err) => {
      inflightFetches.delete(scopedKey);
      throw err;
    });

  inflightFetches.set(scopedKey, promise);
  return promise;
}

/**
 * Invalidates cached TTL entries (all entries if no prefix is given).
 */
export function invalidateSharedCache(prefix?: string): void {
  if (!prefix) {
    ttlCache.clear();
    return;
  }
  const scopedPrefix = activeUserScopeUid ? `u:${activeUserScopeUid}:${prefix}` : prefix;
  for (const key of Array.from(ttlCache.keys())) {
    if (key.startsWith(prefix) || key.startsWith(scopedPrefix)) {
      ttlCache.delete(key);
    }
  }
}

/**
 * Invalidates cached_ttl / offhours channels matching `logicalKeyPrefix` and triggers
 * an immediate background refresh for any channel that currently has mounted listeners.
 */
export function invalidateSharedChannels(
  logicalKeyPrefix: string,
  options?: { refetchActive?: boolean }
): void {
  const cleanPrefix = String(logicalKeyPrefix || '').trim();
  if (!cleanPrefix) return;

  const scopePrefix = activeUserScopeUid ? `u:${activeUserScopeUid}:` : '';
  const ttlPrefixes = [
    `cached_fetch:${cleanPrefix}`,
    `offhours_fetch:${cleanPrefix}`,
    `${scopePrefix}cached_fetch:${cleanPrefix}`,
    `${scopePrefix}offhours_fetch:${cleanPrefix}`,
  ];
  for (const key of Array.from(ttlCache.keys())) {
    if (ttlPrefixes.some((p) => key.startsWith(p))) {
      ttlCache.delete(key);
    }
  }

  for (const [namespacedKey, channel] of Array.from(sharedChannels.entries())) {
    if (!channel.logicalKey.startsWith(cleanPrefix)) continue;

    const rawCachedKey = `cached_fetch:${channel.logicalKey}`;
    const rawOffhoursKey = `offhours_fetch:${channel.logicalKey}`;
    const scopePrefix = activeUserScopeUid ? `u:${activeUserScopeUid}:` : '';
    ttlCache.delete(`${scopePrefix}${rawCachedKey}`);
    ttlCache.delete(`${scopePrefix}${rawOffhoursKey}`);
    ttlCache.delete(rawCachedKey);
    ttlCache.delete(rawOffhoursKey);
    ttlCache.delete(`cached_fetch:${namespacedKey}`);
    ttlCache.delete(`offhours_fetch:${namespacedKey}`);

    const fetchFn = channel.fetchOnce;
    if (
      options?.refetchActive !== false &&
      channel.listeners.size > 0 &&
      typeof fetchFn === 'function' &&
      channel.emit
    ) {
      const targetChannel = channel;
      const emitFn = channel.emit;
      const scopeAtCall = targetChannel.ownerScopeUid;
      void getCachedOrFetch(
        rawCachedKey,
        fetchFn,
        targetChannel.fetchOnceTtlMs
      )
        .then((freshValue) => {
          if (sharedChannels.get(namespacedKey) !== targetChannel) return;
          if (targetChannel.persistSnapshot) {
            writePersistedChannelSnapshot(targetChannel.logicalKey, scopeAtCall, freshValue);
          }
          emitFn(freshValue);
        })
        .catch(() => {
          // Non-fatal; existing channel state remains intact
        });
    }
  }
}

/**
 * Diagnostic helper (primarily for automated tests) reporting active multiplexed listener counts.
 */
export function getActiveSharedSubscriptionCount(): number {
  return sharedChannels.size;
}

/**
 * Diagnostic helper returning the logical keys of currently active shared channels.
 */
export function getActiveSharedSubscriptionKeys(): string[] {
  return Array.from(sharedChannels.keys());
}

/**
 * Tear down all active shared subscriptions immediately (primarily for logout or tests).
 */
export function resetAllSharedSubscriptions(options?: { clearPersisted?: boolean }): void {
  detachVisibilityCoordinator();
  for (const channel of Array.from(sharedChannels.values())) {
    if (channel.graceTimer !== null) {
      clearTimeout(channel.graceTimer);
    }
    if (channel.teardown) {
      try {
        channel.teardown();
      } catch {
        // Ignore
      }
    }
    channel.pausedByVisibility = false;
  }
  sharedChannels.clear();
  ttlCache.clear();
  inflightFetches.clear();
  if (options?.clearPersisted) {
    clearPersistedSharedSnapshots();
  }
}
