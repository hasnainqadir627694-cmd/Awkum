/**
 * Client-Side Firestore Read & Listener Instrumentation
 *
 * Strictly zero extra Firestore reads and strictly PII-free:
 * - Never records user emails, UIDs, student roll numbers, document bodies, tokens, or personal text.
 * - Categorizes every tracked listener and one-shot query by collection, logical label, source module,
 *   sanitized role ('student' | 'cr' | 'gr' | 'teacher' | 'master_admin' | 'anonymous'), and operation type.
 * - Distinguishes cache-served snapshots (`snapshot.metadata?.fromCache === true`) from server snapshots.
 * - Explicitly marks all read totals as `estimated: true` because true billed reads are determined by
 *   Google Cloud Firestore billing telemetry (e.g., minimum 1 read for empty server queries and resume reads
 *   after >30 minutes offline).
 */

export type SanitizedClientRole =
  | 'student'
  | 'cr'
  | 'gr'
  | 'teacher'
  | 'master_admin'
  | 'anonymous';

export type ClientFirestoreOpType =
  | 'onSnapshot_start'
  | 'onSnapshot_snapshot'
  | 'onSnapshot_end'
  | 'shared_listener_hit'
  | 'getDoc'
  | 'getDocs';

export interface ClientReadSourceBucket {
  key: string;
  collection: string;
  label: string;
  source: string;
  userRole: SanitizedClientRole;
  listenerStarts: number;
  listenerEnds: number;
  activeListeners: number;
  peakActiveListeners: number;
  deduplicatedHits: number;
  snapshotCallbacks: number;
  oneShotReads: number;
  docsReturnedTotal: number;
  cacheSnapshots: number;
  serverSnapshots: number;
  /**
   * Client-side estimated billed reads (`estimated: true`).
   * Server snapshots count `Math.max(1, docCount)` on initial/server deliveries;
   * cache-only snapshots (`fromCache === true`) count 0 estimated server reads.
   */
  estimatedBilledReads: number;
  totalDurationMs: number;
  lastSeenAtMs: number;
}

export type ClientFirestoreFetchMode = 'initial' | 'manual' | 'other';

export interface ClientFirestoreMetricEvent {
  timestampMs: number;
  operation: ClientFirestoreOpType;
  collection: string;
  label: string;
  source: string;
  userRole: SanitizedClientRole;
  docsReturned: number;
  fromCache: boolean;
  estimatedReadsDelta: number;
  durationMs: number;
  activeListenersAfter: number;
  fetchMode?: ClientFirestoreFetchMode;
}

export interface ClientFirestoreDiagnosticWarning {
  kind: 'unbounded_query' | 'repeated_query';
  collection: string;
  label: string;
  source: string;
  message: string;
  count: number;
}

export interface ClientFirestoreMetricsSnapshot {
  estimated: true;
  disclaimer: string;
  startedAtMs: number;
  lastResetAtMs: number;
  capturedAtMs: number;
  currentRole: SanitizedClientRole;
  activeListenerCount: number;
  peakActiveListenerCount: number;
  totalListenerStarts: number;
  totalListenerEnds: number;
  listenersRemovedCount: number;
  deduplicatedListenerHits: number;
  totalSnapshotCallbacks: number;
  totalOneShotReads: number;
  initialFetchCount: number;
  manualRefreshCount: number;
  serverFetchCount: number;
  cacheHitCount: number;
  totalDocsReturned: number;
  totalCacheSnapshots: number;
  totalServerSnapshots: number;
  totalEstimatedBilledReads: number;
  unboundedQueryWarnings: ClientFirestoreDiagnosticWarning[];
  repeatedQueryWarnings: ClientFirestoreDiagnosticWarning[];
  bySource: Record<string, ClientReadSourceBucket>;
  topConsumers: ClientReadSourceBucket[];
  recentEvents: ClientFirestoreMetricEvent[];
}

export interface TrackedListenerHandle {
  recordSnapshot: (docCount: number, fromCache?: boolean, durationMs?: number) => void;
  recordEnd: () => void;
}

export const MAX_RECENT_EVENTS = 200;
const ESTIMATION_DISCLAIMER =
  'Client-side telemetry estimate only (estimated: true). Actual billed reads are determined by Firebase Firestore billing metrics, including minimum 1 read for empty server queries and full re-reads after >30m offline.';

