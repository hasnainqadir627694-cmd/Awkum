/**
 * Firestore Read Instrumentation & Daily Spark Quota Budget Tracker
 *
 * Provides zero-overhead, in-process instrumentation around `PushDbAdapter` calls
 * so every scheduler tick and diagnostics call can report exact SDK operation counts
 * alongside clearly-labeled estimated Firestore billed reads.
 *
 * IMPORTANT BILLING DISTINCTION:
 * - Firestore bills a minimum of 1 document read for an empty query (`emptyQueryCount`)
 *   and 1 document read for a non-existent `getDoc` lookup (`emptyGetDocCount`).
 * - Transaction reads (`tx.getDoc`) are counted once in `estimatedBilledReads` and
 *   broken out separately in `transactionReadCount`.
 * - SDK counts are approximations (`estimated: true`). Exact project-wide billing
 *   (including aggregation index-entry reads, client SDK listeners, and console reads)
 *   must be measured in Google Cloud Monitoring / Firebase Console Usage.
 * - Zero extra Firestore queries are ever executed for counting or monitoring.
 */

import type {
  FirestoreFieldFilter,
  FirestoreQueryOptions,
  TeacherInvitationTxContext,
} from './teacherInvitationHandler';
import type { PushDbAdapter } from './pushNotificationHandler';

export type FirestoreReadCategory =
  | 'due_plan_query'
  | 'plan_maintenance'
  | 'recipient_index'
  | 'push_subscriptions'
  | 'claim_transaction'
  | 'notification_dispatch'
  | 'metadata_cache'
  | 'diagnostics'
  | 'runtime_state'
  | 'other';

export interface CollectionOperationMetrics {
  queries: number;
  docLookups: number;
  documentsReturned: number;
  emptyQueries: number;
  emptyDocLookups: number;
  writes: number;
  estimatedBilledReads: number;
}

export interface CategoryReadMetrics {
  queries: number;
  docLookups: number;
  documentsReturned: number;
  emptyQueries: number;
  emptyDocLookups: number;
  estimatedBilledReads: number;
}

export interface SchedulerTickReadMetrics {
  estimated: true;
  estimationDisclaimer: string;
  queryCount: number;
  docLookupCount: number;
  documentsReturned: number;
  emptyQueryCount: number;
  emptyDocLookupCount: number;
  duePlansFound: number;
  duePlansProcessed: number;
  recipientSubscriptionDocsFetched: number;
  transactionsExecuted: number;
  transactionReadCount: number;
  writesCount: number;
  cacheHits: number;
  cacheMisses: number;
  estimatedBilledReads: number;
  operationsByCollection: Record<string, CollectionOperationMetrics>;
  operationsByCategory: Record<string, CategoryReadMetrics>;
}

export interface DailyReadBudgetWarningEvent {
  thresholdPercent: number;
  dateString: string;
  estimatedDailyReads: number;
  dailyQuota: number;
  usagePercent: number;
}

export interface DailyReadBudgetSnapshot {
  estimated: true;
  estimationDisclaimer: string;
  dateString: string;
  dailyQuota: number;
  estimatedDailyReads: number;
  usagePercent: number;
  warningThresholdsPercent: number[];
  crossedThresholdsPercent: number[];
  ticksObservedToday: number;
  idleTicksObservedToday: number;
  activeTicksObservedToday: number;
  averageEstimatedReadsPerTick: number;
  projected24hReadsAtCurrentRate: number;
}

export const DEFAULT_SPARK_DAILY_READ_QUOTA = 50_000;
export const DEFAULT_READ_BUDGET_WARNING_THRESHOLDS = [50, 70, 85];

const ESTIMATION_DISCLAIMER =
  'SDK-instrumented estimate (docs returned + empty query minimums + empty doc lookups). Authoritative billing including client listeners and index-entry reads must be verified in Google Cloud Monitoring.';

