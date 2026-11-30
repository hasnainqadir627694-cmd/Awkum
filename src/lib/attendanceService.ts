import { db } from './firebase';
import {
  doc,
  getDoc,
  setDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';
import { recordAuditLog, verifyCROperationOnServer } from './authService';
import { DailyAttendanceRecord, ScheduleItem } from '../data/portalData';
import { ClassStudentItem } from '../data/classRosterData';
import {
  getKarachiDateTime,
  getWeekdayForDateString,
  timeStringToMinutes,
  RecurringScheduleEntry,
} from './scheduleEngine';
import { normalizeClassKey } from './profileImagePolicy';
import type { AdminUser, RepresentativeRoleType, StudentEnrollment, StudentGender } from '../data/adminData';
import { isUserCR, isUserGR, normalizeStudentGender } from '../data/adminData';
import type { AttendanceGenderTrackState } from './smartAttendancePolicy';
import {
  buildActiveEnrollmentByUidMap,
  filterStudentsStrictlyForSection,
  normalizeAcademicKey,
} from './academicStructurePolicy';
import { createSharedSubscription, getCachedOrFetch } from './firestoreSharedCache';

export interface StudentAttendanceRecord {
  studentId: string;
  studentUid?: string;
  studentName: string;
  studentEmail?: string;
  rollNumber: string;
  gender?: StudentGender;
  status: 'present' | 'absent';
  notes?: string;
}

export interface AttendanceCorrectionEntry {
  revisedAt: string;
  revisedBy: string;
  reason: string;
  previousPresentCount: number;
  previousAbsentCount: number;
  newPresentCount: number;
  newAbsentCount: number;
}

export interface AttendanceSession {
  id: string; // Deterministic: e.g. "BSCS_3A_2026-10-29_sub_pf_0900"
  classId: string; // e.g. "BSCS 3A"
  subjectId?: string; // Canonical subject ID
  subjectName?: string; // e.g. "Programming Fundamentals"
  subjectCode?: string; // e.g. "CS102"
  date: string; // "YYYY-MM-DD"
  displayDate: string; // "Oct 29, 2026"
  dayOfWeek: string; // "Thu"
  startTime?: string; // "09:00"
  endTime?: string; // "10:00"
  displayTime?: string; // "09:00 AM – 10:00 AM"
  teacherName?: string;
  teacherEmail?: string;
  teacherWhatsappNumber?: string;
  room?: string;
  occurrenceId?: string;
  status?: 'upcoming' | 'pending' | 'done';
  recordedByUid: string;
  recordedByName: string;
  recordedByEmail: string;
  totalEnrolled: number;
  presentCount: number;
  absentCount: number;
  attendancePercentage: number;
  finalized: boolean;
  finalizedAt: string;
  records: Record<string, StudentAttendanceRecord>;
  maleTrack?: AttendanceGenderTrackState;
  femaleTrack?: AttendanceGenderTrackState;
  pdfReportUrl?: string;
  pdfReportStatus: 'pending' | 'generated' | 'failed';
  pdfGeneratedAt?: string;
  revisions?: AttendanceCorrectionEntry[];
  createdAt?: string;
  updatedAt?: any;
}

export interface SubjectAttendanceStat {
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  teacherName?: string;
  totalSessions: number;
  presentCount: number;
  absentCount: number;
  percentage: number;
  sessions: {
    sessionId: string;
    date: string;
    displayDate: string;
    dayOfWeek: string;
    time: string;
    status: 'present' | 'absent';
    notes?: string;
  }[];
}

export interface StudentSubjectAttendanceSummary {
  overallPercentage: number;
  totalSessions: number;
  totalPresent: number;
  totalAbsent: number;
  subjects: SubjectAttendanceStat[];
  recentHistory: {
    sessionId: string;
    subjectId: string;
    subjectName: string;
    subjectCode?: string;
    date: string;
    displayDate: string;
    dayOfWeek: string;
    time: string;
    status: 'present' | 'absent';
    notes?: string;
  }[];
}

// In-memory sessions store to guarantee responsive UI and offline resilience
const sessionsStore: Map<string, AttendanceSession> = new Map();

/**
 * Generates the stable unique document key for a class session on a date
 */
export function getSessionKey(classId: string, date: string): string {
  const cleanClass = classId.trim().replace(/\s+/g, '_');
  const cleanDate = date.trim();
  return `${cleanClass}_${cleanDate}`;
}

/**
 * Generates the stable unique document key for an individual subject session occurrence
 */
export function getSubjectSessionKey(
  classId: string,
  date: string,
  subjectId?: string,
  startTime?: string
): string {
  const cleanClass = classId.trim().replace(/\s+/g, '_');
  const cleanDate = date.trim();
  const cleanSubj = (subjectId || 'general').trim().replace(/[^a-zA-Z0-9]/g, '_');
  const cleanTime = (startTime || '0000').replace(/[^0-9]/g, '');
  return `${cleanClass}_${cleanDate}_${cleanSubj}_${cleanTime}`;
}

/**
 * Evaluates and returns today's or selected date's subject class sessions
 * in chronological order, with their real-time activation status:
 * UPCOMING -> PENDING -> DONE
 */
export function resolveScheduledSubjectSessions(
  classId: string,
  dateStr: string,
  scheduleItems: ScheduleItem[] | RecurringScheduleEntry[],
  savedSessions: AttendanceSession[]
): AttendanceSession[] {
  const karachiTime = getKarachiDateTime();
  const todayDateStr = karachiTime.date;
  const targetDateStr = dateStr || todayDateStr;
  const isPastDate = targetDateStr < todayDateStr;
  const isFutureDate = targetDateStr > todayDateStr;
  const currentTotalMinutes = karachiTime.totalMinutes;

  // Resolve target date's day of week
  const weekdayCode = getWeekdayForDateString(targetDateStr);
  const targetDayOfWeek = weekdayCode.slice(0, 3).replace(/^\w/, (c) => c.toUpperCase()); // "Mon", "Tue", etc.

  // Filter schedule items for target day
  const dayScheduleItems = (scheduleItems || []).filter((item: any) => {
    const itemDay = (item.day || '').toString().toLowerCase().slice(0, 3);
    return itemDay === weekdayCode.toLowerCase().slice(0, 3);
  });

  const parsedDate = new Date(`${targetDateStr}T12:00:00Z`);
  const displayDateStr = !isNaN(parsedDate.getTime())
    ? parsedDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : targetDateStr;

  const resultSessions: AttendanceSession[] = [];

  dayScheduleItems.forEach((item: any) => {
    const subjId = item.subjectId || item.id || 'subj_general';
    const subjName = item.subjectName || item.name || 'Subject Class';
    const subjCode = item.subjectCode || item.code || '';
    const startTimeStr = item.startTime || '09:00';
    const endTimeStr = item.endTime || '10:00';
    const displayTimeStr = item.time || `${startTimeStr} – ${endTimeStr}`;
    const teacher = item.teacher || item.teacherName || 'Faculty Member';
    const teacherEmail = item.teacherEmail || '';
    const teacherWhatsappNumber = item.teacherWhatsappNumber || item.teacherWhatsApp || '';
    const room = item.room || 'Department Classroom';

    const sessionKey = getSubjectSessionKey(classId, targetDateStr, subjId, startTimeStr);

    // Look for matching saved session
    const matchedSaved = savedSessions.find(
      (s) =>
        s.id === sessionKey ||
        (s.date === targetDateStr &&
          s.classId.toLowerCase() === classId.toLowerCase() &&
          ((s.subjectId && s.subjectId === subjId) ||
            (s.subjectName && s.subjectName.toLowerCase() === subjName.toLowerCase())) &&
          (!s.startTime || s.startTime === startTimeStr))
    );

    if (matchedSaved && matchedSaved.finalized) {
      resultSessions.push({
        ...matchedSaved,
        id: sessionKey,
        subjectId: subjId,
        subjectName: subjName,
        subjectCode: subjCode,
        startTime: startTimeStr,
        endTime: endTimeStr,
        displayTime: displayTimeStr,
        teacherName: teacher || matchedSaved.teacherName,
        teacherEmail: teacherEmail || matchedSaved.teacherEmail,
        teacherWhatsappNumber: matchedSaved.teacherWhatsappNumber || teacherWhatsappNumber,
        room,
        status: 'done',
      });
    } else {
      // Determine real-time schedule activation status: UPCOMING vs PENDING
      let status: 'upcoming' | 'pending' | 'done' = 'upcoming';

      if (isPastDate) {
        // Scheduled class date has passed without finalization -> Pending
        status = 'pending';
      } else if (isFutureDate) {
        // Class is on a future date -> Upcoming
        status = 'upcoming';
      } else {
        // Class is TODAY: compare Karachi current time against scheduled start time
        const startMinutes = timeStringToMinutes(startTimeStr);
        if (currentTotalMinutes >= startMinutes) {
          status = 'pending';
        } else {
          status = 'upcoming';
        }
      }

      resultSessions.push({
        id: sessionKey,
        classId,
        subjectId: subjId,
        subjectName: subjName,
        subjectCode: subjCode,
        date: targetDateStr,
        displayDate: displayDateStr,
        dayOfWeek: targetDayOfWeek,
        startTime: startTimeStr,
        endTime: endTimeStr,
        displayTime: displayTimeStr,
        teacherName: teacher,
        teacherEmail,
        teacherWhatsappNumber,
        room,
        status,
        recordedByUid: '',
        recordedByName: '',
        recordedByEmail: '',
        totalEnrolled: 0,
        presentCount: 0,
        absentCount: 0,
        attendancePercentage: 0,
        finalized: false,
        finalizedAt: '',
        records: matchedSaved?.records || {},
        pdfReportStatus: 'pending',
      });
    }
  });

  // Sort chronological by startTime
  resultSessions.sort((a, b) => {
    const tA = timeStringToMinutes(a.startTime || '00:00');
    const tB = timeStringToMinutes(b.startTime || '00:00');
    return tA - tB;
  });

  return resultSessions;
}

/**
 * Formats a Date object or string into YYYY-MM-DD
 */
export function formatDateKey(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Formats a Date object into human-readable display string
 */
export function formatDisplayDate(d: Date = new Date()): string {
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/**
 * Fetches an attendance session for a class on a specific date (or subject session)
 */
export async function getDailyAttendanceSession(
  classId: string,
  date: string,
  subjectId?: string,
  startTime?: string
): Promise<AttendanceSession | null> {
  const key = subjectId && startTime
    ? getSubjectSessionKey(classId, date, subjectId, startTime)
    : getSessionKey(classId, date);

  // Check in-memory store first
  if (sessionsStore.has(key)) {
    return sessionsStore.get(key)!;
  }

  // Check Firestore
  if (db) {
    try {
      const docRef = doc(db, 'attendanceSessions', key);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const data = snap.data() as AttendanceSession;
        sessionsStore.set(key, data);
        return data;
      }
    } catch (err) {
      console.info('[Attendance Service] Firestore fetch notice:', err);
    }
  }

  return null;
}

/**
 * Saves a finalized subject or whole-class attendance session.
 * Enforces:
 * - Deterministic session key per scheduled class occurrence.
 * - Idempotency & concurrency check preventing duplicate sessions.
 */
export async function saveDailyAttendanceSession(
  session: AttendanceSession,
  isCorrection = false,
  correctionReason?: string,
  options?: {
    genderScope?: StudentGender;
    representativeRole?: RepresentativeRoleType;
  }
): Promise<{ success: boolean; session: AttendanceSession; error?: string }> {
  // 0. Independent Server-Side CR/GR Authorization & Class Enforcement
  const authVerdict = await verifyCROperationOnServer(
    session.recordedByUid,
    session.recordedByEmail,
    session.classId,
    isCorrection ? 'attendance_correction' : 'attendance_marking'
  );

  if (!authVerdict.authorized) {
    return {
      success: false,
      session,
      error: authVerdict.error || `Access Denied: Your account is not authorized as Class or Girl Representative for ${session.classId}.`,
    };
  }

  const key = session.id || (session.subjectId && session.startTime
    ? getSubjectSessionKey(session.classId, session.date, session.subjectId, session.startTime)
    : getSessionKey(session.classId, session.date));

  const genderScope = options?.genderScope;
  const trackKey: 'maleTrack' | 'femaleTrack' | null =
    genderScope === 'female' ? 'femaleTrack' : genderScope === 'male' ? 'maleTrack' : null;
  const repLabel = options?.representativeRole === 'gr' || genderScope === 'female' ? 'GR' : 'CR';

  // 1. Concurrency / Duplicate check (scoped per gender track when genderScope is active)
  const existing = sessionsStore.get(key) || await getDailyAttendanceSession(session.classId, session.date, session.subjectId, session.startTime);
  if (existing && !isCorrection) {
    if (trackKey) {
      const existingTrack = existing[trackKey];
      const legacySameGenderFinalized =
        !existing.maleTrack &&
        !existing.femaleTrack &&
        existing.finalized &&
        Object.values(existing.records || {}).some(
          (r) => normalizeStudentGender(r.gender, 'male') === genderScope
        );
      if (existingTrack?.finalized || legacySameGenderFinalized) {
        return {
          success: false,
          session: existing,
          error: `${genderScope === 'female' ? 'Girls' : 'Boys'} attendance for ${session.subjectName || session.classId} has already been recorded and finalized for ${session.displayDate}. To amend records, use the controlled correction workflow.`,
        };
      }
    } else if (existing.finalized) {
      return {
        success: false,
        session: existing,
        error: `Attendance for ${session.subjectName || session.classId} has already been recorded and finalized for ${session.displayDate}. To amend records, use the controlled correction workflow.`,
      };
    }
  }

  const nowIso = session.finalizedAt || new Date().toISOString();
  let mergedRecords: Record<string, StudentAttendanceRecord> = { ...(session.records || {}) };
  let nextMaleTrack = existing?.maleTrack;
  let nextFemaleTrack = existing?.femaleTrack;
  let combinedTotal = session.totalEnrolled;
  let combinedPresent = session.presentCount;
  let combinedAbsent = session.absentCount;
  let combinedPercentage = session.attendancePercentage;

  if (genderScope && trackKey) {
    // Preserve all opposite-gender records from existing session so CR and GR never overwrite each other
    const preservedOpposite: Record<string, StudentAttendanceRecord> = {};
    if (existing?.records) {
      for (const [recKey, rec] of Object.entries(existing.records)) {
        const recGender = normalizeStudentGender(rec.gender, 'male');
        if (recGender !== genderScope) {
          preservedOpposite[recKey] = { ...rec, gender: recGender };
        }
      }
    }

    const scopedRecords: Record<string, StudentAttendanceRecord> = {};
    for (const [recKey, rec] of Object.entries(session.records || {})) {
      scopedRecords[recKey] = { ...rec, gender: genderScope };
    }

    mergedRecords = {
      ...preservedOpposite,
      ...scopedRecords,
    };

    const scopedList = Object.values(scopedRecords);
    const scopedPresent = scopedList.filter((r) => r.status === 'present').length;
    const scopedAbsent = scopedList.filter((r) => r.status === 'absent').length;
    const scopedTotal = scopedList.length;
    const scopedPct = scopedTotal > 0 ? Math.round((scopedPresent / scopedTotal) * 100) : 0;

    const updatedTrack: AttendanceGenderTrackState = {
      gender: genderScope,
      genderScope,
      representativeRole: genderScope === 'female' ? 'gr' : 'cr',
      workflowStatus: 'confirmed',
      finalized: true,
      finalizedAt: nowIso,
      finalizedByUid: session.recordedByUid,
      finalizedByName: session.recordedByName,
      finalizedByEmail: session.recordedByEmail,
      confirmedAt: nowIso,
      confirmedByUid: session.recordedByUid,
      confirmedByName: session.recordedByName,
      confirmedByEmail: session.recordedByEmail,
      presentCount: scopedPresent,
      absentCount: scopedAbsent,
      lateCount: 0,
      unmarkedCount: 0,
      totalEnrolled: scopedTotal,
      attendancePercentage: scopedPct,
    };

    if (genderScope === 'male') {
      nextMaleTrack = updatedTrack;
    } else {
      nextFemaleTrack = updatedTrack;
    }

    const allMerged = Object.values(mergedRecords);
    combinedTotal = allMerged.length;
    combinedPresent = allMerged.filter((r) => r.status === 'present').length;
    combinedAbsent = allMerged.filter((r) => r.status === 'absent').length;
    combinedPercentage = combinedTotal > 0 ? Math.round((combinedPresent / combinedTotal) * 100) : 0;
  }

  let finalSession: AttendanceSession = {
    ...(existing || {}),
    ...session,
    id: key,
    status: 'done',
    totalEnrolled: combinedTotal,
    presentCount: combinedPresent,
    absentCount: combinedAbsent,
    attendancePercentage: combinedPercentage,
    records: mergedRecords,
    ...(nextMaleTrack ? { maleTrack: nextMaleTrack } : {}),
    ...(nextFemaleTrack ? { femaleTrack: nextFemaleTrack } : {}),
    finalized: true,
    finalizedAt: nowIso,
  };

  // 2. Handle correction revision metadata
  if (isCorrection && existing) {
    const revision: AttendanceCorrectionEntry = {
      revisedAt: new Date().toISOString(),
      revisedBy: session.recordedByName,
      reason: correctionReason || 'Attendance adjustment',
      previousPresentCount: existing.presentCount,
      previousAbsentCount: existing.absentCount,
      newPresentCount: combinedPresent,
      newAbsentCount: combinedAbsent,
    };

    finalSession = {
      ...finalSession,
      revisions: [...(existing.revisions || []), revision],
    };
  }

  // 3. Store in memory
  sessionsStore.set(key, finalSession);

  // 4. Persist to Firestore
  if (db) {
    try {
      const docRef = doc(db, 'attendanceSessions', key);
      await setDoc(docRef, {
        ...finalSession,
        updatedAt: serverTimestamp(),
      });
    } catch (err: any) {
      console.warn('[Attendance Service] Firestore sync notice:', err?.message || err);
    }
  }

  // 5. Record audit log
  await recordAuditLog({
    action: isCorrection ? `${repLabel} Attendance Corrected` : `${repLabel} Attendance Finalized`,
    performedBy: session.recordedByEmail,
    details: `${session.subjectName ? `[${session.subjectName}] ` : ''}${session.classId}${genderScope ? ` [${genderScope === 'female' ? 'Girls' : 'Boys'}]` : ''} (${session.displayDate} ${session.startTime || ''}): ${session.presentCount} Present, ${session.absentCount} Absent (${session.attendancePercentage}%)${
      isCorrection ? ` - Reason: ${correctionReason}` : ''
    }`,
    category: 'academic',
    status: 'success',
  });

  return {
    success: true,
    session: finalSession,
  };
}

export const saveSubjectAttendanceSession = saveDailyAttendanceSession;

/**
 * Subscribes to real-time attendance sessions for a class
 */
export function subscribeToClassAttendance(
  classId: string,
  onUpdate: (sessions: AttendanceSession[]) => void
): () => void {
  // Initial callback with memory cache
  const memorySessions = Array.from(sessionsStore.values()).filter(
    (s) => s.classId.toLowerCase() === classId.toLowerCase()
  );
  onUpdate(memorySessions);

  if (!db) {
    return () => {};
  }

  try {
    const q = query(
      collection(db, 'attendanceSessions'),
      where('classId', '==', classId)
    );

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const results: AttendanceSession[] = [];
        snapshot.forEach((d) => {
          const item = d.data() as AttendanceSession;
          results.push(item);
          sessionsStore.set(item.id, item);
        });

        // Sort latest first
        results.sort((a, b) => b.date.localeCompare(a.date));
        onUpdate(results);
      },
      (error) => {
        console.info('[Attendance Service] Realtime listener notice:', error.message);
        onUpdate(memorySessions);
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Attendance Service] Listener setup notice:', err);
    return () => {};
  }
}

/**
 * Returns all recorded sessions for a class
 */
export async function getClassAttendanceHistory(
  classId: string
): Promise<AttendanceSession[]> {
  const memorySessions = Array.from(sessionsStore.values()).filter(
    (s) => s.classId.toLowerCase() === classId.toLowerCase()
  );

  if (!db) {
    return memorySessions.sort((a, b) => b.date.localeCompare(a.date));
  }

  try {
    const q = query(
      collection(db, 'attendanceSessions'),
      where('classId', '==', classId)
    );
    const snap = await getDocs(q);
    const results: AttendanceSession[] = [];
    snap.forEach((d) => {
      const item = d.data() as AttendanceSession;
      results.push(item);
      sessionsStore.set(item.id, item);
    });

    return results.sort((a, b) => b.date.localeCompare(a.date));
  } catch (err) {
    console.info('[Attendance Service] History fetch notice:', err);
    return memorySessions.sort((a, b) => b.date.localeCompare(a.date));
  }
}

/**
 * Subscribes to real-time personal attendance history for a specific student.
 * Extracts attendance status exclusively from finalized class sessions in the database.
 * If no sessions have been logged yet for the student/class, returns an empty array.
 */
export function subscribeToStudentPersonalAttendance(
  classId: string,
  studentRollOrId: string,
  studentEmail: string | undefined,
  onUpdate: (records: DailyAttendanceRecord[]) => void
): () => void {
  const cleanClass = (classId || 'BSSE 1A').trim();
  const cleanRoll = (studentRollOrId || '').trim().toLowerCase();
  const cleanEmail = (studentEmail || '').trim().toLowerCase();

  const extractPersonalRecords = (sessions: AttendanceSession[]): DailyAttendanceRecord[] => {
    const list: DailyAttendanceRecord[] = [];
    sessions.forEach((sess) => {
      if (!sess.records) return;
      const anyTrackFinalized = Boolean(
        sess.finalized || sess.maleTrack?.finalized || sess.femaleTrack?.finalized
      );
      if (!anyTrackFinalized) return;

      // Find record for this student by roll number, studentId, or email
      const matchedRecord: StudentAttendanceRecord | undefined =
        sess.records[studentRollOrId] ||
        Object.values(sess.records).find(
          (r) =>
            (r.rollNumber && r.rollNumber.toLowerCase() === cleanRoll) ||
            (r.studentId && r.studentId.toLowerCase() === cleanRoll) ||
            (cleanEmail && r.studentId && r.studentId.toLowerCase() === cleanEmail) ||
            (cleanEmail && r.studentEmail && r.studentEmail.toLowerCase() === cleanEmail)
        );

      if (matchedRecord) {
        const recGender = normalizeStudentGender(matchedRecord.gender, 'male');
        const trackFinalized =
          recGender === 'female'
            ? Boolean(sess.femaleTrack?.finalized || (sess.finalized && !sess.femaleTrack))
            : Boolean(sess.maleTrack?.finalized || (sess.finalized && !sess.maleTrack));
        if (!trackFinalized) return;

        list.push({
          date: sess.displayDate || sess.date,
          dayOfWeek: sess.dayOfWeek || 'Day',
          status: matchedRecord.status,
          finalized: true,
          notes:
            matchedRecord.notes ||
            (sess.revisions && sess.revisions.length > 0
              ? recGender === 'female'
                ? 'GR Verified'
                : 'CR Verified'
              : undefined),
        });
      }
    });

    return list;
  };

  // Initial update from memory store
  const memorySessions = Array.from(sessionsStore.values()).filter(
    (s) => s.classId.toLowerCase() === cleanClass.toLowerCase()
  );
  memorySessions.sort((a, b) => b.date.localeCompare(a.date));
  onUpdate(extractPersonalRecords(memorySessions));

  // Subscribe to class attendance
  const unsubscribe = subscribeToClassAttendance(cleanClass, (liveSessions) => {
    onUpdate(extractPersonalRecords(liveSessions));
  });

  return unsubscribe;
}

/**
 * Subscribes to real-time subject-wise attendance analytics for an individual student.
 * Derives records exclusively from finalized class sessions in Firestore.
 */
export function subscribeToStudentSubjectWiseAttendance(
  classId: string,
  studentRollOrId: string,
  studentEmail: string | undefined,
  onUpdate: (summary: StudentSubjectAttendanceSummary) => void
): () => void {
  const cleanClass = (classId || 'BSCS 3A').trim();
  const cleanRoll = (studentRollOrId || '').trim().toLowerCase();
  const cleanEmail = (studentEmail || '').trim().toLowerCase();

  const computeSummary = (sessions: AttendanceSession[]): StudentSubjectAttendanceSummary => {
    const finalizedSessions = sessions.filter(
      (s) => s.records && (s.finalized || s.maleTrack?.finalized || s.femaleTrack?.finalized)
    );
    const subjectMap = new Map<string, SubjectAttendanceStat>();
    const recentHistory: StudentSubjectAttendanceSummary['recentHistory'] = [];

    let totalEligibleSessions = 0;
    let totalPresentSessions = 0;
    let totalAbsentSessions = 0;

    finalizedSessions.forEach((sess) => {
      // Find matching record for student
      const matchedRecord: StudentAttendanceRecord | undefined =
        sess.records[studentRollOrId] ||
        Object.values(sess.records).find(
          (r) =>
            (r.rollNumber && r.rollNumber.toLowerCase() === cleanRoll) ||
            (r.studentId && r.studentId.toLowerCase() === cleanRoll) ||
            (cleanEmail && r.studentId && r.studentId.toLowerCase() === cleanEmail) ||
            (cleanEmail && r.studentEmail && r.studentEmail.toLowerCase() === cleanEmail)
        );

      if (!matchedRecord) return; // Student was not in roster or record missing
      const recGender = normalizeStudentGender(matchedRecord.gender, 'male');
      const trackFinalized =
        recGender === 'female'
          ? Boolean(sess.femaleTrack?.finalized || (sess.finalized && !sess.femaleTrack))
          : Boolean(sess.maleTrack?.finalized || (sess.finalized && !sess.maleTrack));
      if (!trackFinalized) return;

      const subjKey = sess.subjectId || sess.subjectName || 'General';
      const subjName = sess.subjectName || sess.classId || 'Subject Class';
      const subjCode = sess.subjectCode || '';
      const isPresent = matchedRecord.status === 'present';

      totalEligibleSessions++;
      if (isPresent) totalPresentSessions++;
      else totalAbsentSessions++;

      if (!subjectMap.has(subjKey)) {
        subjectMap.set(subjKey, {
          subjectId: sess.subjectId || subjKey,
          subjectName: subjName,
          subjectCode: subjCode,
          teacherName: sess.teacherName,
          totalSessions: 0,
          presentCount: 0,
          absentCount: 0,
          percentage: 0,
          sessions: [],
        });
      }

      const stat = subjectMap.get(subjKey)!;
      stat.totalSessions++;
      if (isPresent) stat.presentCount++;
      else stat.absentCount++;
      stat.percentage = Math.round((stat.presentCount / stat.totalSessions) * 100);

      const sessionEntry = {
        sessionId: sess.id,
        date: sess.date,
        displayDate: sess.displayDate || sess.date,
        dayOfWeek: sess.dayOfWeek || 'Class Day',
        time: sess.displayTime || sess.startTime || 'Scheduled Time',
        status: matchedRecord.status,
        notes: matchedRecord.notes,
      };

      stat.sessions.push(sessionEntry);

      recentHistory.push({
        sessionId: sess.id,
        subjectId: stat.subjectId,
        subjectName: stat.subjectName,
        subjectCode: stat.subjectCode,
        date: sess.date,
        displayDate: sess.displayDate || sess.date,
        dayOfWeek: sess.dayOfWeek || 'Class Day',
        time: sess.displayTime || sess.startTime || 'Scheduled Time',
        status: matchedRecord.status,
        notes: matchedRecord.notes,
      });
    });

    // Sort recent history descending by date
    recentHistory.sort((a, b) => b.date.localeCompare(a.date));

    // Sort subjects by name
    const subjects = Array.from(subjectMap.values()).sort((a, b) =>
      a.subjectName.localeCompare(b.subjectName)
    );

    const overallPercentage =
      totalEligibleSessions > 0
        ? Math.round((totalPresentSessions / totalEligibleSessions) * 100)
        : 0;

    return {
      overallPercentage,
      totalSessions: totalEligibleSessions,
      totalPresent: totalPresentSessions,
      totalAbsent: totalAbsentSessions,
      subjects,
      recentHistory,
    };
  };

  // Immediate callback from in-memory cache
  const cachedSessions = Array.from(sessionsStore.values()).filter(
    (s) => s.classId.toLowerCase() === cleanClass.toLowerCase()
  );
  onUpdate(computeSummary(cachedSessions));

  // Subscribe to live Firestore sessions
  const unsubscribe = subscribeToClassAttendance(cleanClass, (liveSessions) => {
    onUpdate(computeSummary(liveSessions));
  });

  return unsubscribe;
}

/**
 * Subscribes to real registered students strictly scoped to an exact section from Firestore (`users` + `studentEnrollments`).
 * Eliminates cross-section leakage (`.includes()` substring matches and `'All'` wildcards) and includes the CR when authorized for the section.
 */
export function subscribeToRealClassStudents(
  assignedClass: string,
  crUser: {
    id?: string;
    uid?: string;
    name?: string;
    email?: string;
    studentId?: string;
    fatherName?: string;
    gender?: StudentGender;
    isGR?: boolean;
    grStatus?: string;
    isCR?: boolean;
    crStatus?: string;
    role?: string;
    roles?: string[];
    profileImage?: any;
    sectionId?: string;
    className?: string;
    sectionName?: string;
    assignedClass?: string;
  } | undefined,
  onUpdate: (students: ClassStudentItem[]) => void,
  sectionScope?: {
    sectionId?: string | null;
    classId?: string | null;
    className?: string | null;
    sectionName?: string | null;
    includeSuspended?: boolean;
    genderScope?: StudentGender | 'all';
  }
): () => void {
  const cleanAssignedClass = String(assignedClass || '').trim();
  const requestedGenderScope = sectionScope?.genderScope || 'all';
  const targetSection = {
    sectionId: sectionScope?.sectionId || crUser?.sectionId || undefined,
    classId: sectionScope?.classId || undefined,
    className: sectionScope?.className || crUser?.className || undefined,
    sectionName: sectionScope?.sectionName || crUser?.sectionName || undefined,
    sectionLabel: cleanAssignedClass || crUser?.assignedClass || undefined,
  };

  const normalizedLabel = normalizeAcademicKey(targetSection.sectionLabel);
  const hasValidScope =
    Boolean(targetSection.sectionId) ||
    Boolean(targetSection.className && targetSection.sectionName) ||
    Boolean(normalizedLabel && normalizedLabel !== 'all' && normalizedLabel !== 'all classes');

  const buildCRStudentItem = (): ClassStudentItem | null => {
    if (!crUser?.email || !hasValidScope) return null;
    if (
      targetSection.sectionId &&
      crUser.sectionId &&
      crUser.sectionId !== targetSection.sectionId
    ) {
      return null;
    }
    const callerIsGR = isUserGR(crUser as AdminUser);
    const callerGender = normalizeStudentGender(crUser.gender, callerIsGR ? 'female' : 'male');
    if (requestedGenderScope !== 'all' && callerGender !== requestedGenderScope) {
      return null;
    }
    return {
      id: crUser.id || crUser.uid || `${callerIsGR ? 'gr' : 'cr'}-${crUser.email.replace(/[@.]/g, '_')}`,
      uid: crUser.uid,
      name: `${crUser.name || (callerIsGR ? 'GR Student' : 'CR Student')} (${callerIsGR ? 'GR' : 'CR'})`,
      rollNumber:
        crUser.studentId ||
        (crUser.id && !crUser.id.startsWith('u-') ? crUser.id : callerIsGR ? 'GR-OFFICIAL' : 'CR-OFFICIAL'),
      fatherName: crUser.fatherName || 'Not Recorded',
      email: crUser.email,
      class: cleanAssignedClass || crUser.assignedClass || '',
      gender: callerGender,
      status: 'active',
      profileImage: crUser.profileImage ?? null,
    };
  };

  if (!hasValidScope) {
    onUpdate([]);
    return () => {};
  }

  if (!db) {
    const crItem = buildCRStudentItem();
    onUpdate(crItem ? [crItem] : []);
    return () => {};
  }

  try {
    let latestUsers: Array<Partial<AdminUser> & { id: string; uid?: string; email: string; rollNumber?: string }> = [];
    let latestEnrollments: StudentEnrollment[] = [];
    let hasUsersSnapshot = false;
    let cancelled = false;
    const hydratedUsersByUid = new Map<string, Partial<AdminUser> & { id: string; uid?: string; email: string; rollNumber?: string }>();
    const attemptedHydrateUids = new Set<string>();

    const recomputeRoster = () => {
      if (!hasUsersSnapshot || cancelled) return;
      const enrollmentByUid = buildActiveEnrollmentByUidMap(latestEnrollments);
      const mergedUsers = [...latestUsers];
      const knownUserKeys = new Set<string>();
      for (const u of latestUsers) {
        if (u.uid) knownUserKeys.add(String(u.uid).trim());
        if (u.id) knownUserKeys.add(String(u.id).trim());
      }
      for (const [uidKey, hydrated] of hydratedUsersByUid.entries()) {
        if (!knownUserKeys.has(uidKey)) {
          mergedUsers.push(hydrated);
        }
      }

      const strictStudents = filterStudentsStrictlyForSection({
        users: mergedUsers,
        enrollments: latestEnrollments,
        targetSection,
        includeSuspended: sectionScope?.includeSuspended ?? true,
      });

      const studentMap = new Map<string, ClassStudentItem>();
      for (const u of strictStudents) {
        const email = String(u.email || '').trim().toLowerCase();
        const uid = String(u.uid || u.id || '').trim();
        const activeEnr = uid ? enrollmentByUid.get(uid) : undefined;
        const rollNumber = String(u.studentId || (u as any).rollNo || (u as any).rollNumber || u.id || '');
        const baseName = String(u.name || (u as any).fullName || email.split('@')[0] || 'Student');
        const mapKey = email || uid || u.id;
        if (!mapKey) continue;

        const resolvedGender = normalizeStudentGender(u.gender ?? activeEnr?.gender, 'male');
        if (requestedGenderScope !== 'all' && resolvedGender !== requestedGenderScope) {
          continue;
        }

        const displayName = isUserGR(u as AdminUser)
          ? `${baseName} (GR)`
          : isUserCR(u as AdminUser)
            ? `${baseName} (CR)`
            : baseName;

        studentMap.set(mapKey, {
          id: uid || u.id,
          uid: u.uid,
          name: displayName,
          rollNumber,
          fatherName: u.fatherName || 'Not Recorded',
          email,
          class: activeEnr?.assignedClass || u.assignedClass || cleanAssignedClass,
          gender: resolvedGender,
          status: u.status === 'suspended' ? 'suspended' : 'active',
          avatarUrl: u.avatarUrl || undefined,
          profileImage: u.profileImage ?? null,
        });
      }

      if (crUser?.email) {
        const crEmail = crUser.email.trim().toLowerCase();
        const crUid = String(crUser.uid || '').trim();
        const crId = String(crUser.id || '').trim();
        const alreadyPresent =
          studentMap.has(crEmail) ||
          Array.from(studentMap.values()).some(
            (existing) =>
              (crUid && (existing.uid === crUid || existing.id === crUid)) ||
              (crId && existing.id === crId)
          );
        if (!alreadyPresent) {
          const crItem = buildCRStudentItem();
          if (crItem) {
            studentMap.set(crEmail, crItem);
          }
        }
      }

      const seenIds = new Set<string>();
      const studentList = Array.from(studentMap.values())
        .filter((st) => {
          if (!st.id || seenIds.has(st.id)) return false;
          if (requestedGenderScope !== 'all' && st.gender !== requestedGenderScope) return false;
          seenIds.add(st.id);
          return true;
        })
        .sort((a, b) => a.rollNumber.localeCompare(b.rollNumber));
      onUpdate(studentList);
    };

    const hydrateMissingEnrolledUsers = async (enrollments: StudentEnrollment[]) => {
      const knownUserKeys = new Set<string>();
      for (const u of latestUsers) {
        if (u.uid) knownUserKeys.add(String(u.uid).trim());
        if (u.id) knownUserKeys.add(String(u.id).trim());
      }
      const missing = enrollments.filter((e) => {
        const uid = String(e.studentUid || '').trim();
        return (
          uid &&
          e.status === 'active' &&
          !knownUserKeys.has(uid) &&
          !hydratedUsersByUid.has(uid) &&
          !attemptedHydrateUids.has(uid)
        );
      });
      if (missing.length === 0) return;

      let hydratedAny = false;
      await Promise.all(
        missing.map(async (enr) => {
          const uid = String(enr.studentUid || '').trim();
          attemptedHydrateUids.add(uid);
          try {
            const fetched = await getCachedOrFetch<Record<string, any> | null>(
              `roster:user_doc:${uid}`,
              async () => {
                const snap = await getDoc(doc(db, 'users', uid));
                return snap.exists() ? { id: snap.id, ...snap.data() } : null;
              },
              5 * 60 * 1000
            );
            if (fetched) {
              if (fetched.status === 'deleted' || fetched.deleted === true || fetched.accountStatus === 'deleted') {
                return;
              }
              hydratedUsersByUid.set(uid, {
                ...(fetched as Partial<AdminUser>),
                id: String(fetched.id || uid),
                uid: String(fetched.uid || uid),
                email: String(fetched.email || enr.studentEmail || '').trim().toLowerCase(),
                name: String(fetched.name || fetched.fullName || enr.studentName || ''),
                studentId: fetched.studentId || enr.studentId,
              });
              hydratedAny = true;
            }
          } catch {
            // Best-effort targeted hydration for legacy enrollment docs
          }
        })
      );
      if (hydratedAny && !cancelled) {
        recomputeRoster();
      }
    };

    const scopedSectionId = String(targetSection.sectionId || '').trim();
    const usersChannelKey = scopedSectionId
      ? `roster:users:section:${scopedSectionId}`
      : 'roster:users:legacy_all';
    const enrollmentsChannelKey = scopedSectionId
      ? `roster:enrollments:section:${scopedSectionId}`
      : 'roster:enrollments:legacy_all';

    const unsubUsers = createSharedSubscription<
      Array<Partial<AdminUser> & { id: string; uid?: string; email: string }>
    >(
      usersChannelKey,
      (emit) => {
        const usersSource = scopedSectionId
          ? query(collection(db, 'users'), where('sectionId', '==', scopedSectionId))
          : collection(db, 'users');
        return onSnapshot(
          usersSource,
          (snapshot) => {
            const parsed: Array<Partial<AdminUser> & { id: string; uid?: string; email: string }> = [];
            snapshot.forEach((d) => {
              if (!d.exists()) return;
              const data = d.data();
              if (data.status === 'deleted' || data.deleted === true || data.accountStatus === 'deleted') {
                return;
              }
              const canonicalUid =
                data.uid ||
                data.firebaseUid ||
                (!d.id.includes('@') && !d.id.includes('_') && !d.id.startsWith('u-') ? d.id : undefined);
              parsed.push({
                ...(data as Partial<AdminUser>),
                id: d.id,
                uid: canonicalUid,
                email: String(data.email || '').trim().toLowerCase(),
                name: String(data.name || data.fullName || ''),
              });
            });
            emit(parsed);
          },
          (err) => {
            console.info('[Attendance Service] Real students listener notice:', err.message);
            emit([]);
          }
        );
      },
      (parsed) => {
        latestUsers = parsed;
        hasUsersSnapshot = true;
        if (latestEnrollments.length > 0) {
          void hydrateMissingEnrolledUsers(latestEnrollments);
        }
        recomputeRoster();
      }
    );

    const unsubEnrollments = createSharedSubscription<StudentEnrollment[]>(
      enrollmentsChannelKey,
      (emit) => {
        const enrollmentsSource = scopedSectionId
          ? query(collection(db, 'studentEnrollments'), where('sectionId', '==', scopedSectionId))
          : collection(db, 'studentEnrollments');
        return onSnapshot(
          enrollmentsSource,
          (snapshot) => {
            const list: StudentEnrollment[] = [];
            snapshot.forEach((d) => {
              if (!d.exists()) return;
              const data = d.data();
              list.push({
                id: String(data.id || d.id),
                studentUid: String(data.studentUid || ''),
                studentEmail: String(data.studentEmail || '').trim().toLowerCase(),
                studentName: String(data.studentName || ''),
                studentId: data.studentId ? String(data.studentId) : undefined,
                classId: String(data.classId || ''),
                className: String(data.className || ''),
                sectionId: String(data.sectionId || ''),
                sectionName: String(data.sectionName || ''),
                assignedClass: String(data.assignedClass || ''),
                academicSession: data.academicSession ? String(data.academicSession) : undefined,
                status: (data.status || 'active') as StudentEnrollment['status'],
                registrationStatus: data.registrationStatus === 'pending' ? 'pending' : 'approved',
                enrolledAt: String(data.enrolledAt || ''),
              });
            });
            emit(list);
          },
          () => {
            // Non-fatal if studentEnrollments cannot be queried; falls back cleanly to latestUsers Tier 2/3
          }
        );
      },
      (list) => {
        latestEnrollments = list;
        void hydrateMissingEnrolledUsers(list);
        recomputeRoster();
      }
    );

    return () => {
      cancelled = true;
      unsubUsers();
      unsubEnrollments();
    };
  } catch (err) {
    console.info('[Attendance Service] Real students setup notice:', err);
    const crItem = buildCRStudentItem();
    onUpdate(crItem ? [crItem] : []);
    return () => {};
  }
}