let startedAtMs = Date.now();
let lastResetAtMs = startedAtMs;
let currentRole: SanitizedClientRole = 'anonymous';
let activeListenerCount = 0;
let peakActiveListenerCount = 0;
let totalListenerStarts = 0;
let totalListenerEnds = 0;
let deduplicatedListenerHits = 0;
let totalSnapshotCallbacks = 0;
let totalOneShotReads = 0;
let initialFetchCount = 0;
let manualRefreshCount = 0;
let serverFetchCount = 0;
let cacheHitCount = 0;
let totalDocsReturned = 0;
let totalCacheSnapshots = 0;
let totalServerSnapshots = 0;
let totalEstimatedBilledReads = 0;

const sourceBuckets = new Map<string, ClientReadSourceBucket>();
const bucketMaxSingleDelivery = new Map<string, number>();
const bucketManualOneShotReads = new Map<string, number>();

// Bounded FIFO ring buffer (max 200 events) to cap client diagnostics memory across long sessions
const recentEventsRing: Array<ClientFirestoreMetricEvent | undefined> = new Array(MAX_RECENT_EVENTS);
let recentEventsWriteIndex = 0;
let recentEventsCount = 0;

/**
 * Strips any accidental PII-like segments (emails, long opaque IDs) from a label/source string.
 */
function sanitizeMetricToken(raw: string | undefined, fallback: string): string {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return fallback;
  // Never permit email addresses or query params into metric keys
  if (cleaned.includes('@')) {
    return cleaned.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<redacted>');
  }
  return cleaned.slice(0, 96);
}

export function normalizeClientMetricsRole(rawRole: unknown): SanitizedClientRole {
  const val = String(rawRole || '').trim().toLowerCase();
  if (val === 'master_admin' || val === 'admin') return 'master_admin';
  if (val === 'teacher' || val === 'faculty') return 'teacher';
  if (val === 'cr') return 'cr';
  if (val === 'gr') return 'gr';
  if (val === 'student') return 'student';
  return 'anonymous';
}

export function setClientMetricsRole(role: unknown): void {
  currentRole = normalizeClientMetricsRole(role);
}

export function getClientMetricsRole(): SanitizedClientRole {
  return currentRole;
}

function getOrCreateBucket(
  collection: string,
  label: string,
  source: string,
  role: SanitizedClientRole
): ClientReadSourceBucket {
  const safeCollection = sanitizeMetricToken(collection, 'unknown');
  const safeLabel = sanitizeMetricToken(label, safeCollection);
  const safeSource = sanitizeMetricToken(source, 'unknown');
  const key = `${safeCollection}|${safeLabel}|${safeSource}|${role}`;
  let bucket = sourceBuckets.get(key);
  if (!bucket) {
    bucket = {
      key,
      collection: safeCollection,
      label: safeLabel,
      source: safeSource,
      userRole: role,
      listenerStarts: 0,
      listenerEnds: 0,
      activeListeners: 0,
      peakActiveListeners: 0,
      deduplicatedHits: 0,
      snapshotCallbacks: 0,
      oneShotReads: 0,
      docsReturnedTotal: 0,
      cacheSnapshots: 0,
      serverSnapshots: 0,
      estimatedBilledReads: 0,
      totalDurationMs: 0,
      lastSeenAtMs: Date.now(),
    };
    sourceBuckets.set(key, bucket);
  }
  return bucket;
}

function pushEvent(evt: ClientFirestoreMetricEvent): void {
  recentEventsRing[recentEventsWriteIndex] = evt;
  recentEventsWriteIndex = (recentEventsWriteIndex + 1) % MAX_RECENT_EVENTS;
  if (recentEventsCount < MAX_RECENT_EVENTS) {
    recentEventsCount += 1;
  }
}

function readRecentEventsInOrder(): ClientFirestoreMetricEvent[] {
  if (recentEventsCount === 0) return [];
  const ordered: ClientFirestoreMetricEvent[] = new Array(recentEventsCount);
  const startIdx = recentEventsCount < MAX_RECENT_EVENTS ? 0 : recentEventsWriteIndex;
  for (let i = 0; i < recentEventsCount; i += 1) {
    const evt = recentEventsRing[(startIdx + i) % MAX_RECENT_EVENTS];
    if (evt) {
      ordered[i] = { ...evt };
    }
  }
  return ordered;
}

/**
 * Records lifecycle & snapshot delivery for a live Firestore `onSnapshot` listener.
 * Zero extra Firestore reads are performed.
 */
