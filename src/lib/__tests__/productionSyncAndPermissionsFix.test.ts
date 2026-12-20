/**
 * Verification Suite for:
 * 1. Published Cloud Run Create-Subject (/api/academic/admin/offerings) fallback when Cloud Run ADC lacks IAM on awku-mardan
 * 2. Cross-device Admin Portal live sync outside 06:00–16:00 + bounded auth hydration (zero extra readers)
 * 3. GR & CR live class attendance permissions (firestore.rules + client payloads + dual-track persistence)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createServerApp, resolveFirebaseAdminRuntimeConfig } from '../../../server';
import {
  createSharedSubscription,
  resetAllSharedSubscriptions,
  waitForFirebaseAuthReady,
} from '../firestoreSharedCache';
import {
  mergeGenderTrackAttendanceSession,
  type AttendanceSession,
} from '../attendanceService';

function encodeRestVal(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((v) => encodeRestVal(v)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = encodeRestVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeRestDoc(col: string, docId: string, data: Record<string, any>) {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) fields[k] = encodeRestVal(v);
  }
  return {
    name: `projects/awku-mardan/databases/(default)/documents/${col}/${docId}`,
    fields,
  };
}

function decodeRestVal(v: any): any {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return String(v.stringValue);
  if ('timestampValue' in v) return String(v.timestampValue);
  if ('arrayValue' in v) {
    return Array.isArray(v.arrayValue?.values)
      ? v.arrayValue.values.map((item: any) => decodeRestVal(item))
      : [];
  }
  if ('mapValue' in v) {
    const out: Record<string, any> = {};
    for (const [k, inner] of Object.entries(v.mapValue?.fields || {})) {
      out[k] = decodeRestVal(inner);
    }
    return out;
  }
  return null;
}

function decodeRestFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = decodeRestVal(v);
  }
  return out;
}

test('Cloud Run production fallback: Create Subject succeeds when default Cloud Run ADC throws PERMISSION_DENIED', async () => {
  const runtimeCfg = resolveFirebaseAdminRuntimeConfig({
    NODE_ENV: 'production',
    K_SERVICE: 'ais-pre-dhfauumshfcmvxxlcgy7pl',
    K_REVISION: 'ais-pre-dhfauumshfcmvxxlcgy7pl-00001-abc',
    GOOGLE_CLOUD_PROJECT: 'host-sandbox-gcp-project',
  });
  assert.equal(runtimeCfg.projectId, 'awku-mardan');
  assert.equal(runtimeCfg.credentialSource, 'cloud_run_adc');

  const store = new Map<string, Map<string, Record<string, any>>>([
    [
      'users',
      new Map([
        [
          'uid_master_admin',
          {
            uid: 'uid_master_admin',
            email: 'hasnainbuilds724656@gmail.com',
            role: 'master_admin',
            status: 'active',
          },
        ],
      ]),
    ],
    [
      'admins',
      new Map([
        [
          'uid_master_admin',
          {
            uid: 'uid_master_admin',
            email: 'hasnainbuilds724656@gmail.com',
            role: 'master_admin',
            status: 'active',
          },
        ],
      ]),
    ],
    [
      'academicClasses',
      new Map([
        [
          'cls_bsse_1',
          {
            id: 'cls_bsse_1',
            name: 'BS Software Engineering',
            academicSession: 'Fall 2026',
            status: 'Active',
            registrationStatus: 'open',
          },
        ],
      ]),
    ],
    [
      'sections',
      new Map([
        [
          'sec_bsse_b',
          {
            id: 'sec_bsse_b',
            classId: 'cls_bsse_1',
            className: 'BS Software Engineering',
            name: 'B',
            sectionCode: 'B',
            label: 'BS Software Engineering — Section B',
            academicSession: 'Fall 2026',
            status: 'Active',
            registrationStatus: 'open',
          },
        ],
      ]),
    ],
    ['classes', new Map()],
    ['subjectCatalog', new Map()],
    ['subjects', new Map()],
    ['publicSubjectOfferings', new Map()],
    ['auditLogs', new Map()],
  ]);

  let adminDbReadAttempts = 0;
  let adminDbTxAttempts = 0;
  const mockFailingAdminDb: any = {
    collection(col: string) {
      return {
        doc() {
          return {
            async get() {
              adminDbReadAttempts += 1;
              throw Object.assign(
                new Error(`7 PERMISSION_DENIED: Cloud Run default SA lacks access to ${col}`),
                { code: 7 }
              );
            },
          };
        },
        limit() {
          return {
            async get() {
              adminDbReadAttempts += 1;
              throw Object.assign(new Error('7 PERMISSION_DENIED'), { code: 7 });
            },
          };
        },
      };
    },
    async runTransaction() {
      adminDbTxAttempts += 1;
      throw Object.assign(new Error('7 PERMISSION_DENIED: Missing permissions for project awku-mardan'), {
        code: 7,
      });
    },
  };

  let restCommitCalls = 0;
  const mockRestFetch = (async (input: string | URL, init?: RequestInit) => {
    const urlStr = String(input);
    const authHeader = String((init?.headers as any)?.Authorization || '');
    assert.equal(authHeader, 'Bearer valid_master_admin_token');

    // Commit batch writes
    if (urlStr.endsWith(':commit') && init?.method === 'POST') {
      restCommitCalls += 1;
      const body = JSON.parse(String(init.body || '{}'));
      for (const write of body.writes || []) {
        const name: string = write?.update?.name || '';
        const parts = name.split('/documents/')[1]?.split('/') || [];
        const col = parts[0];
        const docId = parts.slice(1).join('/');
        const data = decodeRestFields(write?.update?.fields);
        if (!store.has(col)) store.set(col, new Map());
        if (write.updateMask?.fieldPaths) {
          const prev = store.get(col)!.get(docId) || {};
          store.get(col)!.set(docId, { ...prev, ...data });
        } else {
          store.get(col)!.set(docId, data);
        }
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }

    // List or Get
    const docPath = urlStr.split('/documents/')[1]?.split('?')[0] || '';
    const segments = docPath.split('/').filter(Boolean).map(decodeURIComponent);
    if (segments.length === 1) {
      const col = segments[0];
      const map = store.get(col) || new Map();
      const documents = Array.from(map.entries()).map(([id, data]) => encodeRestDoc(col, id, data));
      return new Response(JSON.stringify({ documents }), { status: 200 });
    }
    if (segments.length >= 2) {
      const col = segments[0];
      const docId = segments.slice(1).join('/');
      const data = store.get(col)?.get(docId);
      if (!data) {
        return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
      }
      return new Response(JSON.stringify(encodeRestDoc(col, docId, data)), { status: 200 });
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    isProductionOverride: true,
    adminDbOverride: mockFailingAdminDb,
    restFetchOverride: mockRestFetch,
    verifyCallerOverride: async (req) =>
      req.headers.authorization === 'Bearer valid_master_admin_token'
        ? {
            uid: 'uid_master_admin',
            email: 'hasnainbuilds724656@gmail.com',
            emailVerified: true,
            idToken: 'valid_master_admin_token',
          }
        : null,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const createRes = await fetch(`${baseUrl}/api/academic/admin/offerings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_master_admin_token',
      },
      body: JSON.stringify({
        classId: 'cls_bsse_1',
        sectionId: 'sec_bsse_b',
        customName: 'Web Engineering',
        customCode: 'SE-301',
        creditHours: 3,
        description: 'Full-stack web engineering',
      }),
    });

    const createJson: any = await createRes.json();
    assert.equal(createRes.status, 201, `Expected 201 Created, got ${createRes.status}: ${JSON.stringify(createJson)}`);
    assert.equal(createJson.success, true);
    assert.equal(createJson.offering.name, 'Web Engineering');
    assert.equal(createJson.offering.code, 'SE-301');
    assert.equal(createJson.offering.sectionId, 'sec_bsse_b');

    assert.equal(adminDbTxAttempts, 1, 'Admin transaction should be attempted once before REST fallback');
    assert.equal(restCommitCalls, 1, 'Transactional REST fallback must commit all offering docs atomically');

    // Verify catalog, private subject, public offering projection, and audit log persisted
    assert.equal(store.get('subjects')?.size, 1);
    assert.equal(store.get('publicSubjectOfferings')?.size, 1);
    assert.equal(store.get('subjectCatalog')?.size, 1);
    assert.equal(store.get('auditLogs')?.size, 1);

    // Ensure adminDb reads were NOT re-attempted inside runSerialized transaction fallback
    const beforeSecondReadCount = adminDbReadAttempts;
    assert.ok(beforeSecondReadCount <= 4, 'Must not repeat failing adminDb reads during serialized REST fallback');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Academic hours listener policy: gates non-exempt listeners to 06:00-16:00 while keeping critical collections 24/7 and deduplicating inside 06:00-16:00', async () => {
  resetAllSharedSubscriptions();
  const OriginalDate = Date;

  const alwaysActiveCritical = [
    { collection: 'academicClasses', key: 'academicClasses:all' },
    { collection: 'sections', key: 'sections:all' },
    { collection: 'subjectInvitations', key: 'subjectInvitations:all' },
    { collection: 'scheduleOverrides', key: 'scheduleOverrides:all' },
  ];

  const academicHoursGated = [
    { collection: 'subjects', key: 'subjects:all' },
    { collection: 'publicSubjectOfferings', key: 'publicSubjectOfferings:all' },
    { collection: 'subjectCatalog', key: 'subjectCatalog:all' },
    { collection: 'classes', key: 'classes:all_bounded150' },
    { collection: 'studentEnrollments', key: 'studentEnrollments:all_bounded300' },
    { collection: 'subjectTeacherAssignments', key: 'subjectTeacherAssignments:all_bounded250' },
    { collection: 'users', key: 'admin:users:all' },
    { collection: 'attendanceSessions', key: 'attendanceSessions:class:bscs_3a' },
  ];

  // 1. Simulate 10:30 PM local time (outside 06:00-16:00 academic hours)
  class LateNightDate extends OriginalDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super('2026-12-15T22:30:00');
      } else {
        super(...(args as [any]));
      }
    }
    getHours() {
      return 22;
    }
    getMinutes() {
      return 30;
    }
  }
  (globalThis as any).Date = LateNightDate;

  const unsubs: Array<() => void> = [];
  try {
    for (const item of academicHoursGated) {
      let factoryCalls = 0;
      const u = createSharedSubscription(
        item.key,
        (emit) => {
          factoryCalls += 1;
          emit([{ id: `${item.collection}_1` }]);
          return () => {};
        },
        () => {},
        {
          metrics: {
            collection: item.collection,
            label: `${item.collection}_test`,
            source: 'test',
          },
        }
      );
      unsubs.push(u);
      assert.equal(factoryCalls, 0, `${item.collection} must remain throttled outside 06:00-16:00`);
    }

    for (const item of alwaysActiveCritical) {
      let factoryCalls = 0;
      const u = createSharedSubscription(
        item.key,
        (emit) => {
          factoryCalls += 1;
          emit([{ id: `${item.collection}_1` }]);
          return () => {};
        },
        () => {},
        {
          metrics: {
            collection: item.collection,
            label: `${item.collection}_test`,
            source: 'test',
          },
        }
      );
      unsubs.push(u);
      assert.equal(factoryCalls, 1, `${item.collection} must remain exempt and active 24/7`);
    }

    unsubs.splice(0).forEach((u) => u());
    resetAllSharedSubscriptions();

    // 2. Simulate 10:30 AM local time (inside 06:00-16:00 academic hours)
    class AcademicDayDate extends OriginalDate {
      constructor(...args: any[]) {
        if (args.length === 0) {
          super('2026-12-15T10:30:00');
        } else {
          super(...(args as [any]));
        }
      }
      getHours() {
        return 10;
      }
      getMinutes() {
        return 30;
      }
    }
    (globalThis as any).Date = AcademicDayDate;

    for (const item of [...alwaysActiveCritical, ...academicHoursGated]) {
      let factoryCalls = 0;
      let latestFromSubA: any = null;
      let latestFromSubB: any = null;

      const u1 = createSharedSubscription(
        item.key,
        (emit) => {
          factoryCalls += 1;
          emit([{ id: `${item.collection}_1` }]);
          return () => {};
        },
        (val) => {
          latestFromSubA = val;
        },
        {
          metrics: {
            collection: item.collection,
            label: `${item.collection}_test`,
            source: 'test',
          },
        }
      );
      const u2 = createSharedSubscription(
        item.key,
        (emit) => {
          factoryCalls += 1;
          emit([{ id: `${item.collection}_extra` }]);
          return () => {};
        },
        (val) => {
          latestFromSubB = val;
        },
        {
          metrics: {
            collection: item.collection,
            label: `${item.collection}_test`,
            source: 'test',
          },
        }
      );
      unsubs.push(u1, u2);

      assert.equal(factoryCalls, 1, `${item.collection} must open 1 active listener during 06:00-16:00 and deduplicate subscribers`);
      assert.deepEqual(latestFromSubA, [{ id: `${item.collection}_1` }]);
      assert.deepEqual(latestFromSubB, [{ id: `${item.collection}_1` }]);
    }

    // Verify waitForFirebaseAuthReady waits for IndexedDB auth restoration without blocking forever
    let authReady = false;
    const mockAuth = {
      currentUser: null as any,
      authStateReady: async () => {
        await new Promise((r) => setTimeout(r, 15));
        mockAuth.currentUser = { uid: 'uid_admin_phone' };
        authReady = true;
      },
    };
    await waitForFirebaseAuthReady(mockAuth, 500);
    assert.equal(authReady, true);
    assert.equal(mockAuth.currentUser?.uid, 'uid_admin_phone');
  } finally {
    unsubs.forEach((u) => u());
    resetAllSharedSubscriptions();
    (globalThis as any).Date = OriginalDate;
  }
});

test('GR & CR live attendance: firestore.rules safety invariants, canonical UI metadata, and dual-track GR/CR merging', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  // 1. Rules safety checks on isActiveGR, isActiveCR, isRepForDoc & attendanceSessions
  assert.match(rulesText, /function isActiveGR\(\)[\s\S]*?grStatus[\s\S]*?assignedClass[\s\S]*?sectionId/);
  assert.match(rulesText, /function isActiveCR\(\)[\s\S]*?crStatus[\s\S]*?assignedClass[\s\S]*?sectionId/);

  const sessionBlockMatch = rulesText.match(/match \/attendanceSessions\/\{sessionId\}\s*\{[\s\S]*?\n\s*\}/);
  assert.ok(sessionBlockMatch, 'Expected attendanceSessions block in firestore.rules');
  const sessionBlock = sessionBlockMatch[0];

  assert.match(sessionBlock, /allow get:/, 'attendanceSessions must use explicit allow get');
  assert.match(sessionBlock, /allow list:/, 'attendanceSessions must use explicit allow list');
  assert.match(sessionBlock, /resource == null/, 'allow get must handle non-existent transaction doc reads safely');
  assert.match(sessionBlock, /hasRequesterProfile\(\)/, 'attendanceSessions read rules must guard requesterProfile()');
  assert.equal(
    /requesterProfile\(\)\.(assignedClass|sectionId)/.test(sessionBlock),
    false,
    'attendanceSessions must never use unguarded requesterProfile().assignedClass or .sectionId'
  );
  assert.equal(
    /resource\.data\.(classId|sectionId|currentAssistantUid)\b/.test(sessionBlock),
    false,
    'attendanceSessions must always use resource.data.get(...) with fallback values'
  );

  // 2. Client payload metadata checks for both CR & GR live marking and correction
  const markingSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/cr/CRAttendanceMarkingView.tsx'),
    'utf8'
  );
  const correctionSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/cr/CRAttendanceCorrectionModal.tsx'),
    'utf8'
  );
  const layoutSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/cr/CRLayout.tsx'),
    'utf8'
  );
  assert.ok(markingSrc.includes('assignedClass: resolvedAssignedClass'));
  assert.ok(markingSrc.includes('sectionId: resolvedSectionId'));
  assert.ok(markingSrc.includes('recordedByUid: resolvedRecordedByUid'));
  assert.ok(correctionSrc.includes('assignedClass: resolvedAssignedClass'));
  assert.ok(correctionSrc.includes('sectionId: resolvedSectionId'));
  assert.ok(layoutSrc.includes('uid: currentUser.uid'));
  assert.ok(layoutSrc.includes('sectionId: currentUser.sectionId'));

  // 3. Dual-track merge checks: GR creates first -> CR saves second, plus corrections for both GR & CR
  const grSessionInput: AttendanceSession = {
    id: 'BSSE_B_2026-12-15_sub_eng_0940',
    classId: 'BS Software Engineering — Section B',
    assignedClass: 'BS Software Engineering — Section B',
    sectionId: 'sec_bsse_b',
    subjectId: 'sub_eng',
    subjectName: 'English',
    date: '2026-12-15',
    displayDate: 'Dec 15, 2026',
    dayOfWeek: 'Tue',
    startTime: '09:40',
    endTime: '10:40',
    recordedByUid: 'uid_gr_female',
    recordedByName: 'Ayesha GR',
    recordedByEmail: 'ayesha.gr@awkum.edu.pk',
    totalEnrolled: 4,
    presentCount: 3,
    absentCount: 1,
    attendancePercentage: 75,
    finalized: true,
    finalizedAt: '09:50 AM',
    pdfReportStatus: 'generated',
    records: {
      'SE-201': { studentId: 's_g1', rollNumber: 'SE-201', studentName: 'Girl 1', gender: 'female', status: 'present' },
      'SE-202': { studentId: 's_g2', rollNumber: 'SE-202', studentName: 'Girl 2', gender: 'female', status: 'present' },
      'SE-203': { studentId: 's_g3', rollNumber: 'SE-203', studentName: 'Girl 3', gender: 'female', status: 'present' },
      'SE-204': { studentId: 's_g4', rollNumber: 'SE-204', studentName: 'Girl 4', gender: 'female', status: 'absent' },
    },
  };

  const grCreateOutcome = mergeGenderTrackAttendanceSession(null, grSessionInput, grSessionInput.id, {
    genderScope: 'female',
    representativeRole: 'gr',
  });
  if (!grCreateOutcome.ok) throw new Error(grCreateOutcome.error);
  assert.equal(grCreateOutcome.ok, true);
  assert.equal(grCreateOutcome.session.femaleTrack?.finalized, true);
  assert.equal(grCreateOutcome.session.femaleTrack?.presentCount, 3);
  assert.equal(grCreateOutcome.session.sectionId, 'sec_bsse_b');

  // CR now marks Boys attendance into the same session document
  const crSessionInput: AttendanceSession = {
    ...grSessionInput,
    recordedByUid: 'uid_cr_male',
    recordedByName: 'Hamza CR',
    recordedByEmail: 'hamza.cr@awkum.edu.pk',
    totalEnrolled: 2,
    presentCount: 2,
    absentCount: 0,
    attendancePercentage: 100,
    records: {
      'SE-101': { studentId: 's_b1', rollNumber: 'SE-101', studentName: 'Boy 1', gender: 'male', status: 'present' },
      'SE-102': { studentId: 's_b2', rollNumber: 'SE-102', studentName: 'Boy 2', gender: 'male', status: 'present' },
    },
  };

  const crUpdateOutcome = mergeGenderTrackAttendanceSession(
    grCreateOutcome.session,
    crSessionInput,
    crSessionInput.id,
    {
      genderScope: 'male',
      representativeRole: 'cr',
    }
  );
  if (!crUpdateOutcome.ok) throw new Error(crUpdateOutcome.error);
  assert.equal(crUpdateOutcome.ok, true);
  assert.equal(crUpdateOutcome.session.maleTrack?.finalized, true);
  assert.equal(crUpdateOutcome.session.femaleTrack?.finalized, true);
  assert.equal(crUpdateOutcome.session.totalEnrolled, 6);
  assert.equal(crUpdateOutcome.session.presentCount, 5);
  assert.equal(crUpdateOutcome.session.absentCount, 1);

  // Controlled correction by GR preserves CR Boys records intact
  const grCorrectionOutcome = mergeGenderTrackAttendanceSession(
    crUpdateOutcome.session,
    {
      ...grSessionInput,
      presentCount: 4,
      absentCount: 0,
      attendancePercentage: 100,
      records: {
        ...grSessionInput.records,
        'SE-204': { studentId: 's_g4', rollNumber: 'SE-204', studentName: 'Girl 4', gender: 'female', status: 'present' },
      },
    },
    grSessionInput.id,
    {
      genderScope: 'female',
      representativeRole: 'gr',
      isCorrection: true,
      correctionReason: 'Girl 4 arrived late with permission',
    }
  );
  if (!grCorrectionOutcome.ok) throw new Error(grCorrectionOutcome.error);
  assert.equal(grCorrectionOutcome.ok, true);
  assert.equal(grCorrectionOutcome.session.presentCount, 6);
  assert.equal(grCorrectionOutcome.session.records['SE-101']?.status, 'present');
  assert.equal(grCorrectionOutcome.session.revisions?.length, 1);
});