function emptyCollectionMetrics(): CollectionOperationMetrics {
  return {
    queries: 0,
    docLookups: 0,
    documentsReturned: 0,
    emptyQueries: 0,
    emptyDocLookups: 0,
    writes: 0,
    estimatedBilledReads: 0,
  };
}

function emptyCategoryMetrics(): CategoryReadMetrics {
  return {
    queries: 0,
    docLookups: 0,
    documentsReturned: 0,
    emptyQueries: 0,
    emptyDocLookups: 0,
    estimatedBilledReads: 0,
  };
}

function defaultClassifyCategory(
  collectionName: string,
  op: 'query' | 'getDoc' | 'txGetDoc' | 'write',
  activeScope: FirestoreReadCategory | null
): FirestoreReadCategory {
  if (activeScope) return activeScope;
  if (op === 'txGetDoc' || collectionName === 'notificationSchedulerLog') {
    return 'claim_transaction';
  }
  if (collectionName === 'notificationDailyPlans') {
    return 'due_plan_query';
  }
  if (collectionName === 'sectionNotificationIndexes') {
    return 'recipient_index';
  }
  if (collectionName === 'pushSubscriptions') {
    return 'push_subscriptions';
  }
  if (collectionName === 'notifications' || collectionName === 'notificationLogs') {
    return 'notification_dispatch';
  }
  if (collectionName === 'notificationSchedulerState') {
    return 'runtime_state';
  }
  if (
    collectionName === 'sections' ||
    collectionName === 'scheduleNotificationConfigs' ||
    collectionName === 'academicCalendar' ||
    collectionName === 'academicCalendarSettings'
  ) {
    return 'metadata_cache';
  }
  if (
    collectionName === 'schedules' ||
    collectionName === 'scheduleOverrides' ||
    collectionName === 'classScheduleExceptions' ||
    collectionName === 'subjectTeacherAssignments' ||
    collectionName === 'teacherAssignments'
  ) {
    return 'plan_maintenance';
  }
  return 'other';
}

export interface InstrumentedDbHandle {
  db: PushDbAdapter;
  setCategoryScope: (category: FirestoreReadCategory | null) => void;
  withCategory: <T>(category: FirestoreReadCategory, fn: () => Promise<T>) => Promise<T>;
  recordCacheHit: () => void;
  recordCacheMiss: () => void;
  recordDuePlans: (found: number, processed: number) => void;
  getMetrics: () => SchedulerTickReadMetrics;
}

/**
 * Wraps a `PushDbAdapter` with non-invasive, zero-extra-query read/write instrumentation.
 * Safe to create per scheduler tick or per operation.
 */
