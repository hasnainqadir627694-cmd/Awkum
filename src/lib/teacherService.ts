import { auth, db } from './firebase';
import {
  collection,
  addDoc,
  doc,
  getDoc,
  setDoc,
  getDocs,
  query,
  where,
  limit,
  onSnapshot,
  serverTimestamp,
  updateDoc,
  deleteDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  createSharedSubscription,
  invalidateSharedChannels,
  waitForFirebaseAuthReady,
} from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import { AssignmentItem, AssignmentSubmissionMode, DocumentItem } from '../data/portalData';
import { ClassStudentItem } from '../data/classRosterData';
import { uploadToCloudinary } from './cloudinary';
import { isScopedContentMatch } from './multiSubjectTeachingPolicy';
import {
  buildKarachiDeadlineIso,
  buildPhysicalFinalizationRecords,
  buildPhysicalSubmissionDocId,
  resolveAssignmentSubmissionMode,
  validatePhysicalMarkInput,
} from './assignmentSubmissionPolicy';
import { triggerUnifiedNotificationBroadcast } from './pwaNotificationService';
import {
  formatAssignmentMinimalPayload,
  formatMarksMinimalPayload,
} from './notificationPolicy';
import { bumpSectionContentSync } from './sectionContentSyncService';

export interface ScopedSubjectSubscriptionTarget {
  id?: string;
  name?: string;
  code?: string;
  assignmentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  targetClass?: string;
  hasMultipleSectionsForSameSubject?: boolean;
}

function stripUndefinedFields<T extends Record<string, any>>(obj: T): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

export interface TeacherSubmissionItem {
  id: string;
  assignmentId: string;
  subjectId?: string;
  subjectName?: string;
  studentId: string;
  studentUid?: string;
  studentName: string;
  studentEmail?: string;
  submittedContent?: string;
  submittedFileName?: string;
  fileUrl?: string;
  isLate?: boolean;
  timestamp?: string;
  submittedAt?: string;
  grade?: number | string;
  maxMarks?: number;
  feedback?: string;
  gradedAt?: string;
  gradedBy?: string;
  submissionType?: AssignmentSubmissionMode;
  submittedPhysically?: boolean;
  autoZeroed?: boolean;
  publishedToStudent?: boolean;
  status: 'submitted' | 'graded' | 'pending' | 'not_submitted_zero';
}

/**
 * Subscribes to real-time assignments for an assigned subject
 */
