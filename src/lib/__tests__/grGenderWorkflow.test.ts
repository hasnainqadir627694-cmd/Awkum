import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../../../server';
import {
  normalizeStudentGender,
  parseExplicitStudentGender,
} from '../../data/adminData';
import type {
  AcademicStructureDbAdapter,
  AcademicStructureTxContext,
  AcademicVerifiedCaller,
} from '../../server/academicStructureHandler';
import type {
  SmartAttendanceDbAdapter,
  SmartAttendanceVerifiedCaller,
} from '../../server/smartAttendanceHandler';
import type {
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import {
  isStudentEligibleForSectionCR,
  isStudentEligibleForSectionGR,
} from '../academicStructurePolicy';
import type { RecurringSchedule } from '../scheduleEngine';
import { getDeterministicDailyAttendanceId } from '../smartAttendancePolicy';
import { partitionRecordsByGender } from '../../components/common/StudentGenderIcon';

// ---------------------------------------------------------------------------
// Shared Transactional In-Memory Adapter (Academic + Smart Attendance)
// ---------------------------------------------------------------------------
function createSharedTestDb(
  initial?: Record<string, Record<string, Record<string, any>>>
): {
  store: Map<string, Map<string, Record<string, any>>>;
  adapter: AcademicStructureDbAdapter & TeacherInvitationDbAdapter & SmartAttendanceDbAdapter;
} {
  const store = new Map<string, Map<string, Record<string, any>>>();
  if (initial) {
    for (const [col, docs] of Object.entries(initial)) {
      const colMap = new Map<string, Record<string, any>>();
      for (const [id, data] of Object.entries(docs)) {
        colMap.set(id, structuredClone(data));
      }
      store.set(col, colMap);
    }
  }

  let autoSeq = 1;
  let txChain: Promise<unknown> = Promise.resolve();

  const readDoc = (col: string, docId: string): Record<string, any> | null => {
    const val = store.get(col)?.get(docId);
    return val ? structuredClone(val) : null;
  };

  const writeDoc = (col: string, docId: string, data: Record<string, any>): void => {
    if (!store.has(col)) store.set(col, new Map());
    store.get(col)!.set(docId, structuredClone(data));
  };

  const patchDoc = (col: string, docId: string, partialData: Record<string, any>): void => {
    if (!store.has(col)) store.set(col, new Map());
    const existing = store.get(col)!.get(docId) || {};
    const cleanEntries = Object.entries(partialData).filter(([, v]) => v !== undefined);
    store.get(col)!.set(docId, {
      ...structuredClone(existing),
      ...structuredClone(Object.fromEntries(cleanEntries)),
    });
  };

  const matchesFilters = (
    data: Record<string, any>,
    filters: Array<{ field: string; op?: string; value: any }>
  ): boolean =>
    filters.every((f) => {
      const op = f.op || 'EQUAL';
      const val = data?.[f.field];
      if (op === 'EQUAL') return val === f.value;
      if (op === 'NOT_EQUAL') return val !== f.value;
      if (op === 'IN') return Array.isArray(f.value) && f.value.includes(val);
      return true;
    });

  const listCollection = (
    col: string,
    maxDocs = 2000
  ): Array<{ id: string; data: Record<string, any> }> => {
    const colMap = store.get(col);
    if (!colMap) return [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of colMap.entries()) {
      if (out.length >= maxDocs) break;
      out.push({ id, data: structuredClone(data) });
    }
    return out;
  };

  const adapter: AcademicStructureDbAdapter & TeacherInvitationDbAdapter & SmartAttendanceDbAdapter = {
    async getDoc(col, docId) {
      return readDoc(col, docId);
    },
    async listDocs(col, _idToken, maxDocs = 2000) {
      return listCollection(col, maxDocs);
    },
    async queryDocs(col, filters, _idToken, maxDocs = 500) {
      return listCollection(col, 5000)
        .filter((d) => matchesFilters(d.data, filters))
        .slice(0, maxDocs);
    },
    async findInvitationByCode() {
      return null;
    },
    async setDoc(col, docId, data) {
      writeDoc(col, docId, data);
    },
    async patchDoc(col, docId, data) {
      patchDoc(col, docId, data);
    },
    async addDoc(col, data) {
      const id = `auto_${autoSeq++}`;
      writeDoc(col, id, data);
      return id;
    },
    async runTransaction<T>(
      _idToken: string,
      fn: (tx: AcademicStructureTxContext & TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> {
      const run = async () => {
        const snapshot = new Map<string, Map<string, Record<string, any>>>();
        for (const [col, docs] of store.entries()) {
          const copy = new Map<string, Record<string, any>>();
          for (const [id, data] of docs.entries()) {
            copy.set(id, structuredClone(data));
          }
          snapshot.set(col, copy);
        }

        const stagedWrites: Array<{
          col: string;
          docId: string;
          mode: 'set' | 'patch';
          data: Record<string, any>;
        }> = [];

        const txCtx: AcademicStructureTxContext & TeacherInvitationTxContext = {
          async getDoc(col, docId) {
            let current = readDoc(col, docId);
            for (const w of stagedWrites) {
              if (w.col !== col || w.docId !== docId) continue;
              current =
                w.mode === 'set'
                  ? structuredClone(w.data)
                  : { ...(current || {}), ...structuredClone(w.data) };
            }
            return current;
          },
          async listDocs(col, maxDocs = 2000) {
            const base = new Map<string, Record<string, any>>();
            for (const item of listCollection(col, maxDocs)) {
              base.set(item.id, item.data);
            }
            for (const w of stagedWrites) {
              if (w.col !== col) continue;
              const prev = base.get(w.docId) || {};
              base.set(
                w.docId,
                w.mode === 'set' ? structuredClone(w.data) : { ...prev, ...structuredClone(w.data) }
              );
            }
            return Array.from(base.entries()).map(([id, data]) => ({ id, data }));
          },
          async queryDocs(col, filters, maxDocs = 500) {
            const base = new Map<string, Record<string, any>>();
            for (const item of listCollection(col, 5000)) {
              base.set(item.id, item.data);
            }
            for (const w of stagedWrites) {
              if (w.col !== col) continue;
              const prev = base.get(w.docId) || {};
              base.set(
                w.docId,
                w.mode === 'set' ? structuredClone(w.data) : { ...prev, ...structuredClone(w.data) }
              );
            }
            return Array.from(base.entries())
              .filter(([, data]) => matchesFilters(data, filters))
              .slice(0, maxDocs)
              .map(([id, data]) => ({ id, data }));
          },
          async findInvitationByCode() {
            return null;
          },
          async setDoc(col, docId, data) {
            stagedWrites.push({ col, docId, mode: 'set', data: structuredClone(data) });
          },
          async patchDoc(col, docId, data) {
            stagedWrites.push({ col, docId, mode: 'patch', data: structuredClone(data) });
          },
          async addDoc(col, data) {
            const id = `auto_${autoSeq++}`;
            stagedWrites.push({ col, docId: id, mode: 'set', data: structuredClone(data) });
            return id;
          },
        };

        try {
          const res = await fn(txCtx);
          for (const w of stagedWrites) {
            if (w.mode === 'set') writeDoc(w.col, w.docId, w.data);
            else patchDoc(w.col, w.docId, w.data);
          }
          return res;
        } catch (err) {
          store.clear();
          for (const [col, docs] of snapshot.entries()) {
            store.set(col, docs);
          }
          throw err;
        }
      };

      const next = txChain.then(run, run);
      txChain = next.catch(() => {});
      return next;
    },
  };

  return { store, adapter };
}

const TEST_DATE = '2026-11-23'; // Monday PKT
const EXPECTED_DAILY_ID = getDeterministicDailyAttendanceId('BSCS 3A', TEST_DATE);

function pktMs(timeHHmm: string, dateIso = TEST_DATE): number {
  const [y, m, d] = dateIso.split('-').map(Number);
  const [hh, mm] = timeHHmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh - 5, mm, 0, 0);
}

const CALLERS: Record<string, AcademicVerifiedCaller & SmartAttendanceVerifiedCaller> = {
  tok_admin: {
    uid: 'uid_admin',
    email: 'hasnainbuilds724656@gmail.com',
    emailVerified: true,
    idToken: 'tok_admin',
  },
  tok_cr: {
    uid: 'uid_male_cr',
    email: 'hamza.cr@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_cr',
  },
  tok_gr: {
    uid: 'uid_female_gr',
    email: 'ayesha.gr@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_gr',
  },
  tok_boy1: {
    uid: 'uid_boy_1',
    email: 'bilal@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_boy1',
  },
  tok_boy2: {
    uid: 'uid_boy_2',
    email: 'usman@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_boy2',
  },
  tok_girl1: {
    uid: 'uid_girl_1',
    email: 'sara@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_girl1',
  },
  tok_girl2: {
    uid: 'uid_girl_2',
    email: 'hina@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_girl2',
  },
  tok_legacy: {
    uid: 'uid_legacy_stu',
    email: 'legacy@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_legacy',
  },
  tok_teacher: {
    uid: 'uid_teacher_1',
    email: 'dr.khan@awkum.edu.pk',
    emailVerified: true,
    idToken: 'tok_teacher',
  },
};

function buildSchedule(): RecurringSchedule {
  return {
    id: 'schedule_bscs_3a',
    classId: 'BSCS 3A',
    status: 'published',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
    items: [
      {
        id: 'slot_mon_dsa',
        day: 'mon',
        subjectId: 'subj_dsa',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS-301',
        teacherUid: 'uid_teacher_1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'dr.khan@awkum.edu.pk',
        startTime: '09:00',
        endTime: '10:30',
        room: 'CS Lab 1',
      },
    ],
  };
}

async function startHarness(
  initialState: Record<string, Record<string, Record<string, any>>>,
  getNow: () => number
) {
  const { store, adapter } = createSharedTestDb(initialState);
  const app = await createServerApp({
    skipVite: true,
    academicStructureDbOverride: adapter,
    academicStructureNowOverride: getNow,
    attendanceDbOverride: adapter,
    attendanceNowOverride: getNow,
    verifyCallerOverride: async (req) => {
      const auth = String(req.headers.authorization || '');
      const match = auth.match(/^Bearer\s+(.+)$/i);
      if (!match) return null;
      return CALLERS[match[1].trim()] || null;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    endpoint: string,
    token?: string,
    body?: Record<string, any>
  ): Promise<{ status: number; data: any }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  return {
    store,
    api,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ===========================================================================
// 1. UNIT TESTS — Gender Parsing, Legacy Fallback & Policy Eligibility
// ===========================================================================
test('Gender parsing accepts strictly male/female on registration and defaults legacy students to male', () => {
  assert.equal(parseExplicitStudentGender('male'), 'male');
  assert.equal(parseExplicitStudentGender('Male'), 'male');
  assert.equal(parseExplicitStudentGender('  FEMALE '), 'female');
  assert.equal(parseExplicitStudentGender(''), null);
  assert.equal(parseExplicitStudentGender(undefined), null);
  assert.equal(parseExplicitStudentGender('other'), null);
  assert.equal(parseExplicitStudentGender('non-binary'), null);

  // Legacy students without gender default to 'male'
  assert.equal(normalizeStudentGender(undefined), 'male');
  assert.equal(normalizeStudentGender(null), 'male');
  assert.equal(normalizeStudentGender(''), 'male');
  assert.equal(normalizeStudentGender('female'), 'female');
  assert.equal(normalizeStudentGender('male'), 'male');

  const baseEnrollment = {
    id: 'enr_1',
    studentUid: 'u1',
    studentEmail: 'stu@awkum.edu.pk',
    studentName: 'Student',
    classId: 'cls_1',
    className: 'BSCS 3rd',
    sectionId: 'sec_3a',
    sectionName: 'A',
    assignedClass: 'BSCS 3A',
    status: 'active' as const,
    registrationStatus: 'approved' as const,
    enrolledAt: '2026-09-01T00:00:00.000Z',
  };

  // Male eligible for CR, rejected for GR
  const maleUser = {
    uid: 'u1',
    id: 'u1',
    name: 'Ali',
    email: 'ali@awkum.edu.pk',
    role: 'student' as const,
    gender: 'male' as const,
    status: 'active' as const,
    registeredDate: '',
  };
  assert.equal(isStudentEligibleForSectionCR(maleUser, baseEnrollment, 'sec_3a').eligible, true);
  const maleForGR = isStudentEligibleForSectionGR(maleUser, baseEnrollment, 'sec_3a');
  assert.equal(maleForGR.eligible, false);
  assert.equal(maleForGR.code, 'GENDER_MISMATCH_FOR_GR');

  // Female eligible for GR, rejected for CR
  const femaleUser = { ...maleUser, name: 'Ayesha', gender: 'female' as const };
  assert.equal(isStudentEligibleForSectionGR(femaleUser, baseEnrollment, 'sec_3a').eligible, true);
  const femaleForCR = isStudentEligibleForSectionCR(femaleUser, baseEnrollment, 'sec_3a');
  assert.equal(femaleForCR.eligible, false);
  assert.equal(femaleForCR.code, 'GENDER_MISMATCH_FOR_CR');
});

// ===========================================================================
// 2. ADMIN GOVERNANCE — Male-Only CR, Female-Only GR, Backfill & Guarded Edit
// ===========================================================================
test('Admin Governance: enforces Male-only CR, Female-only GR, simultaneous section CR+GR, legacy-male backfill, and active-role gender lock', async () => {
  const h = await startHarness(
    {
      admins: { uid_admin: { uid: 'uid_admin', role: 'master_admin', status: 'active' } },
      users: {
        uid_admin: {
          uid: 'uid_admin',
          email: 'hasnainbuilds724656@gmail.com',
          name: 'Master Admin',
          role: 'master_admin',
          status: 'active',
        },
        uid_male_cr: {
          uid: 'uid_male_cr',
          id: 'uid_male_cr',
          name: 'Hamza Khan',
          email: 'hamza.cr@awkum.edu.pk',
          studentId: 'AWKUM-CS-001',
          role: 'student',
          roles: ['student'],
          gender: 'male',
          status: 'active',
        },
        uid_female_gr: {
          uid: 'uid_female_gr',
          id: 'uid_female_gr',
          name: 'Ayesha Noor',
          email: 'ayesha.gr@awkum.edu.pk',
          studentId: 'AWKUM-CS-002',
          role: 'student',
          roles: ['student'],
          gender: 'female',
          status: 'active',
        },
        uid_legacy_stu: {
          uid: 'uid_legacy_stu',
          id: 'uid_legacy_stu',
          name: 'Legacy Student',
          email: 'legacy@awkum.edu.pk',
          studentId: 'AWKUM-CS-003',
          role: 'student',
          roles: ['student'],
          // Deliberately missing gender field
          status: 'active',
        },
      },
    },
    () => pktMs('09:30')
  );

  try {
    const cls = (
      await h.api('POST', '/api/academic/admin/classes', 'tok_admin', {
        name: 'BSCS 3rd',
        academicSession: 'Fall 2026',
        status: 'Active',
        registrationStatus: 'open',
      })
    ).data.academicClass;

    const secA = (
      await h.api('POST', '/api/academic/admin/sections', 'tok_admin', {
        classId: cls.id,
        name: 'A',
        status: 'Active',
        registrationStatus: 'open',
      })
    ).data.section;

    // Enroll explicitly-gendered Male and Female students in Section A
    for (const [token, gender] of [
      ['tok_cr', 'male'],
      ['tok_gr', 'female'],
    ] as const) {
      const enr = await h.api('POST', '/api/academic/enrollments/register', token, {
        classId: cls.id,
        sectionId: secA.id,
        gender,
      });
      assert.equal(enr.status, 201);
    }

    // Legacy student backfill assigns missing gender as 'male' without touching existing female
    const backfill = await h.api('POST', '/api/academic/admin/students/backfill-gender', 'tok_admin', {});
    assert.equal(backfill.status, 200);
    assert.equal(backfill.data.updatedUsersCount, 1);
    assert.equal(h.store.get('users')?.get('uid_legacy_stu')?.gender, 'male');
    assert.equal(h.store.get('users')?.get('uid_female_gr')?.gender, 'female');

    // Now enroll the backfilled legacy student in Section A
    const legacyEnr = await h.api('POST', '/api/academic/enrollments/register', 'tok_legacy', {
      classId: cls.id,
      sectionId: secA.id,
    });
    assert.equal(legacyEnr.status, 201);

    // Gender-filtered student roster queries separate Male and Female cleanly
    const maleRoster = await h.api(
      'GET',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/students?gender=male`,
      'tok_admin'
    );
    assert.equal(maleRoster.status, 200);
    assert.deepEqual(
      maleRoster.data.students.map((s: any) => s.uid).sort(),
      ['uid_legacy_stu', 'uid_male_cr']
    );

    const femaleRoster = await h.api(
      'GET',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/students?gender=female`,
      'tok_admin'
    );
    assert.equal(femaleRoster.status, 200);
    assert.deepEqual(
      femaleRoster.data.students.map((s: any) => s.uid),
      ['uid_female_gr']
    );

    // Appointing Female student as CR must fail with 409 GENDER_MISMATCH_FOR_CR
    const femaleAsCR = await h.api(
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/cr/appoint`,
      'tok_admin',
      { studentUid: 'uid_female_gr' }
    );
    assert.equal(femaleAsCR.status, 409);
    assert.equal(femaleAsCR.data.code, 'GENDER_MISMATCH_FOR_CR');

    // Appointing Male student as GR must fail with 409 GENDER_MISMATCH_FOR_GR
    const maleAsGR = await h.api(
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/gr/appoint`,
      'tok_admin',
      { studentUid: 'uid_male_cr' }
    );
    assert.equal(maleAsGR.status, 409);
    assert.equal(maleAsGR.data.code, 'GENDER_MISMATCH_FOR_GR');

    // Valid appointments: Male CR + Female GR coexist simultaneously in Section A!
    const okCR = await h.api(
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/cr/appoint`,
      'tok_admin',
      { studentUid: 'uid_male_cr' }
    );
    assert.equal(okCR.status, 201);

    const okGR = await h.api(
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/gr/appoint`,
      'tok_admin',
      { studentUid: 'uid_female_gr' }
    );
    assert.equal(okGR.status, 201);

    const crDoc = h.store.get('users')?.get('uid_male_cr');
    const grDoc = h.store.get('users')?.get('uid_female_gr');
    assert.equal(crDoc?.isCR, true);
    assert.deepEqual(crDoc?.roles, ['student', 'cr']);
    assert.equal(grDoc?.isGR, true);
    assert.equal(grDoc?.grStatus, 'active');
    assert.deepEqual(grDoc?.roles, ['student', 'gr']);

    const secAfter = h.store.get('sections')?.get(secA.id);
    assert.equal(secAfter?.assignedCRUid, 'uid_male_cr');
    assert.equal(secAfter?.assignedGRUid, 'uid_female_gr');
    assert.equal(h.store.get('grAssignments')?.size, 1);

    // Guarded gender edit blocks switching active CR to female or active GR to male
    const conflictCRGender = await h.api(
      'PATCH',
      '/api/academic/admin/users/uid_male_cr/gender',
      'tok_admin',
      { gender: 'female' }
    );
    assert.equal(conflictCRGender.status, 409);
    assert.equal(conflictCRGender.data.code, 'ACTIVE_ROLE_GENDER_CONFLICT');

    const conflictGRGender = await h.api(
      'PATCH',
      '/api/academic/admin/users/uid_female_gr/gender',
      'tok_admin',
      { gender: 'male' }
    );
    assert.equal(conflictGRGender.status, 409);
    assert.equal(conflictGRGender.data.code, 'ACTIVE_ROLE_GENDER_CONFLICT');

    // Non-representative student's gender CAN be updated by Master Admin
    const editRegular = await h.api(
      'PATCH',
      '/api/academic/admin/users/uid_legacy_stu/gender',
      'tok_admin',
      { gender: 'female' }
    );
    assert.equal(editRegular.status, 200);
    assert.equal(h.store.get('users')?.get('uid_legacy_stu')?.gender, 'female');

    // Revoking GR preserves student role and leaves CR active
    const revGR = await h.api(
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/gr/revoke`,
      'tok_admin',
      { reason: 'Semester transition' }
    );
    assert.equal(revGR.status, 200);
    assert.equal(h.store.get('users')?.get('uid_female_gr')?.grStatus, 'revoked');
    assert.equal(h.store.get('users')?.get('uid_female_gr')?.isGR, false);
    assert.equal(h.store.get('users')?.get('uid_female_gr')?.role, 'student');
    assert.equal(h.store.get('users')?.get('uid_male_cr')?.isCR, true);
  } finally {
    await h.close();
  }
});

// ===========================================================================
// 3. DUAL-TRACK ATTENDANCE & GENDER-SCOPED CONCURRENT ASSISTANTS
// ===========================================================================
test('Dual-Track Attendance & Assistants: CR marks Boys only, GR marks Girls only, both merge atomically into ONE daily record with concurrent gender-scoped assistants', async () => {
  const seed = {
    users: {
      uid_male_cr: {
        uid: 'uid_male_cr',
        name: 'Hamza CR',
        email: 'hamza.cr@awkum.edu.pk',
        studentId: 'AWKUM-CS-001',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        gender: 'male',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_female_gr: {
        uid: 'uid_female_gr',
        name: 'Ayesha GR',
        email: 'ayesha.gr@awkum.edu.pk',
        studentId: 'AWKUM-CS-002',
        role: 'gr',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        gender: 'female',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_boy_1: {
        uid: 'uid_boy_1',
        name: 'Bilal Ahmad',
        email: 'bilal@awkum.edu.pk',
        studentId: 'AWKUM-CS-010',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_boy_2: {
        uid: 'uid_boy_2',
        name: 'Usman Tariq',
        email: 'usman@awkum.edu.pk',
        studentId: 'AWKUM-CS-011',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_girl_1: {
        uid: 'uid_girl_1',
        name: 'Sara Noor',
        email: 'sara@awkum.edu.pk',
        studentId: 'AWKUM-CS-020',
        role: 'student',
        roles: ['student'],
        gender: 'female',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_girl_2: {
        uid: 'uid_girl_2',
        name: 'Hina Shah',
        email: 'hina@awkum.edu.pk',
        studentId: 'AWKUM-CS-021',
        role: 'student',
        roles: ['student'],
        gender: 'female',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_teacher_1: {
        uid: 'uid_teacher_1',
        name: 'Dr. Kamran Khan',
        email: 'dr.khan@awkum.edu.pk',
        role: 'teacher',
        teacherStatus: 'active',
        status: 'active',
        phone: '0300-1234567',
        assignedSubjectIds: ['subj_dsa'],
      },
    },
    subjects: {
      subj_dsa: {
        id: 'subj_dsa',
        name: 'Data Structures & Algorithms',
        code: 'CS-301',
        assignedClass: 'BSCS 3A',
        sectionId: 'sec_3a',
        teacherUid: 'uid_teacher_1',
        assignedTeacher: 'Dr. Kamran Khan',
      },
    },
    schedules: {
      schedule_bscs_3a: buildSchedule() as any,
    },
    scheduleOverrides: {},
    attendanceSessions: {},
    attendanceAssistantTasks: {},
    attendanceShareHistory: {},
    attendanceAudit: {},
  };

  const h = await startHarness(seed, () => pktMs('09:20'));
  try {
    // 1. Eligible assistants are strictly gender-scoped
    const crCandidates = await h.api(
      'GET',
      '/api/attendance/eligible-assistants?classId=BSCS%203A&sectionId=sec_3a',
      'tok_cr'
    );
    assert.equal(crCandidates.status, 200);
    assert.deepEqual(
      crCandidates.data.candidates.map((c: any) => c.studentUid).sort(),
      ['uid_boy_1', 'uid_boy_2']
    );

    const grCandidates = await h.api(
      'GET',
      '/api/attendance/eligible-assistants?classId=BSCS%203A&sectionId=sec_3a',
      'tok_gr'
    );
    assert.equal(grCandidates.status, 200);
    assert.deepEqual(
      grCandidates.data.candidates.map((c: any) => c.studentUid).sort(),
      ['uid_girl_1', 'uid_girl_2']
    );

    // 2. Cross-gender assistant assignment is rejected
    const crAssignsGirl = await h.api('POST', '/api/attendance/assistants/assign', 'tok_cr', {
      assistantUid: 'uid_girl_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(crAssignsGirl.status, 403);
    assert.equal(crAssignsGirl.data.code, 'ASSISTANT_GENDER_MISMATCH');

    const grAssignsBoy = await h.api('POST', '/api/attendance/assistants/assign', 'tok_gr', {
      assistantUid: 'uid_boy_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(grAssignsBoy.status, 403);
    assert.equal(grAssignsBoy.data.code, 'ASSISTANT_GENDER_MISMATCH');

    // 3. CR appoints Male assistant & GR appoints Female assistant CONCURRENTLY on the same day!
    const boyTaskRes = await h.api('POST', '/api/attendance/assistants/assign', 'tok_cr', {
      assistantUid: 'uid_boy_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(boyTaskRes.status, 201);
    assert.equal(boyTaskRes.data.task.genderScope, 'male');
    assert.equal(boyTaskRes.data.task.representativeRole, 'cr');

    const girlTaskRes = await h.api('POST', '/api/attendance/assistants/assign', 'tok_gr', {
      assistantUid: 'uid_girl_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(girlTaskRes.status, 201);
    assert.equal(girlTaskRes.data.task.genderScope, 'female');
    assert.equal(girlTaskRes.data.task.representativeRole, 'gr');

    const boyTaskId = boyTaskRes.data.task.id;
    const girlTaskId = girlTaskRes.data.task.id;

    // 4. Male assistant tries to mark a Female student -> 403 FORBIDDEN_GENDER_SCOPE
    const crossWriteBoy = await h.api('POST', '/api/attendance/draft', 'tok_boy1', {
      taskId: boyTaskId,
      entries: [{ studentUid: 'uid_girl_1', status: 'present' }],
    });
    assert.equal(crossWriteBoy.status, 403);
    assert.equal(crossWriteBoy.data.code, 'FORBIDDEN_GENDER_SCOPE');

    // Female assistant tries to mark a Male student -> 403 FORBIDDEN_GENDER_SCOPE
    const crossWriteGirl = await h.api('POST', '/api/attendance/draft', 'tok_girl1', {
      taskId: girlTaskId,
      entries: [{ studentUid: 'uid_boy_1', status: 'present' }],
    });
    assert.equal(crossWriteGirl.status, 403);
    assert.equal(crossWriteGirl.data.code, 'FORBIDDEN_GENDER_SCOPE');

    // 5. Each assistant marks ONLY their gender-scoped peers and submits
    const boyDraft = await h.api('POST', '/api/attendance/draft', 'tok_boy1', {
      taskId: boyTaskId,
      entries: [
        { studentUid: 'uid_male_cr', status: 'present' },
        { studentUid: 'uid_boy_1', status: 'present' },
        { studentUid: 'uid_boy_2', status: 'absent' },
      ],
    });
    assert.equal(boyDraft.status, 200);
    assert.equal(boyDraft.data.rows.every((r: any) => r.gender === 'male'), true);

    const girlDraft = await h.api('POST', '/api/attendance/draft', 'tok_girl1', {
      taskId: girlTaskId,
      entries: [
        { studentUid: 'uid_female_gr', status: 'present' },
        { studentUid: 'uid_girl_1', status: 'present' },
        { studentUid: 'uid_girl_2', status: 'present' },
      ],
    });
    assert.equal(girlDraft.status, 200);
    assert.equal(girlDraft.data.rows.every((r: any) => r.gender === 'female'), true);

    assert.equal(
      (await h.api('POST', '/api/attendance/submit-to-cr', 'tok_boy1', { taskId: boyTaskId, entries: [] })).status,
      200
    );
    assert.equal(
      (await h.api('POST', '/api/attendance/submit-to-cr', 'tok_girl1', { taskId: girlTaskId, entries: [] })).status,
      200
    );

    // 6. CR confirms Male track ONLY; Female track stays intact & independent!
    const crConfirm = await h.api('POST', '/api/attendance/cr/confirm', 'tok_cr', {
      attendanceRecordId: EXPECTED_DAILY_ID,
      entries: [],
    });
    assert.equal(crConfirm.status, 200);

    // CR cannot override a Female student during confirmation
    const crCrossConfirm = await h.api('POST', '/api/attendance/cr/confirm', 'tok_cr', {
      attendanceRecordId: EXPECTED_DAILY_ID,
      entries: [{ studentUid: 'uid_girl_2', status: 'absent' }],
    });
    assert.equal(crCrossConfirm.status, 403);
    assert.equal(crCrossConfirm.data.code, 'FORBIDDEN_GENDER_SCOPE');

    // GR confirms Female track ONLY; Male entries remain untouched!
    const grConfirm = await h.api('POST', '/api/attendance/cr/confirm', 'tok_gr', {
      attendanceRecordId: EXPECTED_DAILY_ID,
      entries: [],
    });
    assert.equal(grConfirm.status, 200);

    // Strictly ONE daily attendanceSessions doc with all 6 students cleanly merged!
    assert.equal(h.store.get('attendanceSessions')?.size, 1);
    const merged = h.store.get('attendanceSessions')?.get(EXPECTED_DAILY_ID);
    assert.ok(merged);
    assert.equal(merged.maleTrack?.finalized, true);
    assert.equal(merged.femaleTrack?.finalized, true);
    assert.equal(merged.finalized, true);
    assert.equal(merged.presentCount, 5);
    assert.equal(merged.absentCount, 1);
    assert.equal(merged.totalEnrolled, 6);
    assert.equal(merged.entries.uid_boy_2.status, 'absent');
    assert.equal(merged.entries.uid_girl_2.status, 'present');
    assert.equal(merged.records['AWKUM-CS-011'].status, 'absent');
    assert.equal(merged.records['AWKUM-CS-021'].status, 'present');
  } finally {
    await h.close();
  }
});

// ===========================================================================
// 4. GR & GENDER FIRESTORE SECURITY RULES INVARIANTS
// ===========================================================================
test('GR & Gender Security Rules: firestore.rules guards for GR assignments, gender attributes, and rep scopes', () => {
  // Static assertions on firestore.rules GR & gender invariants
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.match(rulesText, /function isActiveGR\(\)/);
  assert.match(rulesText, /function isActiveRep\(\)/);
  assert.match(rulesText, /match \/grAssignments\/\{assignmentId\}/);
  assert.match(rulesText, /'isGR'/);
  assert.match(rulesText, /'grStatus'/);
  assert.match(rulesText, /'gender'/);
});

// ===========================================================================
// 5. TEACHER PANEL — Non-Mixed Gender Partitioning
// ===========================================================================
test('Teacher Panel: strictly partitions Boys & Girls submissions by student gender', () => {
  const mixedSubmissions = [
    { id: 's1', name: 'Bilal', gender: 'male' as const },
    { id: 's2', name: 'Sara', gender: 'female' as const },
    { id: 's3', name: 'Legacy Student', gender: undefined },
    { id: 's4', name: 'Ayesha', gender: 'female' as const },
  ];
  const partitioned = partitionRecordsByGender(mixedSubmissions, (item) => item.gender);
  assert.deepEqual(
    partitioned.male.map((s) => s.id),
    ['s1', 's3']
  );
  assert.deepEqual(
    partitioned.female.map((s) => s.id),
    ['s2', 's4']
  );
  assert.equal(
    partitioned.male.some((s) => s.gender === 'female'),
    false
  );
  assert.equal(
    partitioned.female.some((s) => s.gender !== 'female'),
    false
  );
});

// ===========================================================================
// 6. UI CONTRACT ASSERTIONS — GR Portal Branding & Teacher Gender Icons/Tabs
// ===========================================================================
test('UI Contracts: dedicated GR Portal branding (no CR leakage for GR) and Teacher Panel blue/pink gender icons + separated Boys/Girls submission tabs', () => {
  const readSrc = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

  // Dedicated GR Portal branding across student-side entry points & GR workspace
  assert.match(readSrc('src/components/common/Header.tsx'), /GR PORTAL/);
  assert.match(readSrc('src/components/common/SideDrawer.tsx'), /GR Portal/);
  assert.match(readSrc('src/components/common/StudentDesktopSidebar.tsx'), /GR Portal/);
  assert.match(readSrc('src/components/screens/HomeScreen.tsx'), /GR Portal/);
  assert.match(readSrc('src/components/screens/ProfileScreen.tsx'), /Open GR Portal/);
  assert.match(readSrc('src/components/cr/CRAccessGrantedModal.tsx'), /Open GR Portal/);
  assert.match(readSrc('src/components/cr/CRLayout.tsx'), /isGR \? 'GR Portal' : 'CR Panel'/);
  assert.match(readSrc('src/components/cr/CRLayout.tsx'), /GR Portal Bottom Navigation/);
  assert.match(readSrc('src/components/cr/CRDashboardView.tsx'), /isGR \? 'GR Portal' : 'CR Workspace'/);
  assert.match(readSrc('src/components/cr/CRDashboardView.tsx'), /GR Portal Dashboard/);
  assert.match(readSrc('src/components/cr/CRSchedulePlannerView.tsx'), /Back to GR Portal Dashboard/);
  assert.match(readSrc('src/components/cr/CRAssignAssistantModal.tsx'), /\{isGR \? 'GR' : 'CR'\}/);

  // Teacher Panel blue Male & pink Female icon badges + non-mixed submission tabs
  const genderIconSrc = readSrc('src/components/common/StudentGenderIcon.tsx');
  assert.match(genderIconSrc, /text-blue-600/);
  assert.match(genderIconSrc, /text-pink-600/);

  assert.match(readSrc('src/components/teacher/TeacherStudentsView.tsx'), /StudentGenderIcon/);

  const onlineSubSrc = readSrc('src/components/teacher/TeacherSubmissionsView.tsx');
  assert.match(onlineSubSrc, /StudentGenderIcon/);
  assert.match(onlineSubSrc, /partitionRecordsByGender/);
  assert.match(onlineSubSrc, /Boys Submissions/);
  assert.match(onlineSubSrc, /Girls Submissions/);

  const physicalSubSrc = readSrc('src/components/teacher/PhysicalAssignmentGradingView.tsx');
  assert.match(physicalSubSrc, /StudentGenderIcon/);
  assert.match(physicalSubSrc, /partitionRecordsByGender/);
  assert.match(physicalSubSrc, /Boys Marks/);
  assert.match(physicalSubSrc, /Girls Marks/);
});