export function createInstrumentedDbAdapter(baseDb: PushDbAdapter): InstrumentedDbHandle {
  let activeCategoryScope: FirestoreReadCategory | null = null;
  let queryCount = 0;
  let docLookupCount = 0;
  let documentsReturned = 0;
  let emptyQueryCount = 0;
  let emptyDocLookupCount = 0;
  let duePlansFound = 0;
  let duePlansProcessed = 0;
  let recipientSubscriptionDocsFetched = 0;
  let transactionsExecuted = 0;
  let transactionReadCount = 0;
  let writesCount = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  const byCollection = new Map<string, CollectionOperationMetrics>();
  const byCategory = new Map<FirestoreReadCategory, CategoryReadMetrics>();

  const getCol = (name: string): CollectionOperationMetrics => {
    let entry = byCollection.get(name);
    if (!entry) {
      entry = emptyCollectionMetrics();
      byCollection.set(name, entry);
    }
    return entry;
  };

  const getCat = (cat: FirestoreReadCategory): CategoryReadMetrics => {
    let entry = byCategory.get(cat);
    if (!entry) {
      entry = emptyCategoryMetrics();
      byCategory.set(cat, entry);
    }
    return entry;
  };

  const recordDocLookup = (collectionName: string, exists: boolean, inTx: boolean) => {
    const cat = defaultClassifyCategory(
      collectionName,
      inTx ? 'txGetDoc' : 'getDoc',
      activeCategoryScope
    );
    const col = getCol(collectionName);
    const cm = getCat(cat);

    docLookupCount += 1;
    col.docLookups += 1;
    cm.docLookups += 1;
    if (inTx) {
      transactionReadCount += 1;
    }

    if (exists) {
      documentsReturned += 1;
      col.documentsReturned += 1;
      cm.documentsReturned += 1;
      if (collectionName === 'pushSubscriptions') {
        recipientSubscriptionDocsFetched += 1;
      }
    } else {
      emptyDocLookupCount += 1;
      col.emptyDocLookups += 1;
      cm.emptyDocLookups += 1;
    }

    // Firestore bills 1 read for a single document lookup whether the document exists or not.
    col.estimatedBilledReads += 1;
    cm.estimatedBilledReads += 1;
  };

  const recordQuery = (collectionName: string, returnedCount: number, inTx: boolean) => {
    const cat = defaultClassifyCategory(collectionName, 'query', activeCategoryScope);
    const col = getCol(collectionName);
    const cm = getCat(cat);

    queryCount += 1;
    col.queries += 1;
    cm.queries += 1;

    const safeCount = Math.max(0, returnedCount);
    if (safeCount === 0) {
      emptyQueryCount += 1;
      col.emptyQueries += 1;
      cm.emptyQueries += 1;
      // Firestore bills minimum 1 document read for any query returning 0 results.
      col.estimatedBilledReads += 1;
      cm.estimatedBilledReads += 1;
      if (inTx) {
        transactionReadCount += 1;
      }
    } else {
      documentsReturned += safeCount;
      col.documentsReturned += safeCount;
      cm.documentsReturned += safeCount;
      col.estimatedBilledReads += safeCount;
      cm.estimatedBilledReads += safeCount;
      if (inTx) {
        transactionReadCount += safeCount;
      }
      if (collectionName === 'pushSubscriptions') {
        recipientSubscriptionDocsFetched += safeCount;
      }
    }
  };

  const recordWrite = (collectionName: string) => {
    writesCount += 1;
    getCol(collectionName).writes += 1;
  };

  const instrumentedDb: PushDbAdapter = {
    getDoc: async (collectionName, docId, idToken) => {
      const doc = await baseDb.getDoc(collectionName, docId, idToken);
      recordDocLookup(collectionName, doc !== null && doc !== undefined, false);
      return doc;
    },
    setDoc: async (collectionName, docId, data, idToken) => {
      recordWrite(collectionName);
      return baseDb.setDoc(collectionName, docId, data, idToken);
    },
    ...(baseDb.patchDoc
      ? {
          patchDoc: async (collectionName, docId, data, idToken) => {
            recordWrite(collectionName);
            return baseDb.patchDoc!(collectionName, docId, data, idToken);
          },
        }
      : {}),
    ...(baseDb.deleteDoc
      ? {
          deleteDoc: async (collectionName, docId, idToken) => {
            recordWrite(collectionName);
            return baseDb.deleteDoc!(collectionName, docId, idToken);
          },
        }
      : {}),
    listDocs: async (collectionName, idToken, maxDocs) => {
      const docs = await baseDb.listDocs(collectionName, idToken, maxDocs);
      recordQuery(collectionName, Array.isArray(docs) ? docs.length : 0, false);
      return docs;
    },
    ...(baseDb.queryDocs
      ? {
          queryDocs: async (
            collectionName: string,
            filters: FirestoreFieldFilter[],
            idToken: string,
            maxDocs?: number,
            queryOptions?: FirestoreQueryOptions
          ) => {
            const docs = await baseDb.queryDocs!(
              collectionName,
              filters,
              idToken,
              maxDocs,
              queryOptions
            );
            recordQuery(collectionName, Array.isArray(docs) ? docs.length : 0, false);
            return docs;
          },
        }
      : {}),
    addDoc: async (collectionName, data, idToken) => {
      recordWrite(collectionName);
      return baseDb.addDoc(collectionName, data, idToken);
    },
    findInvitationByCode: async (normalizedCode, idToken) => {
      const found = await baseDb.findInvitationByCode(normalizedCode, idToken);
      recordQuery('subjectInvitations', found ? 1 : 0, false);
      return found;
    },
    runTransaction: async <T>(
      idToken: string,
      fn: (tx: TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> => {
      transactionsExecuted += 1;
      return baseDb.runTransaction(idToken, async (baseTx) => {
        const wrappedTx: TeacherInvitationTxContext = {
          getDoc: async (collectionName, docId) => {
            const doc = await baseTx.getDoc(collectionName, docId);
            recordDocLookup(collectionName, doc !== null && doc !== undefined, true);
            return doc;
          },
          setDoc: async (collectionName, docId, data) => {
            recordWrite(collectionName);
            return baseTx.setDoc(collectionName, docId, data);
          },
          ...(baseTx.patchDoc
            ? {
                patchDoc: async (collectionName, docId, data) => {
                  recordWrite(collectionName);
                  return baseTx.patchDoc!(collectionName, docId, data);
                },
              }
            : {}),
          listDocs: async (collectionName, maxDocs) => {
            const docs = await baseTx.listDocs(collectionName, maxDocs);
            recordQuery(collectionName, Array.isArray(docs) ? docs.length : 0, true);
            return docs;
          },
          ...(baseTx.queryDocs
            ? {
                queryDocs: async (collectionName, filters, maxDocs, queryOptions) => {
                  const docs = await baseTx.queryDocs!(
                    collectionName,
                    filters,
                    maxDocs,
                    queryOptions
                  );
                  recordQuery(collectionName, Array.isArray(docs) ? docs.length : 0, true);
                  return docs;
                },
              }
            : {}),
          addDoc: async (collectionName, data) => {
            recordWrite(collectionName);
            return baseTx.addDoc(collectionName, data);
          },
          findInvitationByCode: async (normalizedCode) => {
            const found = await baseTx.findInvitationByCode(normalizedCode);
            recordQuery('subjectInvitations', found ? 1 : 0, true);
            return found;
          },
        };
        return fn(wrappedTx);
      });
    },
  };

  return {
    db: instrumentedDb,
    setCategoryScope: (category) => {
      activeCategoryScope = category;
    },
    withCategory: async <T>(category: FirestoreReadCategory, fn: () => Promise<T>): Promise<T> => {
      const prev = activeCategoryScope;
      activeCategoryScope = category;
      try {
        return await fn();
      } finally {
        activeCategoryScope = prev;
      }
    },
    recordCacheHit: () => {
      cacheHits += 1;
    },
    recordCacheMiss: () => {
      cacheMisses += 1;
    },
    recordDuePlans: (found: number, processed: number) => {
      duePlansFound = Math.max(0, found);
      duePlansProcessed = Math.max(0, processed);
    },
    getMetrics: (): SchedulerTickReadMetrics => {
      const estimatedBilledReads = documentsReturned + emptyQueryCount + emptyDocLookupCount;
      const operationsByCollection: Record<string, CollectionOperationMetrics> = {};
      for (const [k, v] of byCollection.entries()) {
        operationsByCollection[k] = { ...v };
      }
      const operationsByCategory: Record<string, CategoryReadMetrics> = {};
      for (const [k, v] of byCategory.entries()) {
        operationsByCategory[k] = { ...v };
      }
      return {
        estimated: true,
        estimationDisclaimer: ESTIMATION_DISCLAIMER,
        queryCount,
        docLookupCount,
        documentsReturned,
        emptyQueryCount,
        emptyDocLookupCount,
        duePlansFound,
        duePlansProcessed,
        recipientSubscriptionDocsFetched,
        transactionsExecuted,
        transactionReadCount,
        writesCount,
        cacheHits,
        cacheMisses,
        estimatedBilledReads,
        operationsByCollection,
        operationsByCategory,
      };
    },
  };
}

/**
 * In-memory daily Firestore read budget monitor rolled over by Asia/Karachi date.
 * Emits warning threshold crossings at 50%, 70%, and 85% of the configured daily quota
 * with ZERO extra Firestore reads or writes.
 */
export class DailyReadBudgetTracker {
  private readonly dailyQuota: number;
  private readonly thresholds: number[];
  private currentDateString = '';
  private estimatedDailyReads = 0;
  private ticksObservedToday = 0;
  private idleTicksObservedToday = 0;
  private activeTicksObservedToday = 0;
  private crossedThresholds = new Set<number>();

  constructor(options?: { dailyQuota?: number; warningThresholdsPercent?: number[] }) {
    this.dailyQuota = Math.max(100, options?.dailyQuota ?? DEFAULT_SPARK_DAILY_READ_QUOTA);
    this.thresholds = (options?.warningThresholdsPercent || DEFAULT_READ_BUDGET_WARNING_THRESHOLDS)
      .filter((t) => Number.isFinite(t) && t > 0 && t <= 100)
      .sort((a, b) => a - b);
  }

  private ensureDate(dateString: string) {
    if (this.currentDateString !== dateString) {
      this.currentDateString = dateString;
      this.estimatedDailyReads = 0;
      this.ticksObservedToday = 0;
      this.idleTicksObservedToday = 0;
      this.activeTicksObservedToday = 0;
      this.crossedThresholds.clear();
    }
  }

  recordOperation(
    dateString: string,
    estimatedReads: number,
    options?: { isTick?: boolean; isIdleTick?: boolean }
  ): DailyReadBudgetWarningEvent[] {
    this.ensureDate(dateString);
    const safeReads = Math.max(0, Math.round(estimatedReads));
    this.estimatedDailyReads += safeReads;
    if (options?.isTick) {
      this.ticksObservedToday += 1;
      if (options.isIdleTick) {
        this.idleTicksObservedToday += 1;
      } else {
        this.activeTicksObservedToday += 1;
      }
    }

    const usagePercent = Number(((this.estimatedDailyReads / this.dailyQuota) * 100).toFixed(2));
    const newlyCrossed: DailyReadBudgetWarningEvent[] = [];
    for (const threshold of this.thresholds) {
      if (usagePercent >= threshold && !this.crossedThresholds.has(threshold)) {
        this.crossedThresholds.add(threshold);
        newlyCrossed.push({
          thresholdPercent: threshold,
          dateString,
          estimatedDailyReads: this.estimatedDailyReads,
          dailyQuota: this.dailyQuota,
          usagePercent,
        });
      }
    }
    return newlyCrossed;
  }

  getSnapshot(dateString: string): DailyReadBudgetSnapshot {
    this.ensureDate(dateString);
    const usagePercent = Number(((this.estimatedDailyReads / this.dailyQuota) * 100).toFixed(2));
    const avgPerTick =
      this.ticksObservedToday > 0
        ? Number((this.estimatedDailyReads / this.ticksObservedToday).toFixed(2))
        : 0;
    return {
      estimated: true,
      estimationDisclaimer: ESTIMATION_DISCLAIMER,
      dateString: this.currentDateString,
      dailyQuota: this.dailyQuota,
      estimatedDailyReads: this.estimatedDailyReads,
      usagePercent,
      warningThresholdsPercent: [...this.thresholds],
      crossedThresholdsPercent: Array.from(this.crossedThresholds).sort((a, b) => a - b),
      ticksObservedToday: this.ticksObservedToday,
      idleTicksObservedToday: this.idleTicksObservedToday,
      activeTicksObservedToday: this.activeTicksObservedToday,
      averageEstimatedReadsPerTick: avgPerTick,
      projected24hReadsAtCurrentRate: Math.round(avgPerTick * 1440),
    };
  }
}
