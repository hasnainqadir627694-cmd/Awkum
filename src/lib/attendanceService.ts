import { auth, db } from './firebase';
import { onAuthStateChanged } from 'firebase/auth';
import {
  doc,
  getDoc,
  setDoc,
  runTransaction,
  collection,
  query,
  where,
  limit,
  orderBy,
  getDocs,
  onSnapshot,
  or,
  type QuerySnapshot,
  serverTimestamp,
} from 'firebase/firestore';
import { isSnapshotFromCache, recordListenerStart, recordOneShotRead } from './clientFirestoreMetrics';
import {
  bumpSectionContentSync,
  resolveSyncTimestampForChannel,
  subscribeToSectionContentSync,
} from './sectionContentSyncService';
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
import {
  createSharedSubscription,
  getCachedOrFetch,
  invalidateSharedChannels,
  waitForFirebaseAuthReady,
} from './firestoreSharedCache';

export interface StudentAttendanceRecord {
  studentId: string;
  studentUid?: string;
  studentName: string;
  studentEmail?: string;
  rollNumber: string;
  gender?: StudentGender;
  status: 'present' | 'absent' | 'unmarked';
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
  assignedClass?: string; // Canonical section label matching users.assignedClass
  sectionId?: string; // Canonical section ID matching users.sectionId
  className?: string;
  sectionName?: string;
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
  unmarkedCount?: number;
  attendancePercentage: number;
  finalized: boolean;
  finalizedAt: string;
  records: Record<string, StudentAttendanceRecord>;
  entries?: Record<string, any>;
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

// Per-date batch query cache (5-minute TTL) to eliminate Admin N+1 per-class getDoc loops
const DAILY_DATE_CACHE_TTL_MS = 5 * 60 * 1000;
const dailySessionsByDateCache = new Map<
  string,
  { fetchedAt: number; sessions: AttendanceSession[] }
>();

export const ATTENDANCE_LIVE_WINDOW_DAYS = 14;
const ATTENDANCE_ARCHIVE_STORAGE_PREFIX = 'awkum_att_archive_v1::';
const ATTENDANCE_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface PersistedAttendanceArchive {
  v: number;
  classKey: string;
  cutoffDate: string;
  revisedAtMs: number;
  savedAt: number;
  sessions: AttendanceSession[];
}

function getAttendanceArchiveStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore
  }
  try {
    const g = globalThis as { localStorage?: Storage };
    if (g && g.localStorage && typeof g.localStorage.getItem === 'function') {
      return g.localStorage;
    }
  } catch {
    // ignore
  }
  return null;
}

function buildAttendanceArchiveStorageKey(classId: string): string {
  const clean = normalizeClassKey(classId) || String(classId || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
  return `${ATTENDANCE_ARCHIVE_STORAGE_PREFIX}${clean}`;
}

export function readPersistedAttendanceArchive(classId: string): PersistedAttendanceArchive | null {
  const storage = getAttendanceArchiveStorage();
  if (!storage || !classId) return null;
  const key = buildAttendanceArchiveStorageKey(classId);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.sessions)) {
      storage.removeItem(key);
      return null;
    }
    return parsed as PersistedAttendanceArchive;
  } catch {
    return null;
  }
}

export function writePersistedAttendanceArchive(
  classId: string,
  cutoffDate: string,
  revisedAtMs: number,
  sessions: AttendanceSession[]
): void {
  const storage = getAttendanceArchiveStorage();
  if (!storage || !classId) return;
  const key = buildAttendanceArchiveStorageKey(classId);
  try {
    const bounded = sessions.slice(0, 140);
    const payload: PersistedAttendanceArchive = {
      v: 1,
      classKey: normalizeClassKey(classId),
      cutoffDate,
      revisedAtMs: Number.isFinite(revisedAtMs) ? revisedAtMs : 0,
      savedAt: Date.now(),
      sessions: bounded,
    };
    storage.setItem(key, JSON.stringify(payload));
  } catch {
    // non-fatal quota error
  }
}

/**
 * Computes the inclusive YYYY-MM-DD start date of the rolling live attendance window
 * in Asia/Karachi calendar dates (default: last 14 days including today).
 */