export function subscribeToTeacherAssignments(
  subjectIdentifier: string | ScopedSubjectSubscriptionTarget,
  onUpdate: (assignments: AssignmentItem[]) => void
): () => void {
  const targetId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.id || '') : (subjectIdentifier || '');
  const targetName = typeof subjectIdentifier === 'object' ? (subjectIdentifier.name || '') : '';
  const targetCode = typeof subjectIdentifier === 'object' ? (subjectIdentifier.code || '') : '';
  const targetAssignmentId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.assignmentId || '') : '';
  const targetClassId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.classId || '') : '';
  const targetClassName = typeof subjectIdentifier === 'object' ? (subjectIdentifier.className || '') : '';
  const targetSectionId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.sectionId || '') : '';
  const targetSectionName = typeof subjectIdentifier === 'object' ? (subjectIdentifier.sectionName || '') : '';
  const targetClass = typeof subjectIdentifier === 'object' ? (subjectIdentifier.targetClass || '') : '';
  const multiSection =
    typeof subjectIdentifier === 'object' ? Boolean(subjectIdentifier.hasMultipleSectionsForSameSubject) : false;
  const isAll = targetId === 'all';

  if (!db || isAll || !targetId) {
    onUpdate([]);
    return () => {};
  }

  try {
    const channelKey = `assignments:subject:${targetId}`;
    const metricLabel = 'assignments_by_subject';

    return createSharedSubscription<Array<{ id: string; data: Record<string, any> }>>(
      channelKey,
      (emit) => {
        const tracker = recordListenerStart({
          collection: 'assignments',
          label: metricLabel,
          source: 'teacherService.subscribeToTeacherAssignments',
        });
        const asgCol = collection(db, 'assignments');
        const scopedQuery = query(asgCol, where('subjectId', '==', targetId), limit(100));

        const unsub = onSnapshot(
          scopedQuery,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const raw: Array<{ id: string; data: Record<string, any> }> = [];
            snapshot.forEach((d) => {
              if (d.exists()) raw.push({ id: d.id, data: d.data() });
            });
            emit(raw);
          },
          (error) => {
            console.info('[Teacher Service] Assignments listener notice:', error.message);
            emit([]);
          }
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      },
      (rawDocs) => {
        const list: AssignmentItem[] = [];
        for (const { id, data } of rawDocs) {
          const matches = isAll
            ? true
            : isScopedContentMatch(
                {
                  subjectId: data.subjectId || data.subject,
                  subjectName: data.subjectName || data.subject,
                  subjectCode: data.subjectCode,
                  assignmentId: data.assignmentId,
                  classId: data.classId,
                  className: data.className,
                  sectionId: data.sectionId,
                  sectionName: data.sectionName,
                  targetClass: data.targetClass || data.assignedClass,
                },
                {
                  subjectId: targetId,
                  subjectName: targetName,
                  subjectCode: targetCode,
                  assignmentId: targetAssignmentId,
                  classId: targetClassId,
                  className: targetClassName,
                  sectionId: targetSectionId,
                  sectionName: targetSectionName,
                  assignedClass: targetClass,
                },
                multiSection
              );

          if (matches) {
            list.push({
              id,
              title: data.title || 'Subject Assignment',
              subjectName: data.subjectName || data.subject || targetName || targetId || 'Subject Assignment',
              subjectId: data.subjectId || targetId || 's-assigned',
              subjectCode: data.subjectCode || undefined,
              assignmentId: data.assignmentId || undefined,
              classId: data.classId || undefined,
              className: data.className || undefined,
              sectionId: data.sectionId || undefined,
              sectionName: data.sectionName || undefined,
              teacher: data.authorName || data.teacher || 'Subject Instructor',
              teacherEmail: data.authorEmail || data.teacherEmail || undefined,
              teacherUid: data.teacherUid || undefined,
              targetClass: data.targetClass || data.assignedClass || undefined,
              questionPreview: data.description || data.questionPreview || 'Course assignment',
              fullInstructions: data.description || data.fullInstructions || '',
              dueDate: data.dueDate || 'No Due Date',
              dueTime: data.dueTime || '11:59 PM',
              deadlineAt: data.deadlineAt || undefined,
              status: data.status || 'active',
              submittedCount: data.submittedCount || 0,
              totalStudents: data.totalStudents || 45,
              description: data.description || '',
              totalMarks: data.totalMarks || 10,
              allowLate: data.allowLate !== undefined ? !!data.allowLate : false,
              submissionMode: resolveAssignmentSubmissionMode(data),
              allowOnlineSubmission: resolveAssignmentSubmissionMode(data) === 'online',
              physicalInstructions: data.physicalInstructions || undefined,
              resultsFinalized: Boolean(data.resultsFinalized),
              resultsFinalizedAt: data.resultsFinalizedAt || undefined,
              resultsFinalizedBy: data.resultsFinalizedBy || undefined,
              resultsFinalizedByUid: data.resultsFinalizedByUid || undefined,
              attachedFileName: data.attachedFileName || data.attachmentName || undefined,
              attachedFileUrl: data.attachedFileUrl || data.attachmentUrl || undefined,
              attachedFileSize: data.attachedFileSize || data.attachmentSize || undefined,
              voiceInstructionUrl: data.voiceInstructionUrl || undefined,
              voiceInstructionDuration: data.voiceInstructionDuration || undefined,
              voiceInstructionDurationFormatted: data.voiceInstructionDurationFormatted || undefined,
              createdDate: data.createdDate || 'Recent',
            });
          }
        }
        onUpdate(list);
      },
      {
        mode: 'cached_ttl',
        fetchOnceTtlMs: 12 * 60 * 1000,
        gracePeriodMs: 90_000,
        userScoped: true,
        fetchOnce: async () => {
          await waitForFirebaseAuthReady(auth);
          const asgCol = collection(db, 'assignments');
          const scopedQuery = query(asgCol, where('subjectId', '==', targetId), limit(100));
          const snapshot = await getDocs(scopedQuery);
          const raw: Array<{ id: string; data: Record<string, any> }> = [];
          snapshot.forEach((d) => {
            if (d.exists()) raw.push({ id: d.id, data: d.data() });
          });
          return raw;
        },
        metrics: {
          collection: 'assignments',
          label: metricLabel,
          source: 'teacherService.subscribeToTeacherAssignments',
        },
      }
    );
  } catch (err) {
    console.info('[Teacher Service] Assignments subscription notice:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Subscribes to student submissions for a specific assignment (query-scoped & bounded).
 */
export function subscribeToAssignmentSubmissions(
  assignmentId: string,
  onUpdate: (submissions: TeacherSubmissionItem[]) => void,
  subjectId?: string
): () => void {
  const cleanAssignmentId = String(assignmentId || '').trim();
  const cleanSubjectId = String(subjectId || '').trim();
  if (!db || !cleanAssignmentId || cleanAssignmentId === 'all') {
    onUpdate([]);
    return () => {};
  }

  try {
    const channelKey = cleanSubjectId
      ? `submissions:assignment:${cleanAssignmentId}:subject:${cleanSubjectId}`
      : `submissions:assignment:${cleanAssignmentId}`;
    const metricLabel = cleanSubjectId
      ? 'submissions_by_assignment_and_subject'
      : 'submissions_by_assignment';

    return createSharedSubscription<TeacherSubmissionItem[]>(
      channelKey,
      (emit) => {
        const tracker = recordListenerStart({
          collection: 'submissions',
          label: metricLabel,
          source: 'teacherService.subscribeToAssignmentSubmissions',
        });
        const subCol = collection(db, 'submissions');
        const q = cleanSubjectId
          ? query(
              subCol,
              where('assignmentId', '==', cleanAssignmentId),
              where('subjectId', '==', cleanSubjectId),
              limit(200)
            )
          : query(subCol, where('assignmentId', '==', cleanAssignmentId), limit(200));

        const unsub = onSnapshot(
          q,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const list: TeacherSubmissionItem[] = [];
            snapshot.forEach((d) => {
              if (d.exists()) {
                const data = d.data();
                if (data.assignmentId === cleanAssignmentId) {
                  list.push({
                    id: d.id,
                    assignmentId: data.assignmentId,
                    subjectId: data.subjectId || undefined,
                    subjectName: data.subjectName || undefined,
                    studentId: data.studentId || 'st-unknown',
                    studentUid: data.uid || data.studentUid || undefined,
                    studentName: data.studentName || 'Enrolled Student',
                    studentEmail: data.studentEmail || undefined,
                    submittedContent: data.submittedContent || data.submittedText || '',
                    submittedFileName: data.submittedFileName || data.fileName || '',
                    fileUrl: data.fileUrl || undefined,
                    isLate: !!data.isLate,
                    timestamp: data.timestamp?.toDate
                      ? data.timestamp.toDate().toLocaleString()
                      : data.submittedAt || 'Recent',
                    submittedAt: data.submittedAt || 'Recently',
                    grade: data.grade !== undefined ? data.grade : undefined,
                    maxMarks: data.maxMarks || 10,
                    feedback: data.feedback || '',
                    gradedAt: data.gradedAt || undefined,
                    gradedBy: data.gradedBy || undefined,
                    submissionType: data.submissionType === 'physical' ? 'physical' : 'online',
                    submittedPhysically: Boolean(data.submittedPhysically),
                    autoZeroed: Boolean(data.autoZeroed),
                    publishedToStudent: data.publishedToStudent !== undefined ? Boolean(data.publishedToStudent) : undefined,
                    status:
                      data.status === 'not_submitted_zero'
                        ? 'not_submitted_zero'
                        : data.grade !== undefined
                        ? 'graded'
                        : 'submitted',
                  });
                }
              }
            });
            // Sort submissions newest first
            list.sort((a, b) => {
              const timeA = new Date(a.submittedAt || a.timestamp || 0).getTime();
              const timeB = new Date(b.submittedAt || b.timestamp || 0).getTime();
              return timeB - timeA;
            });
            emit(list);
          },
          (error) => {
            console.info('[Teacher Service] Submissions listener notice:', error.message);
            emit([]);
          }
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      },
      onUpdate,
      {
        userScoped: true,
        pauseOnHidden: true,
        fetchOnce: async () => {
          await waitForFirebaseAuthReady(auth);
          const subCol = collection(db, 'submissions');
          const qSub = cleanSubjectId
            ? query(
                subCol,
                where('assignmentId', '==', cleanAssignmentId),
                where('subjectId', '==', cleanSubjectId),
                limit(200)
              )
            : query(subCol, where('assignmentId', '==', cleanAssignmentId), limit(200));
          const snapshot = await getDocs(qSub);
          const list: TeacherSubmissionItem[] = [];
          snapshot.forEach((d) => {
            if (d.exists()) {
              const data = d.data();
              if (data.assignmentId === cleanAssignmentId) {
                list.push({
                  id: d.id,
                  assignmentId: data.assignmentId,
                  subjectId: data.subjectId || undefined,
                  subjectName: data.subjectName || undefined,
                  studentId: data.studentId || 'st-unknown',
                  studentUid: data.uid || data.studentUid || undefined,
                  studentName: data.studentName || 'Enrolled Student',
                  studentEmail: data.studentEmail || undefined,
                  submittedContent: data.submittedContent || data.submittedText || '',
                  submittedFileName: data.submittedFileName || data.fileName || '',
                  fileUrl: data.fileUrl || undefined,
                  isLate: !!data.isLate,
                  timestamp: data.timestamp?.toDate
                    ? data.timestamp.toDate().toLocaleString()
                    : data.submittedAt || 'Recent',
                  submittedAt: data.submittedAt || 'Recently',
                  grade: data.grade !== undefined ? data.grade : undefined,
                  maxMarks: data.maxMarks || 10,
                  feedback: data.feedback || '',
                  gradedAt: data.gradedAt || undefined,
                  gradedBy: data.gradedBy || undefined,
                  submissionType: data.submissionType === 'physical' ? 'physical' : 'online',
                  submittedPhysically: Boolean(data.submittedPhysically),
                  autoZeroed: Boolean(data.autoZeroed),
                  publishedToStudent: data.publishedToStudent !== undefined ? Boolean(data.publishedToStudent) : undefined,
                  status:
                    data.status === 'not_submitted_zero'
                      ? 'not_submitted_zero'
                      : data.grade !== undefined
                      ? 'graded'
                      : 'submitted',
                });
              }
            }
          });
          list.sort((a, b) => {
            const timeA = new Date(a.submittedAt || a.timestamp || 0).getTime();
            const timeB = new Date(b.submittedAt || b.timestamp || 0).getTime();
            return timeB - timeA;
          });
          return list;
        },
        metrics: {
          collection: 'submissions',
          label: metricLabel,
          source: 'teacherService.subscribeToAssignmentSubmissions',
        },
      }
    );
  } catch (err) {
    console.info('[Teacher Service] Submissions subscription notice:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Creates and publishes a new student assignment to Cloud Firestore
 */
export async function createTeacherAssignment(payload: {
  subjectId: string;
  subjectName: string;
  subjectCode?: string;
  assignmentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  title: string;
  description: string;
  dueDate: string;
  dueTime?: string;
  deadlineAt?: string;
  totalMarks: number;
  allowLate: boolean;
  submissionMode?: AssignmentSubmissionMode;
  allowOnlineSubmission?: boolean;
  physicalInstructions?: string;
  attachedFile?: File | null;
  attachedFileName?: string;
  attachedFileUrl?: string;
  attachedFileSize?: string;
  voiceInstructionUrl?: string;
  voiceInstructionDuration?: number;
  voiceInstructionDurationFormatted?: string;
  teacherEmail: string;
  teacherName: string;
  teacherUid?: string;
  targetClass?: string;
}, options?: {
  uploadFileFn?: typeof uploadToCloudinary;
  addDocFn?: (colName: string, data: Record<string, any>) => Promise<{ id: string }>;
  triggerNotificationFn?: typeof triggerUnifiedNotificationBroadcast;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  let attachedFileUrl = payload.attachedFileUrl || '';
  let attachedFileName = payload.attachedFileName || '';
  let attachedFileSize = payload.attachedFileSize || '';

  if (payload.attachedFile) {
    attachedFileName = payload.attachedFile.name;
    const sizeKb = Math.round(payload.attachedFile.size / 1024);
    attachedFileSize = sizeKb > 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${sizeKb} KB`;
    try {
      const uploadFn = options?.uploadFileFn || uploadToCloudinary;
      const uploadRes = await uploadFn(payload.attachedFile, 'awkum_classhub/assignments');
      const resolvedUrl = uploadRes?.secureUrl || uploadRes?.url || '';
      if (!resolvedUrl) {
        throw new Error('File storage did not return a download URL.');
      }
      attachedFileUrl = resolvedUrl;
    } catch (e: any) {
      return {
        success: false,
        error: e?.message || 'Failed to upload attachment file to storage. Please try again.',
      };
    }
  }

  const createdDate = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  // Calculate canonical Asia/Karachi deadlineAt timestamp if not provided
  let computedDeadlineAt = payload.deadlineAt;
  if (!computedDeadlineAt && payload.dueDate) {
    computedDeadlineAt = buildKarachiDeadlineIso(payload.dueDate, payload.dueTime);
  }

  const cleanTargetClass =
    (payload.targetClass || '').trim() ||
    [payload.className, payload.sectionName].filter(Boolean).join(' ').trim() ||
    null;

  const resolvedMode: AssignmentSubmissionMode =
    payload.allowOnlineSubmission === false || payload.submissionMode === 'physical'
      ? 'physical'
      : 'online';
  const allowOnline = resolvedMode === 'online';

  const normalizedTotalMarks =
    Number.isFinite(Number(payload.totalMarks)) && Number(payload.totalMarks) > 0
      ? Math.round(Number(payload.totalMarks) * 100) / 100
      : 10;

  const assignmentDoc = stripUndefinedFields({
    subjectId: payload.subjectId,
    subjectName: payload.subjectName,
    subjectCode: payload.subjectCode || null,
    subject: payload.subjectName,
    assignmentId: payload.assignmentId || null,
    classId: payload.classId || null,
    className: payload.className || null,
    sectionId: payload.sectionId || null,
    sectionName: payload.sectionName || null,
    title: payload.title.trim(),
    description: payload.description.trim(),
    dueDate: payload.dueDate,
    dueTime: payload.dueTime || '11:59 PM',
    deadlineAt: computedDeadlineAt || null,
    totalMarks: normalizedTotalMarks,
    allowLate: allowOnline ? !!payload.allowLate : false,
    submissionMode: resolvedMode,
    allowOnlineSubmission: allowOnline,
    physicalInstructions: !allowOnline ? (payload.physicalInstructions || '').trim() || null : null,
    resultsFinalized: false,
    resultsFinalizedAt: null,
    resultsFinalizedBy: null,
    resultsFinalizedByUid: null,
    attachedFileName: attachedFileName || null,
    attachedFileUrl: attachedFileUrl || null,
    attachedFileSize: attachedFileSize || null,
    voiceInstructionUrl: payload.voiceInstructionUrl || null,
    voiceInstructionDuration: payload.voiceInstructionDuration || null,
    voiceInstructionDurationFormatted: payload.voiceInstructionDurationFormatted || null,
    createdDate,
    status: 'active',
    authorEmail: payload.teacherEmail,
    teacherEmail: payload.teacherEmail,
    authorName: payload.teacherName,
    teacher: payload.teacherName,
    teacherUid: payload.teacherUid || null,
    targetClass: cleanTargetClass,
    assignedClass: cleanTargetClass,
    submittedCount: 0,
    timestamp: serverTimestamp(),
  });

  if (options?.addDocFn || db) {
    try {
      const docRef = options?.addDocFn
        ? await options.addDocFn('assignments', assignmentDoc)
        : await addDoc(collection(db!, 'assignments'), assignmentDoc);
      const asgNotif = formatAssignmentMinimalPayload({
        title: payload.title.trim(),
        subjectName: payload.subjectName,
        subjectCode: payload.subjectCode,
        dueDate: payload.dueDate,
        allowOnlineSubmission: allowOnline,
      });
      const notifyFn = options?.triggerNotificationFn || triggerUnifiedNotificationBroadcast;
      notifyFn({
        category: 'assignments',
        eventType: 'assignment_published',
        title: asgNotif.title,
        body: asgNotif.body,
        url: asgNotif.url,
        eventId: docRef.id,
        audienceRoles: ['student', 'cr', 'gr'],
        classId: payload.classId || null,
        sectionId: payload.sectionId || null,
        targetClass: cleanTargetClass,
        subjectId: payload.subjectId || null,
        subjectName: payload.subjectName,
        subjectCode: payload.subjectCode || null,
        actionTab: 'assignments',
      }).catch(() => {});
      void bumpSectionContentSync({
        sectionId: payload.sectionId || null,
        classId: payload.classId || null,
        assignedClass: cleanTargetClass,
        channels: ['assignments'],
      });
      refreshTeacherAssignmentsCache(payload.subjectId);
      return { success: true, id: docRef.id };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to save assignment to database.' };
    }
  }

  return { success: false, error: 'Database connection is unavailable.' };
}

/**
 * Toggles an assignment between active and closed
 */
export async function toggleTeacherAssignmentStatus(
  assignmentId: string,
  newStatus: 'active' | 'closed',
  scope?: { sectionId?: string | null; classId?: string | null; targetClass?: string | null }
): Promise<{ success: boolean; error?: string }> {
  if (db && assignmentId) {
    try {
      const docRef = doc(db, 'assignments', assignmentId);
      await updateDoc(docRef, {
        status: newStatus,
        updatedAt: serverTimestamp(),
      });
      void bumpSectionContentSync({
        sectionId: scope?.sectionId,
        classId: scope?.classId,
        assignedClass: scope?.targetClass,
        channels: ['assignments'],
      });
      refreshTeacherAssignmentsCache();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to update assignment status.' };
    }
  }
  return { success: true };
}

/**
 * Permanently deletes an assignment from Firestore
 */
export async function deleteTeacherAssignment(
  assignmentId: string,
  scope?: { sectionId?: string | null; classId?: string | null; targetClass?: string | null }
): Promise<{ success: boolean; error?: string }> {
  if (db && assignmentId) {
    try {
      const docRef = doc(db, 'assignments', assignmentId);
      await deleteDoc(docRef);
      void bumpSectionContentSync({
        sectionId: scope?.sectionId,
        classId: scope?.classId,
        assignedClass: scope?.targetClass,
        channels: ['assignments'],
      });
      refreshTeacherAssignmentsCache();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to delete assignment.' };
    }
  }
  return { success: true };
}

/**
 * Switches an assignment between 'online' and 'physical' mode after creation.
 * Guarded: switching is blocked if any online student submission already exists.
 */
export async function updateAssignmentSubmissionMode(payload: {
  assignmentId: string;
  subjectId?: string;
  sectionId?: string | null;
  classId?: string | null;
  targetClass?: string | null;
  targetMode: AssignmentSubmissionMode;
  physicalInstructions?: string;
}): Promise<{ success: boolean; error?: string }> {
  if (!db || !payload.assignmentId) {
    return { success: false, error: 'Database unavailable or invalid assignment ID.' };
  }

  try {
    // Verify live Firestore submissions to prevent race-condition mode switching after an online submission arrives
    const cleanSubjId = String(payload.subjectId || '').trim();
    const existingSnap = await getDocs(
      cleanSubjId
        ? query(
            collection(db, 'submissions'),
            where('assignmentId', '==', payload.assignmentId),
            where('subjectId', '==', cleanSubjId)
          )
        : query(collection(db, 'submissions'), where('assignmentId', '==', payload.assignmentId))
    );
    let onlineCount = 0;
    existingSnap.forEach((d) => {
      const data = d.data();
      if (data.submissionType !== 'physical') {
        onlineCount += 1;
      }
    });

    if (onlineCount > 0) {
      return {
        success: false,
        error: `Cannot switch submission mode because ${onlineCount} online student submission${onlineCount === 1 ? ' has' : 's have'} already been received.`,
      };
    }

    const allowOnline = payload.targetMode === 'online';
    const docRef = doc(db, 'assignments', payload.assignmentId);
    await updateDoc(
      docRef,
      stripUndefinedFields({
        submissionMode: payload.targetMode,
        allowOnlineSubmission: allowOnline,
        allowLate: allowOnline ? undefined : false,
        physicalInstructions: !allowOnline
          ? (payload.physicalInstructions || '').trim() || null
          : null,
        updatedAt: serverTimestamp(),
      })
    );
    void bumpSectionContentSync({
      sectionId: payload.sectionId,
      classId: payload.classId,
      assignedClass: payload.targetClass,
      channels: ['assignments'],
    });
    refreshTeacherAssignmentsCache(payload.subjectId);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update assignment submission mode.' };
  }
}

/**
 * Persists draft or corrected physical assignment marks for entered students only.
 * Does NOT auto-zero unmarked students — unmarked students stay pending until Finalize & Publish.
 */
export async function savePhysicalAssignmentDraftMarks(payload: {
  assignment: AssignmentItem;
  eligibleRoster: ClassStudentItem[];
  draftMarksMap: Record<string, string>;
  existingSubmissions: TeacherSubmissionItem[];
  teacherName: string;
  teacherEmail: string;
}): Promise<{ success: boolean; savedCount: number; error?: string }> {
  if (!db) {
    return { success: false, savedCount: 0, error: 'Database connection is unavailable.' };
  }

  const maxMarks = Number(payload.assignment.totalMarks) || 10;
  const nowIso = new Date().toISOString();
  const displayTime = new Date(nowIso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const isAlreadyFinalized = Boolean(payload.assignment.resultsFinalized);

  const entriesToWrite: Array<{ docId: string; data: Record<string, any> }> = [];

  for (const student of payload.eligibleRoster) {
    const key =
      (student.uid || '').trim() ||
      (student.rollNumber || '').trim().toLowerCase() ||
      (student.email || '').trim().toLowerCase() ||
      (student.id || '').trim();

    if (!Object.prototype.hasOwnProperty.call(payload.draftMarksMap, key)) continue;
    const raw = payload.draftMarksMap[key];
    const validation = validatePhysicalMarkInput(raw, maxMarks);

    if (!validation.valid) {
      return {
        success: false,
        savedCount: 0,
        error: `Invalid mark for ${student.name} (${student.rollNumber}): ${validation.error}`,
      };
    }

    const docId = buildPhysicalSubmissionDocId(payload.assignment.id, student);

    if (!validation.isEmpty && validation.numericValue !== null) {
      entriesToWrite.push({
        docId,
        data: stripUndefinedFields({
          assignmentId: payload.assignment.id,
          assignmentTitle: payload.assignment.title,
          subjectId: payload.assignment.subjectId,
          subjectName: payload.assignment.subjectName,
          studentId: student.rollNumber || student.id,
          studentUid: student.uid || null,
          uid: student.uid || student.id || student.rollNumber,
          studentName: student.name,
          studentEmail: student.email || null,
          submissionType: 'physical',
          submittedPhysically: true,
          autoZeroed: false,
          grade: validation.numericValue,
          maxMarks,
          status: 'graded',
          publishedToStudent: isAlreadyFinalized,
          feedback: 'Hardcopy submitted and graded by instructor.',
          gradedBy: payload.teacherName,
          gradedByEmail: payload.teacherEmail,
          gradedAt: nowIso,
          submittedAt: `Physical Copy · ${displayTime}`,
          updatedAt: serverTimestamp(),
        }),
      });
    } else if (isAlreadyFinalized) {
      // If teacher clears a mark on an already-finalized physical assignment, revert to auto-zero Not Submitted
      entriesToWrite.push({
        docId,
        data: stripUndefinedFields({
          assignmentId: payload.assignment.id,
          assignmentTitle: payload.assignment.title,
          subjectId: payload.assignment.subjectId,
          subjectName: payload.assignment.subjectName,
          studentId: student.rollNumber || student.id,
          studentUid: student.uid || null,
          uid: student.uid || student.id || student.rollNumber,
          studentName: student.name,
          studentEmail: student.email || null,
          submissionType: 'physical',
          submittedPhysically: false,
          autoZeroed: true,
          grade: 0,
          maxMarks,
          status: 'not_submitted_zero',
          publishedToStudent: true,
          feedback: 'Hardcopy not submitted — 0 marks assigned automatically upon finalization.',
          gradedBy: payload.teacherName,
          gradedByEmail: payload.teacherEmail,
          gradedAt: nowIso,
          submittedAt: 'Not Submitted',
          updatedAt: serverTimestamp(),
        }),
      });
    }
  }

  if (entriesToWrite.length === 0) {
    return { success: true, savedCount: 0 };
  }

  try {
    const CHUNK_SIZE = 400;
    for (let i = 0; i < entriesToWrite.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = entriesToWrite.slice(i, i + CHUNK_SIZE);
      for (const item of chunk) {
        batch.set(doc(db, 'submissions', item.docId), item.data, { merge: true });
      }
      await batch.commit();
    }
    if (isAlreadyFinalized) {
      void bumpSectionContentSync({
        sectionId: (payload.assignment as any).sectionId || null,
        classId: (payload.assignment as any).classId || null,
        assignedClass: payload.assignment.targetClass || null,
        channels: ['assignments'],
      });
    }
    return { success: true, savedCount: entriesToWrite.length };
  } catch (err: any) {
    return {
      success: false,
      savedCount: 0,
      error: err?.message || 'Failed to save physical assignment marks.',
    };
  }
}

/**
 * Atomically finalizes a physical assignment:
 * - Saves all entered marks as Physically Submitted & Graded
 * - Automatically assigns 0 marks (Not Submitted · Auto-Zero) to every unmarked eligible student
 * - Publishes all marks to the Student Portal and records finalization metadata on the assignment
 */
export async function finalizePhysicalAssignmentResults(payload: {
  assignment: AssignmentItem;
  eligibleRoster: ClassStudentItem[];
  existingSubmissions: TeacherSubmissionItem[];
  draftMarksMap: Record<string, string>;
  teacherName: string;
  teacherEmail: string;
  teacherUid?: string;
}): Promise<{
  success: boolean;
  markedCount: number;
  autoZeroCount: number;
  totalStudents: number;
  error?: string;
}> {
  if (!db) {
    return {
      success: false,
      markedCount: 0,
      autoZeroCount: 0,
      totalStudents: 0,
      error: 'Database connection is unavailable.',
    };
  }

  if (!payload.eligibleRoster || payload.eligibleRoster.length === 0) {
    return {
      success: false,
      markedCount: 0,
      autoZeroCount: 0,
      totalStudents: 0,
      error: 'No enrolled students found in this class/section to finalize.',
    };
  }

  const nowIso = new Date().toISOString();
  const built = buildPhysicalFinalizationRecords({
    assignment: payload.assignment,
    eligibleRoster: payload.eligibleRoster,
    submissions: payload.existingSubmissions,
    draftMarksMap: payload.draftMarksMap,
    teacherName: payload.teacherName,
    teacherEmail: payload.teacherEmail,
    nowIso,
  });

  if (built.validationErrors.length > 0) {
    return {
      success: false,
      markedCount: 0,
      autoZeroCount: 0,
      totalStudents: payload.eligibleRoster.length,
      error: built.validationErrors[0],
    };
  }

  try {
    const CHUNK_SIZE = 380;
    for (let i = 0; i < built.records.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = built.records.slice(i, i + CHUNK_SIZE);
      for (const rec of chunk) {
        batch.set(
          doc(db, 'submissions', rec.docId),
          stripUndefinedFields({
            assignmentId: rec.assignmentId,
            assignmentTitle: rec.assignmentTitle,
            subjectId: rec.subjectId,
            subjectName: rec.subjectName,
            studentId: rec.studentId,
            studentUid: rec.studentUid || null,
            uid: rec.studentUid || rec.studentId,
            studentName: rec.studentName,
            studentEmail: rec.studentEmail || null,
            submissionType: 'physical',
            submittedPhysically: rec.submittedPhysically,
            autoZeroed: rec.autoZeroed,
            grade: rec.grade,
            maxMarks: rec.maxMarks,
            status: rec.status,
            publishedToStudent: true,
            feedback: rec.feedback,
            gradedBy: rec.gradedBy,
            gradedByEmail: rec.gradedByEmail,
            gradedAt: rec.gradedAt,
            submittedAt: rec.submittedAt,
            timestamp: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }),
          { merge: true }
        );
      }

      // Include the assignment finalization flag in the last batch so publication is atomic
      if (i + CHUNK_SIZE >= built.records.length) {
        batch.update(
          doc(db, 'assignments', payload.assignment.id),
          stripUndefinedFields({
            resultsFinalized: true,
            resultsFinalizedAt: nowIso,
            resultsFinalizedBy: payload.teacherName,
            resultsFinalizedByUid: payload.teacherUid || null,
            submittedCount: built.markedCount,
            totalStudents: payload.eligibleRoster.length,
            updatedAt: serverTimestamp(),
          })
        );
      }

      await batch.commit();
    }

    const recipientUids = payload.eligibleRoster
      .map((s) => s.uid)
      .filter((uid): uid is string => Boolean(uid && uid.trim()));
    const marksNotif = formatMarksMinimalPayload({
      title: payload.assignment.title,
      subjectName: payload.assignment.subjectName,
      subjectCode: payload.assignment.subjectCode,
      scoreText: 'Physical results published',
    });
    triggerUnifiedNotificationBroadcast({
      category: 'marks',
      eventType: 'marks_published',
      title: marksNotif.title,
      body: marksNotif.body,
      url: marksNotif.url,
      eventId: `phys_marks_${payload.assignment.id}_${Date.now()}`,
      audienceRoles: ['student', 'cr', 'gr'],
      classId: payload.assignment.classId || null,
      sectionId: payload.assignment.sectionId || null,
      targetClass: payload.assignment.targetClass || null,
      subjectId: payload.assignment.subjectId || null,
      subjectName: payload.assignment.subjectName,
      subjectCode: payload.assignment.subjectCode || null,
      recipientUids,
      actionTab: 'assignments',
    }).catch(() => {});

    void bumpSectionContentSync({
      sectionId: payload.assignment.sectionId || null,
      classId: payload.assignment.classId || null,
      assignedClass: payload.assignment.targetClass || null,
      channels: ['assignments'],
    });
    refreshTeacherAssignmentsCache(payload.assignment.subjectId);

    return {
      success: true,
      markedCount: built.markedCount,
      autoZeroCount: built.autoZeroCount,
      totalStudents: payload.eligibleRoster.length,
    };
  } catch (err: any) {
    return {
      success: false,
      markedCount: 0,
      autoZeroCount: 0,
      totalStudents: payload.eligibleRoster.length,
      error: err?.message || 'Failed to finalize and publish physical assignment results.',
    };
  }
}

/**
 * Subscribes to submissions for a specific student across all assignments
 * Allows students to see their own submission statuses, grades, and teacher feedback in real time
 */
export function subscribeToStudentSubmissions(
  studentIdentifier: string | { uid?: string; studentId?: string; email?: string },
  onUpdate: (submissions: TeacherSubmissionItem[]) => void
): () => void {
  const uidSet = new Set<string>();
  const lowerSet = new Set<string>();

  if (typeof studentIdentifier === 'string') {
    if (studentIdentifier.trim()) {
      uidSet.add(studentIdentifier.trim());
      lowerSet.add(studentIdentifier.trim().toLowerCase());
    }
  } else if (studentIdentifier) {
    if (studentIdentifier.uid?.trim()) {
      uidSet.add(studentIdentifier.uid.trim());
      lowerSet.add(studentIdentifier.uid.trim().toLowerCase());
    }
    if (studentIdentifier.studentId?.trim()) {
      uidSet.add(studentIdentifier.studentId.trim());
      lowerSet.add(studentIdentifier.studentId.trim().toLowerCase());
    }
    if (studentIdentifier.email?.trim()) {
      lowerSet.add(studentIdentifier.email.trim().toLowerCase());
    }
  }

  if (!db || (uidSet.size === 0 && lowerSet.size === 0)) {
    onUpdate([]);
    return () => {};
  }

  const primaryUid =
    typeof studentIdentifier === 'string'
      ? studentIdentifier.trim()
      : studentIdentifier?.uid?.trim() || '';
  const primaryEmail =
    typeof studentIdentifier === 'string'
      ? ''
      : studentIdentifier?.email?.trim() || '';

  try {
    const subCol = collection(db, 'submissions');
    const mergedById = new Map<string, TeacherSubmissionItem>();
    const mapSubmissionDoc = (d: { id: string; exists: () => boolean; data: () => any }): TeacherSubmissionItem | null => {
      if (!d.exists()) return null;
      const data = d.data();
      const docStudentId = typeof data.studentId === 'string' ? data.studentId.trim().toLowerCase() : '';
      const docEmail = typeof data.studentEmail === 'string' ? data.studentEmail.trim().toLowerCase() : '';
      const docUid = typeof data.uid === 'string' ? data.uid.trim() : '';
      const docStudentUid = typeof data.studentUid === 'string' ? data.studentUid.trim() : '';

      const matchesStudent =
        (docStudentId && lowerSet.has(docStudentId)) ||
        (docEmail && lowerSet.has(docEmail)) ||
        (docUid && (uidSet.has(docUid) || lowerSet.has(docUid.toLowerCase()))) ||
        (docStudentUid && (uidSet.has(docStudentUid) || lowerSet.has(docStudentUid.toLowerCase())));

      if (!matchesStudent) return null;

      return {
        id: d.id,
        assignmentId: data.assignmentId,
        subjectId: data.subjectId || undefined,
        subjectName: data.subjectName || undefined,
        studentId: data.studentId || '',
        studentUid: data.uid || data.studentUid || undefined,
        studentName: data.studentName || 'Student',
        studentEmail: data.studentEmail || undefined,
        submittedContent: data.submittedContent || data.submittedText || '',
        submittedFileName: data.submittedFileName || data.fileName || '',
        fileUrl: data.fileUrl || undefined,
        isLate: !!data.isLate,
        timestamp: data.timestamp?.toDate
          ? data.timestamp.toDate().toLocaleString()
          : data.submittedAt || 'Recent',
        submittedAt: data.submittedAt || 'Recently',
        grade: data.grade !== undefined ? data.grade : undefined,
        maxMarks: data.maxMarks || 10,
        feedback: data.feedback || '',
        gradedAt: data.gradedAt || undefined,
        gradedBy: data.gradedBy || undefined,
        submissionType: data.submissionType === 'physical' ? 'physical' : 'online',
        submittedPhysically: Boolean(data.submittedPhysically),
        autoZeroed: Boolean(data.autoZeroed),
        publishedToStudent: data.publishedToStudent !== undefined ? Boolean(data.publishedToStudent) : undefined,
        status:
          data.status === 'not_submitted_zero'
            ? 'not_submitted_zero'
            : data.grade !== undefined
            ? 'graded'
            : 'submitted',
      };
    };

    const scopeKey = primaryUid || primaryEmail.toLowerCase();
    if (!scopeKey) {
      onUpdate([]);
      return () => {};
    }

    return createSharedSubscription<TeacherSubmissionItem[]>(
      `studentSubmissions:${scopeKey}`,
      (emit) => {
        const unsubscribers: Array<() => void> = [];
        const perQueryBuckets = new Map<string, Map<string, TeacherSubmissionItem>>();
        const emitMerged = () => {
          mergedById.clear();
          perQueryBuckets.forEach((bucket) => {
            bucket.forEach((item, id) => mergedById.set(id, item));
          });
          emit(Array.from(mergedById.values()));
        };

        const attachScopedQuery = (bucketKey: string, q: ReturnType<typeof query>) => {
          const bucket = new Map<string, TeacherSubmissionItem>();
          perQueryBuckets.set(bucketKey, bucket);
          const tracker = recordListenerStart({
            collection: 'submissions',
            label: `student_submissions_${bucketKey}`,
            source: 'teacherService.subscribeToStudentSubmissions',
          });
          const unsub = onSnapshot(
            q,
            (snapshot) => {
              tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
              bucket.clear();
              snapshot.forEach((d) => {
                const mapped = mapSubmissionDoc(d);
                if (mapped) bucket.set(mapped.id, mapped);
              });
              emitMerged();
            },
            (error) => {
              console.info(`[Teacher Service] Student submissions (${bucketKey}) notice:`, error.message);
            }
          );
          unsubscribers.push(() => {
            unsub();
            tracker.recordEnd();
          });
        };

        // Consolidate to 1 primary UID query (covers both online & physical submissions)
        // and fall back to lowercase email only when canonical UID is absent.
        if (primaryUid) {
          attachScopedQuery('uid', query(subCol, where('uid', '==', primaryUid), limit(100)));
        } else if (primaryEmail) {
          attachScopedQuery(
            'studentEmail',
            query(subCol, where('studentEmail', '==', primaryEmail.toLowerCase()), limit(100))
          );
        }

        return () => {
          unsubscribers.forEach((unsub) => {
            try {
              unsub();
            } catch {}
          });
        };
      },
      onUpdate,
      {
        userScoped: true,
        fetchOnce: async () => {
          await waitForFirebaseAuthReady(auth);
          const qStudent = primaryUid
            ? query(subCol, where('uid', '==', primaryUid), limit(100))
            : query(subCol, where('studentEmail', '==', primaryEmail.toLowerCase()), limit(100));
          const snapshot = await getDocs(qStudent);
          const list: TeacherSubmissionItem[] = [];
          snapshot.forEach((d) => {
            const mapped = mapSubmissionDoc(d);
            if (mapped) list.push(mapped);
          });
          return list;
        },
        metrics: {
          collection: 'submissions',
          label: 'student_submissions',
          source: 'teacherService.subscribeToStudentSubmissions',
        },
      }
    );
  } catch (err) {
    console.info('[Teacher Service] Student submissions subscription error:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Saves or updates student grade and feedback for a submission
 */
export async function saveStudentGrade(payload: {
  submissionId: string;
  assignmentId: string;
  grade: number | string;
  maxMarks: number;
  feedback: string;
  teacherEmail: string;
  teacherName: string;
}): Promise<{ success: boolean; error?: string }> {
  if (db && payload.submissionId) {
    try {
      const subDocRef = doc(db, 'submissions', payload.submissionId);
      const existingSnap = await getDoc(subDocRef).catch(() => null);
      const existingSub = existingSnap?.exists() ? existingSnap.data() : null;
      const targetStudentUid = String(existingSub?.uid || existingSub?.studentUid || '').trim();
      const asgSnap = payload.assignmentId
        ? await getDoc(doc(db, 'assignments', payload.assignmentId)).catch(() => null)
        : null;
      const asgData = asgSnap?.exists() ? asgSnap.data() : null;

      await setDoc(
        subDocRef,
        stripUndefinedFields({
          assignmentId: payload.assignmentId,
          subjectId: existingSub?.subjectId || asgData?.subjectId || undefined,
          subjectName: existingSub?.subjectName || asgData?.subjectName || undefined,
          grade: Number(payload.grade),
          maxMarks: Number(payload.maxMarks),
          feedback: payload.feedback,
          gradedAt: new Date().toISOString(),
          gradedBy: payload.teacherName,
          status: 'graded',
          updatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
      void bumpSectionContentSync({
        sectionId: asgData?.sectionId || existingSub?.sectionId || null,
        classId: asgData?.classId || existingSub?.classId || null,
        assignedClass: asgData?.targetClass || asgData?.assignedClass || null,
        channels: ['assignments'],
      });
      if (targetStudentUid) {
        const gradeNotif = formatMarksMinimalPayload({
          title: String(existingSub?.assignmentTitle || asgData?.title || 'Assignment Graded'),
          subjectName: String(existingSub?.subjectName || asgData?.subjectName || 'Coursework'),
          scoreText: `${payload.grade} / ${payload.maxMarks}`,
        });
        triggerUnifiedNotificationBroadcast({
          category: 'marks',
          eventType: 'marks_published',
          title: gradeNotif.title,
          body: gradeNotif.body,
          url: gradeNotif.url,
          eventId: `grade_${payload.submissionId}_${Date.now()}`,
          recipientUids: [targetStudentUid],
          subjectId: existingSub?.subjectId || asgData?.subjectId || null,
          subjectName: existingSub?.subjectName || asgData?.subjectName || null,
          actionTab: 'assignments',
        }).catch(() => {});
      }
      return { success: true };
    } catch (err: any) {
      console.info('[Teacher Service] Save grade notice:', err);
      return { success: false, error: err?.message || 'Failed to save grade.' };
    }
  }

  return { success: true };
}

/**
 * Uploads a document to subject document library
 */
export async function uploadTeacherDocument(payload: {
  subjectId: string;
  subjectName: string;
  subjectCode?: string;
  assignmentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  title: string;
  category: 'Lectures' | 'Lab Work' | 'Others' | string;
  file: File;
  teacherEmail: string;
  teacherName: string;
  targetClass?: string;
}, options?: {
  uploadFileFn?: typeof uploadToCloudinary;
  addDocFn?: (colName: string, data: Record<string, any>) => Promise<{ id: string }>;
  triggerNotificationFn?: typeof triggerUnifiedNotificationBroadcast;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  let fileUrl = '';
  let uploadedFormat = '';
  let uploadedMimeType = '';
  try {
    const uploadFn = options?.uploadFileFn || uploadToCloudinary;
    const uploadRes = await uploadFn(payload.file, 'awkum_classhub/documents');
    fileUrl = uploadRes?.secureUrl || uploadRes?.url || '';
    uploadedFormat = String(uploadRes?.format || '').trim().toLowerCase();
    uploadedMimeType = String((uploadRes as any)?.mimeType || payload.file.type || '').trim().toLowerCase();
    if (!fileUrl) {
      throw new Error('File storage did not return a download URL.');
    }
  } catch (e: any) {
    return {
      success: false,
      error: e?.message || 'Failed to upload document to storage. Please try again.',
    };
  }

  const rawNameExt = payload.file.name.includes('.')
    ? payload.file.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || ''
    : '';
  const resolvedExt = rawNameExt || uploadedFormat || 'file';
  const fileType = resolvedExt;

  const sizeKb = Math.max(1, Math.round(payload.file.size / 1024));
  const fileSize = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${sizeKb} KB`;

  const uploadDate = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  const cleanTargetClass =
    (payload.targetClass || '').trim() ||
    [payload.className, payload.sectionName].filter(Boolean).join(' ').trim() ||
    null;

  const docData = stripUndefinedFields({
    subjectId: payload.subjectId,
    subjectName: payload.subjectName,
    subjectCode: payload.subjectCode || null,
    subject: payload.subjectName,
    assignmentId: payload.assignmentId || null,
    classId: payload.classId || null,
    className: payload.className || null,
    sectionId: payload.sectionId || null,
    sectionName: payload.sectionName || null,
    title: payload.title.trim(),
    category: payload.category,
    fileName: payload.file.name,
    fileUrl,
    fileType,
    fileExtension: resolvedExt,
    mimeType: uploadedMimeType || payload.file.type || null,
    fileSize,
    uploadDate,
    uploadedBy: payload.teacherName,
    teacherEmail: payload.teacherEmail,
    targetClass: cleanTargetClass,
    assignedClass: cleanTargetClass,
    timestamp: serverTimestamp(),
  });

  if (options?.addDocFn || db) {
    try {
      const docRef = options?.addDocFn
        ? await options.addDocFn('documents', docData)
        : await addDoc(collection(db!, 'documents'), docData);
      const notifyFn = options?.triggerNotificationFn || triggerUnifiedNotificationBroadcast;
      notifyFn({
        category: 'assignments',
        eventType: 'material_uploaded',
        title: `New Material · ${payload.subjectName}`,
        body: `${payload.title.trim()} (${payload.category}) uploaded by ${payload.teacherName}`,
        url: '/subjects',
        eventId: `material_${docRef.id}`,
        audienceRoles: ['student', 'cr', 'gr'],
        classId: payload.classId || null,
        sectionId: payload.sectionId || null,
        targetClass: cleanTargetClass,
        subjectId: payload.subjectId,
        subjectName: payload.subjectName,
        subjectCode: payload.subjectCode || null,
        actionTab: 'classes',
      }).catch(() => {});
      void bumpSectionContentSync({
        sectionId: payload.sectionId || null,
        classId: payload.classId || null,
        assignedClass: cleanTargetClass,
        channels: ['documents'],
      });
      refreshTeacherDocumentsCache(payload.subjectId);
      return { success: true, id: docRef.id };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to persist document to Firestore.' };
    }
  }

  return { success: false, error: 'Database connection is unavailable.' };
}

/**
 * Subscribes to real-time documents for an assigned subject
 */
export function subscribeToTeacherDocuments(
  subjectIdentifier: string | ScopedSubjectSubscriptionTarget,
  onUpdate: (documents: DocumentItem[]) => void
): () => void {
  const targetId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.id || '') : (subjectIdentifier || '');
  const targetName = typeof subjectIdentifier === 'object' ? (subjectIdentifier.name || '') : '';
  const targetCode = typeof subjectIdentifier === 'object' ? (subjectIdentifier.code || '') : '';
  const targetAssignmentId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.assignmentId || '') : '';
  const targetClassId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.classId || '') : '';
  const targetClassName = typeof subjectIdentifier === 'object' ? (subjectIdentifier.className || '') : '';
  const targetSectionId = typeof subjectIdentifier === 'object' ? (subjectIdentifier.sectionId || '') : '';
  const targetSectionName = typeof subjectIdentifier === 'object' ? (subjectIdentifier.sectionName || '') : '';
  const targetClass = typeof subjectIdentifier === 'object' ? (subjectIdentifier.targetClass || '') : '';
  const multiSection =
    typeof subjectIdentifier === 'object' ? Boolean(subjectIdentifier.hasMultipleSectionsForSameSubject) : false;
  const isAll = targetId === 'all';

  if (!db || isAll || !targetId) {
    onUpdate([]);
    return () => {};
  }

  try {
    const channelKey = `documents:subject:${targetId}`;
    const metricLabel = 'documents_by_subject';

    return createSharedSubscription<Array<{ id: string; data: Record<string, any> }>>(
      channelKey,
      (emit) => {
        const tracker = recordListenerStart({
          collection: 'documents',
          label: metricLabel,
          source: 'teacherService.subscribeToTeacherDocuments',
        });
        const docCol = collection(db, 'documents');
        const scopedQuery = query(docCol, where('subjectId', '==', targetId), limit(120));

        const unsub = onSnapshot(
          scopedQuery,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const raw: Array<{ id: string; data: Record<string, any> }> = [];
            snapshot.forEach((d) => {
              if (d.exists()) raw.push({ id: d.id, data: d.data() });
            });
            emit(raw);
          },
          (error) => {
            console.info('[Teacher Service] Documents listener notice:', error.message);
            emit([]);
          }
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      },
      (rawDocs) => {
        const list: DocumentItem[] = [];
        for (const { id, data } of rawDocs) {
          const matches = isAll
            ? true
            : isScopedContentMatch(
                {
                  subjectId: data.subjectId || data.subject,
                  subjectName: data.subjectName || data.subject,
                  subjectCode: data.subjectCode,
                  assignmentId: data.assignmentId,
                  classId: data.classId,
                  className: data.className,
                  sectionId: data.sectionId,
                  sectionName: data.sectionName,
                  targetClass: data.targetClass || data.assignedClass,
                },
                {
                  subjectId: targetId,
                  subjectName: targetName,
                  subjectCode: targetCode,
                  assignmentId: targetAssignmentId,
                  classId: targetClassId,
                  className: targetClassName,
                  sectionId: targetSectionId,
                  sectionName: targetSectionName,
                  assignedClass: targetClass,
                },
                multiSection
              );

          if (matches) {
            list.push({
              id,
              subjectId: data.subjectId || targetId,
              subjectName: data.subjectName || data.subject || targetName || 'Course Document',
              subjectCode: data.subjectCode || undefined,
              assignmentId: data.assignmentId || undefined,
              classId: data.classId || undefined,
              className: data.className || undefined,
              sectionId: data.sectionId || undefined,
              sectionName: data.sectionName || undefined,
              targetClass: data.targetClass || data.assignedClass || undefined,
              title: data.title || 'Course Document',
              category: data.category || 'Lectures',
              fileType: data.fileType || 'pdf',
              fileSize: data.fileSize || '1.0 MB',
              uploadDate: data.uploadDate || 'Recent',
              uploader: data.uploadedBy || data.uploader || 'Subject Faculty',
              uploadedBy: data.uploadedBy || data.uploader || 'Subject Faculty',
              fileName: data.fileName || data.title,
              fileUrl: data.fileUrl || undefined,
              fileExtension: data.fileExtension || undefined,
              mimeType: data.mimeType || undefined,
              description: data.description || '',
              previewSnippet: Array.isArray(data.previewSnippet) ? data.previewSnippet : [],
            });
          }
        }
        onUpdate(list);
      },
      {
        mode: 'cached_ttl',
        fetchOnceTtlMs: 12 * 60 * 1000,
        gracePeriodMs: 90_000,
        userScoped: true,
        fetchOnce: async () => {
          await waitForFirebaseAuthReady(auth);
          const docCol = collection(db, 'documents');
          const scopedQuery = query(docCol, where('subjectId', '==', targetId), limit(120));
          const snapshot = await getDocs(scopedQuery);
          const raw: Array<{ id: string; data: Record<string, any> }> = [];
          snapshot.forEach((d) => {
            if (d.exists()) raw.push({ id: d.id, data: d.data() });
          });
          return raw;
        },
        metrics: {
          collection: 'documents',
          label: metricLabel,
          source: 'teacherService.subscribeToTeacherDocuments',
        },
      }
    );
  } catch (err) {
    console.info('[Teacher Service] Documents subscription notice:', err);
    onUpdate([]);
    return () => {};
  }
}

export function refreshTeacherAssignmentsCache(subjectId?: string | null): void {
  const cleanId = String(subjectId || '').trim();
  invalidateSharedChannels(cleanId ? `assignments:subject:${cleanId}` : 'assignments:subject:');
}

export function refreshTeacherDocumentsCache(subjectId?: string | null): void {
  const cleanId = String(subjectId || '').trim();
  invalidateSharedChannels(cleanId ? `documents:subject:${cleanId}` : 'documents:subject:');
}
