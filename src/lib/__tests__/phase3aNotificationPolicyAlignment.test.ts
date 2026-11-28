/**
 * Phase 3A: Notification Policy Alignment — Comprehensive Regression Suite
 *
 * Covers all 27 required policy verification cases:
 * - Teacher Announcements (1–8)
 * - Daily 7:30 AM Asia/Karachi Notifications (1–6)
 * - First Valid Class 30-Minute Reminder (1–5)
 * - Combined Notification & Atomic Deduplication (1–5)
 * - Firestore Admin Access Fail-Closed Guard (1–3)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../../server';
import {
  SCHEDULE_MORNING_SUMMARY_MINUTES_PKT,
  TEACHER_MORNING_SUMMARY_MINUTES_PKT,
  evaluateSectionScheduleAlertWindows,
  evaluateTeacherScheduleAlertWindows,
} from '../notificationPolicy';
import { createScheduleNotificationController } from '../../server/scheduleNotificationHandler';
import type { PushDbAdapter, PushSendFn } from '../../server/pushNotificationHandler';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import type { RecurringSchedule, ScheduleOverrideItem } from '../scheduleEngine';

function clone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

function pktMs(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+05:00`);
}

// 2026-11-23 is Monday in Asia/Karachi; 2026-11-24 is Tuesday
const MON = '2026-11-23';
const TUE = '2026-11-24';

function createAtomicMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  let txQueue: Promise<any> = Promise.resolve();
  let autoId = 1;

  const ensureCol = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };

  for (const [col, docs] of Object.entries(seed)) {
    const m = ensureCol(col);
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, clone({ ...data, id: data.id || id }));
    }
  }

  const filterList = (
    source: Map<string, Map<string, Record<string, any>>>,
    col: string,
    filters: FirestoreFieldFilter[],
    maxDocs = 1000
  ) => {
    const m = source.get(col);
    if (!m) return [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of m.entries()) {
      const ok = filters.every((f) => {
        const actual = data[f.field];
        const op = f.op || 'EQUAL';
        if (op === 'EQUAL') return actual === f.value;
        if (op === 'NOT_EQUAL') return actual !== f.value;
        if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
        return true;
      });
      if (ok) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
    }
    return out;
  };

  const db: PushDbAdapter = {
    getDoc: async (col, docId) => {
      const val = ensureCol(col).get(docId);
      return val ? clone(val) : null;
    },
    setDoc: async (col, docId, data) => {
      ensureCol(col).set(docId, clone({ ...data, id: data.id || docId }));
    },
    patchDoc: async (col, docId, data) => {
      const m = ensureCol(col);
      const cur = m.get(docId) || {};
      m.set(docId, clone({ ...cur, ...data, id: docId }));
    },
    listDocs: async (col, _token, maxDocs = 1000) => {
      const m = ensureCol(col);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of m.entries()) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
      return out;
    },
    queryDocs: async (col, filters, _token, maxDocs = 1000) => filterList(store, col, filters, maxDocs),
    addDoc: async (col, data) => {
      const id = `doc_${autoId++}`;
      ensureCol(col).set(id, clone({ ...data, id }));
      return id;
    },
    deleteDoc: async (col, docId) => {
      ensureCol(col).delete(docId);
    },
    findInvitationByCode: async () => null,
    // Strictly serialized atomic transaction queue to simulate Firestore transaction concurrency
    // Applies only documents modified inside the transaction (never clobbers unrelated collections)
    runTransaction: async (_token, fn) => {
      const next = txQueue.then(async () => {
        const staged = new Map<string, Map<string, Record<string, any>>>();

        const getStaged = (col: string, docId: string): Record<string, any> | undefined => {
          return staged.get(col)?.get(docId);
        };

        const setStaged = (col: string, docId: string, data: Record<string, any>) => {
          let m = staged.get(col);
          if (!m) {
            m = new Map();
            staged.set(col, m);
          }
          m.set(docId, clone({ ...data, id: data.id || docId }));
        };

        const readMergedCollection = (col: string) => {
          const merged = new Map<string, Record<string, any>>();
          for (const [id, d] of ensureCol(col).entries()) merged.set(id, clone(d));
          for (const [id, d] of (staged.get(col) || new Map()).entries()) merged.set(id, clone(d));
          return merged;
        };

        const tx: TeacherInvitationTxContext = {
          getDoc: async (col, docId) => {
            const s = getStaged(col, docId);
            if (s !== undefined) return clone(s);
            const val = ensureCol(col).get(docId);
            return val ? clone(val) : null;
          },
          setDoc: async (col, docId, data) => {
            setStaged(col, docId, data);
          },
          patchDoc: async (col, docId, data) => {
            const cur = getStaged(col, docId) || ensureCol(col).get(docId) || {};
            setStaged(col, docId, { ...cur, ...data, id: docId });
          },
          listDocs: async (col, maxDocs = 1000) => {
            const out: Array<{ id: string; data: Record<string, any> }> = [];
            for (const [id, d] of readMergedCollection(col).entries()) {
              out.push({ id, data: clone(d) });
              if (out.length >= maxDocs) break;
            }
            return out;
          },
          queryDocs: async (col, filters, maxDocs = 1000) => {
            const tmp = new Map<string, Map<string, Record<string, any>>>();
            tmp.set(col, readMergedCollection(col));
            return filterList(tmp, col, filters, maxDocs);
          },
          addDoc: async (col, data) => {
            const id = `doc_${autoId++}`;
            setStaged(col, id, { ...data, id });
            return id;
          },
          findInvitationByCode: async () => null,
        };

        const result = await fn(tx);
        for (const [col, m] of staged.entries()) {
          const target = ensureCol(col);
          for (const [id, d] of m.entries()) {
            target.set(id, clone(d));
          }
        }
        return result;
      });
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return {
    db,
    getAll: (col: string) =>
      Array.from(ensureCol(col).entries()).map(([id, data]) => ({ id, data: clone(data) })),
    getOne: (col: string, id: string) => {
      const val = ensureCol(col).get(id);
      return val ? clone(val) : null;
    },
  };
}

function buildTeacherAnnouncementSeed() {
  return {
    academicClasses: {
      cls_bsse: { id: 'cls_bsse', name: 'BSSE', status: 'active' },
    },
    sections: {
      sec_a: {
        id: 'sec_a',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'A',
        displayName: 'BSSE - Section A',
        status: 'active',
      },
      sec_b: {
        id: 'sec_b',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'B',
        displayName: 'BSSE - Section B',
        status: 'active',
      },
    },
    subjects: {
      sub_se_a: {
        id: 'sub_se_a',
        name: 'Software Engineering',
        code: 'SE-301',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE - Section A',
        teacherUid: 'uid_teacher_a',
        teacherEmail: 'teacher.a@awkum.edu.pk',
        status: 'active',
      },
      sub_se_b: {
        id: 'sub_se_b',
        name: 'Software Engineering',
        code: 'SE-301',
        classId: 'cls_bsse',
        sectionId: 'sec_b',
        assignedClass: 'BSSE - Section B',
        teacherUid: 'uid_teacher_b',
        teacherEmail: 'teacher.b@awkum.edu.pk',
        status: 'active',
      },
    },
    subjectTeacherAssignments: {
      asg_teacher_a: {
        id: 'asg_teacher_a',
        teacherUid: 'uid_teacher_a',
        teacherEmail: 'teacher.a@awkum.edu.pk',
        subjectId: 'sub_se_a',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
    },
    users: {
      uid_admin: {
        uid: 'uid_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'admin',
        roles: ['admin'],
        status: 'active',
      },
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        email: 'teacher.a@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
      },
      uid_teacher_revoked: {
        uid: 'uid_teacher_revoked',
        email: 'teacher.rev@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'revoked',
        status: 'active',
      },
      uid_stu_a1: {
        uid: 'uid_stu_a1',
        email: 'stu.a1@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
      uid_stu_a_inactive: {
        uid: 'uid_stu_a_inactive',
        email: 'stu.ainactive@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
      uid_stu_a_suspended: {
        uid: 'uid_stu_a_suspended',
        email: 'stu.asusp@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'suspended',
      },
      uid_stu_b1: {
        uid: 'uid_stu_b1',
        email: 'stu.b1@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_b',
        status: 'active',
      },
      // CR enrolled in sec_a -> MUST receive teacher A announcement
      uid_cr_enrolled: {
        uid: 'uid_cr_enrolled',
        email: 'cr.enrolled@awkum.edu.pk',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
      // GR NOT enrolled in sec_a (only holds grAssignments without active enrollment in sec_a) -> MUST NOT receive!
      uid_gr_not_enrolled: {
        uid: 'uid_gr_not_enrolled',
        email: 'gr.notenrolled@awkum.edu.pk',
        role: 'gr',
        roles: ['gr'],
        isGR: true,
        grStatus: 'active',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
    },
    studentEnrollments: {
      enr_a1: {
        id: 'enr_a1',
        studentUid: 'uid_stu_a1',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
      enr_a_inactive: {
        id: 'enr_a_inactive',
        studentUid: 'uid_stu_a_inactive',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'revoked',
      },
      enr_a_suspended: {
        id: 'enr_a_suspended',
        studentUid: 'uid_stu_a_suspended',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
      enr_cr_a: {
        id: 'enr_cr_a',
        studentUid: 'uid_cr_enrolled',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
      enr_b1: {
        id: 'enr_b1',
        studentUid: 'uid_stu_b1',
        classId: 'cls_bsse',
        sectionId: 'sec_b',
        status: 'active',
      },
    },
    crAssignments: {
      cr_a: {
        id: 'cr_a',
        uid: 'uid_cr_enrolled',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
    },
    grAssignments: {
      gr_a: {
        id: 'gr_a',
        uid: 'uid_gr_not_enrolled',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        status: 'active',
      },
    },
    pushSubscriptions: {
      sub_a1: {
        uid: 'uid_stu_a1',
        preferences: { enabled: true, announcements: true },
        subscription: { endpoint: 'https://push.test/a1', keys: { p256dh: 'k', auth: 'a' } },
      },
      sub_a_inactive: {
        uid: 'uid_stu_a_inactive',
        preferences: { enabled: true, announcements: true },
        subscription: { endpoint: 'https://push.test/a_inactive', keys: { p256dh: 'k', auth: 'a' } },
      },
      sub_a_susp: {
        uid: 'uid_stu_a_suspended',
        preferences: { enabled: true, announcements: true },
        subscription: { endpoint: 'https://push.test/a_susp', keys: { p256dh: 'k', auth: 'a' } },
      },
      sub_b1: {
        uid: 'uid_stu_b1',
        preferences: { enabled: true, announcements: true },
        subscription: { endpoint: 'https://push.test/b1', keys: { p256dh: 'k', auth: 'a' } },
      },
      sub_cr_enrolled: {
        uid: 'uid_cr_enrolled',
        preferences: { enabled: true, announcements: true },
        subscription: { endpoint: 'https://push.test/cr_enrolled', keys: { p256dh: 'k', auth: 'a' } },
      },
      sub_gr_not_enrolled: {
        uid: 'uid_gr_not_enrolled',
        preferences: { enabled: true, announcements: true },
        subscription: { endpoint: 'https://push.test/gr_not_enrolled', keys: { p256dh: 'k', auth: 'a' } },
      },
    },
  };
}

async function withTestServer(
  opts: {
    seed?: Record<string, Record<string, Record<string, any>>>;
    nowMs?: () => number;
    cronSecret?: string;
    hasAdminDb?: boolean;
  },
  fn: (ctx: {
    mem: ReturnType<typeof createAtomicMemoryDb>;
    pushEndpoints: string[];
    call: (
      method: string,
      path: string,
      caller: { uid: string; email: string } | null,
      body?: any,
      headers?: Record<string, string>
    ) => Promise<{ status: number; data: any }>;
  }) => Promise<void>
) {
  const mem = createAtomicMemoryDb(opts.seed || {});
  const pushEndpoints: string[] = [];
  const pushSendOverride: PushSendFn = async (sub) => {
    pushEndpoints.push(sub.endpoint);
    return { statusCode: 201 };
  };

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    notificationCronSecret: opts.cronSecret ?? 'phase3a_secret_token',
    notificationHasAdminDbOverride: opts.hasAdminDb,
    notificationDbOverride: mem.db,
    notificationNowOverride: opts.nowMs,
    pushSendOverride,
    verifyCallerOverride: async (req) => {
      const uid = String(req.headers['x-test-uid'] || '').trim();
      const email = String(req.headers['x-test-email'] || '').trim().toLowerCase();
      if (!uid) return null;
      return {
        uid,
        email,
        emailVerified: true,
        idToken: `tok_${uid}`,
      } as InvitationVerifiedCaller;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  const call = async (
    method: string,
    urlPath: string,
    caller: { uid: string; email: string } | null,
    body?: any,
    extraHeaders?: Record<string, string>
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(extraHeaders || {}),
    };
    if (caller) {
      headers['x-test-uid'] = caller.uid;
      headers['x-test-email'] = caller.email;
    }
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  try {
    await fn({ mem, pushEndpoints, call });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ============================================================================
// 1. TEACHER ANNOUNCEMENTS (Cases 1–8)
// ============================================================================
test('Phase 3A — Teacher Announcements (Cases 1–8): enrolled students only, CR/GR only if enrolled, strict scope & RBAC enforcement', async () => {
  await withTestServer({ seed: buildTeacherAnnouncementSeed() }, async ({ mem, pushEndpoints, call }) => {
    const teacherA = { uid: 'uid_teacher_a', email: 'teacher.a@awkum.edu.pk' };

    // Cases 1, 2, 3, 4: Authorized teacher -> ONLY active enrolled students in sec_a
    // Includes uid_stu_a1 & uid_cr_enrolled (enrolled CR)
    // Excludes uid_stu_b1 (other section), uid_stu_a_inactive (revoked enrollment),
    // uid_stu_a_suspended (suspended user), AND uid_gr_not_enrolled (not enrolled in studentEnrollments)
    const okRes = await call('POST', '/api/notifications/broadcast-event', teacherA, {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'p3a_ann_1',
      announcementId: 'p3a_ann_1',
      title: 'Midterm Syllabus',
      body: 'Focus on chapters 1-3.',
      classId: 'cls_bsse',
      sectionId: 'sec_a',
      subjectId: 'sub_se_a',
      teacherAudienceMode: 'enrolled_students',
      audienceRoles: ['student'],
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.senderRole, 'teacher');

    const sentNotifs = mem
      .getAll('notifications')
      .filter((n) => n.data.sourceId === 'p3a_ann_1')
      .map((n) => n.data.recipientUid)
      .sort();
    assert.deepEqual(sentNotifs, ['uid_cr_enrolled', 'uid_stu_a1']);
    assert.deepEqual([...pushEndpoints].sort(), [
      'https://push.test/a1',
      'https://push.test/cr_enrolled',
    ]);

    // Case 5: Teacher attempts to send to another class/section -> rejected (403)
    pushEndpoints.length = 0;
    const wrongSection = await call('POST', '/api/notifications/broadcast-event', teacherA, {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'p3a_ann_wrong_sec',
      title: 'Wrong Section',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_b',
      subjectId: 'sub_se_b',
      teacherAudienceMode: 'enrolled_students',
    });
    assert.equal(wrongSection.status, 403);
    assert.equal(wrongSection.data.code, 'FORBIDDEN_SCOPE');

    // Case 6: Teacher attempts to supply arbitrary recipientUids -> rejected (403)
    const arbitraryUids = await call('POST', '/api/notifications/broadcast-event', teacherA, {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'p3a_ann_arb_uids',
      title: 'Arbitrary UIDs',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_a',
      subjectId: 'sub_se_a',
      recipientUids: ['uid_stu_b1', 'uid_gr_not_enrolled'],
    });
    assert.equal(arbitraryUids.status, 403);
    assert.equal(arbitraryUids.data.code, 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED');

    // Extra check: Teacher attempts extra CR/GR-only audience or global student blast (missing sectionId) -> rejected (403)
    const crOnlyAttempt = await call('POST', '/api/notifications/broadcast-event', teacherA, {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'p3a_ann_cr_only',
      title: 'CR Only',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_a',
      teacherAudienceMode: 'cr_only',
      audienceRoles: ['cr'],
    });
    assert.equal(crOnlyAttempt.status, 403);
    assert.equal(crOnlyAttempt.data.code, 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED');

    const globalAttempt = await call('POST', '/api/notifications/broadcast-event', teacherA, {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'p3a_ann_global',
      title: 'Global Blast',
      body: 'Blocked',
      teacherAudienceMode: 'enrolled_students',
      audienceRoles: ['student'],
    });
    assert.equal(globalAttempt.status, 403);
    assert.equal(globalAttempt.data.code, 'FORBIDDEN_SCOPE');

    // Case 7: Revoked teacher attempts to send -> rejected (403)
    const revokedTeacher = await call(
      'POST',
      '/api/notifications/broadcast-event',
      { uid: 'uid_teacher_revoked', email: 'teacher.rev@awkum.edu.pk' },
      {
        category: 'announcements',
        eventType: 'announcement_published',
        eventId: 'p3a_ann_revoked',
        title: 'Revoked',
        body: 'Blocked',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        teacherAudienceMode: 'enrolled_students',
      }
    );
    assert.equal(revokedTeacher.status, 403);

    // Case 8: Student attempts to send teacher announcement -> rejected (403)
    const studentForged = await call(
      'POST',
      '/api/notifications/broadcast-event',
      { uid: 'uid_stu_a1', email: 'stu.a1@awkum.edu.pk' },
      {
        category: 'announcements',
        eventType: 'announcement_published',
        eventId: 'p3a_ann_stu',
        title: 'Student Forged',
        body: 'Blocked',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        teacherAudienceMode: 'enrolled_students',
      }
    );
    assert.equal(studentForged.status, 403);
    assert.equal(pushEndpoints.length, 0);
  });
});

// ============================================================================
// 2. DAILY 7:30 AM ASIA/KARACHI NOTIFICATIONS (Cases 1–6)
// ============================================================================
test('Phase 3A — Daily 7:30 AM PKT Notifications (Cases 1–6): unified 7:30 AM for students & teachers, silent on free/cancelled/invalid days', () => {
  assert.equal(SCHEDULE_MORNING_SUMMARY_MINUTES_PKT, 7 * 60 + 30);
  assert.equal(TEACHER_MORNING_SUMMARY_MINUTES_PKT, 7 * 60 + 30);

  const scheduleWithValidMonday: RecurringSchedule = {
    id: 'sched_a',
    classId: 'BSSE - Section A',
    status: 'published',
    items: [
      {
        id: 'mon_1',
        day: 'mon',
        startTime: '09:30',
        endTime: '11:00',
        subjectId: 'sub_se_a',
        subjectName: 'Software Engineering',
        subjectCode: 'SE-301',
        room: 'Room 101',
        teacherUid: 'uid_teacher_a',
        teacherName: 'Dr. Kamran',
      },
    ],
  };

  // Case 1 & 2: Student + Teacher both silent at 07:00 and 07:29, active at 07:30 PKT
  const stu729 = evaluateSectionScheduleAlertWindows({
    schedule: scheduleWithValidMonday,
    nowMs: pktMs(MON, '07:29'),
  });
  assert.equal(stu729.morningWindowActive, false);

  const stu730 = evaluateSectionScheduleAlertWindows({
    schedule: scheduleWithValidMonday,
    nowMs: pktMs(MON, '07:30'),
  });
  assert.equal(stu730.morningWindowActive, true);
  assert.equal(stu730.combinedWindowActive, false);

  const tch700 = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [scheduleWithValidMonday],
    nowMs: pktMs(MON, '07:00'),
  });
  assert.equal(tch700.morningWindowActive, false);

  const tch729 = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [scheduleWithValidMonday],
    nowMs: pktMs(MON, '07:29'),
  });
  assert.equal(tch729.morningWindowActive, false);

  const tch730 = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [scheduleWithValidMonday],
    nowMs: pktMs(MON, '07:30'),
  });
  assert.equal(tch730.morningWindowActive, true);
  assert.equal(tch730.combinedWindowActive, false);

  // Case 3 & 4: Free day (Tuesday) -> NO morning notification for student or teacher
  const stuFree = evaluateSectionScheduleAlertWindows({
    schedule: scheduleWithValidMonday,
    nowMs: pktMs(TUE, '07:30'),
  });
  assert.equal(stuFree.hasClassesToday, false);
  assert.equal(stuFree.morningWindowActive, false);

  const tchFree = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [scheduleWithValidMonday],
    nowMs: pktMs(TUE, '07:30'),
  });
  assert.equal(tchFree.hasClassesToday, false);
  assert.equal(tchFree.morningWindowActive, false);

  // Case 5: All classes cancelled -> NO morning notification
  const cancelOverride: ScheduleOverrideItem[] = [
    {
      id: 'ov_cancel',
      classId: 'BSSE - Section A',
      date: MON,
      entryId: 'mon_1',
      type: 'cancelled',
    },
  ];
  const stuCancelled = evaluateSectionScheduleAlertWindows({
    schedule: scheduleWithValidMonday,
    overrides: cancelOverride,
    nowMs: pktMs(MON, '07:30'),
  });
  assert.equal(stuCancelled.hasClassesToday, false);
  assert.equal(stuCancelled.morningWindowActive, false);

  const tchCancelled = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [scheduleWithValidMonday],
    overridesByClassKey: { bsse___section_a: cancelOverride },
    nowMs: pktMs(MON, '07:30'),
  });
  assert.equal(tchCancelled.hasClassesToday, false);
  assert.equal(tchCancelled.morningWindowActive, false);

  // Case 6: Incomplete or invalid schedule items -> skipped, NO morning notification
  const invalidSchedule: RecurringSchedule = {
    id: 'sched_invalid',
    classId: 'BSSE - Section C',
    status: 'published',
    items: [
      {
        id: 'bad_1',
        day: 'mon',
        startTime: '',
        endTime: '10:00',
        subjectId: 'sub_bad',
        subjectName: 'Broken Time',
        teacherUid: 'uid_teacher_a',
      },
      {
        id: 'bad_2',
        day: 'mon',
        startTime: '11:00',
        endTime: '10:00', // end before start
        subjectId: 'sub_bad2',
        subjectName: 'Inverted Time',
        teacherUid: 'uid_teacher_a',
      },
      {
        id: 'bad_3',
        day: 'mon',
        startTime: '09:00',
        endTime: '10:30',
        subjectId: 'sub_bad3',
        subjectName: '   ', // blank subject
        teacherUid: 'uid_teacher_a',
      },
    ],
  };

  const stuInvalid = evaluateSectionScheduleAlertWindows({
    schedule: invalidSchedule,
    nowMs: pktMs(MON, '07:30'),
  });
  assert.equal(stuInvalid.hasClassesToday, false);
  assert.equal(stuInvalid.morningWindowActive, false);

  const tchInvalid = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [invalidSchedule],
    nowMs: pktMs(MON, '07:30'),
  });
  assert.equal(tchInvalid.hasClassesToday, false);
  assert.equal(tchInvalid.morningWindowActive, false);
});

// ============================================================================
// 3. FIRST VALID CLASS 30-MINUTE REMINDER (Cases 1–5)
// ============================================================================
test('Phase 3A — First Valid Class T-30m Reminder (Cases 1–5): single first-class reminder for students & teachers, recalculates on cancellation', () => {
  const secA: RecurringSchedule = {
    id: 'sched_a',
    classId: 'BSSE - Section A',
    status: 'published',
    items: [
      {
        id: 'slot_1',
        day: 'mon',
        startTime: '09:00',
        endTime: '10:30',
        subjectId: 'sub_1',
        subjectName: 'Algorithms',
        subjectCode: 'CS-301',
        room: 'Room 101',
        teacherUid: 'uid_teacher_a',
      },
      {
        id: 'slot_2',
        day: 'mon',
        startTime: '11:00',
        endTime: '12:30',
        subjectId: 'sub_2',
        subjectName: 'Operating Systems',
        subjectCode: 'CS-302',
        room: 'Lab 2',
        teacherUid: 'uid_teacher_a',
      },
    ],
  };

  const secB: RecurringSchedule = {
    id: 'sched_b',
    classId: 'BSSE - Section B',
    status: 'published',
    items: [
      {
        id: 'slot_3',
        day: 'mon',
        startTime: '13:00',
        endTime: '14:30',
        subjectId: 'sub_3',
        subjectName: 'Databases',
        subjectCode: 'CS-303',
        room: 'Hall 1',
        teacherUid: 'uid_teacher_a',
      },
    ],
  };

  // Case 1 & 2: Multiple classes -> ONLY 1st class (09:00 -> 08:30) triggers T-30m; 2nd (10:30) & 3rd (12:30) stay silent
  assert.equal(
    evaluateSectionScheduleAlertWindows({ schedule: secA, nowMs: pktMs(MON, '08:30') }).pre30WindowActive,
    true
  );
  assert.equal(
    evaluateSectionScheduleAlertWindows({ schedule: secA, nowMs: pktMs(MON, '10:30') }).pre30WindowActive,
    false
  );

  const tchAt0830 = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [secA, secB],
    nowMs: pktMs(MON, '08:30'),
  });
  assert.equal(tchAt0830.pre30WindowActive, true);
  assert.equal(tchAt0830.duePre30Classes.length, 1);
  assert.equal(tchAt0830.duePre30Classes[0].occurrence.entryId, 'slot_1');

  const tchAt1030 = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [secA, secB],
    nowMs: pktMs(MON, '10:30'),
  });
  assert.equal(tchAt1030.pre30WindowActive, false);
  assert.equal(tchAt1030.duePre30Classes.length, 0);

  const tchAt1230 = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [secA, secB],
    nowMs: pktMs(MON, '12:30'),
  });
  assert.equal(tchAt1230.pre30WindowActive, false);
  assert.equal(tchAt1230.duePre30Classes.length, 0);

  // Case 3 & 4: First class (slot_1) cancelled -> recalculates and sends T-30m for next valid class (slot_2 at 11:00 -> 10:30)
  const cancelSlot1: ScheduleOverrideItem[] = [
    { id: 'ov_1', classId: 'BSSE - Section A', date: MON, entryId: 'slot_1', type: 'cancelled' },
  ];
  const stuPromoted = evaluateSectionScheduleAlertWindows({
    schedule: secA,
    overrides: cancelSlot1,
    nowMs: pktMs(MON, '10:30'),
  });
  assert.equal(stuPromoted.pre30WindowActive, true);
  assert.equal(stuPromoted.firstActiveClass?.entryId, 'slot_2');

  const tchPromoted = evaluateTeacherScheduleAlertWindows({
    teacherUid: 'uid_teacher_a',
    schedules: [secA, secB],
    overridesByClassKey: { bsse___section_a: cancelSlot1 },
    nowMs: pktMs(MON, '10:30'),
  });
  assert.equal(tchPromoted.pre30WindowActive, true);
  assert.equal(tchPromoted.duePre30Classes.length, 1);
  assert.equal(tchPromoted.duePre30Classes[0].occurrence.entryId, 'slot_2');

  // Case 5: All classes cancelled -> NO T-30m reminder for either student or teacher
  const cancelAllSecA: ScheduleOverrideItem[] = [
    ...cancelSlot1,
    { id: 'ov_2', classId: 'BSSE - Section A', date: MON, entryId: 'slot_2', type: 'cancelled' },
  ];
  const cancelAllSecB: ScheduleOverrideItem[] = [
    { id: 'ov_3', classId: 'BSSE - Section B', date: MON, entryId: 'slot_3', type: 'cancelled' },
  ];
  assert.equal(
    evaluateSectionScheduleAlertWindows({
      schedule: secA,
      overrides: cancelAllSecA,
      nowMs: pktMs(MON, '10:30'),
    }).pre30WindowActive,
    false
  );
  assert.equal(
    evaluateTeacherScheduleAlertWindows({
      teacherUid: 'uid_teacher_a',
      schedules: [secA, secB],
      overridesByClassKey: {
        bsse___section_a: cancelAllSecA,
        bsse___section_b: cancelAllSecB,
      },
      nowMs: pktMs(MON, '12:30'),
    }).pre30WindowActive,
    false
  );
});

// ============================================================================
// 4. COMBINED NOTIFICATION & ATOMIC DEDUPLICATION (Cases 1–5)
// ============================================================================
test('Phase 3A — Combined Coinciding Alerts & Atomic Concurrent Claim (Cases 1–5)', async () => {
  const mem = createAtomicMemoryDb({
    users: {
      uid_teacher_8am: {
        uid: 'uid_teacher_8am',
        email: 'teacher8@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
      },
      uid_stu_8am: {
        uid: 'uid_stu_8am',
        email: 'stu8@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_8am',
        assignedClass: 'BSSE - Section 8AM',
        status: 'active',
      },
    },
    studentEnrollments: {
      enr_8am: {
        id: 'enr_8am',
        studentUid: 'uid_stu_8am',
        classId: 'cls_bsse',
        sectionId: 'sec_8am',
        assignedClass: 'BSSE - Section 8AM',
        status: 'active',
      },
    },
    schedules: {
      schedule_bsse___section_8am: {
        id: 'schedule_bsse___section_8am',
        classId: 'BSSE - Section 8AM',
        sectionId: 'sec_8am',
        status: 'published',
        items: [
          {
            id: 'slot_8am',
            day: 'mon',
            startTime: '08:00',
            endTime: '09:30',
            subjectId: 'sub_os',
            subjectName: 'Operating Systems',
            subjectCode: 'CS-301',
            room: 'Room 104',
            teacherUid: 'uid_teacher_8am',
            teacherName: 'Dr. Bilal',
            teacherEmail: 'teacher8@awkum.edu.pk',
          },
          {
            id: 'slot_10am',
            day: 'mon',
            startTime: '10:00',
            endTime: '11:30',
            subjectId: 'sub_db',
            subjectName: 'Database Systems',
            subjectCode: 'CS-302',
            room: 'Lab 1',
            teacherUid: 'uid_teacher_8am',
            teacherName: 'Dr. Bilal',
            teacherEmail: 'teacher8@awkum.edu.pk',
          },
        ],
      },
    },
  });

  let mockNow = pktMs(MON, '07:30');

  // Simulate TWO separate server instances sharing the same Firestore DB racing concurrently! (Case 5)
  const ctrlA = createScheduleNotificationController({
    authenticate: async () => null,
    db: mem.db,
    now: () => mockNow,
    hasAdminDb: true,
    cronSecret: 'sec',
  });
  const ctrlB = createScheduleNotificationController({
    authenticate: async () => null,
    db: mem.db,
    now: () => mockNow,
    hasAdminDb: true,
    cronSecret: 'sec',
  });

  const [resA, resB] = await Promise.all([ctrlA.runSchedulerTick(''), ctrlB.runSchedulerTick('')]);

  // Across BOTH concurrent instances combined: strictly ONE student combined & ONE teacher combined!
  assert.equal((resA.combinedAlertsTriggered || 0) + (resB.combinedAlertsTriggered || 0), 1);
  assert.equal((resA.teacherCombinedAlertsTriggered || 0) + (resB.teacherCombinedAlertsTriggered || 0), 1);
  assert.equal(resA.morningAlertsTriggered + resB.morningAlertsTriggered, 0);
  assert.equal(resA.pre30AlertsTriggered + resB.pre30AlertsTriggered, 0);
  assert.equal(resA.teacherMorningAlertsTriggered + resB.teacherMorningAlertsTriggered, 0);
  assert.equal(resA.teacherPre30AlertsTriggered + resB.teacherPre30AlertsTriggered, 0);

  // Cases 1 & 2: Inspect the single combined notifications for student and teacher
  const allNotifs = mem.getAll('notifications');
  const stuNotifs = allNotifs.filter((n) => n.data.recipientUid === 'uid_stu_8am');
  const tchNotifs = allNotifs.filter((n) => n.data.recipientUid === 'uid_teacher_8am');
  assert.equal(stuNotifs.length, 1);
  assert.equal(tchNotifs.length, 1);
  assert.equal(stuNotifs[0].data.eventType, 'schedule_morning_and_pre30_combined');
  assert.ok(stuNotifs[0].data.title.includes('2 classes today'));
  assert.ok(stuNotifs[0].data.message.includes('CS-301 Operating Systems'));
  assert.ok(stuNotifs[0].data.message.includes('08:00 AM'));

  assert.equal(tchNotifs[0].data.eventType, 'teacher_schedule_morning_and_pre30_combined');
  assert.ok(tchNotifs[0].data.message.includes('2 classes today'));
  assert.ok(tchNotifs[0].data.message.includes('CS-301 Operating Systems'));
  assert.ok(tchNotifs[0].data.message.includes('BSSE - Section 8AM'));
  assert.ok(tchNotifs[0].data.message.includes('08:00 AM'));

  // Case 3: Retry at 07:35 AM -> ZERO duplicate combined, morning, or pre30 alerts
  mockNow = pktMs(MON, '07:35');
  const retryTick = await ctrlA.runSchedulerTick('');
  assert.equal(retryTick.combinedAlertsTriggered, 0);
  assert.equal(retryTick.morningAlertsTriggered, 0);
  assert.equal(retryTick.pre30AlertsTriggered, 0);
  assert.equal(retryTick.teacherCombinedAlertsTriggered, 0);
  assert.equal(retryTick.teacherMorningAlertsTriggered, 0);
  assert.equal(retryTick.teacherPre30AlertsTriggered, 0);

  // Case 3b: Subsequent tick at 08:05 AM (after 8:00 AM class started, when morningWindowActive is still true
  // and pre30WindowActive is false) -> MUST NOT fire an independent morning alert!
  mockNow = pktMs(MON, '08:05');
  const postStartTick = await ctrlA.runSchedulerTick('');
  assert.equal(postStartTick.morningAlertsTriggered, 0);
  assert.equal(postStartTick.teacherMorningAlertsTriggered, 0);
  assert.equal(mem.getAll('notifications').length, 2);

  // Case 4: Verify deduplication log recorded combined, morning, and pre30 logical keys as 'accepted_by_push_service'
  const logs = mem.getAll('notificationSchedulerLog');
  assert.ok(
    logs.some((l) => l.data.jobType === 'morning_and_pre_30m_combined' && l.data.status === 'accepted_by_push_service')
  );
  assert.ok(logs.some((l) => l.data.jobType === 'morning_summary' && l.data.status === 'accepted_by_push_service'));
  assert.ok(
    logs.some((l) => l.data.jobType === 'pre_30m_first_class' && l.data.status === 'accepted_by_push_service')
  );
  assert.ok(
    logs.some(
      (l) => l.data.jobType === 'teacher_morning_and_pre_30m_combined' && l.data.status === 'accepted_by_push_service'
    )
  );
  assert.ok(
    logs.some((l) => l.data.jobType === 'teacher_morning_summary' && l.data.status === 'accepted_by_push_service')
  );
  assert.ok(
    logs.some((l) => l.data.jobType === 'teacher_pre_30m_class' && l.data.status === 'accepted_by_push_service')
  );

  // Case 4b: Separate non-coinciding first class (09:00 AM) sends morning at 07:30 AND T-30m at 08:30
  const memSep = createAtomicMemoryDb({
    users: {
      uid_stu_9am: {
        uid: 'uid_stu_9am',
        email: 'stu9@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSSE - Section 9AM',
        status: 'active',
      },
    },
    studentEnrollments: {
      enr_9am: {
        id: 'enr_9am',
        studentUid: 'uid_stu_9am',
        assignedClass: 'BSSE - Section 9AM',
        status: 'active',
      },
    },
    schedules: {
      schedule_bsse___section_9am: {
        id: 'schedule_bsse___section_9am',
        classId: 'BSSE - Section 9AM',
        status: 'published',
        items: [
          {
            id: 'slot_9am',
            day: 'mon',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'sub_ai',
            subjectName: 'Artificial Intelligence',
            room: 'Room 201',
            teacherUid: 'uid_teacher_9am',
          },
        ],
      },
    },
  });
  let sepNow = pktMs(MON, '07:30');
  const sepCtrl = createScheduleNotificationController({
    authenticate: async () => null,
    db: memSep.db,
    now: () => sepNow,
    hasAdminDb: true,
    cronSecret: 'sec',
  });
  const sepMorning = await sepCtrl.runSchedulerTick('');
  assert.equal(sepMorning.morningAlertsTriggered, 1);
  assert.equal(sepMorning.combinedAlertsTriggered, 0);
  assert.equal(sepMorning.pre30AlertsTriggered, 0);

  sepNow = pktMs(MON, '08:30');
  const sepPre30 = await sepCtrl.runSchedulerTick('');
  assert.equal(sepPre30.morningAlertsTriggered, 0);
  assert.equal(sepPre30.combinedAlertsTriggered, 0);
  assert.equal(sepPre30.pre30AlertsTriggered, 1);
});

// ============================================================================
// 5. FIRESTORE ADMIN ACCESS FAIL-CLOSED GUARD (Cases 1–3)
// ============================================================================
test('Phase 3A — Scheduler Tick Fail-Closed When Firestore Admin Access Is Unavailable (Cases 1–3)', async () => {
  await withTestServer(
    {
      seed: buildTeacherAnnouncementSeed(),
      cronSecret: 'cron_secret_fail_closed',
      hasAdminDb: false,
      nowMs: () => pktMs(MON, '07:30'),
    },
    async ({ call }) => {
      // Case 1: Valid Cron request with unavailable Admin DB -> HTTP 503 (never 200 with 0 sections)
      const failClosed = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { 'x-cron-secret': 'cron_secret_fail_closed' }
      );
      assert.equal(failClosed.status, 503);
      assert.equal(failClosed.data.code, 'ADMIN_DB_UNAVAILABLE');
      assert.equal(failClosed.data.firestoreMode, 'rest_fallback');

      // Authorization: Bearer without X-Cron-Secret is rejected with 401 in Phase 4
      const failClosedBearer = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { Authorization: 'Bearer cron_secret_fail_closed' }
      );
      assert.equal(failClosedBearer.status, 401);
      assert.equal(failClosedBearer.data.code, 'UNAUTHORIZED');

      // Case 2: Invalid Cron secret / unauthenticated request -> still rejected with 401
      const invalidCron = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { 'x-cron-secret': 'wrong_secret' }
      );
      assert.equal(invalidCron.status, 401);
      assert.equal(invalidCron.data.code, 'UNAUTHORIZED');

      // Firebase ID token alone without X-Cron-Secret -> rejected with 401 in Phase 4
      const studentCall = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        { uid: 'uid_stu_a1', email: 'stu.a1@awkum.edu.pk' },
        {}
      );
      assert.equal(studentCall.status, 401);
      assert.equal(studentCall.data.code, 'UNAUTHORIZED');
    }
  );

  // Case 3: Valid Cron request with available Admin DB -> succeeds (200)
  await withTestServer(
    {
      seed: buildTeacherAnnouncementSeed(),
      cronSecret: 'cron_secret_ok',
      hasAdminDb: true,
      nowMs: () => pktMs(MON, '07:30'),
    },
    async ({ call }) => {
      const okTick = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { 'x-cron-secret': 'cron_secret_ok' }
      );
      assert.equal(okTick.status, 200);
      assert.equal(okTick.data.success, true);
    }
  );
});
