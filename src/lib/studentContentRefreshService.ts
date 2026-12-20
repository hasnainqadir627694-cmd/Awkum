import { db } from './firebase';
import {
  collection,
  getDocs,
  getDocsFromServer,
  limit,
  query,
  startAfter,
  where,
  type Query,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import { isSnapshotFromCache, recordOneShotRead } from './clientFirestoreMetrics';

export const STUDENT_ASSIGNMENTS_PAGE_LIMIT = 100;
export const STUDENT_DOCUMENTS_PAGE_LIMIT = 120;

export type StudentContentKind = 'assignments' | 'documents';
export type StudentFetchMode = 'initial' | 'manual';

export interface StudentRawDocRecord {
  id: string;
  data: Record<string, any>;
}

export interface StudentContentQueryExecutorSnapshot {
  size: number;
  fromCache: boolean;
  docs: Array<{
    id: string;
    data: () => Record<string, any>;
    rawRef?: QueryDocumentSnapshot<DocumentData>;
  }>;
  lastDoc?: QueryDocumentSnapshot<DocumentData> | null;
}

export interface StudentContentFetchParams {
  kind: StudentContentKind;
  uid: string;
  sectionId?: string;
  targetClass?: string;
  mode: StudentFetchMode;
  preferServer?: boolean;
  pageLimit?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
  cursorId?: string;
  append?: boolean;
  existingRawDocs?: StudentRawDocRecord[] | null;
  existingDisplayIds?: string[];
  isCancelled?: () => boolean;
  isOnline?: () => boolean;
  /** Optional dependency injection for unit testing without live Firebase network calls */
  executeQuery?: (params: {
    kind: StudentContentKind;
    sectionId: string;
    targetClass: string;
    pageLimit: number;
    cursor: QueryDocumentSnapshot<DocumentData> | null;
    mode: StudentFetchMode;
    preferServer?: boolean;
  }) => Promise<StudentContentQueryExecutorSnapshot>;
}

export interface StudentContentFetchResult {
  ok: boolean;
  outcome: 'updated' | 'up_to_date' | 'offline' | 'error' | 'cancelled';
  kind: StudentContentKind;
  mode: StudentFetchMode;
  rawDocs: StudentRawDocRecord[] | null;
  hasMore: boolean;
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  fromCache: boolean;
  changed: boolean;
  fetchedAtMs: number;
  deduplicated: boolean;
  preservedExisting: boolean;
  message: string;
  error?: string;
}

let activeSessionEpoch = 1;
const inFlightRequests = new Map<string, Promise<StudentContentFetchResult>>();

/**
 * Invalidates all pending Student Portal assignment/document fetch operations.
 * Must be called on logout or account switch to prevent stale cross-account writes.
 */
export function invalidateStudentContentSessionScope(): void {
  activeSessionEpoch += 1;
  inFlightRequests.clear();
}

export function getActiveInFlightStudentContentCount(): number {
  return inFlightRequests.size;
}

export function buildStudentContentMetricLabel(params: {
  kind: StudentContentKind;
  sectionId?: string;
  targetClass?: string;
  pageLimit: number;
}): string {
  const cleanSection = String(params.sectionId || '').trim();
  const cleanClass = String(params.targetClass || '').trim();
  const noun = params.kind === 'assignments' ? 'assignments' : 'documents';
  if (cleanSection) return `student_${noun}_section_${params.pageLimit}`;
  if (cleanClass) return `student_${noun}_class_${params.pageLimit}`;
  return `student_${noun}_${params.pageLimit}`;
}

export function buildStudentContentScopeKey(params: {
  sectionId?: string;
  targetClass?: string;
}): string {
  const cleanSection = String(params.sectionId || '').trim();
  const cleanClass = String(params.targetClass || '').trim().toLowerCase();
  if (cleanSection) return `section:${cleanSection}`;
  if (cleanClass) return `class:${cleanClass}`;
  return 'bounded_default';
}

export function buildStudentContentDocsSignature(
  rows: StudentRawDocRecord[] | null | undefined
): string {
  if (!Array.isArray(rows) || rows.length === 0) return 'empty';
  return rows
    .map((r) => {
      const d = r.data || {};
      const updated =
        d.updatedAt ||
        d.createdDate ||
        d.uploadDate ||
        d.deadlineAt ||
        d.dueDate ||
        '';
      const stateToken = `${d.title || ''}|${d.status || ''}|${Boolean(d.resultsFinalized)}|${
        d.attachedFileUrl || d.fileUrl || ''
      }|${updated}`;
      return `${r.id}:${stateToken}`;
    })
    .sort()
    .join('||');
}

export function mergePaginatedStudentDocs(
  existing: StudentRawDocRecord[] | null | undefined,
  incoming: StudentRawDocRecord[]
): StudentRawDocRecord[] {
  const map = new Map<string, StudentRawDocRecord>();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      map.set(item.id, item);
    }
  }
  for (const item of incoming) {
    map.set(item.id, item);
  }
  return Array.from(map.values());
}