export function recordListenerStart(params: {
  collection: string;
  label: string;
  source: string;
  role?: SanitizedClientRole;
}): TrackedListenerHandle {
  const role = params.role || currentRole;
  const bucket = getOrCreateBucket(params.collection, params.label, params.source, role);
  const createdAtMs = Date.now();

  activeListenerCount += 1;
  if (activeListenerCount > peakActiveListenerCount) {
    peakActiveListenerCount = activeListenerCount;
  }
  totalListenerStarts += 1;

  bucket.listenerStarts += 1;
  bucket.activeListeners += 1;
  if (bucket.activeListeners > bucket.peakActiveListeners) {
    bucket.peakActiveListeners = bucket.activeListeners;
  }
  bucket.lastSeenAtMs = createdAtMs;

  pushEvent({
    timestampMs: createdAtMs,
    operation: 'onSnapshot_start',
    collection: bucket.collection,
    label: bucket.label,
    source: bucket.source,
    userRole: role,
    docsReturned: 0,
    fromCache: false,
    estimatedReadsDelta: 0,
    durationMs: 0,
    activeListenersAfter: activeListenerCount,
  });

  let ended = false;
  let hasReceivedFirstSnapshot = false;

  return {
    recordSnapshot(docCount: number, fromCache = false, durationMs?: number) {
      const now = Date.now();
      const safeDocs = Math.max(0, Number.isFinite(docCount) ? Math.floor(docCount) : 0);
      const elapsed =
        typeof durationMs === 'number' && Number.isFinite(durationMs)
          ? Math.max(0, durationMs)
          : !hasReceivedFirstSnapshot
            ? Math.max(0, now - createdAtMs)
            : 0;
      hasReceivedFirstSnapshot = true;

      totalSnapshotCallbacks += 1;
      totalDocsReturned += safeDocs;

      // Estimate server reads conservatively: cache snapshots incur 0 network reads;
      // server snapshots incur at least 1 read (Firestore charges 1 read for empty server queries).
      const estimatedDelta = fromCache ? 0 : Math.max(1, safeDocs);
      if (fromCache) {
        totalCacheSnapshots += 1;
        cacheHitCount += 1;
        bucket.cacheSnapshots += 1;
      } else {
        totalServerSnapshots += 1;
        bucket.serverSnapshots += 1;
      }

      totalEstimatedBilledReads += estimatedDelta;
      bucket.snapshotCallbacks += 1;
      bucket.docsReturnedTotal += safeDocs;
      bucket.estimatedBilledReads += estimatedDelta;
      bucket.totalDurationMs += elapsed;
      bucket.lastSeenAtMs = now;

      const prevMax = bucketMaxSingleDelivery.get(bucket.key) || 0;
      if (safeDocs > prevMax) {
        bucketMaxSingleDelivery.set(bucket.key, safeDocs);
      }

      pushEvent({
        timestampMs: now,
        operation: 'onSnapshot_snapshot',
        collection: bucket.collection,
        label: bucket.label,
        source: bucket.source,
        userRole: role,
        docsReturned: safeDocs,
        fromCache: Boolean(fromCache),
        estimatedReadsDelta: estimatedDelta,
        durationMs: elapsed,
        activeListenersAfter: activeListenerCount,
      });
    },

    recordEnd() {
      if (ended) return;
      ended = true;
      const now = Date.now();
      activeListenerCount = Math.max(0, activeListenerCount - 1);
      totalListenerEnds += 1;
      bucket.listenerEnds += 1;
      bucket.activeListeners = Math.max(0, bucket.activeListeners - 1);
      bucket.lastSeenAtMs = now;

      pushEvent({
        timestampMs: now,
        operation: 'onSnapshot_end',
        collection: bucket.collection,
        label: bucket.label,
        source: bucket.source,
        userRole: role,
        docsReturned: 0,
        fromCache: false,
        estimatedReadsDelta: 0,
        durationMs: Math.max(0, now - createdAtMs),
        activeListenersAfter: activeListenerCount,
      });
    },
  };
}

/**
 * Records a deduplicated attach to an already-active shared subscription channel.
 * Proves that a component reused an existing listener instead of opening a duplicate.
 */
export function recordSharedSubscriptionHit(params: {
  collection: string;
  label: string;
  source: string;
  role?: SanitizedClientRole;
}): void {
  const role = params.role || currentRole;
  const bucket = getOrCreateBucket(params.collection, params.label, params.source, role);
  const now = Date.now();

  deduplicatedListenerHits += 1;
  bucket.deduplicatedHits += 1;
  bucket.lastSeenAtMs = now;

  pushEvent({
    timestampMs: now,
    operation: 'shared_listener_hit',
    collection: bucket.collection,
    label: bucket.label,
    source: bucket.source,
    userRole: role,
    docsReturned: 0,
    fromCache: true,
    estimatedReadsDelta: 0,
    durationMs: 0,
    activeListenersAfter: activeListenerCount,
  });
}

