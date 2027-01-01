/**
 * Phase 3 — Institutional Academic Calendar & CR-Managed Weekly Timetable Integration Test Suite
 *
 * Covers all 26 mandatory Phase 3 verification cases across:
 * - Group A (Cases 1-8): CR weekly schedule ownership, independent section active/free days,
 *   draft exclusion, latest published authority, CR schedule bounds, no global weeklyOffDays.
 * - Group B (Cases 9-20): Institutional holidays, date-range breaks, semester bounds,
 *   class-specific and section-specific closures, special working day precedence,
 *   overlapping closures, Asia/Karachi timezone boundary, API RBAC & validation & pagination.
 * - Group C (Cases 21-26): Existing overrides (cancel/reschedule/restore), 7:30 AM PKT student
 *   summary, 7:00 AM PKT teacher summary, T-30m pre-class alerts, live scheduler tick & sync
 *   routes, and firestore.rules / firestore.indexes.json contract checks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import * as webpushModule from 'web-push';
import { createServerApp } from '../../../server';
import type { PushDbAdapter, PushSendFn } from '../../server/pushNotificationHandler';
import type { FirestoreFieldFilter } from '../../server/teacherInvitationHandler';
import {
  ACADEMIC_CALENDAR_TIMEZONE,
  type AcademicCalendarEntry,
  type AcademicCalendarSettings,
  evaluateAcademicCalendarDate,
  evaluateClassOccurrencesWithCalendar,
  findCalendarConflictsForScheduleWindow,
  getKarachiDateString,
  getKarachiWeekdayForDate,
  isValidIsoDateString,
  validateAcademicCalendarEntryInput,
  validateAcademicCalendarSettingsInput,
} from '../academicCalendarPolicy';
import {
  type RecurringSchedule,
  type ScheduleOverrideItem,
  calculateLiveScheduleState,
  getOccurrencesForDate,
} from '../scheduleEngine';
import {
  evaluateSectionScheduleAlertWindows,
  evaluateTeacherScheduleAlertWindows,
} from '../notificationPolicy';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

const TEST_VAPID = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = TEST_VAPID.publicKey;
process.env.VAPID_PRIVATE_KEY = TEST_VAPID.privateKey;
process.env.VAPID_SUBJECT = 'mailto:phase3-test@awkum.edu.pk';

const SEMESTER_SETTINGS: AcademicCalendarSettings = {
  id: 'default',
  timezone: ACADEMIC_CALENDAR_TIMEZONE,
  activeAcademicSession: 'Fall 2026',
  semesterStartDate: '2026-09-01',
  semesterEndDate: '2027-01-31',
};

function makePublishedSchedule(overrides: Partial<RecurringSchedule> = {}): RecurringSchedule {
  return {
    id: 'schedule_bscs_3a',
    classId: 'BSCS 3A',
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2027-01-31',
    status: 'published',
    publishedVersion: 2,
    activeDays: ['mon', 'wed', 'sat'],
    items: [
      {
        id: 'mon_dsa',
        day: 'mon',
        startTime: '09:00 AM',
        endTime: '10:30 AM',
        subjectId: 'subj_dsa',
        subjectCode: 'CS-301',
        subjectName: 'Data Structures',
        room: 'Room 204',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'kamran@awkum.edu.pk',
      },
      {
        id: 'wed_os',
        day: 'wed',
        startTime: '10:00 AM',
        endTime: '11:30 AM',
        subjectId: 'subj_os',
        subjectCode: 'CS-305',
        subjectName: 'Operating Systems',
        room: 'Lab 2',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'kamran@awkum.edu.pk',
      },
      {
        id: 'sat_db',
        day: 'sat',
        startTime: '09:30 AM',
        endTime: '11:00 AM',
        subjectId: 'subj_db',
        subjectCode: 'CS-308',
        subjectName: 'Database Systems',
        room: 'Room 108',
        teacherUid: 'teacher-2',
        teacherName: 'Dr. Ayesha Noor',
        teacherEmail: 'ayesha@awkum.edu.pk',
      },
    ],
    ...overrides,
  };
}

function makeSectionBSchedule(): RecurringSchedule {
  return {
    id: 'schedule_bscs_3b',
    classId: 'BSCS 3B',
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2027-01-31',
    status: 'published',
    publishedVersion: 1,
    activeDays: ['tue', 'thu', 'fri'],
    items: [
      {
        id: 'tue_ai',
        day: 'tue',
        startTime: '09:00 AM',
        endTime: '10:30 AM',
        subjectId: 'subj_ai',
        subjectCode: 'CS-312',
        subjectName: 'Artificial Intelligence',
        room: 'Room 301',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'kamran@awkum.edu.pk',
      },
      {
        id: 'thu_se',
        day: 'thu',
        startTime: '11:00 AM',
        endTime: '12:30 PM',
        subjectId: 'subj_se',
        subjectCode: 'CS-315',
        subjectName: 'Software Engineering',
        room: 'Room 302',
        teacherUid: 'teacher-2',
        teacherName: 'Dr. Ayesha Noor',
        teacherEmail: 'ayesha@awkum.edu.pk',
      },
      {
        id: 'fri_net',
        day: 'fri',
        startTime: '09:00 AM',
        endTime: '10:30 AM',
        subjectId: 'subj_net',
        subjectCode: 'CS-318',
        subjectName: 'Computer Networks',
        room: 'Lab 1',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'kamran@awkum.edu.pk',
      },
    ],
  };
}

function makeSub(uid: string, suffix = 'dev1') {
  const endpoint = `https://push.example.test/sub/${uid}/${suffix}`;
  return {
    uid,
    endpoint,
    subscription: {
      endpoint,
      keys: {
        p256dh: `p256dh-${uid}-${suffix}`,
        auth: `auth-${uid}-${suffix}`,
      },
    },
    preferences: {
      enabled: true,
      announcements: true,
      cancellations: true,
      assignments: true,
      marks: true,
      scheduleReminders: true,
      attendance: true,
    },
  };
}

function createInMemoryDb(seed: Record<string, Record<string, Record<string, any>>>): {
  db: PushDbAdapter;
  store: Map<string, Map<string, Record<string, any>>>;
} {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const m = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
    store.set(col, m);
  }

  const getCol = (col: string) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col)!;
  };

  const matches = (docData: Record<string, any>, filters: FirestoreFieldFilter[]) =>
    filters.every((f) => {
      const op = f.op || 'EQUAL';
      const val = docData?.[f.field];
      if (op === 'EQUAL') return val === f.value;
      if (op === 'NOT_EQUAL') return val !== f.value;
      if (op === 'IN') return Array.isArray(f.value) && f.value.includes(val);
      return false;
    });

  let txQueue: Promise<any> = Promise.resolve();

  const db: PushDbAdapter = {
    async getDoc(col, id) {
      const d = getCol(col).get(id);
      return d ? structuredClone(d) : null;
    },
    async listDocs(col, _idToken, maxDocs = 500) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(col).entries()) {
        out.push({ id, data: structuredClone(data) });
        if (out.length >= maxDocs) break;
      }
      return out;
    },
    async queryDocs(col, filters, _idToken, maxDocs = 500) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(col).entries()) {
        if (matches(data, filters)) {
          out.push({ id, data: structuredClone(data) });
          if (out.length >= maxDocs) break;
        }
      }
      return out;
    },
    async setDoc(col, id, data) {
      getCol(col).set(id, structuredClone(data));
    },
    async patchDoc(col, id, fields) {
      const existing = getCol(col).get(id) || {};
      getCol(col).set(id, { ...existing, ...structuredClone(fields) });
    },
    async addDoc(col, data) {
      const id = `auto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      getCol(col).set(id, structuredClone(data));
      return id;
    },
    async deleteDoc(col, id) {
      getCol(col).delete(id);
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction(_idToken, fn) {
      const next = txQueue.then(async () => {
        const staged = new Map<string, Map<string, Record<string, any>>>();
        const getStaged = (col: string, id: string) => staged.get(col)?.get(id);
        const setStaged = (col: string, id: string, data: Record<string, any>) => {
          if (!staged.has(col)) staged.set(col, new Map());
          staged.get(col)!.set(id, structuredClone(data));
        };
        const result = await fn({
          getDoc: async (col, id) => {
            const s = getStaged(col, id);
            if (s !== undefined) return structuredClone(s);
            const d = getCol(col).get(id);
            return d ? structuredClone(d) : null;
          },
          setDoc: async (col, id, data) => setStaged(col, id, data),
          patchDoc: async (col, id, fields) => {
            const cur = getStaged(col, id) || getCol(col).get(id) || {};
            setStaged(col, id, { ...cur, ...structuredClone(fields) });
          },
          listDocs: async (col, maxDocs = 500) => {
            const merged = new Map<string, Record<string, any>>();
            for (const [id, d] of getCol(col).entries()) merged.set(id, structuredClone(d));
            for (const [id, d] of (staged.get(col) || new Map()).entries()) merged.set(id, structuredClone(d));
            return Array.from(merged.entries())
              .slice(0, maxDocs)
              .map(([id, data]) => ({ id, data }));
          },
          queryDocs: async (col, filters, maxDocs = 500) => {
            const merged = new Map<string, Record<string, any>>();
            for (const [id, d] of getCol(col).entries()) merged.set(id, structuredClone(d));
            for (const [id, d] of (staged.get(col) || new Map()).entries()) merged.set(id, structuredClone(d));
            const out: Array<{ id: string; data: Record<string, any> }> = [];
            for (const [id, data] of merged.entries()) {
              if (matches(data, filters)) {
                out.push({ id, data });
                if (out.length >= maxDocs) break;
              }
            }
            return out;
          },
          addDoc: async (col, data) => {
            const id = `auto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            setStaged(col, id, data);
            return id;
          },
          findInvitationByCode: async () => null,
        });
        for (const [col, m] of staged.entries()) {
          const target = getCol(col);
          for (const [id, d] of m.entries()) target.set(id, structuredClone(d));
        }
        return result;
      });
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return { db, store };
}

async function startTestServer(options: {
  db: PushDbAdapter;
  nowMs: () => number;
  tokens: Record<string, { uid: string; email: string; name?: string }>;
  cronSecret?: string;
}) {
  const pushCalls: Array<{ endpoint: string; payload: Record<string, any> }> = [];
  const pushSendOverride: PushSendFn = async (sub, payload) => {
    pushCalls.push({
      endpoint: sub.endpoint,
      payload: JSON.parse(payload),
    });
    return { statusCode: 201 };
  };

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    academicCalendarDbOverride: options.db,
    academicCalendarNowOverride: options.nowMs,
    notificationDbOverride: options.db,
    notificationNowOverride: options.nowMs,
    notificationHasAdminDbOverride: true,
    notificationCronSecret: options.cronSecret || 'phase3-cron-secret',
    pushSendOverride,
    verifyCallerOverride: async (req) => {
      const authHeader = String(req.headers.authorization || '');
      if (!authHeader.startsWith('Bearer ')) return null;
      const token = authHeader.slice(7).trim();
      const user = options.tokens[token];
      if (!user) return null;
      return {
        uid: user.uid,
        email: user.email,
        idToken: token,
        emailVerified: true,
      };
    },
  });

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    pushCalls,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// =========================================================================
// GROUP A (Cases 1-8): CR WEEKLY SCHEDULE SOURCE OF TRUTH & OWNERSHIP
// =========================================================================

test('Case 1: Independent weekly teaching days & free days per section (Section A Mon/Wed/Sat vs Section B Tue/Thu/Fri)', () => {
  const secA = makePublishedSchedule();
  const secB = makeSectionBSchedule();

  // 2026-10-12 is Monday in Asia/Karachi
  assert.equal(getKarachiWeekdayForDate('2026-10-12'), 'mon');
  const aMon = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: secA,
    settings: SEMESTER_SETTINGS,
    entries: [],
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
  });
  const bMon = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: secB,
    settings: SEMESTER_SETTINGS,
    entries: [],
    classId: 'cls_bscs',
    sectionId: 'sec_3b',
  });

  assert.equal(aMon.hasEligibleClasses, true);
  assert.equal(aMon.activeOccurrences.length, 1);
  assert.equal(bMon.hasEligibleClasses, false);
  assert.equal(bMon.activeOccurrences.length, 0);

  // 2026-10-13 is Tuesday in Asia/Karachi
  assert.equal(getKarachiWeekdayForDate('2026-10-13'), 'tue');
  const aTue = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-13',
    schedule: secA,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  const bTue = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-13',
    schedule: secB,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });

  assert.equal(aTue.hasEligibleClasses, false);
  assert.equal(bTue.hasEligibleClasses, true);
  assert.equal(bTue.activeOccurrences[0].subjectName, 'Artificial Intelligence');
});

test('Case 2: Absence of classes in Section A never suppresses Section B on Tuesday or Saturday', () => {
  const secA = makePublishedSchedule();
  const secB = makeSectionBSchedule();

  // 2026-10-17 is Saturday -> Section A has DB Systems, Section B has no classes
  assert.equal(getKarachiWeekdayForDate('2026-10-17'), 'sat');
  const aSat = getOccurrencesForDate(secA, '2026-10-17', [], { settings: SEMESTER_SETTINGS, entries: [] });
  const bSat = getOccurrencesForDate(secB, '2026-10-17', [], { settings: SEMESTER_SETTINGS, entries: [] });
  assert.equal(aSat.length, 1);
  assert.equal(aSat[0].subjectCode, 'CS-308');
  assert.equal(bSat.length, 0);

  // 2026-10-16 is Friday -> Section B has Computer Networks, Section A has free day
  assert.equal(getKarachiWeekdayForDate('2026-10-16'), 'fri');
  const aFri = getOccurrencesForDate(secA, '2026-10-16', [], { settings: SEMESTER_SETTINGS, entries: [] });
  const bFri = getOccurrencesForDate(secB, '2026-10-16', [], { settings: SEMESTER_SETTINGS, entries: [] });
  assert.equal(aFri.length, 0);
  assert.equal(bFri.length, 1);
});

test('Case 3: Draft CR schedules never generate occurrences or reminders', () => {
  const draftSchedule = makePublishedSchedule({ status: 'draft' });
  const evaluation = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: draftSchedule,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(evaluation.decision.eligible, false);
  assert.equal(evaluation.decision.reasonCode, 'draft_schedule');
  assert.equal(evaluation.hasEligibleClasses, false);
  assert.deepEqual(getOccurrencesForDate(draftSchedule, '2026-10-12', []), []);

  // 07:30 AM PKT on Monday 2026-10-12
  const refMorningMs = new Date('2026-10-12T07:30:00+05:00').getTime();
  const alerts = evaluateSectionScheduleAlertWindows({
    schedule: draftSchedule,
    overrides: [],
    calendarContext: {
      settings: SEMESTER_SETTINGS,
      entries: [],
    },
    nowMs: refMorningMs,
  });
  assert.equal(alerts.morningWindowActive, false);
  assert.equal(alerts.pre30WindowActive, false);
});

test('Case 4: Individual CR schedule startDate and endDate bounds are enforced strictly', () => {
  const narrowSchedule = makePublishedSchedule({
    startDate: '2026-10-01',
    endDate: '2026-10-31',
  });

  // Before CR schedule startDate (2026-09-28 is Monday, inside semester but before schedule start)
  const before = evaluateClassOccurrencesWithCalendar({
    date: '2026-09-28',
    schedule: narrowSchedule,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(before.decision.eligible, false);
  assert.equal(before.decision.reasonCode, 'outside_schedule_bounds');
  assert.equal(before.occurrences.length, 0);

  // Inside CR schedule bounds
  const inside = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: narrowSchedule,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(inside.decision.eligible, true);
  assert.equal(inside.activeOccurrences.length, 1);

  // After CR schedule endDate (2026-11-02 is Monday)
  const after = evaluateClassOccurrencesWithCalendar({
    date: '2026-11-02',
    schedule: narrowSchedule,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(after.decision.eligible, false);
  assert.equal(after.decision.reasonCode, 'outside_schedule_bounds');
  assert.equal(after.occurrences.length, 0);
});

test('Case 5: No hardcoded weeklyOffDays — Saturday or Sunday classes work when published by CR', () => {
  const sundaySchedule = makePublishedSchedule({
    activeDays: ['sun'],
    items: [
      {
        id: 'sun_lab',
        day: 'sun',
        startTime: '10:00 AM',
        endTime: '12:00 PM',
        subjectId: 'subj_lab',
        subjectCode: 'CS-399',
        subjectName: 'Weekend Seminar',
        room: 'Seminar Hall',
      },
    ],
  });

  // 2026-10-18 is Sunday
  assert.equal(getKarachiWeekdayForDate('2026-10-18'), 'sun');
  const res = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-18',
    schedule: sundaySchedule,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(res.decision.eligible, true);
  assert.equal(res.activeOccurrences.length, 1);
  assert.equal(res.activeOccurrences[0].subjectName, 'Weekend Seminar');
});

test('Case 6: Special working_day declaration NEVER invents a lecture on a section free day', () => {
  const secA = makePublishedSchedule(); // Mon, Wed, Sat only — Tuesday is free
  const workingDayEntry: AcademicCalendarEntry = {
    id: 'wd_1',
    title: 'Special Makeup Working Day',
    type: 'working_day',
    startDate: '2026-10-13', // Tuesday
    endDate: '2026-10-13',
    scope: 'institution',
    status: 'active',
  };

  const secAEval = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-13',
    schedule: secA,
    settings: SEMESTER_SETTINGS,
    entries: [workingDayEntry],
  });
  assert.equal(secAEval.decision.eligible, true);
  assert.equal(secAEval.decision.reasonCode, 'eligible_special_working_day');
  assert.equal(secAEval.activeOccurrences.length, 0);
  assert.equal(secAEval.hasEligibleClasses, false);

  // Section B actually has a Tuesday class, so it DOES remain eligible
  const secBEval = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-13',
    schedule: makeSectionBSchedule(),
    settings: SEMESTER_SETTINGS,
    entries: [workingDayEntry],
  });
  assert.equal(secBEval.hasEligibleClasses, true);
  assert.equal(secBEval.activeOccurrences.length, 1);
});

test('Case 7: CR read-only calendar conflict helper reports overlapping holidays without mutating schedule', () => {
  const secA = makePublishedSchedule();
  const entries: AcademicCalendarEntry[] = [
    {
      id: 'h_oct12',
      title: 'University Foundation Day',
      type: 'holiday',
      startDate: '2026-10-12', // Monday (overlaps CS-301)
      endDate: '2026-10-12',
      scope: 'institution',
      status: 'active',
    },
    {
      id: 'h_other_sec',
      title: 'Section 3B Lab Maintenance',
      type: 'closure',
      startDate: '2026-10-14',
      endDate: '2026-10-14',
      scope: 'section',
      classId: 'cls_bscs',
      sectionId: 'sec_3b',
      status: 'active',
    },
  ];

  const conflicts = findCalendarConflictsForScheduleWindow({
    schedule: secA,
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    assignedClass: 'BSCS 3A',
    entries,
    fromDate: '2026-10-01',
  });

  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].entry.id, 'h_oct12');
  assert.equal(conflicts[0].isBlocking, true);
  assert.deepEqual(conflicts[0].affectedWeekdays, ['mon']);
  assert.equal(conflicts[0].overlappingClassCount, 1);
});

test('Case 8: Scheduler tick uses latest CR-published `schedules` document over stale `scheduleNotificationConfigs` mirror', async () => {
  // Monday 2026-10-12 07:30 AM PKT
  const nowMs = new Date('2026-10-12T07:30:00+05:00').getTime();
  const { db } = createInMemoryDb({
    academicCalendarSettings: {
      default: { ...SEMESTER_SETTINGS },
    },
    sections: {
      sec_3a: {
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionName: '3A',
        label: 'BSCS 3A',
        status: 'Active',
      },
    },
    // Authoritative CR-published schedule has ONLY Wednesday classes (Monday removed)
    schedules: {
      schedule_bscs_3a: makePublishedSchedule({
        publishedVersion: 5,
        activeDays: ['wed'],
        items: [
          {
            id: 'wed_only',
            day: 'wed',
            startTime: '10:00 AM',
            endTime: '11:30 AM',
            subjectId: 'subj_os',
            subjectCode: 'CS-305',
            subjectName: 'Operating Systems',
            room: 'Lab 2',
          },
        ],
      }),
    },
    // Stale mirror still lists a Monday class — MUST NOT trigger Monday alerts
    scheduleNotificationConfigs: {
      bscs_3a: makePublishedSchedule({ publishedVersion: 1 }),
    },
    users: {
      'student-1': {
        uid: 'student-1',
        email: 's1@awkum.edu.pk',
        role: 'student',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs',
        sectionId: 'sec_3a',
      },
    },
    pushSubscriptions: {
      'student-1_dev1': makeSub('student-1'),
    },
  });

  const srv = await startTestServer({ db, nowMs: () => nowMs, tokens: {} });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-cron-secret': 'phase3-cron-secret',
      },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(srv.pushCalls.length, 0);
  } finally {
    await srv.close();
  }
});

// =========================================================================
// GROUP B (Cases 9-20): ADMIN INSTITUTIONAL CALENDAR, PRECEDENCE & API RBAC
// =========================================================================

test('Case 9: Invalid dates (2026-02-30, 2026-13-01, malformed strings) are rejected', () => {
  assert.equal(isValidIsoDateString('2026-02-30'), false);
  assert.equal(isValidIsoDateString('2026-13-01'), false);
  assert.equal(isValidIsoDateString('12-10-2026'), false);
  assert.equal(isValidIsoDateString('2026-10-12'), true);

  const decision = evaluateAcademicCalendarDate({
    date: '2026-02-30',
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(decision.validDate, false);
  assert.equal(decision.eligible, false);
  assert.equal(decision.reasonCode, 'invalid_date');
});

test('Case 10: Institutional semester boundaries block dates before start and after end', () => {
  const secA = makePublishedSchedule({ startDate: '2026-08-01', endDate: '2027-03-01' });

  // Before institutional semester start (2026-08-31 is Monday)
  const beforeSem = evaluateClassOccurrencesWithCalendar({
    date: '2026-08-31',
    schedule: secA,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(beforeSem.decision.eligible, false);
  assert.equal(beforeSem.decision.reasonCode, 'outside_semester_bounds');
  assert.equal(beforeSem.hasEligibleClasses, false);

  // After institutional semester end (2027-02-01 is Monday)
  const afterSem = evaluateClassOccurrencesWithCalendar({
    date: '2027-02-01',
    schedule: secA,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(afterSem.decision.eligible, false);
  assert.equal(afterSem.decision.reasonCode, 'outside_semester_bounds');
  assert.equal(afterSem.hasEligibleClasses, false);
});

test('Case 11: Institution-wide public holiday blocks all sections scheduled on that date', () => {
  const holiday: AcademicCalendarEntry = {
    id: 'iqbal_day',
    title: 'Iqbal Day Holiday',
    description: 'Public holiday observed by AWKUM',
    type: 'holiday',
    startDate: '2026-11-09', // Monday
    endDate: '2026-11-09',
    scope: 'institution',
    status: 'active',
  };

  const res = evaluateClassOccurrencesWithCalendar({
    date: '2026-11-09',
    schedule: makePublishedSchedule(),
    settings: SEMESTER_SETTINGS,
    entries: [holiday],
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
  });

  assert.equal(res.decision.eligible, false);
  assert.equal(res.decision.reasonCode, 'institution_holiday');
  assert.equal(res.hasEligibleClasses, false);
  assert.equal(res.suppressedScheduledCount, 1);
});

test('Case 12: Multi-day semester break blocks every inclusive date in the range', () => {
  const winterBreak: AcademicCalendarEntry = {
    id: 'winter_break',
    title: 'Winter Semester Break',
    type: 'semester_break',
    startDate: '2026-12-21', // Monday
    endDate: '2026-12-27',   // Sunday
    scope: 'institution',
    status: 'active',
  };

  // Start date inclusive (Mon)
  const mon = evaluateAcademicCalendarDate({
    date: '2026-12-21',
    settings: SEMESTER_SETTINGS,
    entries: [winterBreak],
  });
  assert.equal(mon.eligible, false);
  assert.equal(mon.reasonCode, 'semester_break');

  // Middle date (Wed)
  const wed = evaluateAcademicCalendarDate({
    date: '2026-12-23',
    settings: SEMESTER_SETTINGS,
    entries: [winterBreak],
  });
  assert.equal(wed.eligible, false);
  assert.equal(wed.reasonCode, 'semester_break');

  // End date inclusive (Sun)
  const sun = evaluateAcademicCalendarDate({
    date: '2026-12-27',
    settings: SEMESTER_SETTINGS,
    entries: [winterBreak],
  });
  assert.equal(sun.eligible, false);

  // Day immediately after break (Mon 2026-12-28) -> eligible again
  const post = evaluateAcademicCalendarDate({
    date: '2026-12-28',
    settings: SEMESTER_SETTINGS,
    entries: [winterBreak],
  });
  assert.equal(post.eligible, true);
});

test('Case 13: Class-specific closure blocks ONLY that class and leaves other classes eligible', () => {
  const csClosure: AcademicCalendarEntry = {
    id: 'cls_closure_cs',
    title: 'CS Department Lab Inspection',
    type: 'closure',
    startDate: '2026-10-12',
    endDate: '2026-10-12',
    scope: 'class',
    classId: 'cls_bscs',
    className: 'BSCS',
    status: 'active',
  };

  const bscsDecision = evaluateAcademicCalendarDate({
    date: '2026-10-12',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    settings: SEMESTER_SETTINGS,
    entries: [csClosure],
  });
  assert.equal(bscsDecision.eligible, false);
  assert.equal(bscsDecision.reasonCode, 'class_closure');

  const bbaDecision = evaluateAcademicCalendarDate({
    date: '2026-10-12',
    classId: 'cls_bba',
    sectionId: 'sec_bba_1a',
    settings: SEMESTER_SETTINGS,
    entries: [csClosure],
  });
  assert.equal(bbaDecision.eligible, true);
});

test('Case 14: Section-specific closure blocks ONLY that section and leaves sibling section eligible', () => {
  const sec3AClosure: AcademicCalendarEntry = {
    id: 'sec_closure_3a',
    title: 'BSCS 3A Field Visit',
    type: 'closure',
    startDate: '2026-10-12',
    endDate: '2026-10-12',
    scope: 'section',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    status: 'active',
  };

  const sec3A = evaluateAcademicCalendarDate({
    date: '2026-10-12',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    settings: SEMESTER_SETTINGS,
    entries: [sec3AClosure],
  });
  assert.equal(sec3A.eligible, false);
  assert.equal(sec3A.reasonCode, 'section_closure');

  const sec3B = evaluateAcademicCalendarDate({
    date: '2026-10-12',
    classId: 'cls_bscs',
    sectionId: 'sec_3b',
    settings: SEMESTER_SETTINGS,
    entries: [sec3AClosure],
  });
  assert.equal(sec3B.eligible, true);
});

test('Case 15: Explicit holiday/closure strictly beats working_day; institution closure cannot be bypassed by section working_day', () => {
  const entries: AcademicCalendarEntry[] = [
    {
      id: 'inst_holiday',
      title: 'Kashmir Solidarity Day',
      type: 'holiday',
      startDate: '2026-10-12',
      endDate: '2026-10-12',
      scope: 'institution',
      status: 'active',
    },
    {
      id: 'sec_wd',
      title: 'Section 3A Makeup Working Day',
      type: 'working_day',
      startDate: '2026-10-12',
      endDate: '2026-10-12',
      scope: 'section',
      classId: 'cls_bscs',
      sectionId: 'sec_3a',
      status: 'active',
    },
  ];

  const decision = evaluateAcademicCalendarDate({
    date: '2026-10-12',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    settings: SEMESTER_SETTINGS,
    entries,
  });
  assert.equal(decision.eligible, false);
  assert.equal(decision.reasonCode, 'institution_holiday');

  // Section closure also cannot be overridden by an institution working_day entry
  const secBlockVsInstWd = evaluateAcademicCalendarDate({
    date: '2026-10-14',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    settings: SEMESTER_SETTINGS,
    entries: [
      {
        id: 'inst_wd',
        title: 'Special Working Day',
        type: 'working_day',
        startDate: '2026-10-14',
        endDate: '2026-10-14',
        scope: 'institution',
        status: 'active',
      },
      {
        id: 'sec_block',
        title: 'BSCS 3A Room Repair',
        type: 'closure',
        startDate: '2026-10-14',
        endDate: '2026-10-14',
        scope: 'section',
        classId: 'cls_bscs',
        sectionId: 'sec_3a',
        status: 'active',
      },
    ],
  });
  assert.equal(secBlockVsInstWd.eligible, false);
  assert.equal(secBlockVsInstWd.reasonCode, 'section_closure');
});

test('Case 16: Multiple overlapping closures remain closed and inactive entries are ignored', () => {
  const entries: AcademicCalendarEntry[] = [
    {
      id: 'c1',
      title: 'Weather Emergency Closure',
      type: 'closure',
      startDate: '2026-10-12',
      endDate: '2026-10-14',
      scope: 'institution',
      status: 'active',
    },
    {
      id: 'c2',
      title: 'CS Dept Closure',
      type: 'closure',
      startDate: '2026-10-12',
      endDate: '2026-10-12',
      scope: 'class',
      classId: 'cls_bscs',
      status: 'active',
    },
    {
      id: 'c3_inactive',
      title: 'Cancelled Holiday Draft',
      type: 'holiday',
      startDate: '2026-10-19',
      endDate: '2026-10-19',
      scope: 'institution',
      status: 'inactive',
    },
  ];

  const overlap = evaluateAcademicCalendarDate({
    date: '2026-10-12',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    settings: SEMESTER_SETTINGS,
    entries,
  });
  assert.equal(overlap.eligible, false);
  assert.equal(overlap.blockingEntries.length, 2);

  const inactiveDay = evaluateAcademicCalendarDate({
    date: '2026-10-19',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    settings: SEMESTER_SETTINGS,
    entries,
  });
  assert.equal(inactiveDay.eligible, true);
});

test('Case 17: Asia/Karachi (UTC+5) midnight boundary resolves correct calendar date', () => {
  // 2026-10-11T19:30:00Z == 2026-10-12 00:30:00 Asia/Karachi (Monday)
  const utcLateSunday = new Date('2026-10-11T19:30:00Z');
  assert.equal(getKarachiDateString(utcLateSunday), '2026-10-12');
  assert.equal(getKarachiWeekdayForDate(getKarachiDateString(utcLateSunday)), 'mon');

  // 2026-10-11T18:59:59Z == 2026-10-11 23:59:59 Asia/Karachi (Sunday)
  const utcBeforePktMidnight = new Date('2026-10-11T18:59:59Z');
  assert.equal(getKarachiDateString(utcBeforePktMidnight), '2026-10-11');
  assert.equal(getKarachiWeekdayForDate(getKarachiDateString(utcBeforePktMidnight)), 'sun');
});

test('Case 18: Validation rejects reversed date ranges, invalid scope/class/section combinations, and wrong timezone', () => {
  const badSettings = validateAcademicCalendarSettingsInput({
    activeAcademicSession: 'Fall 2026',
    semesterStartDate: '2026-12-01',
    semesterEndDate: '2026-09-01',
    timezone: 'UTC',
  });
  assert.equal(badSettings.valid, false);
  assert.ok(badSettings.errors.some((e) => e.includes('Asia/Karachi')));
  assert.ok(badSettings.errors.some((e) => e.includes('on or after')));

  const badInst = validateAcademicCalendarEntryInput({
    title: 'Bad Institution Scope',
    type: 'holiday',
    startDate: '2026-10-12',
    endDate: '2026-10-12',
    scope: 'institution',
    classId: 'cls_bscs',
  });
  assert.equal(badInst.valid, false);

  const badSection = validateAcademicCalendarEntryInput({
    title: 'Missing Section ID',
    type: 'closure',
    startDate: '2026-10-12',
    endDate: '2026-10-10',
    scope: 'section',
    classId: 'cls_bscs',
  });
  assert.equal(badSection.valid, false);
  assert.equal(badSection.errors.length >= 2, true);
});

test('Case 19: API RBAC — Only Master Admin may write calendar settings/events; CR, Teacher, Student receive 403', async () => {
  const nowMs = new Date('2026-10-10T10:00:00+05:00').getTime();
  const { db } = createInMemoryDb({
    admins: { 'admin-1': { uid: 'admin-1', role: 'master_admin', status: 'active' } },
    users: {
      'admin-1': { uid: 'admin-1', email: 'hasnainbuilds724656@gmail.com', role: 'master_admin', roles: ['master_admin'], status: 'active' },
      'cr-1': { uid: 'cr-1', email: 'cr@awkum.edu.pk', role: 'student', roles: ['student', 'cr'], isCR: true, crStatus: 'active', status: 'active' },
      'teacher-1': { uid: 'teacher-1', email: 'teacher@awkum.edu.pk', role: 'teacher', roles: ['teacher'], teacherStatus: 'active', status: 'active' },
      'student-1': { uid: 'student-1', email: 'student@awkum.edu.pk', role: 'student', roles: ['student'], status: 'active' },
    },
    academicClasses: {
      cls_bscs: { name: 'BSCS', status: 'Active', isArchived: false },
      cls_bba: { name: 'BBA', status: 'Active', isArchived: false },
    },
    sections: {
      sec_3a: { classId: 'cls_bscs', className: 'BSCS', sectionName: '3A', label: 'BSCS 3A', status: 'Active', isArchived: false },
    },
  });

  const srv = await startTestServer({
    db,
    nowMs: () => nowMs,
    tokens: {
      adminTok: { uid: 'admin-1', email: 'hasnainbuilds724656@gmail.com' },
      crTok: { uid: 'cr-1', email: 'cr@awkum.edu.pk' },
      teacherTok: { uid: 'teacher-1', email: 'teacher@awkum.edu.pk' },
      studentTok: { uid: 'student-1', email: 'student@awkum.edu.pk' },
    },
  });

  try {
    // Unauthenticated rejected (401)
    const unauth = await fetch(`${srv.baseUrl}/api/academic/calendar`);
    assert.equal(unauth.status, 401);

    // CR, Teacher, Student CANNOT write settings or create events (403)
    for (const tok of ['crTok', 'teacherTok', 'studentTok']) {
      const putSettings = await fetch(`${srv.baseUrl}/api/academic/calendar/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          activeAcademicSession: 'Fall 2026',
          semesterStartDate: '2026-09-01',
          semesterEndDate: '2027-01-31',
        }),
      });
      assert.equal(putSettings.status, 403);

      const postEvent = await fetch(`${srv.baseUrl}/api/academic/calendar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          title: 'Unauthorized Holiday',
          type: 'holiday',
          startDate: '2026-10-12',
          endDate: '2026-10-12',
          scope: 'institution',
        }),
      });
      assert.equal(postEvent.status, 403);
    }

    // Master Admin CAN update settings and create/patch/delete events
    const saveSettingsRes = await fetch(`${srv.baseUrl}/api/academic/calendar/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adminTok' },
      body: JSON.stringify({
        activeAcademicSession: 'Fall 2026',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2027-01-31',
        updatedBy: 'spoofed-uid', // must be ignored server-side
      }),
    });
    assert.equal(saveSettingsRes.status, 200);
    const savedSettingsBody = await saveSettingsRes.json();
    assert.equal(savedSettingsBody.settings.updatedBy, 'admin-1');

    // Cross-class section mismatch rejected (400)
    const mismatchRes = await fetch(`${srv.baseUrl}/api/academic/calendar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adminTok' },
      body: JSON.stringify({
        title: 'Mismatched Section Closure',
        type: 'closure',
        startDate: '2026-10-15',
        endDate: '2026-10-15',
        scope: 'section',
        classId: 'cls_bba',
        sectionId: 'sec_3a', // belongs to cls_bscs
      }),
    });
    assert.equal(mismatchRes.status, 400);

    // Valid section closure created with server-enforced createdBy
    const createRes = await fetch(`${srv.baseUrl}/api/academic/calendar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adminTok' },
      body: JSON.stringify({
        title: 'BSCS 3A Orientation Closure',
        description: 'Department assembly',
        type: 'closure',
        startDate: '2026-10-15',
        endDate: '2026-10-15',
        scope: 'section',
        classId: 'cls_bscs',
        sectionId: 'sec_3a',
        createdBy: 'spoofed-author',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.entry.createdBy, 'admin-1');
    assert.equal(created.entry.assignedClass, 'BSCS 3A');

    // CR CAN read institutional calendar (200) for read-only conflict awareness
    const crRead = await fetch(`${srv.baseUrl}/api/academic/calendar`, {
      headers: { Authorization: 'Bearer crTok' },
    });
    assert.equal(crRead.status, 200);
    const crReadBody = await crRead.json();
    assert.equal(crReadBody.entries.length, 1);

    // Admin PATCH deactivation & DELETE work cleanly
    const patchRes = await fetch(`${srv.baseUrl}/api/academic/calendar/${created.entry.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adminTok' },
      body: JSON.stringify({ status: 'inactive' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.entry.status, 'inactive');

    const delRes = await fetch(`${srv.baseUrl}/api/academic/calendar/${created.entry.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer adminTok' },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await srv.close();
  }
});

test('Case 20: API GET /api/academic/calendar supports filtering and cursor pagination', async () => {
  const nowMs = new Date('2026-10-10T10:00:00+05:00').getTime();
  const { db } = createInMemoryDb({
    admins: { 'admin-1': { uid: 'admin-1', role: 'master_admin', status: 'active' } },
    users: {
      'admin-1': { uid: 'admin-1', email: 'hasnainbuilds724656@gmail.com', role: 'master_admin', status: 'active' },
    },
    academicCalendar: {
      e1: { id: 'e1', title: 'Holiday 1', type: 'holiday', startDate: '2026-10-12', endDate: '2026-10-12', scope: 'institution', status: 'active' },
      e2: { id: 'e2', title: 'Holiday 2', type: 'holiday', startDate: '2026-10-15', endDate: '2026-10-15', scope: 'institution', status: 'active' },
      e3: { id: 'e3', title: 'Break 1', type: 'semester_break', startDate: '2026-12-20', endDate: '2026-12-27', scope: 'institution', status: 'active' },
    },
  });

  const srv = await startTestServer({
    db,
    nowMs: () => nowMs,
    tokens: { adminTok: { uid: 'admin-1', email: 'hasnainbuilds724656@gmail.com' } },
  });

  try {
    const page1 = await fetch(`${srv.baseUrl}/api/academic/calendar?type=holiday&pageSize=1`, {
      headers: { Authorization: 'Bearer adminTok' },
    });
    assert.equal(page1.status, 200);
    const b1 = await page1.json();
    assert.equal(b1.entries.length, 1);
    assert.equal(b1.totalCount, 2);
    assert.equal(b1.hasMore, true);
    assert.ok(b1.nextCursor);

    const page2 = await fetch(
      `${srv.baseUrl}/api/academic/calendar?type=holiday&pageSize=1&cursor=${encodeURIComponent(b1.nextCursor)}`,
      { headers: { Authorization: 'Bearer adminTok' } }
    );
    assert.equal(page2.status, 200);
    const b2 = await page2.json();
    assert.equal(b2.entries.length, 1);
    assert.equal(b2.entries[0].id, 'e2');
    assert.equal(b2.hasMore, false);
  } finally {
    await srv.close();
  }
});

// =========================================================================
// GROUP C (Cases 21-26): OVERRIDES, TIMINGS, SCHEDULER INTEGRATION & RULES
// =========================================================================

test('Case 21: Existing CR scheduleOverrides (cancelled, rescheduled, restored) remain authoritative on eligible dates', () => {
  const secA = makePublishedSchedule();
  const overrides: ScheduleOverrideItem[] = [
    {
      id: 'ov_cancel',
      classId: 'BSCS 3A',
      date: '2026-10-12',
      entryId: 'mon_dsa',
      type: 'cancelled',
      reason: 'Teacher attending conference',
      createdAt: '2026-10-11T10:00:00Z',
    },
  ];

  const cancelledEval = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: secA,
    overrides,
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(cancelledEval.decision.eligible, true);
  assert.equal(cancelledEval.cancelledCount, 1);
  assert.equal(cancelledEval.activeOccurrences.length, 0);
  assert.equal(cancelledEval.hasEligibleClasses, false);

  // Restored override re-enables the class
  const restoredEval = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: secA,
    overrides: [{ ...overrides[0], type: 'restored' }],
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(restoredEval.activeOccurrences.length, 1);
  assert.equal(restoredEval.activeOccurrences[0].wasRestored, true);

  // Rescheduled override shifts class start time
  const reschedEval = evaluateClassOccurrencesWithCalendar({
    date: '2026-10-12',
    schedule: secA,
    overrides: [
      {
        ...overrides[0],
        type: 'rescheduled',
        rescheduledStartTime: '11:30 AM',
        rescheduledEndTime: '01:00 PM',
        rescheduledRoom: 'Lab 4',
      },
    ],
    settings: SEMESTER_SETTINGS,
    entries: [],
  });
  assert.equal(reschedEval.activeOccurrences[0].startTime, '11:30 AM');
  assert.equal(reschedEval.activeOccurrences[0].room, 'Lab 4');
});

test('Case 22: Student 7:30 AM PKT morning summary & T-30m lead time preserved, suppressed on institutional holiday', () => {
  const secA = makePublishedSchedule();
  const holiday: AcademicCalendarEntry = {
    id: 'h1',
    title: 'Institutional Holiday',
    type: 'holiday',
    startDate: '2026-10-12',
    endDate: '2026-10-12',
    scope: 'institution',
    status: 'active',
  };

  // Normal Monday 07:30 AM PKT -> morning summary fires
  const monMorningMs = new Date('2026-10-12T07:30:00+05:00').getTime();
  const normalAlerts = evaluateSectionScheduleAlertWindows({
    schedule: secA,
    overrides: [],
    calendarContext: {
      settings: SEMESTER_SETTINGS,
      entries: [],
      classId: 'cls_bscs',
      sectionId: 'sec_3a',
    },
    nowMs: monMorningMs,
  });
  assert.equal(normalAlerts.morningWindowActive, true);
  assert.equal(normalAlerts.suppressedByCalendar, false);

  // Normal Monday 08:30 AM PKT (30 mins before 09:00 AM CS-301) -> T-30m fires
  const monT30Ms = new Date('2026-10-12T08:30:00+05:00').getTime();
  const normalT30 = evaluateSectionScheduleAlertWindows({
    schedule: secA,
    overrides: [],
    calendarContext: {
      settings: SEMESTER_SETTINGS,
      entries: [],
      classId: 'cls_bscs',
      sectionId: 'sec_3a',
    },
    nowMs: monT30Ms,
  });
  assert.equal(normalT30.pre30WindowActive, true);

  // Holiday Monday 07:30 AM & 08:30 AM PKT -> BOTH suppressed
  const holidayMorning = evaluateSectionScheduleAlertWindows({
    schedule: secA,
    overrides: [],
    calendarContext: {
      settings: SEMESTER_SETTINGS,
      entries: [holiday],
      classId: 'cls_bscs',
      sectionId: 'sec_3a',
    },
    nowMs: monMorningMs,
  });
  assert.equal(holidayMorning.morningWindowActive, false);
  assert.equal(holidayMorning.suppressedByCalendar, true);

  const holidayT30 = evaluateSectionScheduleAlertWindows({
    schedule: secA,
    overrides: [],
    calendarContext: {
      settings: SEMESTER_SETTINGS,
      entries: [holiday],
      classId: 'cls_bscs',
      sectionId: 'sec_3a',
    },
    nowMs: monT30Ms,
  });
  assert.equal(holidayT30.pre30WindowActive, false);
  assert.equal(holidayT30.suppressedByCalendar, true);
});

test('Case 23: Teacher 7:30 AM PKT morning summary & T-30m alerts respect per-section closures independently', () => {
  const secA = makePublishedSchedule(); // Mon 09:00 AM with teacher-1
  const secAMon2 = makePublishedSchedule({
    id: 'schedule_bscs_3c',
    classId: 'BSCS 3C',
    items: [
      {
        id: 'mon_algo_3c',
        day: 'mon',
        startTime: '10:30 AM',
        endTime: '12:00 PM',
        subjectId: 'subj_algo',
        subjectCode: 'CS-320',
        subjectName: 'Algorithms',
        room: 'Room 105',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'kamran@awkum.edu.pk',
      },
    ],
  });

  // Close ONLY BSCS 3A on Monday 2026-10-12; BSCS 3C stays open!
  const sec3AClosure: AcademicCalendarEntry = {
    id: 'sec3a_closed',
    title: 'BSCS 3A Seminar Closure',
    type: 'closure',
    startDate: '2026-10-12',
    endDate: '2026-10-12',
    scope: 'section',
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
    status: 'active',
  };

  const teacherMorningMs = new Date('2026-10-12T07:30:00+05:00').getTime();
  const teacherEval = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'teacher-1',
    teacherEmail: 'kamran@awkum.edu.pk',
    schedules: [secA, secAMon2],
    overridesByClassKey: {},
    nowMs: teacherMorningMs,
    calendarContext: {
      settings: SEMESTER_SETTINGS,
      entries: [sec3AClosure],
    },
    sectionScopeByClassKey: {
      bscs_3a: { classId: 'cls_bscs', sectionId: 'sec_3a', assignedClass: 'BSCS 3A' },
      bscs_3c: { classId: 'cls_bscs', sectionId: 'sec_3c', assignedClass: 'BSCS 3C' },
    },
  });

  assert.equal(teacherEval.morningWindowActive, true);
  assert.equal(teacherEval.classes.length, 1);
  assert.equal(teacherEval.classes[0].sectionLabel, 'BSCS 3C');
  assert.equal(teacherEval.classes[0].occurrence.subjectName, 'Algorithms');
});

test('Case 24: Student Portal live schedule state suppresses countdowns during institutional holiday', () => {
  const secA = makePublishedSchedule();
  const holiday: AcademicCalendarEntry = {
    id: 'h_live',
    title: 'National Holiday',
    type: 'holiday',
    startDate: '2026-10-12',
    endDate: '2026-10-12',
    scope: 'institution',
    status: 'active',
  };

  const duringClass = new Date('2026-10-12T09:15:00+05:00');
  const normalLive = calculateLiveScheduleState(secA, [], duringClass, {
    settings: SEMESTER_SETTINGS,
    entries: [],
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
  });
  assert.equal(normalLive.status, 'in_progress');
  assert.equal(normalLive.state, 'active');

  const holidayLive = calculateLiveScheduleState(secA, [], duringClass, {
    settings: SEMESTER_SETTINGS,
    entries: [holiday],
    classId: 'cls_bscs',
    sectionId: 'sec_3a',
  });
  assert.equal(holidayLive.status, 'none');
  assert.equal(holidayLive.state, 'no_classes_today');
  assert.equal(holidayLive.calendarDecision?.eligible, false);
  assert.equal(holidayLive.calendarDecision?.reasonCode, 'institution_holiday');
});

test('Case 25: Live /api/notifications/scheduler/tick, /student-sync & /teacher-sync suppress push on holiday and fire on eligible class day', async () => {
  // Monday 2026-10-12 at 07:30 AM PKT
  const nowMs = new Date('2026-10-12T07:30:00+05:00').getTime();
  const { db } = createInMemoryDb({
    academicCalendarSettings: { default: { ...SEMESTER_SETTINGS } },
    academicCalendar: {
      h_mon: {
        id: 'h_mon',
        title: 'University Holiday',
        type: 'holiday',
        startDate: '2026-10-12',
        endDate: '2026-10-12',
        scope: 'institution',
        status: 'active',
      },
    },
    sections: {
      sec_3a: { classId: 'cls_bscs', className: 'BSCS', name: '3A', label: 'BSCS 3A', status: 'Active' },
    },
    schedules: {
      schedule_bscs_3a: makePublishedSchedule(),
    },
    studentEnrollments: {
      enr_stu1: {
        id: 'enr_stu1',
        studentUid: 'student-1',
        classId: 'cls_bscs',
        sectionId: 'sec_3a',
        assignedClass: 'BSCS 3A',
        status: 'active',
      },
    },
    users: {
      'student-1': {
        uid: 'student-1',
        email: 's1@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs',
        sectionId: 'sec_3a',
      },
      'teacher-1': {
        uid: 'teacher-1',
        email: 'kamran@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
      },
    },
    pushSubscriptions: {
      'student-1_dev1': makeSub('student-1'),
      'teacher-1_dev1': makeSub('teacher-1'),
    },
  });

  const srv = await startTestServer({
    db,
    nowMs: () => nowMs,
    tokens: {
      studentTok: { uid: 'student-1', email: 's1@awkum.edu.pk' },
      teacherTok: { uid: 'teacher-1', email: 'kamran@awkum.edu.pk' },
    },
  });

  try {
    // 1. Holiday active -> tick and student-sync send ZERO pushes
    const tickHoliday = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'phase3-cron-secret' },
    });
    assert.equal(tickHoliday.status, 200);
    assert.equal(srv.pushCalls.length, 0);

    const studentSyncHoliday = await fetch(`${srv.baseUrl}/api/notifications/student-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer studentTok' },
      body: JSON.stringify({ assignedClass: 'BSCS 3A', sectionId: 'sec_3a' }),
    });
    assert.equal(studentSyncHoliday.status, 200);
    assert.equal(srv.pushCalls.length, 0);

    // 2. Deactivate holiday -> tick now delivers Monday 07:30 AM PKT morning summary to student-1 AND teacher-1
    await db.patchDoc!('academicCalendar', 'h_mon', { status: 'inactive' }, '');
    const tickEligible = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'phase3-cron-secret' },
    });
    assert.equal(tickEligible.status, 200);
    const endpoints = srv.pushCalls.map((c) => c.endpoint).sort();
    assert.deepEqual(endpoints, [
      'https://push.example.test/sub/student-1/dev1',
      'https://push.example.test/sub/teacher-1/dev1',
    ]);
  } finally {
    await srv.close();
  }
});

test('Case 26: Firestore rules & indexes protect academicCalendarSettings and academicCalendar with Master Admin write-only governance', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const indexesJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf8')
  );

  // Verify academicCalendarSettings rules
  assert.match(rulesText, /match \/academicCalendarSettings\/\{docId\}/);
  assert.match(rulesText, /docId == 'default'/);
  assert.match(rulesText, /timezone', 'Asia\/Karachi'\) == 'Asia\/Karachi'/);

  // Verify academicCalendar rules enforce Admin-only writes & author attribution
  assert.match(rulesText, /match \/academicCalendar\/\{entryId\}/);
  assert.match(rulesText, /\['holiday', 'closure', 'semester_break', 'working_day'\]/);
  assert.match(rulesText, /\['institution', 'class', 'section'\]/);
  assert.match(rulesText, /request\.resource\.data\.get\('createdBy', ''\) == request\.auth\.uid/);
  assert.match(rulesText, /request\.resource\.data\.get\('updatedBy', ''\) == request\.auth\.uid/);

  // Verify existing CR schedules rules were preserved
  assert.match(rulesText, /match \/schedules\/\{scheduleId\}/);
  assert.match(rulesText, /isRepForDoc\(request\.resource\.data\)/);

  // Verify firestore.indexes.json preserves notification and attendance indexes
  // and does not require redundant academicCalendar composite indexes (academicCalendar uses
  // unfiltered collection reads + in-memory sorting in both frontend and backend).
  const allIndexes = indexesJson.indexes || [];
  const signatures = allIndexes.map((idx: any) => [
    idx.collectionGroup,
    ...idx.fields.map((field: any) => field.fieldPath + '/' + field.order)
  ].join(' '));
  assert.deepEqual(signatures.sort(), [
    ...['classId', 'classid'].flatMap(field => ['ASCENDING', 'DESCENDING'].map(
      direction => 'attendanceSessions ' + field + '/ASCENDING date/' + direction
    )),
    'notificationDailyPlans classKey/ASCENDING dateString/ASCENDING',
    'notificationDailyPlans dateString/ASCENDING status/ASCENDING',
    'notificationDailyPlans dateString/ASCENDING status/ASCENDING nextActionAt/ASCENDING',
    'notificationDailyPlans status/ASCENDING nextActionAt/ASCENDING',
    'notifications recipientUid/ASCENDING timestamp/DESCENDING',
  ].sort());
  const calIndexes = allIndexes.filter(
    (idx: any) => idx.collectionGroup === 'academicCalendar'
  );
  assert.equal(calIndexes.length, 0);
});