function defaultBuildFirestoreQuery(params: {
  kind: StudentContentKind;
  sectionId: string;
  targetClass: string;
  pageLimit: number;
  cursor: QueryDocumentSnapshot<DocumentData> | null;
}): Query<DocumentData> {
  if (!db) {
    throw new Error('Firestore database client is not initialized.');
  }
  const colRef = collection(db, params.kind);
  const constraints: any[] = [];
  if (params.sectionId) {
    constraints.push(where('sectionId', '==', params.sectionId));
  } else if (params.targetClass) {
    constraints.push(where('targetClass', '==', params.targetClass));
  }
  if (params.cursor) {
    constraints.push(startAfter(params.cursor));
  }
  constraints.push(limit(params.pageLimit));
  return query(colRef, ...constraints);
}

async function defaultExecuteQuery(params: {
  kind: StudentContentKind;
  sectionId: string;
  targetClass: string;
  pageLimit: number;
  cursor: QueryDocumentSnapshot<DocumentData> | null;
  mode: StudentFetchMode;
  preferServer?: boolean;
}): Promise<StudentContentQueryExecutorSnapshot> {
  const q = defaultBuildFirestoreQuery(params);
  // Explicit manual refresh MUST hit the Firestore server so stale cache never masquerades as fresh data.
  // Change-signal syncs also prefer server-backed fetch; baseline initial loads stay cache-first via getDocs().
  const snap =
    params.mode === 'manual'
      ? await getDocsFromServer(q)
      : params.preferServer
        ? await getDocsFromServer(q).catch(() => getDocs(q))
        : await getDocs(q);

  const docs: StudentContentQueryExecutorSnapshot['docs'] = [];
  let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  snap.forEach((docSnap) => {
    if (docSnap.exists()) {
      docs.push({
        id: docSnap.id,
        data: () => docSnap.data() as Record<string, any>,
        rawRef: docSnap,
      });
      lastDoc = docSnap;
    }
  });

  return {
    size: snap.size,
    fromCache: isSnapshotFromCache(snap),
    docs,
    lastDoc,
  };
}

function buildFriendlyFetchError(err: any, kind: StudentContentKind): string {
  const noun = kind === 'assignments' ? 'assignments' : 'documents';
  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('offline') || msg.includes('failed to get document from server') || msg.includes('unavailable')) {
    return `Unable to reach server for latest ${noun}. Showing your saved offline copy.`;
  }
  if (msg.includes('permission')) {
    return `Access restricted while checking ${noun}. Showing last verified data.`;
  }
  return `Could not refresh ${noun} right now. Showing your previous list.`;
}

/**
 * Executes a bounded, section/class-scoped one-shot fetch for Student Portal assignments or documents.
 * - Never opens a real-time snapshot listener.
 * - Deduplicates concurrent in-flight requests for the same scope and cursor.
 * - Preserves existing cached records on offline state or fetch failure.
 * - Guards against stale completion after unmount or account switch.
 */
