import { auth, db } from './firebase';
import { doc, getDoc, onSnapshot, setDoc } from 'firebase/firestore';
import { createSharedSubscription, waitForFirebaseAuthReady } from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart, recordOneShotRead } from './clientFirestoreMetrics';

export type SectionContentSyncChannel = 'assignments' | 'documents' | 'attendanceHistory';

export interface SectionContentSyncDoc {
  sectionKey: string;
  sectionId?: string;
  classId?: string;
  assignmentsUpdatedAtMs?: number;
  documentsUpdatedAtMs?: number;
  attendanceHistoryRevisedAtMs?: number;
  updatedAtMs: number;
  updatedByUid: string;
}

export interface SectionContentSyncScope {
  sectionId?: string | null;
  classId?: string | null;
  assignedClass?: string | null;
}

/**
 * Produces a deterministic, rules-safe (`^[a-zA-Z0-9_-]+$`, <= 160 chars) document key
 * for `sectionContentSync/{sectionKey}`. Always prefers canonical `sectionId` when present,
 * falling back to normalized `classId` / `assignedClass`.
 */
export function buildSectionContentSyncKey(scope: SectionContentSyncScope): string {
  const cleanSection = String(scope.sectionId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 140);
  if (cleanSection) {
    return `sec_${cleanSection}`.slice(0, 160);
  }
  const cleanClass = String(scope.classId || scope.assignedClass || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 140);
  if (cleanClass && cleanClass !== 'all') {
    return `cls_${cleanClass}`.slice(0, 160);
  }
  return '';
}

/**
 * Returns all applicable deterministic sync keys (`sec_...` and/or `cls_...`) so writers
 * notify both section-scoped and class-scoped subscribers reliably.
 */
export function buildAllSectionContentSyncKeys(scope: SectionContentSyncScope): string[] {
  const keys = new Set<string>();
  const cleanSection = String(scope.sectionId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 140);
  if (cleanSection) {
    keys.add(`sec_${cleanSection}`.slice(0, 160));
  }
  const cleanClass = String(scope.classId || scope.assignedClass || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 140);
  if (cleanClass && cleanClass !== 'all') {
    keys.add(`cls_${cleanClass}`.slice(0, 160));
  }
  return Array.from(keys);
}