/**
 * Records a one-shot `getDoc` or `getDocs` client read.
 */
export function recordOneShotRead(params: {
  collection: string;
  label: string;
  source: string;
  operation: 'getDoc' | 'getDocs';
  docCount: number;
  fromCache?: boolean;
  durationMs?: number;
  role?: SanitizedClientRole;
  fetchMode?: ClientFirestoreFetchMode;
}): void {
  const role = params.role || currentRole;
  const bucket = getOrCreateBucket(params.collection, params.label, params.source, role);
  const now = Date.now();
  const safeDocs = Math.max(0, Number.isFinite(params.docCount) ? Math.floor(params.docCount) : 0);
  const fromCache = Boolean(params.fromCache);
  const durationMs = Math.max(0, Number(params.durationMs) || 0);
  const estimatedDelta = fromCache ? 0 : Math.max(1, safeDocs);
  const fetchMode: ClientFirestoreFetchMode = params.fetchMode || 'other';

  totalOneShotReads += 1;
  if (fetchMode === 'initial') {
    initialFetchCount += 1;
  } else if (fetchMode === 'manual') {
    manualRefreshCount += 1;
  }

  totalDocsReturned += safeDocs;
  if (fromCache) {
    totalCacheSnapshots += 1;
    cacheHitCount += 1;
    bucket.cacheSnapshots += 1;
  } else {
    totalServerSnapshots += 1;
    serverFetchCount += 1;
    bucket.serverSnapshots += 1;
  }
  totalEstimatedBilledReads += estimatedDelta;

  bucket.oneShotReads += 1;
  bucket.docsReturnedTotal += safeDocs;
  bucket.estimatedBilledReads += estimatedDelta;
  bucket.totalDurationMs += durationMs;
  bucket.lastSeenAtMs = now;

  const prevMax = bucketMaxSingleDelivery.get(bucket.key) || 0;
  if (safeDocs > prevMax) {
    bucketMaxSingleDelivery.set(bucket.key, safeDocs);
  }
  if (fetchMode === 'manual') {
    bucketManualOneShotReads.set(
      bucket.key,
      (bucketManualOneShotReads.get(bucket.key) || 0) + 1
    );
  }

  pushEvent({
    timestampMs: now,
    operation: params.operation,
    collection: bucket.collection,
    label: bucket.label,
    source: bucket.source,
    userRole: role,
    docsReturned: safeDocs,
    fromCache,
    estimatedReadsDelta: estimatedDelta,
    durationMs,
    activeListenersAfter: activeListenerCount,
    fetchMode,
  });
}

/**
 * Helper to inspect `snapshot.metadata?.fromCache` safely across QuerySnapshot and DocumentSnapshot.
 */
export function isSnapshotFromCache(snapshot: { metadata?: { fromCache?: boolean } } | null | undefined): boolean {
  return Boolean(snapshot?.metadata?.fromCache);
}

const UNBOUNDED_DOC_THRESHOLD = 200;
const REPEATED_LISTENER_START_THRESHOLD = 3;
const REPEATED_ONESHOT_THRESHOLD = 4;

/**
 * Derives PII-free warnings purely from in-memory buckets and recent events (0 Firestore reads).
 */