export async function fetchStudentContentOnce(
  params: StudentContentFetchParams
): Promise<StudentContentFetchResult> {
  const cleanUid = String(params.uid || '').trim();
  const sectionId = String(params.sectionId || '').trim();
  const targetClass = String(params.targetClass || '').trim();
  const pageLimit =
    params.pageLimit ??
    (params.kind === 'assignments' ? STUDENT_ASSIGNMENTS_PAGE_LIMIT : STUDENT_DOCUMENTS_PAGE_LIMIT);
  const scopeKey = buildStudentContentScopeKey({ sectionId, targetClass });
  const cursorToken = params.cursorId || params.cursor?.id || 'first';
  const requestKey = `${cleanUid || 'anon'}::${params.kind}::${scopeKey}::${params.mode}::${cursorToken}`;

  if (!cleanUid) {
    return {
      ok: false,
      outcome: 'error',
      kind: params.kind,
      mode: params.mode,
      rawDocs: null,
      hasMore: false,
      nextCursor: null,
      fromCache: false,
      changed: false,
      fetchedAtMs: Date.now(),
      deduplicated: false,
      preservedExisting: true,
      message: 'Sign in required to load content.',
      error: 'Missing authenticated user ID.',
    };
  }

  if (!sectionId && (!targetClass || targetClass.toLowerCase() === 'all')) {
    return {
      ok: true,
      outcome: 'up_to_date',
      kind: params.kind,
      mode: params.mode,
      rawDocs: [],
      hasMore: false,
      nextCursor: null,
      fromCache: false,
      changed: false,
      fetchedAtMs: Date.now(),
      deduplicated: false,
      preservedExisting: true,
      message: 'Section scope unavailable.',
    };
  }

  const online = params.isOnline
    ? params.isOnline()
    : typeof navigator === 'undefined' || navigator.onLine !== false;

  if (!online) {
    const noun = params.kind === 'assignments' ? 'assignments' : 'documents';
    return {
      ok: false,
      outcome: 'offline',
      kind: params.kind,
      mode: params.mode,
      rawDocs: null,
      hasMore: false,
      nextCursor: null,
      fromCache: true,
      changed: false,
      fetchedAtMs: Date.now(),
      deduplicated: false,
      preservedExisting: true,
      message: `You are offline. Showing saved ${noun}.`,
      error: 'Device is offline.',
    };
  }

  // Deduplicate simultaneous requests (e.g. rapid double-clicks or concurrent view mounts)
  const existingPromise = inFlightRequests.get(requestKey);
  if (existingPromise) {
    const sharedResult = await existingPromise;
    if (params.isCancelled?.()) {
      return {
        ...sharedResult,
        ok: false,
        outcome: 'cancelled',
        deduplicated: true,
        preservedExisting: true,
      };
    }
    return {
      ...sharedResult,
      deduplicated: true,
    };
  }

  const capturedEpoch = activeSessionEpoch;
  const metricLabel = buildStudentContentMetricLabel({
    kind: params.kind,
    sectionId,
    targetClass,
    pageLimit,
  });
  const sourceName =
    params.kind === 'assignments'
      ? 'studentContentRefreshService.fetchAssignments'
      : 'studentContentRefreshService.fetchDocuments';

  let runnerPromise: Promise<StudentContentFetchResult> | undefined;
  runnerPromise = (async () => {
    const startedAt = Date.now();
    try {
      const executor = params.executeQuery || defaultExecuteQuery;
      const snapshot = await executor({
        kind: params.kind,
        sectionId,
        targetClass,
        pageLimit,
        cursor: params.cursor ?? null,
        mode: params.mode,
        preferServer: params.preferServer,
      });

      const finishedAt = Date.now();
      recordOneShotRead({
        collection: params.kind,
        label: metricLabel,
        source: sourceName,
        operation: 'getDocs',
        docCount: snapshot.size,
        fromCache: snapshot.fromCache,
        durationMs: finishedAt - startedAt,
        fetchMode: params.mode,
      });

      // Abort silently if session switched/logged out or component unmounted while in flight
      if (capturedEpoch !== activeSessionEpoch || params.isCancelled?.()) {
        return {
          ok: false,
          outcome: 'cancelled',
          kind: params.kind,
          mode: params.mode,
          rawDocs: null,
          hasMore: false,
          nextCursor: null,
          fromCache: snapshot.fromCache,
          changed: false,
          fetchedAtMs: finishedAt,
          deduplicated: false,
          preservedExisting: true,
          message: 'Request cancelled after navigation or account change.',
        };
      }

      const incomingRows: StudentRawDocRecord[] = snapshot.docs.map((d) => ({
        id: d.id,
        data: d.data(),
      }));

      const nextRows =
        params.append && params.existingRawDocs
          ? mergePaginatedStudentDocs(params.existingRawDocs, incomingRows)
          : incomingRows;

      const prevSig =
        params.existingRawDocs !== undefined && params.existingRawDocs !== null
          ? buildStudentContentDocsSignature(params.existingRawDocs)
          : params.existingDisplayIds && params.existingDisplayIds.length > 0
            ? params.existingDisplayIds.slice().sort().join('||')
            : null;

      const nextSig =
        params.existingRawDocs !== undefined && params.existingRawDocs !== null
          ? buildStudentContentDocsSignature(nextRows)
          : nextRows.map((r) => r.id).sort().join('||');

      const changed =
        params.append === true
          ? incomingRows.length > 0
          : prevSig === null
            ? true
            : prevSig !== nextSig;

      const hasMore = snapshot.docs.length >= pageLimit;
      const lastRef =
        snapshot.lastDoc ?? snapshot.docs[snapshot.docs.length - 1]?.rawRef ?? null;

      const nounCap = params.kind === 'assignments' ? 'Assignments' : 'Documents';

      return {
        ok: true,
        outcome: changed ? 'updated' : 'up_to_date',
        kind: params.kind,
        mode: params.mode,
        rawDocs: nextRows,
        hasMore,
        nextCursor: lastRef,
        fromCache: snapshot.fromCache,
        changed,
        fetchedAtMs: finishedAt,
        deduplicated: false,
        preservedExisting: !changed,
        message: changed ? `${nounCap} updated` : 'Already up to date',
      };
    } catch (err: any) {
      const failedAt = Date.now();
      if (capturedEpoch !== activeSessionEpoch || params.isCancelled?.()) {
        return {
          ok: false,
          outcome: 'cancelled',
          kind: params.kind,
          mode: params.mode,
          rawDocs: null,
          hasMore: false,
          nextCursor: null,
          fromCache: false,
          changed: false,
          fetchedAtMs: failedAt,
          deduplicated: false,
          preservedExisting: true,
          message: 'Request cancelled.',
        };
      }

      const friendly = buildFriendlyFetchError(err, params.kind);
      return {
        ok: false,
        outcome: 'error',
        kind: params.kind,
        mode: params.mode,
        rawDocs: null,
        hasMore: false,
        nextCursor: null,
        fromCache: false,
        changed: false,
        fetchedAtMs: failedAt,
        deduplicated: false,
        preservedExisting: true,
        message: friendly,
        error: err?.message || friendly,
      };
    } finally {
      if (runnerPromise && inFlightRequests.get(requestKey) === runnerPromise) {
        inFlightRequests.delete(requestKey);
      }
    }
  })();

  inFlightRequests.set(requestKey, runnerPromise);
  return runnerPromise;
}

export function fetchStudentAssignmentsOnce(
  params: Omit<StudentContentFetchParams, 'kind'>
): Promise<StudentContentFetchResult> {
  return fetchStudentContentOnce({
    ...params,
    kind: 'assignments',
    pageLimit: params.pageLimit ?? STUDENT_ASSIGNMENTS_PAGE_LIMIT,
  });
}

export function fetchStudentDocumentsOnce(
  params: Omit<StudentContentFetchParams, 'kind'>
): Promise<StudentContentFetchResult> {
  return fetchStudentContentOnce({
    ...params,
    kind: 'documents',
    pageLimit: params.pageLimit ?? STUDENT_DOCUMENTS_PAGE_LIMIT,
  });
}