export function getRollingAttendanceCutoffDateStr(
  days: number = ATTENDANCE_LIVE_WINDOW_DAYS,
  anchorDateStr?: string
): string {
  const baseDate = String(anchorDateStr || getKarachiDateTime().date || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseDate);
  if (!match) return baseDate;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const safeDays = Math.max(1, Math.floor(days));
  const dt = new Date(Date.UTC(year, month, day));
  dt.setUTCDate(dt.getUTCDate() - (safeDays - 1));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Merges cached older attendance history (`< cutoffDate`) with live 14-day window sessions,
 * deduplicating by `session.id` (live sessions always win) and sorting descending by date.
 */
export function mergeAttendanceSessionWindows(
  archiveSessions: AttendanceSession[],
  liveSessions: AttendanceSession[]
): AttendanceSession[] {
  const byId = new Map<string, AttendanceSession>();
  if (Array.isArray(archiveSessions)) {
    for (const item of archiveSessions) {
      if (item && item.id) {
        byId.set(item.id, item);
      }
    }
  }
  if (Array.isArray(liveSessions)) {
    for (const item of liveSessions) {
      if (item && item.id) {
        byId.set(item.id, item);
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const cmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (cmp !== 0) return cmp;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function dateDiffDays(olderDateStr: string, newerDateStr: string): number {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(olderDateStr || '');
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(newerDateStr || '');
  if (!m1 || !m2) return 999;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((t2 - t1) / (24 * 60 * 60 * 1000));
}

async function fetchClassAttendanceArchiveOnce(
  cleanClass: string,
  cutoffDate: string,
  targetRevisionMs: number = 0
): Promise<AttendanceSession[]> {
  const cached = readPersistedAttendanceArchive(cleanClass);
  const cacheExpired = !cached || Date.now() - cached.savedAt > ATTENDANCE_ARCHIVE_TTL_MS;
  const revisionNewer = cached ? targetRevisionMs > cached.revisedAtMs : false;
  const rolloverGapDays = cached ? dateDiffDays(cached.cutoffDate, cutoffDate) : 999;

  if (cached && !cacheExpired && !revisionNewer && rolloverGapDays <= 3) {
    return cached.sessions;
  }

  if (!db) {
    return cached?.sessions || [];
  }

  const archiveCacheKey = `attArchive:${cleanClass.toLowerCase()}:${cutoffDate}:r${Math.max(
    targetRevisionMs,
    cached?.revisedAtMs || 0
  )}`;

  return getCachedOrFetch<AttendanceSession[]>(
    archiveCacheKey,
    async () => {
      if (!db) return cached?.sessions || [];
      try {
        const startedAt = Date.now();
        const q = query(
          collection(db, 'attendanceSessions'),
          where('classId', '==', cleanClass),
          where('date', '<', cutoffDate),
          orderBy('date', 'desc'),
          limit(120)
        );
        const snap = await getDocs(q);
        recordOneShotRead({
          collection: 'attendanceSessions',
          label: 'class_attendance_archive_120',
          source: 'attendanceService.fetchClassAttendanceArchiveOnce',
          operation: 'getDocs',
          docCount: snap.size,
          fromCache: isSnapshotFromCache(snap),
          durationMs: Date.now() - startedAt,
          fetchMode: 'initial',
        });
        const results: AttendanceSession[] = [];
        snap.forEach((d) => {
          const item = d.data() as AttendanceSession;
          if (item && item.id) {
            results.push(item);
            sessionsStore.set(item.id, item);
          }
        });
        results.sort((a, b) => b.date.localeCompare(a.date));
        writePersistedAttendanceArchive(
          cleanClass,
          cutoffDate,
          Math.max(targetRevisionMs, cached?.revisedAtMs || 0),
          results
        );
        return results;
      } catch (err) {
        console.info('[Attendance Service] Archive fetch notice:', err);
        return cached?.sessions || [];
      }
    },
    10 * 60 * 1000
  );
}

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
  savedSessions: AttendanceSession[],
  genderScope?: StudentGender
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

    const matchedTrackFinalized = matchedSaved
      ? genderScope === 'female'
        ? Boolean(
            matchedSaved.femaleTrack?.finalized ||
              (matchedSaved.finalized && !matchedSaved.maleTrack && !matchedSaved.femaleTrack)
          )
        : genderScope === 'male'
          ? Boolean(
              matchedSaved.maleTrack?.finalized ||
                (matchedSaved.finalized && !matchedSaved.femaleTrack)
            )
          : Boolean(
              matchedSaved.finalized ||
                (matchedSaved.maleTrack?.finalized && matchedSaved.femaleTrack?.finalized)
            )
      : false;

    if (matchedSaved && matchedTrackFinalized) {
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
 * Fetches all attendance sessions across sections for a single calendar date in ONE Firestore query,
 * replacing N+1 sequential per-class `getDoc` reads in the Master Admin Attendance Overview.
 * Results (including empty dates) are cached for 5 minutes unless `forceRefresh: true` is passed.
 */
export async function fetchDailyAttendanceSessionsByDate(
  date: string,
  options?: { forceRefresh?: boolean }
): Promise<AttendanceSession[]> {
  const cleanDate = String(date || '').trim();
  if (!cleanDate) return [];

  const cached = dailySessionsByDateCache.get(cleanDate);
  const now = Date.now();
  if (cached && !options?.forceRefresh && now - cached.fetchedAt < DAILY_DATE_CACHE_TTL_MS) {
    return cached.sessions;
  }

  if (!db) {
    return Array.from(sessionsStore.values()).filter((s) => s.date === cleanDate);
  }

  const cacheKey = `attendanceSessions:byDate:${cleanDate}`;
  if (options?.forceRefresh) {
    invalidateSharedChannels(cacheKey);
  }

  const fetchBatch = async (): Promise<AttendanceSession[]> => {
    await waitForFirebaseAuthReady(auth);
    const startedAt = Date.now();
    const q = query(
      collection(db, 'attendanceSessions'),
      where('date', '==', cleanDate),
      limit(200)
    );
    const snap = await getDocs(q);
    recordOneShotRead({
      collection: 'attendanceSessions',
      label: 'admin_daily_attendance_by_date',
      source: 'attendanceService.fetchDailyAttendanceSessionsByDate',
      operation: 'getDocs',
      docCount: snap.size,
      fromCache: isSnapshotFromCache(snap),
      durationMs: Date.now() - startedAt,
      fetchMode: options?.forceRefresh ? 'manual' : 'initial',
    });

    const results: AttendanceSession[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as AttendanceSession;
      if (data && (data.id || docSnap.id)) {
        const normalized: AttendanceSession = {
          ...data,
          id: data.id || docSnap.id,
        };
        results.push(normalized);
        sessionsStore.set(normalized.id, normalized);
      }
    });

    dailySessionsByDateCache.set(cleanDate, {
      fetchedAt: Date.now(),
      sessions: results,
    });
    return results;
  };

  try {
    return options?.forceRefresh
      ? await fetchBatch()
      : await getCachedOrFetch<AttendanceSession[]>(cacheKey, fetchBatch, DAILY_DATE_CACHE_TTL_MS);
  } catch (err) {
    console.info('[Attendance Service] Batch date fetch notice:', err);
    return cached?.sessions || Array.from(sessionsStore.values()).filter((s) => s.date === cleanDate);
  }
}

/**
 * Matches a list of attendance sessions (from `fetchDailyAttendanceSessionsByDate`) to a section label.
 */
export function matchAttendanceSessionForSection(
  sessions: AttendanceSession[],
  classKey: string,
  sectionId?: string
): AttendanceSession | null {
  const cleanKey = normalizeClassKey(classKey);
  const cleanSectionId = String(sectionId || '').trim().toLowerCase();
  const compactTarget = normalizeAcademicKey(classKey).replace(/\s+/g, '');

  for (const sess of sessions) {
    if (cleanSectionId && sess.sectionId && sess.sectionId.trim().toLowerCase() === cleanSectionId) {
      return sess;
    }
    const sessKey = normalizeClassKey(sess.classId || sess.assignedClass || '');
    if (cleanKey && sessKey && sessKey === cleanKey) {
      return sess;
    }
    const compactSess = normalizeAcademicKey(sess.classId || sess.assignedClass || '').replace(/\s+/g, '');
    if (compactTarget && compactSess && compactSess === compactTarget) {
      return sess;
    }
    if (sess.id && cleanKey && sess.id.toLowerCase().startsWith(`${cleanKey}_`)) {
      return sess;
    }
  }
  return null;
}

/**
 * Explicit manual refresh helper for CR/GR & reporting views.
 * Bypasses local archive/session TTL caches to fetch fresh attendance records in one bounded query,
 * updates `sessionsStore` and the persisted archive, and returns the sorted combined list.
 */
export async function refreshClassAttendanceSessionsNow(
  classId: string,
  options?: { liveWindowDays?: number }
): Promise<AttendanceSession[]> {
  const cleanClass = String(classId || '').trim();
  if (!cleanClass) return [];

  const effectiveLiveDays =
    typeof options?.liveWindowDays === 'number' && options.liveWindowDays >= 1
      ? Math.min(30, Math.round(options.liveWindowDays))
      : 2;
  const cutoffDate = getRollingAttendanceCutoffDateStr(effectiveLiveDays);

  const memoryFallback = Array.from(sessionsStore.values())
    .filter((s) => s.classId.toLowerCase() === cleanClass.toLowerCase())
    .sort((a, b) => b.date.localeCompare(a.date));

  if (!db) {
    return memoryFallback;
  }

  try {
    await waitForFirebaseAuthReady(auth);
    const startedAt = Date.now();
    let results: AttendanceSession[] = [];
    try {
      const q = query(
        collection(db, 'attendanceSessions'),
        where('classId', '==', cleanClass),
        orderBy('date', 'desc'),
        limit(120)
      );
      const snap = await getDocs(q);
      recordOneShotRead({
        collection: 'attendanceSessions',
        label: 'class_attendance_manual_refresh',
        source: 'attendanceService.refreshClassAttendanceSessionsNow',
        operation: 'getDocs',
        docCount: snap.size,
        fromCache: isSnapshotFromCache(snap),
        durationMs: Date.now() - startedAt,
        fetchMode: 'manual',
      });
      snap.forEach((d) => {
        const item = d.data() as AttendanceSession;
        if (item) {
          const normalized = { ...item, id: item.id || d.id };
          results.push(normalized);
          sessionsStore.set(normalized.id, normalized);
        }
      });
    } catch {
      const fallbackSnap = await getDocs(
        query(collection(db, 'attendanceSessions'), where('classId', '==', cleanClass), limit(120))
      );
      fallbackSnap.forEach((d) => {
        const item = d.data() as AttendanceSession;
        if (item) {
          const normalized = { ...item, id: item.id || d.id };
          results.push(normalized);
          sessionsStore.set(normalized.id, normalized);
        }
      });
    }

    results.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const olderSessions = results.filter((s) => s.date && s.date < cutoffDate);
    writePersistedAttendanceArchive(cleanClass, cutoffDate, Date.now(), olderSessions);
    invalidateSharedChannels(`attArchive:${cleanClass.toLowerCase()}`);

    return results;
  } catch (err) {
    console.info('[Attendance Service] Manual refresh notice:', err);
    return memoryFallback;
  }
}

export interface MergeGenderTrackOptions {
  genderScope?: StudentGender;
  representativeRole?: RepresentativeRoleType;
  isCorrection?: boolean;
  correctionReason?: string;
  hasOppositeGender?: boolean;
}

export type MergeGenderTrackResult =
  | { ok: true; session: AttendanceSession }
  | { ok: false; session: AttendanceSession; error: string };

/**
 * Pure dual-track attendance merger used inside Firestore transactions.
 * Preserves opposite-gender student records and track metadata when CR (male)
 * and GR (female) save into the same daily attendanceSessions document.
 */
export function mergeGenderTrackAttendanceSession(
  existing: AttendanceSession | null,
  session: AttendanceSession,
  key: string,
  options: MergeGenderTrackOptions = {}
): MergeGenderTrackResult {
  const {
    genderScope,
    representativeRole,
    isCorrection = false,
    correctionReason,
    hasOppositeGender,
  } = options;

  const trackKey: 'maleTrack' | 'femaleTrack' | null =
    genderScope === 'female' ? 'femaleTrack' : genderScope === 'male' ? 'maleTrack' : null;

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
          ok: false,
          session: existing,
          error: `${genderScope === 'female' ? 'Girls' : 'Boys'} attendance for ${session.subjectName || session.classId} has already been recorded and finalized for ${session.displayDate}. To amend records, use the controlled correction workflow.`,
        };
      }
    } else if (existing.finalized) {
      return {
        ok: false,
        session: existing,
        error: `Attendance for ${session.subjectName || session.classId} has already been recorded and finalized for ${session.displayDate}. To amend records, use the controlled correction workflow.`,
      };
    }
  }

  const nowIso = session.finalizedAt || new Date().toISOString();
  const isIncomingEmpty = Object.keys(session.records || {}).length === 0;
  let mergedRecords: Record<string, StudentAttendanceRecord> =
    isIncomingEmpty && existing?.records && Object.keys(existing.records).length > 0
      ? { ...existing.records }
      : { ...(session.records || {}) };
  let nextMaleTrack = existing?.maleTrack;
  let nextFemaleTrack = existing?.femaleTrack;
  let combinedTotal = session.totalEnrolled;
  let combinedPresent = session.presentCount;
  let combinedAbsent = session.absentCount;
  let combinedUnmarked = session.unmarkedCount ?? 0;
  let combinedPercentage = session.attendancePercentage;
  let combinedFinalized = Boolean(session.finalized ?? true);

  if (genderScope && trackKey) {
    // Preserve all opposite-gender records from existing session so CR and GR never overwrite each other
    const preservedOpposite: Record<string, StudentAttendanceRecord> = {};
    const existingScoped: Record<string, StudentAttendanceRecord> = {};
    if (existing?.records) {
      for (const [recKey, rec] of Object.entries(existing.records)) {
        const recGender = normalizeStudentGender(rec.gender, 'male');
        if (recGender !== genderScope) {
          preservedOpposite[recKey] = { ...rec, gender: recGender };
        } else {
          existingScoped[recKey] = { ...rec, gender: genderScope };
        }
      }
    }

    const incomingScoped: Record<string, StudentAttendanceRecord> = {};
    for (const [recKey, rec] of Object.entries(session.records || {})) {
      const normalizedStatus: StudentAttendanceRecord['status'] =
        rec.status === 'present'
          ? 'present'
          : rec.status === 'absent'
            ? 'absent'
            : 'unmarked';
      incomingScoped[recKey] = { ...rec, status: normalizedStatus, gender: genderScope };
    }

    // Keep latest non-empty submission: if incoming submission for this track is empty, retain existing scoped records
    const hasIncomingNonEmpty = Object.keys(incomingScoped).length > 0;
    const scopedRecords: Record<string, StudentAttendanceRecord> = hasIncomingNonEmpty
      ? {
          ...(!isCorrection ? existingScoped : {}),
          ...incomingScoped,
        }
      : existingScoped;

    mergedRecords = {
      ...preservedOpposite,
      ...scopedRecords,
    };

    const scopedList = Object.values(scopedRecords);
    const scopedPresent = scopedList.filter((r) => r.status === 'present').length;
    const scopedAbsent = scopedList.filter((r) => r.status === 'absent').length;
    const scopedUnmarked = scopedList.filter((r) => r.status === 'unmarked').length;
    const scopedTotal = scopedList.length;
    const scopedMarked = scopedPresent + scopedAbsent;
    const scopedPct = scopedMarked > 0 ? Math.round((scopedPresent / scopedMarked) * 100) : 0;

    const resolvedRepRole: 'cr' | 'gr' =
      representativeRole === 'gr' || genderScope === 'female' ? 'gr' : 'cr';

    const existingTrack = existing?.[trackKey];
    const explicitTrackDraft = Boolean(session[trackKey] && session[trackKey]?.finalized === false);
    const shouldFinalizeTrack = explicitTrackDraft
      ? false
      : hasIncomingNonEmpty || session.finalized !== false;
    const updatedTrack: AttendanceGenderTrackState = {
      ...(existingTrack || {}),
      gender: genderScope,
      genderScope,
      representativeRole: resolvedRepRole,
      workflowStatus: shouldFinalizeTrack
        ? 'confirmed'
        : scopedMarked > 0
          ? 'in_progress'
          : 'draft',
      finalized: shouldFinalizeTrack,
      finalizedAt: shouldFinalizeTrack ? nowIso : existingTrack?.finalizedAt || '',
      finalizedByUid: session.recordedByUid,
      finalizedByName: session.recordedByName,
      finalizedByEmail: session.recordedByEmail,
      confirmedAt: shouldFinalizeTrack ? nowIso : existingTrack?.confirmedAt || null,
      confirmedByUid: shouldFinalizeTrack ? session.recordedByUid : existingTrack?.confirmedByUid || null,
      confirmedByName: shouldFinalizeTrack ? session.recordedByName : existingTrack?.confirmedByName || null,
      confirmedByEmail: shouldFinalizeTrack ? session.recordedByEmail : existingTrack?.confirmedByEmail || null,
      presentCount: scopedPresent,
      absentCount: scopedAbsent,
      lateCount: 0,
      unmarkedCount: scopedUnmarked,
      totalEnrolled: scopedTotal,
      marked: scopedMarked,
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
    combinedUnmarked = allMerged.filter((r) => r.status === 'unmarked').length;
    const combinedMarked = combinedPresent + combinedAbsent;
    combinedPercentage = combinedMarked > 0 ? Math.round((combinedPresent / combinedMarked) * 100) : 0;

    const oppositeTrackFinalized =
      genderScope === 'male'
        ? Boolean(nextFemaleTrack?.finalized)
        : Boolean(nextMaleTrack?.finalized);
    combinedFinalized =
      shouldFinalizeTrack && (hasOppositeGender === false ? true : oppositeTrackFinalized);
  }

  // Keep Smart Attendance `entries` synchronized if present on existing doc
  let nextEntries = existing?.entries ? { ...existing.entries } : session.entries;
  if (nextEntries && genderScope) {
    const byUid = new Map<string, StudentAttendanceRecord>();
    const byRoll = new Map<string, StudentAttendanceRecord>();
    for (const r of Object.values(mergedRecords)) {
      if (r.studentUid) byUid.set(r.studentUid, r);
      if (r.rollNumber) byRoll.set(r.rollNumber.toLowerCase(), r);
    }
    for (const [entryUid, entry] of Object.entries(nextEntries)) {
      if (!entry) continue;
      if (normalizeStudentGender(entry.gender, 'male') !== genderScope) continue;
      const matched =
        byUid.get(entryUid) ||
        (entry.rollNumber ? byRoll.get(String(entry.rollNumber).toLowerCase()) : undefined);
      if (matched && entry.status !== matched.status) {
        nextEntries[entryUid] = {
          ...entry,
          status: matched.status,
          updatedByUid: session.recordedByUid,
          updatedByName: session.recordedByName,
          updatedAt: nowIso,
          revision: (entry.revision || 0) + 1,
        };
      }
    }
  }

  let finalSession: AttendanceSession = {
    ...(existing || {}),
    ...session,
    id: key,
    status: combinedFinalized ? 'done' : 'pending',
    totalEnrolled: combinedTotal,
    presentCount: combinedPresent,
    absentCount: combinedAbsent,
    unmarkedCount: combinedUnmarked,
    attendancePercentage: combinedPercentage,
    records: mergedRecords,
    ...(nextEntries ? { entries: nextEntries } : {}),
    ...(nextMaleTrack ? { maleTrack: nextMaleTrack } : {}),
    ...(nextFemaleTrack ? { femaleTrack: nextFemaleTrack } : {}),
    ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
    finalized: combinedFinalized,
    finalizedAt: nowIso,
  };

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

  return { ok: true, session: finalSession };
}

const inFlightAttendanceSaves = new Map<string, Promise<{ success: boolean; session: AttendanceSession; error?: string }>>();

/**
 * Saves a finalized subject or whole-class attendance session.
 * Uses a Firestore transaction so concurrent CR (Boys) and GR (Girls)
 * submissions atomically merge into one combined section attendance record.
 */
export async function saveDailyAttendanceSession(
  session: AttendanceSession,
  isCorrection = false,
  correctionReason?: string,
  options?: {
    genderScope?: StudentGender;
    representativeRole?: RepresentativeRoleType;
    hasOppositeGender?: boolean;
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
  const dedupeKey = `${key}::${genderScope || 'all'}::${isCorrection ? 'corr' : 'mark'}`;
  const existingInFlight = inFlightAttendanceSaves.get(dedupeKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const runSave = async (): Promise<{ success: boolean; session: AttendanceSession; error?: string }> => {
    const repLabel = options?.representativeRole === 'gr' || genderScope === 'female' ? 'GR' : 'CR';
    let finalSession: AttendanceSession | null = null;

    if (db) {
      const docRef = doc(db, 'attendanceSessions', key);
      try {
        const txResult = await runTransaction(db, async (tx) => {
          const snap = await tx.get(docRef);
          const authoritativeExisting = snap.exists() ? (snap.data() as AttendanceSession) : null;
          const mergeOutcome = mergeGenderTrackAttendanceSession(authoritativeExisting, session, key, {
            genderScope,
            representativeRole: options?.representativeRole,
            isCorrection,
            correctionReason,
            hasOppositeGender: options?.hasOppositeGender,
          });

          if (!mergeOutcome.ok) {
            return mergeOutcome;
          }

          tx.set(docRef, {
            ...mergeOutcome.session,
            updatedAt: serverTimestamp(),
          });
          return mergeOutcome;
        });

        if (!txResult.ok) {
          const errOutcome = txResult as { ok: false; session: AttendanceSession; error: string };
          return {
            success: false,
            session: errOutcome.session,
            error: errOutcome.error,
          };
        }
        finalSession = txResult.session;
      } catch (err: any) {
        const message = err?.message || 'Unable to save attendance record to Firestore.';
        console.warn('[Attendance Service] Firestore transaction failed:', message);
        return {
          success: false,
          session,
          error: message,
        };
      }
    } else {
      const existing = sessionsStore.get(key) || null;
      const mergeOutcome = mergeGenderTrackAttendanceSession(existing, session, key, {
        genderScope,
        representativeRole: options?.representativeRole,
        isCorrection,
        correctionReason,
        hasOppositeGender: options?.hasOppositeGender,
      });
      if (!mergeOutcome.ok) {
        const errOutcome = mergeOutcome as { ok: false; session: AttendanceSession; error: string };
        return {
          success: false,
          session: errOutcome.session,
          error: errOutcome.error,
        };
      }
      finalSession = mergeOutcome.session;
    }

    // Update local in-memory cache only after persistence succeeded
    sessionsStore.set(key, finalSession);
    if (finalSession.date) {
      dailySessionsByDateCache.delete(finalSession.date);
      invalidateSharedChannels(`attendanceSessions:byDate:${finalSession.date}`);
    }

    // If an attendance session older than the 14-day rolling live window is created or corrected,
    // bump the section sync signal so Student/CR/Teacher archive caches refresh promptly.
    const cutoffDate = getRollingAttendanceCutoffDateStr(ATTENDANCE_LIVE_WINDOW_DAYS);
    if (db && (isCorrection || (finalSession.date && finalSession.date < cutoffDate))) {
      void bumpSectionContentSync({
        sectionId: finalSession.sectionId,
        classId: finalSession.classId,
        assignedClass: finalSession.assignedClass || finalSession.classId,
        channels: ['attendanceHistory'],
      });
    }

    // Record audit log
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
  };

  const promise = runSave().finally(() => {
    inFlightAttendanceSaves.delete(dedupeKey);
  });
  inFlightAttendanceSaves.set(dedupeKey, promise);
  return promise;
}

export const saveSubjectAttendanceSession = saveDailyAttendanceSession;

/**
 * Subscribes to real-time attendance sessions for a class using a rolling live window
 * (`date >= cutoffDate`, default 14 days for CRs or configurable e.g. 2 days for Teachers)
 * seamlessly merged with locally cached finalized older history (`date < cutoffDate`).
 */
export function subscribeToClassAttendance(
  classId: string,
  onUpdate: (sessions: AttendanceSession[]) => void,
  options?: {
    sectionId?: string;
    liveWindowDays?: number;
    recentOnly?: boolean;
    pauseOnHidden?: boolean;
    gracePeriodMs?: number;
  }
): () => void {
  const cleanClass = String(classId || '').trim();
  const cleanSectionId = String(options?.sectionId || '').trim();
  const effectiveLiveDays =
    typeof options?.liveWindowDays === 'number' && options.liveWindowDays >= 1
      ? Math.min(30, Math.round(options.liveWindowDays))
      : ATTENDANCE_LIVE_WINDOW_DAYS;
  const cutoffDate = getRollingAttendanceCutoffDateStr(effectiveLiveDays);
  const recentOnly = options?.recentOnly === true;
  const initialArchive = recentOnly ? null : readPersistedAttendanceArchive(cleanClass);

  // Initial callback with memory + persisted archive cache
  const memorySessions = Array.from(sessionsStore.values()).filter(
    (s) => s.classId.toLowerCase() === cleanClass.toLowerCase()
  );
  const initialMerged = mergeAttendanceSessionWindows(initialArchive?.sessions || [], memorySessions);
  if (initialMerged.length > 0 || !db || !cleanClass) {
    onUpdate(initialMerged);
  }

  if (!db || !cleanClass) {
    return () => {};
  }

  const channelKey = recentOnly
    ? `attendanceSessions:class:${cleanClass.toLowerCase()}:recent:${effectiveLiveDays}`
    : effectiveLiveDays !== ATTENDANCE_LIVE_WINDOW_DAYS
      ? `attendanceSessions:class:${cleanClass.toLowerCase()}:d${effectiveLiveDays}`
      : `attendanceSessions:class:${cleanClass.toLowerCase()}`;

  return createSharedSubscription<AttendanceSession[]>(
    channelKey,
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubSync: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      let usedUnindexedFallback = false;
      let attachedWithUid: string | null = null;

      let currentArchive: AttendanceSession[] = initialArchive?.sessions || [];
      let currentLive: AttendanceSession[] = memorySessions.filter((s) => s.date >= cutoffDate);
      let latestKnownRevisionMs = initialArchive?.revisedAtMs || 0;

      const emitCombinedWindow = () => {
        if (disposed) return;
        const merged = mergeAttendanceSessionWindows(currentArchive, currentLive);
        // Roll any aged-out live sessions (< cutoffDate) into the persisted archive locally without extra reads
        const agedLive = currentLive.filter((s) => s.date && s.date < cutoffDate);
        if (!recentOnly && agedLive.length > 0) {
          const nextArchive = mergeAttendanceSessionWindows(currentArchive, agedLive).filter(
            (s) => s.date && s.date < cutoffDate
          );
          currentArchive = nextArchive;
          writePersistedAttendanceArchive(cleanClass, cutoffDate, latestKnownRevisionMs, nextArchive);
        }
        merged.forEach((item) => sessionsStore.set(item.id, item));
        emit(merged);
      };

      const syncArchive = async (targetRevMs: number) => {
        const loaded = await fetchClassAttendanceArchiveOnce(cleanClass, cutoffDate, targetRevMs);
        if (disposed || targetRevMs < latestKnownRevisionMs) return;
        currentArchive = loaded;
        if (targetRevMs > latestKnownRevisionMs) {
          latestKnownRevisionMs = targetRevMs;
        }
        emitCombinedWindow();
      };

      try {
        const tracker = recordListenerStart({
          collection: 'attendanceSessions',
          label: 'class_attendance_sessions_14d',
          source: 'attendanceService.subscribeToClassAttendance',
        });

        const liveResultLimit = effectiveLiveDays <= 3 ? 12 : 60;
        const buildLiveQuery = (fallbackUnindexed: boolean) =>
          fallbackUnindexed
            ? query(
                collection(db!, 'attendanceSessions'),
                where('classId', '==', cleanClass),
                limit(120)
              )
            : query(
                collection(db!, 'attendanceSessions'),
                where('classId', '==', cleanClass),
                where('date', '>=', cutoffDate),
                orderBy('date', 'desc'),
                limit(liveResultLimit)
              );

        const attachListener = () => {
          if (disposed) return;
          attachedWithUid = auth?.currentUser?.uid || null;
          if (unsub) {
            try {
              unsub();
            } catch {
              // ignore
            }
            unsub = null;
          }
          const q = buildLiveQuery(usedUnindexedFallback);
          unsub = onSnapshot(
            q,
            (snapshot) => {
              tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
              const results: AttendanceSession[] = [];
              snapshot.forEach((d) => {
                const item = d.data() as AttendanceSession;
                results.push(item);
                sessionsStore.set(item.id, item);
              });
              currentLive = results;
              emitCombinedWindow();
            },
            (error) => {
              console.info('[Attendance Service] Realtime listener notice:', error.message);
              const errCode = String((error as any)?.code || '').toLowerCase();
              if (!usedUnindexedFallback && (errCode.includes('failed-precondition') || error.message.toLowerCase().includes('index'))) {
                usedUnindexedFallback = true;
                attachListener();
                return;
              }
              emitCombinedWindow();
              if (!hasRetriedAfterAuth && auth) {
                if (!attachedWithUid && auth.currentUser) {
                  hasRetriedAfterAuth = true;
                  attachListener();
                } else if (!auth.currentUser && !unsubAuthRetry) {
                  unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                    if (user && !disposed && !hasRetriedAfterAuth) {
                      hasRetriedAfterAuth = true;
                      unsubAuthRetry?.();
                      unsubAuthRetry = null;
                      attachListener();
                    }
                  });
                }
              }
            }
          );
        };

        // Let the section revision arrive before starting a cold archive read.
        // Fall back if the sync document is offline, missing or inaccessible.
        let archiveTimer: ReturnType<typeof setTimeout> | undefined;
        if (!recentOnly) {
          let requestedRevision = -1;
          const requestArchive = () => {
            clearTimeout(archiveTimer);
            if (disposed || requestedRevision >= latestKnownRevisionMs) return;
            requestedRevision = latestKnownRevisionMs;
            void syncArchive(requestedRevision);
          };
          archiveTimer = setTimeout(requestArchive, 500);
          unsubSync = subscribeToSectionContentSync(
            { sectionId: cleanSectionId || undefined, classId: cleanClass },
            (syncDoc) => {
              if (disposed || !syncDoc) return;
              const revMs = resolveSyncTimestampForChannel(syncDoc, 'attendanceHistory');
              if (revMs > latestKnownRevisionMs) {
                latestKnownRevisionMs = revMs;
                requestArchive();
              }
            }
          );
        }

        if (auth && !auth.currentUser) {
          void waitForFirebaseAuthReady(auth).then(() => {
            if (!disposed) attachListener();
          });
        } else {
          attachListener();
        }

        return () => {
          disposed = true;
          clearTimeout(archiveTimer);
          unsubAuthRetry?.();
          unsub?.();
          unsubSync?.();
          tracker.recordEnd();
        };
      } catch (err) {
        console.info('[Attendance Service] Listener setup notice:', err);
        return () => {};
      }
    },
    (list) => {
      list.forEach((item) => sessionsStore.set(item.id, item));
      onUpdate(list);
    },
    {
      userScoped: true,
      pauseOnHidden: Boolean(options?.pauseOnHidden),
      gracePeriodMs: options?.gracePeriodMs,
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        let liveResults: AttendanceSession[] = [];
        try {
          const startedAt = Date.now();
          const q = query(
            collection(db, 'attendanceSessions'),
            where('classId', '==', cleanClass),
            where('date', '>=', cutoffDate),
            orderBy('date', 'desc'),
            limit(effectiveLiveDays <= 3 ? 12 : 60)
          );
          const snapshot = await getDocs(q);
          recordOneShotRead({
            collection: 'attendanceSessions',
            label: effectiveLiveDays <= 3 ? 'class_attendance_2d_offhours' : 'class_attendance_14d_offhours',
            source: 'attendanceService.subscribeToClassAttendance',
            operation: 'getDocs',
            docCount: snapshot.size,
            fromCache: isSnapshotFromCache(snapshot),
            durationMs: Date.now() - startedAt,
            fetchMode: 'initial',
          });
          snapshot.forEach((d) => {
            const item = d.data() as AttendanceSession;
            liveResults.push(item);
            sessionsStore.set(item.id, item);
          });
        } catch {
          const fallbackSnap = await getDocs(
            query(collection(db, 'attendanceSessions'), where('classId', '==', cleanClass), limit(120))
          );
          fallbackSnap.forEach((d) => {
            const item = d.data() as AttendanceSession;
            liveResults.push(item);
            sessionsStore.set(item.id, item);
          });
        }
        if (recentOnly) return liveResults;
        const archived = await fetchClassAttendanceArchiveOnce(cleanClass, cutoffDate);
        return mergeAttendanceSessionWindows(archived, liveResults);
      },
      metrics: {
        collection: 'attendanceSessions',
        label: effectiveLiveDays <= 3 ? 'class_attendance_sessions_2d' : 'class_attendance_sessions_14d',
        source: 'attendanceService.subscribeToClassAttendance',
      },
    }
  );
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
  onUpdate: (records: DailyAttendanceRecord[]) => void,
  options?: { sectionId?: string }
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
        if (matchedRecord.status === 'unmarked') return;
        const recGender = normalizeStudentGender(matchedRecord.gender, 'male');
        const trackFinalized =
          recGender === 'female'
            ? Boolean(sess.femaleTrack?.finalized || (sess.finalized && !sess.femaleTrack))
            : Boolean(sess.maleTrack?.finalized || (sess.finalized && !sess.maleTrack));
        if (!trackFinalized) return;

        list.push({
          date: sess.displayDate || sess.date,
          dayOfWeek: sess.dayOfWeek || 'Day',
          status: matchedRecord.status === 'present' ? 'present' : 'absent',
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

  // Subscribe to class attendance (rolling 14-day live window + cached finalized history)
  const unsubscribe = subscribeToClassAttendance(
    cleanClass,
    (liveSessions) => {
      onUpdate(extractPersonalRecords(liveSessions));
    },
    options
  );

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
  onUpdate: (summary: StudentSubjectAttendanceSummary) => void,
  options?: { sectionId?: string }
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

      if (!matchedRecord || matchedRecord.status === 'unmarked') return; // Student was unmarked or record missing
      const recGender = normalizeStudentGender(matchedRecord.gender, 'male');
      const trackFinalized =
        recGender === 'female'
          ? Boolean(sess.femaleTrack?.finalized || (sess.finalized && !sess.femaleTrack))
          : Boolean(sess.maleTrack?.finalized || (sess.finalized && !sess.maleTrack));
      if (!trackFinalized) return;

      const normalizedStatus: 'present' | 'absent' =
        matchedRecord.status === 'present' ? 'present' : 'absent';
      const subjKey = sess.subjectId || sess.subjectName || 'General';
      const subjName = sess.subjectName || sess.classId || 'Subject Class';
      const subjCode = sess.subjectCode || '';
      const isPresent = normalizedStatus === 'present';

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
        status: normalizedStatus,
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
        status: normalizedStatus,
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
  const unsubscribe = subscribeToClassAttendance(
    cleanClass,
    (liveSessions) => {
      onUpdate(computeSummary(liveSessions));
    },
    options
  );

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
    mode?: 'live' | 'cached_ttl';
    ttlMs?: number;
    gracePeriodMs?: number;
    teacherScoped?: boolean;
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

    // Enrollment snapshots can arrive before the users query (or its server update).
    let hydrationTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleHydration = () => {
      clearTimeout(hydrationTimer);
      if (!hasUsersSnapshot || cancelled || !latestEnrollments.length) return;
      hydrationTimer = setTimeout(() => {
        if (!cancelled) void hydrateMissingEnrolledUsers(latestEnrollments);
      }, 350);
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
    const hasConcreteAssignedClass = Boolean(
      cleanAssignedClass &&
        normalizedLabel &&
        normalizedLabel !== 'all' &&
        normalizedLabel !== 'all classes'
    );
    const fallbackAssignedClass = hasConcreteAssignedClass
      ? cleanAssignedClass
      : targetSection.className && targetSection.sectionName
        ? `${targetSection.className} - Section ${targetSection.sectionName}`
        : '';

    if (!scopedSectionId && !fallbackAssignedClass) {
      onUpdate([]);
      return () => {};
    }

    const rosterMode: 'live' | 'cached_ttl' = sectionScope?.mode === 'cached_ttl' ? 'cached_ttl' : 'live';
    const rosterTtlMs = sectionScope?.ttlMs ?? 12 * 60 * 1000;
    const rosterGraceMs = sectionScope?.gracePeriodMs ?? (rosterMode === 'cached_ttl' ? 90_000 : 3000);
    const isTeacherScoped = Boolean(sectionScope?.teacherScoped);

    // When Teacher Portal scopes by concrete sectionId, avoid redundant assignedClass queries and skip
    // studentEnrollments (which are restricted to Admin/Student/Rep in firestore.rules).
    const useDualClassFallback = !isTeacherScoped || !scopedSectionId;
    const effectiveFallbackClass = useDualClassFallback ? fallbackAssignedClass : '';

    // Both roster fields often point to the same documents. Preserve the two
    // original 250-row limits if the union fills up or legacy rules reject OR.
    const listenRoster = (
      name: 'users' | 'studentEnrollments',
      receive: (snapshot: QuerySnapshot, scope: 'section' | 'class' | 'both') => void,
      onError: () => void
    ) => {
      const ref = collection(db!, name);
      const section = where('sectionId', '==', scopedSectionId);
      const legacy = where('assignedClass', '==', effectiveFallbackClass);
      let stopped = false;
      let split = false;
      let union: (() => void) | undefined;
      const stops: Array<() => void> = [];
      const separate = () => {
        if (stopped || split) return;
        split = true;
        union?.();
        if (scopedSectionId) stops.push(onSnapshot(query(ref, section, limit(250)),
          snap => receive(snap, 'section'), onError));
        if (effectiveFallbackClass) stops.push(onSnapshot(query(ref, legacy, limit(250)),
          snap => receive(snap, 'class'), onError));
      };
      if (scopedSectionId && effectiveFallbackClass) {
        union = onSnapshot(query(ref, or(section, legacy), limit(250)), snap => {
          if (stopped || split) return;
          if (snap.size >= 250) separate();
          else receive(snap, 'both');
        }, separate);
      } else separate();
      return () => {
        stopped = true;
        if (!split) union?.();
        stops.forEach(stop => stop());
      };
    };

    const usersChannelKey =
      scopedSectionId && effectiveFallbackClass
        ? `roster:users:sec_cls:${scopedSectionId}:${effectiveFallbackClass.toLowerCase()}`
        : scopedSectionId
          ? `roster:users:section:${scopedSectionId}`
          : `roster:users:class:${effectiveFallbackClass.toLowerCase()}`;
    const enrollmentsChannelKey =
      scopedSectionId && effectiveFallbackClass
        ? `roster:enrollments:sec_cls:${scopedSectionId}:${effectiveFallbackClass.toLowerCase()}`
        : scopedSectionId
          ? `roster:enrollments:section:${scopedSectionId}`
          : `roster:enrollments:class:${effectiveFallbackClass.toLowerCase()}`;

    const parseRosterUserDoc = (d: any): (Partial<AdminUser> & { id: string; uid?: string; email: string }) | null => {
      if (!d.exists()) return null;
      const data = d.data();
      if (data.status === 'deleted' || data.deleted === true || data.accountStatus === 'deleted') {
        return null;
      }
      const canonicalUid =
        data.uid ||
        data.firebaseUid ||
        (!d.id.includes('@') && !d.id.includes('_') && !d.id.startsWith('u-') ? d.id : undefined);
      return {
        ...(data as Partial<AdminUser>),
        id: d.id,
        uid: canonicalUid,
        email: String(data.email || '').trim().toLowerCase(),
        name: String(data.name || data.fullName || ''),
      };
    };

    const unsubUsers = createSharedSubscription<
      Array<Partial<AdminUser> & { id: string; uid?: string; email: string }>
    >(
      usersChannelKey,
      (emit) => {
        const tracker = recordListenerStart({
          collection: 'users',
          label: scopedSectionId ? 'roster_users_by_section' : 'roster_users_by_class',
          source: 'attendanceService.subscribeToRealClassStudents',
        });
        const bySecParsed = new Map<string, Partial<AdminUser> & { id: string; uid?: string; email: string }>();
        const byClassParsed = new Map<string, Partial<AdminUser> & { id: string; uid?: string; email: string }>();

        const emitMerged = () => {
          const merged = new Map<string, Partial<AdminUser> & { id: string; uid?: string; email: string }>();
          for (const [k, v] of bySecParsed.entries()) merged.set(k, v);
          for (const [k, v] of byClassParsed.entries()) {
            if (!merged.has(k)) merged.set(k, v);
          }
          emit(Array.from(merged.values()));
        };

        const stop = listenRoster('users', (snapshot, scope) => {
          tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
          if (scope !== 'class') bySecParsed.clear();
          if (scope !== 'section') byClassParsed.clear();
          snapshot.forEach(d => {
            const item = parseRosterUserDoc(d);
            if (!item) return;
            const isSection = scope === 'section' || (scope === 'both' && d.get('sectionId') === scopedSectionId);
            (isSection ? bySecParsed : byClassParsed).set(item.uid || item.id, item);
          });
          emitMerged();
        }, emitMerged);
        return () => {
          stop();
          tracker.recordEnd();
        };
      },
      (parsed) => {
        latestUsers = parsed;
        hasUsersSnapshot = true;
        scheduleHydration();
        recomputeRoster();
      },
      {
        mode: rosterMode,
        fetchOnceTtlMs: rosterTtlMs,
        gracePeriodMs: rosterGraceMs,
        userScoped: true,
        fetchOnce: async () => {
          await waitForFirebaseAuthReady(auth);
          const merged = new Map<string, Partial<AdminUser> & { id: string; uid?: string; email: string }>();
          if (scopedSectionId) {
            const secSnap = await getDocs(
              query(collection(db, 'users'), where('sectionId', '==', scopedSectionId), limit(250))
            );
            secSnap.forEach((d) => {
              const p = parseRosterUserDoc(d);
              if (p) merged.set(p.uid || p.id, p);
            });
          }
          if (effectiveFallbackClass) {
            const clsSnap = await getDocs(
              query(collection(db, 'users'), where('assignedClass', '==', effectiveFallbackClass), limit(250))
            );
            clsSnap.forEach((d) => {
              const p = parseRosterUserDoc(d);
              const key = p?.uid || p?.id;
              if (p && key && !merged.has(key)) merged.set(key, p);
            });
          }
          return Array.from(merged.values());
        },
        metrics: {
          collection: 'users',
          label: scopedSectionId ? 'roster_users_by_section' : 'roster_users_by_class',
          source: 'attendanceService.subscribeToRealClassStudents',
        },
      }
    );

    const unsubEnrollments = isTeacherScoped
      ? () => {}
      : createSharedSubscription<StudentEnrollment[]>(
          enrollmentsChannelKey,
          (emit) => {
            const tracker = recordListenerStart({
              collection: 'studentEnrollments',
              label: scopedSectionId ? 'roster_enrollments_by_section' : 'roster_enrollments_by_class',
              source: 'attendanceService.subscribeToRealClassStudents',
            });
            const bySecEnrollments = new Map<string, StudentEnrollment>();
            const byClassEnrollments = new Map<string, StudentEnrollment>();

            const emitMergedEnrollments = () => {
              const merged = new Map<string, StudentEnrollment>();
              for (const [k, v] of bySecEnrollments.entries()) merged.set(k, v);
              for (const [k, v] of byClassEnrollments.entries()) {
                if (!merged.has(k)) merged.set(k, v);
              }
              emit(Array.from(merged.values()));
            };

            const parseEnrollmentDoc = (d: any): StudentEnrollment | null => {
              if (!d.exists()) return null;
              const data = d.data();
              return {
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
              };
            };

            const stop = listenRoster('studentEnrollments', (snapshot, scope) => {
              tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
              if (scope !== 'class') bySecEnrollments.clear();
              if (scope !== 'section') byClassEnrollments.clear();
              snapshot.forEach(d => {
                const item = parseEnrollmentDoc(d);
                if (!item) return;
                const isSection = scope === 'section' || (scope === 'both' && d.get('sectionId') === scopedSectionId);
                (isSection ? bySecEnrollments : byClassEnrollments).set(item.studentUid || item.id, item);
              });
              emitMergedEnrollments();
            }, emitMergedEnrollments);
            return () => {
              stop();
              tracker.recordEnd();
            };
          },
          (list) => {
            latestEnrollments = list;
            scheduleHydration();
            recomputeRoster();
          },
          {
            fetchOnce: async () => {
              await waitForFirebaseAuthReady(auth);
              const merged = new Map<string, StudentEnrollment>();
              const parseEnr = (d: any): StudentEnrollment | null => {
                if (!d.exists()) return null;
                const data = d.data();
                return {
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
                };
              };
              if (scopedSectionId) {
                const secSnap = await getDocs(
                  query(collection(db, 'studentEnrollments'), where('sectionId', '==', scopedSectionId), limit(250))
                );
                secSnap.forEach((d) => {
                  const enr = parseEnr(d);
                  if (enr) merged.set(enr.studentUid || enr.id, enr);
                });
              }
              if (effectiveFallbackClass) {
                const clsSnap = await getDocs(
                  query(
                    collection(db, 'studentEnrollments'),
                    where('assignedClass', '==', effectiveFallbackClass),
                    limit(250)
                  )
                );
                clsSnap.forEach((d) => {
                  const enr = parseEnr(d);
                  const key = enr?.studentUid || enr?.id;
                  if (enr && key && !merged.has(key)) merged.set(key, enr);
                });
              }
              return Array.from(merged.values());
            },
            metrics: {
              collection: 'studentEnrollments',
              label: scopedSectionId ? 'roster_enrollments_by_section' : 'roster_enrollments_legacy_bounded',
              source: 'attendanceService.subscribeToRealClassStudents',
            },
          }
        );

    return () => {
      cancelled = true;
      clearTimeout(hydrationTimer);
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

/**
 * Forces an immediate refresh of the cached teacher roster channel(s).
 */
export function refreshTeacherClassRosterCache(sectionId?: string | null): void {
  const cleanSection = String(sectionId || '').trim();
  if (cleanSection) {
    invalidateSharedChannels(`roster:users:section:${cleanSection}`);
    invalidateSharedChannels(`roster:users:sec_cls:${cleanSection}:`);
  } else {
    invalidateSharedChannels('roster:users:');
  }
}
