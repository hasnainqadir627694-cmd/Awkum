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
 */

export interface SharedSubscriptionOptions {
  /**
   * Milliseconds to keep an idle Firestore listener alive after the last subscriber
   * unsubscribes before tearing it down. Defaults to 3000ms.
   */
  gracePeriodMs?: number;
}

interface SharedChannel<T> {
  listeners: Set<(value: T) => void>;
  hasValue: boolean;
  latestValue: T | undefined;
  teardown: (() => void) | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

const sharedChannels = new Map<string, SharedChannel<any>>();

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
  options?: SharedSubscriptionOptions
): () => void {
  const gracePeriodMs = Math.max(0, options?.gracePeriodMs ?? 3000);
  let channel = sharedChannels.get(key) as SharedChannel<T> | undefined;

  if (!channel) {
    channel = {
      listeners: new Set(),
      hasValue: false,
      latestValue: undefined,
      teardown: null,
      graceTimer: null,
    };
    sharedChannels.set(key, channel);
  }

  // Cancel any pending idle teardown when a new consumer attaches
  if (channel.graceTimer !== null) {
    clearTimeout(channel.graceTimer);
    channel.graceTimer = null;
  }

  channel.listeners.add(onUpdate);

  // Start the single underlying Firestore listener if not already active
  if (!channel.teardown) {
    const activeChannel = channel;
    const emit = (value: T) => {
      activeChannel.hasValue = true;
      activeChannel.latestValue = value;
      for (const listener of Array.from(activeChannel.listeners)) {
        try {
          listener(value);
        } catch {
          // Isolate consumer callback errors from sibling subscribers
        }
      }
    };
    try {
      activeChannel.teardown = subscribeFactory(emit);
    } catch {
      activeChannel.teardown = () => {};
    }
  } else if (channel.hasValue) {
    // Immediately replay the latest cached snapshot to newly attached subscriber
    try {
      onUpdate(channel.latestValue as T);
    } catch {
      // Ignore consumer error during replay
    }
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = sharedChannels.get(key) as SharedChannel<T> | undefined;
    if (!current) return;

    current.listeners.delete(onUpdate);
    if (current.listeners.size > 0) return;

    const cleanupNow = () => {
      const latest = sharedChannels.get(key);
      if (!latest || latest.listeners.size > 0) return;
      if (latest.teardown) {
        try {
          latest.teardown();
        } catch {
          // Ignore teardown errors
        }
      }
      sharedChannels.delete(key);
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
}

const ttlCache = new Map<string, CachedFetchEntry<any>>();
const inflightFetches = new Map<string, Promise<any>>();

/**
 * Bounded TTL cache with in-flight promise deduplication for one-shot metadata reads.
 */
export async function getCachedOrFetch<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs: number = 5 * 60 * 1000
): Promise<T> {
  const now = Date.now();
  const cached = ttlCache.get(key);
  if (cached && cached.expiresAtMs > now) {
    return cached.value as T;
  }

  const inflight = inflightFetches.get(key);
  if (inflight) {
    return inflight as Promise<T>;
  }

  const promise = Promise.resolve()
    .then(() => fetcher())
    .then((value) => {
      ttlCache.set(key, { value, expiresAtMs: Date.now() + Math.max(1000, ttlMs) });
      inflightFetches.delete(key);
      return value;
    })
    .catch((err) => {
      inflightFetches.delete(key);
      throw err;
    });

  inflightFetches.set(key, promise);
  return promise;
}

/**
 * Invalidate cached TTL entries (all entries if no prefix is given).
 */
export function invalidateSharedCache(prefix?: string): void {
  if (!prefix) {
    ttlCache.clear();
    return;
  }
  for (const key of Array.from(ttlCache.keys())) {
    if (key.startsWith(prefix)) {
      ttlCache.delete(key);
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
 * Tear down all active shared subscriptions immediately (primarily for logout or tests).
 */
export function resetAllSharedSubscriptions(): void {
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
  }
  sharedChannels.clear();
  ttlCache.clear();
  inflightFetches.clear();
}