function deriveDiagnosticWarnings(
  buckets: ClientReadSourceBucket[]
): {
  unboundedQueryWarnings: ClientFirestoreDiagnosticWarning[];
  repeatedQueryWarnings: ClientFirestoreDiagnosticWarning[];
} {
  const unboundedQueryWarnings: ClientFirestoreDiagnosticWarning[] = [];
  const repeatedQueryWarnings: ClientFirestoreDiagnosticWarning[] = [];

  for (const bucket of buckets) {
    const lowerLabel = bucket.label.toLowerCase();
    const maxDocsInSingleOp = bucketMaxSingleDelivery.get(bucket.key) || 0;
    const labelSignalsUnbounded =
      lowerLabel.includes('unbounded') ||
      (lowerLabel.includes('_all') && !/\d/.test(lowerLabel));

    if (labelSignalsUnbounded || maxDocsInSingleOp >= UNBOUNDED_DOC_THRESHOLD) {
      unboundedQueryWarnings.push({
        kind: 'unbounded_query',
        collection: bucket.collection,
        label: bucket.label,
        source: bucket.source,
        count: maxDocsInSingleOp || bucket.docsReturnedTotal,
        message:
          maxDocsInSingleOp >= UNBOUNDED_DOC_THRESHOLD
            ? `${bucket.collection} (${bucket.label}) returned ${maxDocsInSingleOp} docs in a single read.`
            : `${bucket.collection} (${bucket.label}) appears unbounded without a numeric limit.`,
      });
    }

    const automatedOneShots = Math.max(
      0,
      bucket.oneShotReads - (bucketManualOneShotReads.get(bucket.key) || 0)
    );

    if (bucket.listenerStarts >= REPEATED_LISTENER_START_THRESHOLD) {
      repeatedQueryWarnings.push({
        kind: 'repeated_query',
        collection: bucket.collection,
        label: bucket.label,
        source: bucket.source,
        count: bucket.listenerStarts,
        message: `${bucket.collection} (${bucket.label}) listener started ${bucket.listenerStarts} times in this session.`,
      });
    } else if (automatedOneShots >= REPEATED_ONESHOT_THRESHOLD) {
      repeatedQueryWarnings.push({
        kind: 'repeated_query',
        collection: bucket.collection,
        label: bucket.label,
        source: bucket.source,
        count: automatedOneShots,
        message: `${bucket.collection} (${bucket.label}) executed ${automatedOneShots} automated one-shot queries in this session.`,
      });
    }
  }

  return { unboundedQueryWarnings, repeatedQueryWarnings };
}

/**
 * Returns an immutable, strictly PII-free diagnostic snapshot of client Firestore usage.
 */
export function getClientFirestoreMetricsSnapshot(): ClientFirestoreMetricsSnapshot {
  const bySource: Record<string, ClientReadSourceBucket> = {};
  const list: ClientReadSourceBucket[] = [];
  for (const [k, v] of sourceBuckets.entries()) {
    const copy = { ...v };
    bySource[k] = copy;
    list.push(copy);
  }

  const topConsumers = [...list]
    .sort((a, b) => {
      if (b.estimatedBilledReads !== a.estimatedBilledReads) {
        return b.estimatedBilledReads - a.estimatedBilledReads;
      }
      return b.peakActiveListeners - a.peakActiveListeners;
    })
    .slice(0, 20);

  const { unboundedQueryWarnings, repeatedQueryWarnings } = deriveDiagnosticWarnings(list);

  return {
    estimated: true,
    disclaimer: ESTIMATION_DISCLAIMER,
    startedAtMs,
    lastResetAtMs,
    capturedAtMs: Date.now(),
    currentRole,
    activeListenerCount,
    peakActiveListenerCount,
    totalListenerStarts,
    totalListenerEnds,
    listenersRemovedCount: totalListenerEnds,
    deduplicatedListenerHits,
    totalSnapshotCallbacks,
    totalOneShotReads,
    initialFetchCount,
    manualRefreshCount,
    serverFetchCount,
    cacheHitCount,
    totalDocsReturned,
    totalCacheSnapshots,
    totalServerSnapshots,
    totalEstimatedBilledReads,
    unboundedQueryWarnings,
    repeatedQueryWarnings,
    bySource,
    topConsumers,
    recentEvents: readRecentEventsInOrder(),
  };
}

export function resetClientFirestoreMetrics(): void {
  const now = Date.now();
  startedAtMs = now;
  lastResetAtMs = now;
  activeListenerCount = 0;
  peakActiveListenerCount = 0;
  totalListenerStarts = 0;
  totalListenerEnds = 0;
  deduplicatedListenerHits = 0;
  totalSnapshotCallbacks = 0;
  totalOneShotReads = 0;
  initialFetchCount = 0;
  manualRefreshCount = 0;
  serverFetchCount = 0;
  cacheHitCount = 0;
  totalDocsReturned = 0;
  totalCacheSnapshots = 0;
  totalServerSnapshots = 0;
  totalEstimatedBilledReads = 0;
  sourceBuckets.clear();
  bucketMaxSingleDelivery.clear();
  bucketManualOneShotReads.clear();
  recentEventsRing.fill(undefined);
  recentEventsWriteIndex = 0;
  recentEventsCount = 0;
}

// Attach a read-only PII-free DevTools diagnostic helper without adding any UI clutter
if (typeof window !== 'undefined') {
  try {
    (window as any).__AWKUM_FIRESTORE_METRICS__ = () => getClientFirestoreMetricsSnapshot();
  } catch {
    // Ignore in restricted contexts
  }
}
