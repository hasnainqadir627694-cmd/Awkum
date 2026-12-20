/**
 * Phase 2 — Authoritative Server-Side Recipient Resolution & System Event Push Delivery Test Suite
 *
 * Covers multi-device fan-out, 410 cleanup, transient 503 retries via `notificationLogs` idempotency,
 * secret/endpoint hygiene, >500-recipient pagination with <=30-UID IN chunking, system assignment alerts,
 * and rejection of the removed `announcements` push category.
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
import { FIRESTORE_IN_QUERY_CHUNK_SIZE } from '../../server/recipientResolver';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

const TEST_VAPID = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = TEST_VAPID.publicKey;
process.env.VAPID_PRIVATE_KEY = TEST_VAPID.privateKey;
process.env.VAPID_SUBJECT = 'mailto:test-push@awkum.edu.pk';

interface MockUserToken {
  uid: string;
  email: string;
  name?: string;
}

interface PushCallRecord {
  endpoint: string;
  payload: Record<string, any>;
}

function makeSub(uid: string, suffix: string, extra: Record<string, any> = {}) {
  const endpoint = `https://push.example.test/sub/${uid}/${suffix}`;
  return {
    uid,
    endpoint,
    subscription: {
      endpoint,
      keys: {
        p256dh: `secret-p256dh-${uid}-${suffix}`,
        auth: `secret-auth-${uid}-${suffix}`,
      },
    },
    preferences: {
      enabled: true,
      cancellations: true,
      assignments: true,
      marks: true,
      scheduleReminders: true,
      attendance: true,
    },
    ...extra,
  };
}

function createInMemoryPushDb(
  seed: Record<string, Record<string, Record<string, any>>>
): {
  db: PushDbAdapter;
  store: Map<string, Map<string, Record<string, any>>>;
  queryInSizes: number[];
  listDocLimits: Array<{ col: string; maxDocs: number }>;
} {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const m = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
    store.set(col, m);
  }

  const queryInSizes: number[] = [];
  const listDocLimits: Array<{ col: string; maxDocs: number }> = [];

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
      if (op === 'GREATER_THAN') return val > f.value;
      if (op === 'GREATER_THAN_OR_EQUAL') return val >= f.value;
      if (op === 'LESS_THAN') return val < f.value;
      if (op === 'LESS_THAN_OR_EQUAL') return val <= f.value;
      return true;
    });

  const db: PushDbAdapter = {
    getDoc: async (col, docId) => {
      const found = getCol(col).get(docId);
      return found ? structuredClone(found) : null;
    },
    setDoc: async (col, docId, data) => {
      getCol(col).set(docId, structuredClone(data));
    },
    patchDoc: async (col, docId, partial) => {
      const existing = getCol(col).get(docId) || {};
      getCol(col).set(docId, structuredClone({ ...existing, ...partial }));
    },
    listDocs: async (col, _idToken, maxDocs = 2500) => {
      listDocLimits.push({ col, maxDocs });
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(col).entries()) {
        out.push({ id, data: structuredClone(data) });
        if (out.length >= maxDocs) break;
      }
      return out;
    },
    queryDocs: async (col, filters, _idToken, maxDocs = 500) => {
      for (const f of filters) {
        if ((f.op || 'EQUAL') === 'IN' && Array.isArray(f.value)) {
          queryInSizes.push(f.value.length);
          if (f.value.length > FIRESTORE_IN_QUERY_CHUNK_SIZE) {
            throw new Error(`Firestore IN query exceeded ${FIRESTORE_IN_QUERY_CHUNK_SIZE} items`);
          }
        }
      }
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(col).entries()) {
        if (matches(data, filters)) {
          out.push({ id, data: structuredClone(data) });
          if (out.length >= maxDocs) break;
        }
      }
      return out;
    },
    addDoc: async (col, data) => {
      const id = `${col}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      getCol(col).set(id, structuredClone(data));
      return id;
    },
    deleteDoc: async (col, docId) => {
      getCol(col).delete(docId);
    },
    findInvitationByCode: async () => null,
    runTransaction: async (_idToken, fn) => {
      return fn({
        getDoc: async (col, docId) => {
          const found = getCol(col).get(docId);
          return found ? structuredClone(found) : null;
        },
        listDocs: async (col, maxDocs = 500) => db.listDocs(col, '', maxDocs),
        queryDocs: async (col, filters, maxDocs = 500) => db.queryDocs!(col, filters, '', maxDocs),
        findInvitationByCode: async () => null,
        setDoc: async (col, docId, data) => db.setDoc(col, docId, data, ''),
        patchDoc: async (col, docId, partial) => db.patchDoc!(col, docId, partial, ''),
        addDoc: async (col, data) => db.addDoc!(col, data, ''),
      });
    },
  };

  return { db, store, queryInSizes, listDocLimits };
}

function buildBaselineSeed(): Record<string, Record<string, Record<string, any>>> {
  return {
    academicClasses: {
      cls_bsse: { id: 'cls_bsse', name: 'BSSE', status: 'Active' },
      cls_bscs: { id: 'cls_bscs', name: 'BSCS', status: 'Active' },
    },
    sections: {
      sec_bsse_a: { id: 'sec_bsse_a', classId: 'cls_bsse', name: 'Section A', label: 'BSSE Section A', status: 'Active' },
      sec_bsse_b: { id: 'sec_bsse_b', classId: 'cls_bsse', name: 'Section B', label: 'BSSE Section B', status: 'Active' },
      sec_bscs_a: { id: 'sec_bscs_a', classId: 'cls_bscs', name: 'Section A', label: 'BSCS Section A', status: 'Active' },
    },
    users: {
      uid_admin: {
        uid: 'uid_admin',
        email: 'hasnainbuilds724656@gmail.com',
        name: 'Master Admin',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        email: 'teacher.a@awkum.edu.pk',
        name: 'Dr. Kamran',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
      },
      uid_teacher_revoked: {
        uid: 'uid_teacher_revoked',
        email: 'teacher.rev@awkum.edu.pk',
        name: 'Former Teacher',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'revoked',
        status: 'active',
      },
      uid_cr_a: {
        uid: 'uid_cr_a',
        email: 'cr.a@awkum.edu.pk',
        name: 'Hamza CR-A',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'active',
      },
      uid_gr_a: {
        uid: 'uid_gr_a',
        email: 'gr.a@awkum.edu.pk',
        name: 'Ayesha GR-A',
        role: 'gr',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        gender: 'female',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'active',
      },
      uid_stu_a1: {
        uid: 'uid_stu_a1',
        email: 'stu.a1@awkum.edu.pk',
        name: 'Student A1 Boy',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'active',
      },
      uid_stu_a2: {
        uid: 'uid_stu_a2',
        email: 'stu.a2@awkum.edu.pk',
        name: 'Student A2 Girl',
        role: 'student',
        roles: ['student'],
        gender: 'female',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'active',
      },
      uid_stu_b1: {
        uid: 'uid_stu_b1',
        email: 'stu.b1@awkum.edu.pk',
        name: 'Student B1',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        status: 'active',
      },
      uid_stu_suspended: {
        uid: 'uid_stu_suspended',
        email: 'stu.susp@awkum.edu.pk',
        name: 'Suspended Student',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'suspended',
      },
    },
    crAssignments: {
      cra_1: { id: 'cra_1', studentUid: 'uid_cr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', assignedClass: 'BSSE Section A', status: 'active' },
    },
    grAssignments: {
      gra_1: { id: 'gra_1', studentUid: 'uid_gr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', assignedClass: 'BSSE Section A', status: 'active' },
    },
    subjectTeacherAssignments: {
      sta_1: {
        id: 'sta_1',
        teacherUid: 'uid_teacher_a',
        teacherEmail: 'teacher.a@awkum.edu.pk',
        subjectId: 'sub_se_301',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        assignedClass: 'BSSE Section A',
        status: 'active',
      },
    },
    teacherAssignments: {},
    studentEnrollments: {
      enr_a1: { studentUid: 'uid_stu_a1', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_a2: { studentUid: 'uid_stu_a2', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_cra: { studentUid: 'uid_cr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_gra: { studentUid: 'uid_gr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_b1: { studentUid: 'uid_stu_b1', classId: 'cls_bsse', sectionId: 'sec_bsse_b', status: 'active' },
      enr_susp: { studentUid: 'uid_stu_suspended', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
    },
    pushSubscriptions: {
      uid_admin_dev1: makeSub('uid_admin', 'dev1'),
      uid_teacher_a_dev1: makeSub('uid_teacher_a', 'dev1', { role: 'student', classId: 'WRONG', sectionId: 'WRONG' }),
      uid_cr_a_dev1: makeSub('uid_cr_a', 'dev1', { role: 'student', isCR: false, classId: 'cls_bscs', sectionId: 'sec_bscs_a' }),
      uid_gr_a_dev1: makeSub('uid_gr_a', 'dev1', { role: 'student', isGR: false }),
      uid_stu_a1_dev1: makeSub('uid_stu_a1', 'dev1'),
      uid_stu_a2_dev1: makeSub('uid_stu_a2', 'dev1'),
      uid_stu_b1_dev1: makeSub('uid_stu_b1', 'dev1'),
      uid_stu_suspended_dev1: makeSub('uid_stu_suspended', 'dev1'),
    },
    notifications: {},
    notificationLogs: {},
  };
}

async function createTestHarness(
  seed: Record<string, Record<string, Record<string, any>>> = buildBaselineSeed(),
  customPushSend?: PushSendFn
) {
  const { db, store, queryInSizes, listDocLimits } = createInMemoryPushDb(seed);
  const tokens: Record<string, MockUserToken> = {
    tok_admin: { uid: 'uid_admin', email: 'hasnainbuilds724656@gmail.com', name: 'Master Admin' },
    tok_teacher_a: { uid: 'uid_teacher_a', email: 'teacher.a@awkum.edu.pk', name: 'Dr. Kamran' },
    tok_cr_a: { uid: 'uid_cr_a', email: 'cr.a@awkum.edu.pk', name: 'Hamza CR-A' },
    tok_gr_a: { uid: 'uid_gr_a', email: 'gr.a@awkum.edu.pk', name: 'Ayesha GR-A' },
    tok_stu_a1: { uid: 'uid_stu_a1', email: 'stu.a1@awkum.edu.pk', name: 'Student A1 Boy' },
  };

  const pushCalls: PushCallRecord[] = [];
  const pushSendOverride: PushSendFn =
    customPushSend ||
    (async (sub, payloadStr) => {
      pushCalls.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      return { statusCode: 201 };
    });

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    notificationDbOverride: db,
    notificationNowOverride: () => 1_760_000_000_000,
    pushSendOverride,
    verifyCallerOverride: async (req) => {
      const auth = String(req.headers.authorization || '');
      const idToken = auth.replace(/^Bearer\s+/i, '').trim();
      const matched = tokens[idToken];
      if (!matched) return null;
      return { uid: matched.uid, email: matched.email, idToken };
    },
  });

  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const post = async (route: string, token: string, body: Record<string, any>) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    return { status: res.status, data, rawText: text };
  };

  const getPushRecipientUids = () =>
    pushCalls.map((c) => {
      const parts = c.endpoint.split('/');
      return parts[parts.length - 2];
    });

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  return {
    db,
    store,
    pushCalls,
    queryInSizes,
    listDocLimits,
    post,
    getPushRecipientUids,
    close,
  };
}

test('Multi-device delivery, partial failure + 404/410 cleanup, idempotent retries via notificationLogs, zero endpoint/key leakage', async () => {
  const seed = buildBaselineSeed();
  seed.pushSubscriptions.uid_stu_a1_dev2 = makeSub('uid_stu_a1', 'dev2_expired');
  seed.pushSubscriptions.uid_stu_a1_dev3 = makeSub('uid_stu_a1', 'dev3_transient');

  const attempts: string[] = [];
  const customPushSend: PushSendFn = async (sub) => {
    attempts.push(sub.endpoint);
    if (sub.endpoint.endsWith('/dev2_expired')) {
      const err: any = new Error('Subscription expired');
      err.statusCode = 410;
      throw err;
    }
    if (sub.endpoint.endsWith('/dev3_transient')) {
      const err: any = new Error('Push gateway busy');
      err.statusCode = 503;
      throw err;
    }
    return { statusCode: 201 };
  };

  const h = await createTestHarness(seed, customPushSend);
  try {
    const first = await h.post('/api/notifications/broadcast-event', 'tok_cr_a', {
      category: 'cancellations',
      eventType: 'class_cancelled',
      eventId: 'cls_multi_dev',
      title: 'Multi-Device Cancellation Alert',
      body: 'Testing reliability',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });

    assert.equal(first.status, 200);
    // Recipients: uid_stu_a1 (3 devices), uid_stu_a2 (1 device), uid_gr_a (1 device) -> 5 total device attempts
    assert.equal(attempts.length, 5);
    assert.equal(first.data.pushAcceptedByService, 3);
    assert.equal(first.data.pushSent, 3);
    assert.equal(first.data.pushRemoved, 1);
    assert.equal(first.data.pushFailed, 1);
    assert.equal(first.data.pushSkippedDuplicate, 0);
    assert.equal(first.data.inAppSent, 3);
    assert.equal(first.data.inAppSkippedDuplicate, 0);

    // Expired 410 subscription removed; valid and transiently failed remain
    assert.equal(h.store.get('pushSubscriptions')?.has('uid_stu_a1_dev2'), false);
    assert.equal(h.store.get('pushSubscriptions')?.has('uid_stu_a1_dev1'), true);
    assert.equal(h.store.get('pushSubscriptions')?.has('uid_stu_a1_dev3'), true);

    // Secret hygiene: HTTP response and notificationLogs MUST NOT contain raw endpoints, p256dh, or auth keys
    assert.equal(first.rawText.includes('https://push.example.test'), false);
    assert.equal(first.rawText.includes('secret-p256dh'), false);
    assert.equal(first.rawText.includes('secret-auth'), false);

    const logs = Array.from(h.store.get('notificationLogs')?.values() || []);
    assert.equal(logs.length, 5);
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes('https://push.example.test'), false);
    assert.equal(serializedLogs.includes('secret-p256dh'), false);
    assert.equal(serializedLogs.includes('secret-auth'), false);

    // Idempotent retry with SAME eventId skips already-accepted devices and in-app writes
    attempts.length = 0;
    const retry = await h.post('/api/notifications/broadcast-event', 'tok_cr_a', {
      category: 'cancellations',
      eventType: 'class_cancelled',
      eventId: 'cls_multi_dev',
      title: 'Multi-Device Cancellation Alert',
      body: 'Testing reliability',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.inAppSent, 0);
    assert.equal(retry.data.inAppSkippedDuplicate, 3);
    assert.equal(retry.data.pushSkippedDuplicate, 3);
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].endsWith('/dev3_transient'));
  } finally {
    await h.close();
  }
});

test('Authoritative resolution paginates beyond 500 records and chunks pushSubscriptions IN queries by <= 30 UIDs', async () => {
  const seed = buildBaselineSeed();
  const TOTAL_STUDENTS = 540;
  for (let i = 0; i < TOTAL_STUDENTS; i++) {
    const uid = `uid_bulk_${String(i).padStart(4, '0')}`;
    seed.users[uid] = {
      uid,
      email: `${uid}@awkum.edu.pk`,
      name: `Bulk Student ${i}`,
      role: 'student',
      roles: ['student'],
      gender: 'male',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      status: 'active',
    };
    seed.studentEnrollments[`enr_${uid}`] = {
      studentUid: uid,
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      status: 'active',
    };
    seed.pushSubscriptions[`${uid}_dev1`] = makeSub(uid, 'dev1');
  }

  const h = await createTestHarness(seed);
  try {
    const res = await h.post('/api/push/dispatch', 'tok_cr_a', {
      category: 'cancellations',
      eventId: 'cls_bulk_540',
      title: 'Large Cohort Class Reschedule',
      body: 'Must reach all 543 active enrolled recipients',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });

    assert.equal(res.status, 200);
    // 540 bulk students + uid_stu_a1 + uid_stu_a2 + uid_gr_a = 543 (caller uid_cr_a excluded)
    assert.equal(res.data.recipientCount, 543);
    assert.equal(res.data.pushAcceptedByService, 543);
    assert.equal(h.pushCalls.length, 543);

    // Every IN query chunk obeyed <= 30 UIDs and multiple chunks were executed
    assert.ok(h.queryInSizes.length >= 19, `Expected >= 19 chunked IN queries, got ${h.queryInSizes.length}`);
    assert.ok(
      h.queryInSizes.every((size) => size >= 1 && size <= FIRESTORE_IN_QUERY_CHUNK_SIZE),
      'Every IN query must be <= 30 UIDs'
    );
  } finally {
    await h.close();
  }
});

test('System events (assignments) reach enrolled section students and removed announcements category is rejected cleanly', async () => {
  const h = await createTestHarness();
  try {
    const assignmentEvt = await h.post('/api/notifications/broadcast-event', 'tok_teacher_a', {
      category: 'assignments',
      eventType: 'assignment_posted',
      eventId: 'asg_101',
      title: 'Assignment 1 Posted',
      body: 'Submit by Friday',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      subjectId: 'sub_se_301',
    });
    assert.equal(assignmentEvt.status, 200);
    assert.deepEqual(h.getPushRecipientUids().sort(), [
      'uid_cr_a',
      'uid_gr_a',
      'uid_stu_a1',
      'uid_stu_a2',
    ]);

    const rejectedBroadcast = await h.post('/api/notifications/broadcast-event', 'tok_teacher_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'removed_ann_1',
      title: 'Removed Feature',
      body: 'Should fail with INVALID_CATEGORY',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(rejectedBroadcast.status, 400);
    assert.equal(rejectedBroadcast.data.code, 'INVALID_CATEGORY');

    const rejectedDispatch = await h.post('/api/push/dispatch', 'tok_cr_a', {
      category: 'announcements',
      title: 'Removed Feature',
      body: 'Should fail with INVALID_CATEGORY',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(rejectedDispatch.status, 400);
    assert.equal(rejectedDispatch.data.code, 'INVALID_CATEGORY');
  } finally {
    await h.close();
  }

  const rulesText = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(
    rulesText.includes('match /notificationLogs/{logId}'),
    'firestore.rules must include least-privilege notificationLogs rules'
  );
});