export function resolveSyncTimestampForChannel(
  syncDoc: Partial<SectionContentSyncDoc> | null | undefined,
  channel: SectionContentSyncChannel
): number {
  if (!syncDoc) return 0;
  const raw =
    channel === 'assignments'
      ? syncDoc.assignmentsUpdatedAtMs
      : channel === 'documents'
        ? syncDoc.documentsUpdatedAtMs
        : syncDoc.attendanceHistoryRevisedAtMs;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export interface SectionSyncDecision {
  shouldFetchFromFirestore: boolean;
  reason:
    | 'manual_refresh'
    | 'missing_local_cache'
    | 'remote_signal_newer'
    | 'cache_matches_signal'
    | 'no_remote_signal_cached';
}

/**
 * Pure decision function determining whether Student Portal coursework or archive history
 * should replay local cache (0 Firestore reads) or execute a bounded Firestore read.
 */
export function evaluateSectionContentSyncDecision(params: {
  mode: 'initial' | 'manual';
  hasCachedItems: boolean;
  localSyncedVersionMs?: number | null;
  remoteSignalVersionMs?: number | null;
}): SectionSyncDecision {
  if (params.mode === 'manual') {
    return { shouldFetchFromFirestore: true, reason: 'manual_refresh' };
  }
  if (!params.hasCachedItems) {
    return { shouldFetchFromFirestore: true, reason: 'missing_local_cache' };
  }
  const localMs =
    typeof params.localSyncedVersionMs === 'number' && Number.isFinite(params.localSyncedVersionMs)
      ? params.localSyncedVersionMs
      : 0;
  const remoteMs =
    typeof params.remoteSignalVersionMs === 'number' && Number.isFinite(params.remoteSignalVersionMs)
      ? params.remoteSignalVersionMs
      : 0;

  if (remoteMs > localMs) {
    return { shouldFetchFromFirestore: true, reason: 'remote_signal_newer' };
  }
  if (remoteMs > 0 && localMs >= remoteMs) {
    return { shouldFetchFromFirestore: false, reason: 'cache_matches_signal' };
  }
  return { shouldFetchFromFirestore: false, reason: 'no_remote_signal_cached' };
}

/**
 * Best-effort bump of the lightweight section sync signal when teachers publish/edit/delete
 * coursework or when CRs/GRs/Admins revise attendance sessions older than 14 days.
 */
export async function bumpSectionContentSync(params: {
  sectionId?: string | null;
  classId?: string | null;
  assignedClass?: string | null;
  channels: SectionContentSyncChannel[];
  timestampMs?: number;
}): Promise<boolean> {
  if (!db || !Array.isArray(params.channels) || params.channels.length === 0) return false;
  const uid = auth?.currentUser?.uid ? String(auth.currentUser.uid).trim() : '';
  if (!uid) return false;

  const sectionKeys = buildAllSectionContentSyncKeys({
    sectionId: params.sectionId,
    classId: params.classId,
    assignedClass: params.assignedClass,
  });
  if (sectionKeys.length === 0) return false;

  const nowMs =
    typeof params.timestampMs === 'number' && Number.isFinite(params.timestampMs) && params.timestampMs > 0
      ? Math.floor(params.timestampMs)
      : Date.now();

  const cleanSectionId = String(params.sectionId || '').trim();
  const cleanClassId = String(params.classId || params.assignedClass || '').trim();
  const baseFields: Record<string, any> = {
    updatedAtMs: nowMs,
    updatedByUid: uid,
  };
  if (cleanSectionId) baseFields.sectionId = cleanSectionId.slice(0, 160);
  if (cleanClassId && cleanClassId.toLowerCase() !== 'all') {
    baseFields.classId = cleanClassId.slice(0, 160);
  }

  if (params.channels.includes('assignments')) {
    baseFields.assignmentsUpdatedAtMs = nowMs;
  }
  if (params.channels.includes('documents')) {
    baseFields.documentsUpdatedAtMs = nowMs;
  }
  if (params.channels.includes('attendanceHistory')) {
    baseFields.attendanceHistoryRevisedAtMs = nowMs;
  }

  try {
    const results = await Promise.all(
      sectionKeys.map((key) =>
        setDoc(doc(db!, 'sectionContentSync', key), { ...baseFields, sectionKey: key }, { merge: true })
          .then(() => true)
          .catch(() => false)
      )
    );
    return results.some(Boolean);
  } catch {
    return false;
  }
}

/**
 * Subscribes to the single lightweight `sectionContentSync/{sectionKey}` document
 * using `createSharedSubscription` (academic-hours gated with off-hours `fetchOnce` fallback
 * and local snapshot persistence).
 */
export function subscribeToSectionContentSync(
  scope: SectionContentSyncScope,
  onUpdate: (syncDoc: SectionContentSyncDoc | null) => void
): () => void {
  const sectionKey = buildSectionContentSyncKey(scope);
  if (!db || !sectionKey) {
    onUpdate(null);
    return () => {};
  }

  return createSharedSubscription<SectionContentSyncDoc | null>(
    `sectionContentSync:${sectionKey}`,
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      const tracker = recordListenerStart({
        collection: 'sectionContentSync',
        label: 'section_content_sync_doc',
        source: 'sectionContentSyncService.subscribeToSectionContentSync',
      });

      const docRef = doc(db!, 'sectionContentSync', sectionKey);
      const start = async () => {
        await waitForFirebaseAuthReady(auth);
        if (disposed || !auth?.currentUser) return;
        unsub = onSnapshot(
          docRef,
          (snap) => {
            tracker.recordSnapshot(snap.exists() ? 1 : 0, isSnapshotFromCache(snap));
            if (!snap.exists()) {
              emit(null);
              return;
            }
            emit(snap.data() as SectionContentSyncDoc);
          },
          () => {
            // Non-fatal: preserve existing cached state
          }
        );
      };

      void start();

      return () => {
        disposed = true;
        if (unsub) {
          try {
            unsub();
          } catch {
            // ignore
          }
        }
        tracker.recordEnd();
      };
    },
    onUpdate,
    {
      userScoped: true,
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        if (!db || !auth?.currentUser) return null;
        const startedAt = Date.now();
        const snap = await getDoc(doc(db, 'sectionContentSync', sectionKey));
        recordOneShotRead({
          collection: 'sectionContentSync',
          label: 'section_content_sync_doc',
          source: 'sectionContentSyncService.fetchOnce',
          operation: 'getDoc',
          docCount: snap.exists() ? 1 : 0,
          fromCache: isSnapshotFromCache(snap),
          durationMs: Date.now() - startedAt,
          fetchMode: 'initial',
        });
        return snap.exists() ? (snap.data() as SectionContentSyncDoc) : null;
      },
      metrics: {
        collection: 'sectionContentSync',
        label: 'section_content_sync_doc',
        source: 'sectionContentSyncService.subscribeToSectionContentSync',
      },
    }
  );
}
