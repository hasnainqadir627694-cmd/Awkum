/**
 * Phase 2 — Targeted Announcements & Authoritative Server-Side Recipient Resolution Test Suite
 *
 * Covers all 26 mandatory Phase 2 verification cases end-to-end against:
 * - Express routes `/api/notifications/broadcast-event` and `/api/push/dispatch`
 * - Authoritative server-side recipient engine (`src/server/recipientResolver.ts`)
 * - Idempotent Web Push delivery & audit ledger (`src/server/pushNotificationHandler.ts`)
 * - Client policy invariants (`src/lib/announcementPolicy.ts`) & `firestore.rules` guards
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
import {
  isAnnouncementTargetedToViewer,
  resolveAnnouncementAudienceRoles,
  resolveTeacherAudienceRoles,
} from '../announcementPolicy';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

// Ensure VAPID is configured deterministically in test environment (ephemeral test-only keys)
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
      announcements: true,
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
        email: 'admin@awkum.edu.pk',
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
      uid_teacher_cs: {
        uid: 'uid_teacher_cs',
        email: 'teacher.cs@awkum.edu.pk',
        name: 'Dr. Bilal',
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
      uid_cr_b: {
        uid: 'uid_cr_b',
        email: 'cr.b@awkum.edu.pk',
        name: 'Zain CR-B',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        status: 'active',
      },
      uid_gr_cs: {
        uid: 'uid_gr_cs',
        email: 'gr.cs@awkum.edu.pk',
        name: 'Hira GR-CS',
        role: 'gr',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        gender: 'female',
        classId: 'cls_bscs',
        sectionId: 'sec_bscs_a',
        status: 'active',
      },
      uid_cr_revoked: {
        uid: 'uid_cr_revoked',
        email: 'cr.rev@awkum.edu.pk',
        name: 'Revoked CR',
        role: 'student',
        roles: ['student'],
        isCR: false,
        crStatus: 'revoked',
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'active',
      },
      uid_gr_revoked: {
        uid: 'uid_gr_revoked',
        email: 'gr.rev@awkum.edu.pk',
        name: 'Revoked GR',
        role: 'student',
        roles: ['student'],
        isGR: false,
        grStatus: 'revoked',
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
      uid_stu_cs1: {
        uid: 'uid_stu_cs1',
        email: 'stu.cs1@awkum.edu.pk',
        name: 'Student CS1',
        role: 'student',
        roles: ['student'],
        gender: 'female',
        classId: 'cls_bscs',
        sectionId: 'sec_bscs_a',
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
      uid_stu_pending: {
        uid: 'uid_stu_pending',
        email: 'stu.pend@awkum.edu.pk',
        name: 'Pending Student',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'pending',
      },
      uid_stu_transferred: {
        uid: 'uid_stu_transferred',
        email: 'stu.trans@awkum.edu.pk',
        name: 'Transferred Student',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'active',
      },
    },
    crAssignments: {
      cra_1: { id: 'cra_1', studentUid: 'uid_cr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', assignedClass: 'BSSE Section A', status: 'active' },
      cra_2: { id: 'cra_2', studentUid: 'uid_cr_b', classId: 'cls_bsse', sectionId: 'sec_bsse_b', assignedClass: 'BSSE Section B', status: 'active' },
      cra_rev: { id: 'cra_rev', studentUid: 'uid_cr_revoked', classId: 'cls_bsse', sectionId: 'sec_bsse_a', assignedClass: 'BSSE Section A', status: 'revoked' },
    },
    grAssignments: {
      gra_1: { id: 'gra_1', studentUid: 'uid_gr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', assignedClass: 'BSSE Section A', status: 'active' },
      gra_2: { id: 'gra_2', studentUid: 'uid_gr_cs', classId: 'cls_bscs', sectionId: 'sec_bscs_a', assignedClass: 'BSCS Section A', status: 'active' },
      gra_rev: { id: 'gra_rev', studentUid: 'uid_gr_revoked', classId: 'cls_bsse', sectionId: 'sec_bsse_a', assignedClass: 'BSSE Section A', status: 'revoked' },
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
      sta_2: {
        id: 'sta_2',
        teacherUid: 'uid_teacher_cs',
        teacherEmail: 'teacher.cs@awkum.edu.pk',
        subjectId: 'sub_cs_201',
        classId: 'cls_bscs',
        sectionId: 'sec_bscs_a',
        assignedClass: 'BSCS Section A',
        status: 'active',
      },
      sta_rev: {
        id: 'sta_rev',
        teacherUid: 'uid_teacher_revoked',
        teacherEmail: 'teacher.rev@awkum.edu.pk',
        subjectId: 'sub_se_301',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'revoked',
      },
    },
    teacherAssignments: {},
    studentEnrollments: {
      enr_a1: { studentUid: 'uid_stu_a1', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_a2: { studentUid: 'uid_stu_a2', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_cra: { studentUid: 'uid_cr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_gra: { studentUid: 'uid_gr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_b1: { studentUid: 'uid_stu_b1', classId: 'cls_bsse', sectionId: 'sec_bsse_b', status: 'active' },
      enr_crb: { studentUid: 'uid_cr_b', classId: 'cls_bsse', sectionId: 'sec_bsse_b', status: 'active' },
      enr_cs1: { studentUid: 'uid_stu_cs1', classId: 'cls_bscs', sectionId: 'sec_bscs_a', status: 'active' },
      enr_grcs: { studentUid: 'uid_gr_cs', classId: 'cls_bscs', sectionId: 'sec_bscs_a', status: 'active' },
      enr_susp: { studentUid: 'uid_stu_suspended', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_pend: { studentUid: 'uid_stu_pending', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'active' },
      enr_trans: { studentUid: 'uid_stu_transferred', classId: 'cls_bsse', sectionId: 'sec_bsse_a', status: 'transferred' },
    },
    pushSubscriptions: {
      // Intentionally spoofed/stale cached role/classId/sectionId metadata on several subscriptions!
      // Server MUST ignore cached metadata and trust only authoritative collections.
      uid_admin_dev1: makeSub('uid_admin', 'dev1'),
      uid_teacher_a_dev1: makeSub('uid_teacher_a', 'dev1', { role: 'student', classId: 'WRONG', sectionId: 'WRONG' }),
      uid_teacher_cs_dev1: makeSub('uid_teacher_cs', 'dev1'),
      uid_cr_a_dev1: makeSub('uid_cr_a', 'dev1', { role: 'student', isCR: false, classId: 'cls_bscs', sectionId: 'sec_bscs_a' }),
      uid_gr_a_dev1: makeSub('uid_gr_a', 'dev1', { role: 'student', isGR: false }),
      uid_cr_b_dev1: makeSub('uid_cr_b', 'dev1'),
      uid_gr_cs_dev1: makeSub('uid_gr_cs', 'dev1'),
      uid_cr_revoked_dev1: makeSub('uid_cr_revoked', 'dev1', { role: 'cr', isCR: true, classId: 'cls_bsse', sectionId: 'sec_bsse_a' }),
      uid_gr_revoked_dev1: makeSub('uid_gr_revoked', 'dev1', { role: 'gr', isGR: true, classId: 'cls_bsse', sectionId: 'sec_bsse_a' }),
      uid_stu_a1_dev1: makeSub('uid_stu_a1', 'dev1', { role: 'teacher', classId: 'cls_bscs', sectionId: 'sec_bscs_a' }),
      uid_stu_a2_dev1: makeSub('uid_stu_a2', 'dev1'), // zero cached role/class/section
      uid_stu_b1_dev1: makeSub('uid_stu_b1', 'dev1'),
      uid_stu_cs1_dev1: makeSub('uid_stu_cs1', 'dev1'),
      uid_stu_suspended_dev1: makeSub('uid_stu_suspended', 'dev1'),
      uid_stu_pending_dev1: makeSub('uid_stu_pending', 'dev1'),
      uid_stu_transferred_dev1: makeSub('uid_stu_transferred', 'dev1', { classId: 'cls_bsse', sectionId: 'sec_bsse_a' }),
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
    tok_admin: { uid: 'uid_admin', email: 'admin@awkum.edu.pk', name: 'Master Admin' },
    tok_teacher_a: { uid: 'uid_teacher_a', email: 'teacher.a@awkum.edu.pk', name: 'Dr. Kamran' },
    tok_teacher_cs: { uid: 'uid_teacher_cs', email: 'teacher.cs@awkum.edu.pk', name: 'Dr. Bilal' },
    tok_teacher_rev: { uid: 'uid_teacher_revoked', email: 'teacher.rev@awkum.edu.pk', name: 'Former Teacher' },
    tok_cr_a: { uid: 'uid_cr_a', email: 'cr.a@awkum.edu.pk', name: 'Hamza CR-A' },
    tok_gr_a: { uid: 'uid_gr_a', email: 'gr.a@awkum.edu.pk', name: 'Ayesha GR-A' },
    tok_cr_rev: { uid: 'uid_cr_revoked', email: 'cr.rev@awkum.edu.pk', name: 'Revoked CR' },
    tok_gr_rev: { uid: 'uid_gr_revoked', email: 'gr.rev@awkum.edu.pk', name: 'Revoked GR' },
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

  const getInAppRecipientUids = () =>
    Array.from(store.get('notifications')?.values() || []).map((n) => String(n.recipientUid));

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
    getInAppRecipientUids,
    close,
  };
}

// ===========================================================================
// CASES 1–3: CR ANNOUNCEMENTS (OWN SCOPE, CROSS-SECTION REJECTION, REVOKED CR)
// ===========================================================================
test('Case 1–3: CR announcements strictly reach own active (classId, sectionId), reject cross-section & revoked CR', async () => {
  const h = await createTestHarness();
  try {
    // Case 1: Active CR publishes to own section (even if client omits classId/sectionId or sends stale sub metadata)
    const okRes = await h.post('/api/notifications/broadcast-event', 'tok_cr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_cr_1',
      announcementId: 'ann_cr_1',
      title: 'Room Changed',
      body: 'Moved to LT-03',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.senderRole, 'cr');
    const deliveredUids = h.getPushRecipientUids().sort();
    // Active enrolled students in BSSE Section A excluding author (uid_cr_a), excluding suspended/pending/transferred
    assert.deepEqual(deliveredUids, ['uid_gr_a', 'uid_stu_a1', 'uid_stu_a2']);
    assert.deepEqual(h.getInAppRecipientUids().sort(), ['uid_gr_a', 'uid_stu_a1', 'uid_stu_a2']);

    // Case 2: CR attempts cross-section or cross-class targeting -> HTTP 403, zero additional writes
    const crossSec = await h.post('/api/notifications/broadcast-event', 'tok_cr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_cr_cross_sec',
      title: 'Hijack Section B',
      body: 'Should fail',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_b',
    });
    assert.equal(crossSec.status, 403);
    assert.equal(crossSec.data.code, 'FORBIDDEN_SCOPE');

    const crossCls = await h.post('/api/notifications/broadcast-event', 'tok_cr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_cr_cross_cls',
      title: 'Hijack BSCS',
      body: 'Should fail',
      classId: 'cls_bscs',
      sectionId: 'sec_bscs_a',
    });
    assert.equal(crossCls.status, 403);
    assert.equal(h.pushCalls.length, 3); // unchanged!

    // Case 3: Revoked CR cannot announce (403)
    const revRes = await h.post('/api/notifications/broadcast-event', 'tok_cr_rev', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_cr_rev',
      title: 'Revoked CR Attempt',
      body: 'Must fail',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(revRes.status, 403);
    assert.equal(h.pushCalls.length, 3);
  } finally {
    await h.close();
  }
});

// ===========================================================================
// CASES 4–6: GR ANNOUNCEMENTS (OWN SCOPE, CROSS-SECTION REJECTION, REVOKED GR)
// ===========================================================================
test('Case 4–6: GR announcements strictly reach own active (classId, sectionId), support gender filter, reject cross-section & revoked GR', async () => {
  const h = await createTestHarness();
  try {
    // Case 4: Active GR announces to own section (Whole Section)
    const okRes = await h.post('/api/notifications/broadcast-event', 'tok_gr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_gr_1',
      announcementId: 'ann_gr_1',
      title: 'Girls & Class Notice',
      body: 'Lab starts at 10 AM',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.senderRole, 'gr');
    assert.deepEqual(h.getPushRecipientUids().sort(), ['uid_cr_a', 'uid_stu_a1', 'uid_stu_a2']);

    // GR female-only filter reaches only female enrolled student in own section (excluding author uid_gr_a)
    h.pushCalls.length = 0;
    const femaleRes = await h.post('/api/notifications/broadcast-event', 'tok_gr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_gr_female',
      announcementId: 'ann_gr_female',
      title: 'Girls Meeting',
      body: 'Common room 11 AM',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      targetGender: 'female',
    });
    assert.equal(femaleRes.status, 200);
    assert.deepEqual(h.getPushRecipientUids(), ['uid_stu_a2']);

    // Case 5: GR cross-section targeting rejected with 403
    const crossRes = await h.post('/api/notifications/broadcast-event', 'tok_gr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_gr_cross',
      title: 'Other Section',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_b',
    });
    assert.equal(crossRes.status, 403);

    // Case 6: Revoked GR rejected with 403
    const revRes = await h.post('/api/notifications/broadcast-event', 'tok_gr_rev', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_gr_rev',
      title: 'Revoked GR',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(revRes.status, 403);
  } finally {
    await h.close();
  }
});

// ===========================================================================
// CASES 7–13: TEACHER ANNOUNCEMENTS (CR/GR ONLY, BLOCK STUDENTS, UNASSIGNED, REVOKED, STUDENT)
// ===========================================================================
test('Case 7–13: Teacher announcements strictly target enrolled students in assigned section, reject CR/GR-only/global/unassigned/revoked/plain-student', async () => {
  const h = await createTestHarness();
  try {
    // Case 7: Teacher -> enrolled_students in authorized section (reaches all actively enrolled students in sec_bsse_a, including CR/GR who are enrolled there)
    const enrolledStudents = await h.post('/api/notifications/broadcast-event', 'tok_teacher_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_t_enrolled',
      announcementId: 'ann_t_enrolled',
      title: 'Quiz Syllabus Posted',
      body: 'Chapters 1 to 4 are included.',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      subjectId: 'sub_se_301',
      teacherAudienceMode: 'enrolled_students',
      audienceRoles: ['student'],
    });
    assert.equal(enrolledStudents.status, 200);
    assert.equal(enrolledStudents.data.senderRole, 'teacher');
    assert.deepEqual(h.getPushRecipientUids().sort(), [
      'uid_cr_a',
      'uid_gr_a',
      'uid_stu_a1',
      'uid_stu_a2',
    ]);

    // Case 8: Teacher -> push/dispatch with default mode also targets enrolled students in exact authorized section only
    h.pushCalls.length = 0;
    const defaultMode = await h.post('/api/push/dispatch', 'tok_teacher_a', {
      category: 'announcements',
      eventId: 'ann_t_default',
      title: 'Lab Guidelines',
      body: 'Bring lab manuals.',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      subjectId: 'sub_se_301',
    });
    assert.equal(defaultMode.status, 200);
    assert.deepEqual(h.getPushRecipientUids().sort(), [
      'uid_cr_a',
      'uid_gr_a',
      'uid_stu_a1',
      'uid_stu_a2',
    ]);

    // Case 9–10: Teacher attempts extra CR/GR-only audiences, teacher/admin audiences, or arbitrary recipientUids -> 403
    h.pushCalls.length = 0;
    const crOnlyBlocked = await h.post('/api/notifications/broadcast-event', 'tok_teacher_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_t_cr_blocked',
      title: 'CR Only Blocked',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      subjectId: 'sub_se_301',
      teacherAudienceMode: 'cr_only',
      audienceRoles: ['cr'],
    });
    assert.equal(crOnlyBlocked.status, 403);
    assert.equal(crOnlyBlocked.data.code, 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED');

    const grOnlyBlocked = await h.post('/api/notifications/broadcast-event', 'tok_teacher_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_t_gr_blocked',
      title: 'GR Only Blocked',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      subjectId: 'sub_se_301',
      teacherAudienceMode: 'gr_only',
      audienceRoles: ['gr'],
    });
    assert.equal(grOnlyBlocked.status, 403);
    assert.equal(grOnlyBlocked.data.code, 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED');

    const arbitraryUidsBlocked = await h.post('/api/push/dispatch', 'tok_teacher_a', {
      category: 'announcements',
      eventId: 'ann_t_uids_blocked',
      title: 'Arbitrary UIDs',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      recipientUids: ['uid_stu_b1'],
    });
    assert.equal(arbitraryUidsBlocked.status, 403);
    assert.equal(arbitraryUidsBlocked.data.code, 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED');
    assert.equal(h.pushCalls.length, 0);

    // Case 11: Teacher targets unassigned section OR omits sectionId -> 403
    const unassignedSec = await h.post('/api/notifications/broadcast-event', 'tok_teacher_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_t_unassigned',
      title: 'Wrong Section',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_b',
      teacherAudienceMode: 'enrolled_students',
    });
    assert.equal(unassignedSec.status, 403);

    const missingSec = await h.post('/api/push/dispatch', 'tok_teacher_a', {
      category: 'announcements',
      eventId: 'ann_t_nosec',
      title: 'No Section',
      body: 'Blocked',
      teacherAudienceMode: 'enrolled_students',
    });
    assert.equal(missingSec.status, 403);

    // Case 12: Revoked Teacher -> 403
    const revokedT = await h.post('/api/notifications/broadcast-event', 'tok_teacher_rev', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_t_rev',
      title: 'Revoked Teacher',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
      teacherAudienceMode: 'enrolled_students',
    });
    assert.equal(revokedT.status, 403);

    // Case 13: Plain Student -> 403
    const studentAttempt = await h.post('/api/notifications/broadcast-event', 'tok_stu_a1', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_stu_illegal',
      title: 'Student Forged',
      body: 'Blocked',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(studentAttempt.status, 403);
    assert.equal(h.pushCalls.length, 0);
  } finally {
    await h.close();
  }
});

// ===========================================================================
// CASES 14–21: ADMIN TARGETING MATRIX, CLASS-ONLY FIX, SECTION-ONLY, DUAL-ROLE DEDUPE, EXCLUDED STATUSES
// ===========================================================================
test('Case 14–21: Admin audience combinations, classId-only fix, sectionId-only resolution, teachers in filtered scope, regular students vs CR/GR, dual-role dedupe & status exclusions', async () => {
  const h = await createTestHarness();
  try {
    // Case 14a: Admin -> Teachers institution-wide (excludes revoked teacher)
    const allTeachers = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_teachers_all',
      announcementId: 'adm_teachers_all',
      title: 'Faculty Meeting',
      body: 'Tomorrow 9 AM',
      audienceRoles: ['teacher'],
    });
    assert.equal(allTeachers.status, 200);
    assert.deepEqual(h.getPushRecipientUids().sort(), ['uid_teacher_a', 'uid_teacher_cs']);

    // Case 14b: Admin -> Teachers filtered by classId (ONLY teachers assigned to cls_bsse)
    h.pushCalls.length = 0;
    const bsseTeachers = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_teachers_bsse',
      announcementId: 'adm_teachers_bsse',
      title: 'BSSE Faculty Notice',
      body: 'Course outline review',
      audienceRoles: ['teacher'],
      classId: 'cls_bsse',
    });
    assert.equal(bsseTeachers.status, 200);
    assert.deepEqual(h.getPushRecipientUids(), ['uid_teacher_a']);

    // Case 15: Admin -> CRs + GRs institution-wide (excludes revoked CR/GR)
    h.pushCalls.length = 0;
    const allReps = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_reps_all',
      announcementId: 'adm_reps_all',
      title: 'Representatives Summit',
      body: 'Room 101',
      audienceRoles: ['cr', 'gr'],
    });
    assert.equal(allReps.status, 200);
    assert.deepEqual(h.getPushRecipientUids().sort(), ['uid_cr_a', 'uid_cr_b', 'uid_gr_a', 'uid_gr_cs']);

    // Case 16: Admin -> Students ONLY (regular enrolled students ONLY — active CR/GR excluded unless explicitly selected!)
    h.pushCalls.length = 0;
    const regularStudentsOnly = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_stu_only',
      announcementId: 'adm_stu_only',
      title: 'Regular Student Survey',
      body: 'Complete form',
      audienceRoles: ['student'],
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(regularStudentsOnly.status, 200);
    // Excludes uid_cr_a, uid_gr_a, suspended, pending, transferred!
    assert.deepEqual(h.getPushRecipientUids().sort(), ['uid_stu_a1', 'uid_stu_a2']);

    // Case 17: Admin -> classId ONLY (fixes audited fallthrough-to-institution-wide bug!)
    // Includes BSSE Section A & Section B active users + BSSE teacher, excludes BSCS entirely!
    h.pushCalls.length = 0;
    const classOnlyAll = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_class_only',
      announcementId: 'adm_class_only',
      title: 'BSSE Program Alert',
      body: 'All BSSE sections & faculty',
      audienceRoles: ['all'],
      classId: 'cls_bsse',
    });
    assert.equal(classOnlyAll.status, 200);
    assert.deepEqual(h.getPushRecipientUids().sort(), [
      'uid_cr_a',
      'uid_cr_b',
      'uid_gr_a',
      'uid_stu_a1',
      'uid_stu_a2',
      'uid_stu_b1',
      'uid_teacher_a',
    ]);
    // Verify BSCS teacher/GR/student did NOT receive it!
    assert.equal(h.getPushRecipientUids().includes('uid_teacher_cs'), false);
    assert.equal(h.getPushRecipientUids().includes('uid_gr_cs'), false);
    assert.equal(h.getPushRecipientUids().includes('uid_stu_cs1'), false);

    // Case 18a: Admin -> sectionId ONLY resolves real parent classId from `sections`
    h.pushCalls.length = 0;
    const sectionOnly = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_sec_only',
      announcementId: 'adm_sec_only',
      title: 'Section B Only',
      body: 'Only BSSE Section B',
      audienceRoles: ['all'],
      sectionId: 'sec_bsse_b',
    });
    assert.equal(sectionOnly.status, 200);
    assert.deepEqual(h.getPushRecipientUids().sort(), ['uid_cr_b', 'uid_stu_b1']);

    // Case 18b: Invalid sectionId or mismatched (classId, sectionId) -> HTTP 400
    const badSec = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_bad_sec',
      title: 'Bad Section',
      body: 'Reject',
      audienceRoles: ['all'],
      sectionId: 'sec_does_not_exist',
    });
    assert.equal(badSec.status, 400);
    assert.equal(badSec.data.code, 'INVALID_SECTION_ID');

    const mismatchSec = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_mismatch',
      title: 'Mismatch',
      body: 'Reject',
      audienceRoles: ['all'],
      classId: 'cls_bscs',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(mismatchSec.status, 400);
    assert.equal(mismatchSec.data.code, 'SECTION_CLASS_MISMATCH');

    // Case 19 & 20: Admin selects ['student', 'cr', 'gr', 'teacher'] for sec_bsse_a -> dual-role CR/GR deduplicated (sent ONCE each)
    h.pushCalls.length = 0;
    const secAAll = await h.post('/api/notifications/broadcast-event', 'tok_admin', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'adm_sec_a_all',
      announcementId: 'adm_sec_a_all',
      title: 'Section A Full Briefing',
      body: 'All active roles in Section A',
      audienceRoles: ['student', 'cr', 'gr', 'teacher'],
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(secAAll.status, 200);
    const uids = h.getPushRecipientUids().sort();
    assert.deepEqual(uids, ['uid_cr_a', 'uid_gr_a', 'uid_stu_a1', 'uid_stu_a2', 'uid_teacher_a']);
    // Strictly unique UIDs (no duplicate for dual-role uid_cr_a or uid_gr_a)
    assert.equal(new Set(uids).size, uids.length);
    // Case 21: Excluded accounts never receive anything
    for (const excluded of ['uid_admin', 'uid_stu_suspended', 'uid_stu_pending', 'uid_stu_transferred', 'uid_teacher_revoked']) {
      assert.equal(uids.includes(excluded), false, `${excluded} must be excluded`);
    }
  } finally {
    await h.close();
  }
});

// ===========================================================================
// CASES 22–24: MULTI-DEVICE, PARTIAL FAILURE, 404/410 CLEANUP, IDEMPOTENT RETRIES, SECRET HYGIENE
// ===========================================================================
test('Case 22–24: Multi-device delivery, partial failure + 404/410 cleanup, idempotent retries via notificationLogs, zero endpoint/key leakage', async () => {
  const seed = buildBaselineSeed();
  // Give uid_stu_a1 3 devices: dev1 succeeds, dev2 returns 410 Gone (expired), dev3 fails transiently (503)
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
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_multi_dev',
      announcementId: 'ann_multi_dev',
      title: 'Multi-Device Test',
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

    // Expired 410 subscription was removed; valid and transiently-failed ones remain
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
    assert.ok(logs.every((l) => l.announcementId === 'ann_multi_dev' && l.senderUid === 'uid_cr_a' && Boolean(l.deviceId)));

    // Case 24: Idempotent retry with SAME announcementId/eventId!
    // Already-accepted devices (3) are skipped, in-app notifications (3) are skipped, only previously-failed transient device is retried!
    attempts.length = 0;
    const retry = await h.post('/api/notifications/broadcast-event', 'tok_cr_a', {
      category: 'announcements',
      eventType: 'announcement_published',
      eventId: 'ann_multi_dev',
      announcementId: 'ann_multi_dev',
      title: 'Multi-Device Test',
      body: 'Testing reliability',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.inAppSent, 0);
    assert.equal(retry.data.inAppSkippedDuplicate, 3);
    assert.equal(retry.data.pushSkippedDuplicate, 3);
    // Only the 1 transiently-failed device was re-attempted (410 was already deleted, 3 accepted were skipped)
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].endsWith('/dev3_transient'));
  } finally {
    await h.close();
  }
});

// ===========================================================================
// CASE 25: PAGINATION & 30-UID CHUNKING BEYOND 500 RECORDS
// ===========================================================================
test('Case 25: Authoritative resolution paginates beyond 500 records and chunks pushSubscriptions IN queries by <= 30 UIDs', async () => {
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
      category: 'announcements',
      eventId: 'ann_bulk_540',
      announcementId: 'ann_bulk_540',
      title: 'Large Cohort Notice',
      body: 'Must reach all 543 active enrolled recipients',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_a',
    });

    assert.equal(res.status, 200);
    // 540 bulk students + uid_stu_a1 + uid_stu_a2 + uid_gr_a = 543 (author uid_cr_a excluded)
    assert.equal(res.data.recipientCount, 543);
    assert.equal(res.data.pushAcceptedByService, 543);
    assert.equal(h.pushCalls.length, 543);

    // Every IN query chunk obeyed <= 30 UIDs and multiple chunks were executed (ceil(543 / 30) = 19 chunks)
    assert.ok(h.queryInSizes.length >= 19, `Expected >= 19 chunked IN queries, got ${h.queryInSizes.length}`);
    assert.ok(
      h.queryInSizes.every((size) => size >= 1 && size <= FIRESTORE_IN_QUERY_CHUNK_SIZE),
      'Every IN query must be <= 30 UIDs'
    );
  } finally {
    await h.close();
  }
});

// ===========================================================================
// CASE 26: SYSTEM EVENTS PRESERVED + CLIENT POLICY & FIRESTORE RULES REGRESSION GUARDS
// ===========================================================================
test('Case 26: Unrelated teacher system notifications still reach students, and policy/firestore.rules enforce Phase 2 invariants', async () => {
  const h = await createTestHarness();
  try {
    // Teacher system event (assignment / cancellation / marks) still reaches enrolled students in assigned section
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
  } finally {
    await h.close();
  }

  // Client policy checks
  assert.deepEqual(resolveTeacherAudienceRoles('enrolled_students'), ['student']);
  assert.deepEqual(resolveTeacherAudienceRoles('students_and_cr'), ['student']);
  assert.deepEqual(resolveTeacherAudienceRoles(undefined), ['student']);
  assert.deepEqual(resolveTeacherAudienceRoles('cr_only'), ['cr']);
  assert.deepEqual(resolveTeacherAudienceRoles('gr_only'), ['gr']);
  assert.deepEqual(
    resolveAnnouncementAudienceRoles({
      authorRole: 'teacher',
      audienceRoles: ['student'],
    }),
    ['student']
  );

  const regularStudent = {
    portalContext: 'student' as const,
    uid: 'uid_stu_a1',
    role: 'student',
    roles: ['student'],
    isCR: false,
    isGR: false,
    classId: 'cls_bsse',
    sectionId: 'sec_bsse_a',
  };
  const activeCR = {
    portalContext: 'student' as const,
    uid: 'uid_cr_a',
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    classId: 'cls_bsse',
    sectionId: 'sec_bsse_a',
  };

  // Teacher enrolled-student announcement reaches enrolled regular students AND enrolled CRs in that section
  assert.equal(
    isAnnouncementTargetedToViewer(
      {
        id: 't_ann_1',
        authorRole: 'teacher',
        audienceRoles: ['student'],
        teacherAudienceMode: 'enrolled_students',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'published',
      },
      regularStudent
    ),
    true
  );
  assert.equal(
    isAnnouncementTargetedToViewer(
      {
        id: 't_ann_1',
        authorRole: 'teacher',
        audienceRoles: ['student'],
        teacherAudienceMode: 'enrolled_students',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'published',
      },
      activeCR
    ),
    true
  );
  // Historical CR/GR-only teacher announcements still stay hidden from ordinary students
  assert.equal(
    isAnnouncementTargetedToViewer(
      {
        id: 't_ann_legacy_rep',
        authorRole: 'teacher',
        audienceRoles: ['cr', 'gr'],
        teacherAudienceMode: 'cr_and_gr_only',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'published',
      },
      regularStudent
    ),
    false
  );

  // Admin 'Students' only excludes active CR unless 'cr' is also selected
  assert.equal(
    isAnnouncementTargetedToViewer(
      {
        id: 'adm_stu_only',
        authorRole: 'admin',
        audienceRoles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'published',
      },
      regularStudent
    ),
    true
  );
  assert.equal(
    isAnnouncementTargetedToViewer(
      {
        id: 'adm_stu_only',
        authorRole: 'admin',
        audienceRoles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'published',
      },
      activeCR
    ),
    false
  );

  // Static firestore.rules verification
  const rulesText = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(
    rulesText.includes(
      "request.resource.data.get('teacherAudienceMode', 'enrolled_students') in ['enrolled_students', 'students_and_cr']"
    ),
    'firestore.rules must enforce enrolled-students teacherAudienceMode'
  );
  assert.ok(
    rulesText.includes("request.resource.data.get('audienceRoles', ['student']) == ['student']"),
    'firestore.rules must enforce student-only audienceRoles on teacher announcements'
  );
  assert.ok(
    rulesText.includes('match /notificationLogs/{logId}'),
    'firestore.rules must include least-privilege notificationLogs rules'
  );
});
