import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServerApp } from '../../../server';
import {
  backfillPublicAcademicCatalog,
  type AcademicStructureDbAdapter,
  type AcademicStructureTxContext,
} from '../../server/academicStructureHandler';
import {
  hashInvitationPassword,
  type TeacherInvitationDbAdapter,
  type TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import type { PushDbAdapter } from '../../server/pushNotificationHandler';
import { buildSanitizedPublicSubjectOfferingProjection } from '../subjectService';

function createRulesEnforcedTestDb(
  initial: Record<string, Record<string, Record<string, any>>>,
  options?: {
    denyCollectionsForNonAdmin?: Set<string>;
    failWritesOnIds?: Set<string>;
  }
) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(initial)) {
    const m = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
    store.set(col, m);
  }

  let seq = 1;
  const denySet = options?.denyCollectionsForNonAdmin || new Set<string>();
  const failIds = options?.failWritesOnIds || new Set<string>();

  const checkReadable = (col: string, idToken: string) => {
    if (idToken !== 'tok_admin' && denySet.has(col)) {
      throw Object.assign(new Error(`PERMISSION_DENIED on ${col}`), { code: 7 });
    }
  };

  const readDoc = (col: string, docId: string) => {
    const val = store.get(col)?.get(docId);
    return val ? structuredClone(val) : null;
  };

  const writeDoc = (col: string, docId: string, data: Record<string, any>) => {
    if (failIds.has(`${col}:${docId}`)) {
      throw new Error(`Simulated partial write failure on ${col}/${docId}`);
    }
    if (!store.has(col)) store.set(col, new Map());
    store.get(col)!.set(docId, structuredClone(data));
  };

  const listCollection = (col: string, maxDocs = 500) => {
    const m = store.get(col);
    if (!m) return [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of m.entries()) {
      if (out.length >= maxDocs) break;
      out.push({ id, data: structuredClone(data) });
    }
    return out;
  };

  const queryCollection = (
    col: string,
    filters: Array<{ field: string; op?: string; value: any }>,
    maxDocs = 500
  ) => {
    const all = listCollection(col, 5000);
    return all
      .filter((row) =>
        filters.every((f) => {
          const op = f.op || 'EQUAL';
          const actual = row.data?.[f.field];
          if (op === 'EQUAL') return actual === f.value;
          if (op === 'IN') return Array.isArray(f.value) && f.value.includes(actual);
          return true;
        })
      )
      .slice(0, maxDocs);
  };

  const adapter: AcademicStructureDbAdapter &
    TeacherInvitationDbAdapter &
    PushDbAdapter = {
    async getDoc(col, docId, idToken) {
      checkReadable(col, idToken);
      return readDoc(col, docId);
    },
    async setDoc(col, docId, data) {
      writeDoc(col, docId, data);
    },
    async patchDoc(col, docId, partial) {
      const existing = readDoc(col, docId) || {};
      writeDoc(col, docId, { ...existing, ...partial });
    },
    async listDocs(col, idToken, maxDocs = 500) {
      checkReadable(col, idToken);
      return listCollection(col, maxDocs);
    },
    async queryDocs(col, filters, idToken, maxDocs = 500) {
      checkReadable(col, idToken);
      return queryCollection(col, filters, maxDocs);
    },
    async addDoc(col, data) {
      const id = `auto_${seq++}`;
      writeDoc(col, id, data);
      return id;
    },
    async deleteDoc(col, docId) {
      store.get(col)?.delete(docId);
    },
    async findInvitationByCode(code) {
      const invMap = store.get('subjectInvitations');
      if (!invMap) return null;
      for (const [id, data] of invMap.entries()) {
        if (String(data.invitationCode || '').trim().toUpperCase() === code) {
          return { id, data: structuredClone(data) };
        }
      }
      return null;
    },
    async runTransaction<T>(
      _idToken: string,
      fn: (tx: AcademicStructureTxContext & TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> {
      const txCtx: AcademicStructureTxContext & TeacherInvitationTxContext = {
        getDoc: async (col, docId) => readDoc(col, docId),
        setDoc: async (col, docId, data) => writeDoc(col, docId, data),
        patchDoc: async (col, docId, partial) => {
          const existing = readDoc(col, docId) || {};
          writeDoc(col, docId, { ...existing, ...partial });
        },
        listDocs: async (col, maxDocs = 500) => listCollection(col, maxDocs),
        queryDocs: async (col, filters, maxDocs = 500) => queryCollection(col, filters, maxDocs),
        findInvitationByCode: async (code) => adapter.findInvitationByCode(code, ''),
        addDoc: async (col, data) => {
          const id = `tx_${seq++}`;
          writeDoc(col, id, data);
          return id;
        },
      };
      return fn(txCtx);
    },
  };

  return { store, adapter };
}

async function withTestServer(
  options: Parameters<typeof createServerApp>[0],
  fn: (baseUrl: string) => Promise<void>
) {
  const app = await createServerApp({ skipVite: true, ...options });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('backfillPublicAcademicCatalog idempotently copies sanitized offerings/sections and strips all private PII', async () => {
  const { store, adapter } = createRulesEnforcedTestDb({
    subjects: {
      subj_1: {
        id: 'subj_1',
        name: 'Operating Systems',
        code: 'CS301',
        creditHours: 3,
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_a',
        sectionName: 'Section A',
        assignedClass: 'BSSE Section A',
        assignedTeacher: 'Dr. Ali Khan',
        teacherUid: 'teacher_1',
        teacherEmail: 'ali.khan@awkum.edu.pk',
        assignedTeacherEmail: 'ali.khan@awkum.edu.pk',
        teacherWhatsappNumber: '+923001234567',
        invitationId: 'inv_1',
        invitationCode: 'INV-SECRET-99',
        invitationPasswordHash: 'hash_secret',
        assignmentId: 'sta_1',
        status: 'Assigned',
        createdBy: 'admin@awkum.edu.pk',
      },
    },
    sections: {
      sec_a: {
        id: 'sec_a',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'Section A',
        sectionCode: 'A',
        label: 'BSSE — Section A',
        status: 'Active',
        registrationStatus: 'open',
        assignedCR: 'Ahmad',
        assignedCRUid: 'cr_a',
        assignedCREmail: 'ahmad@awkum.edu.pk',
        assignedGR: 'Ayesha',
        assignedGRUid: 'gr_a',
        assignedGREmail: 'ayesha@awkum.edu.pk',
        createdBy: 'admin@awkum.edu.pk',
      },
    },
    classes: {
      sec_a: {
        id: 'sec_a',
        class: 'BSSE',
        section: 'Legacy Stale Name',
        status: 'Inactive',
      },
      legacy_bs_cs_b: {
        id: 'legacy_bs_cs_b',
        class: 'BSCS',
        section: 'B',
        status: 'Active',
        assignedCR: 'Hidden CR',
        assignedCREmail: 'hidden@awkum.edu.pk',
      },
    },
  });

  // Dry run leaves destination empty
  const dryRes = await backfillPublicAcademicCatalog({
    db: adapter,
    idToken: 'tok_admin',
    adminEmail: 'hasnainbuilds724656@gmail.com',
    nowIso: '2026-10-01T10:00:00.000Z',
    dryRun: true,
  });
  assert.equal(dryRes.success, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.offeringsWritten, 1);
  assert.equal(dryRes.publicSectionsWritten, 2);
  assert.equal(store.get('publicSubjectOfferings')?.size || 0, 0);

  // Live run + repeated idempotent run
  const run1 = await backfillPublicAcademicCatalog({
    db: adapter,
    idToken: 'tok_admin',
    adminEmail: 'hasnainbuilds724656@gmail.com',
    nowIso: '2026-10-01T10:00:00.000Z',
  });
  const run2 = await backfillPublicAcademicCatalog({
    db: adapter,
    idToken: 'tok_admin',
    adminEmail: 'hasnainbuilds724656@gmail.com',
    nowIso: '2026-10-01T10:05:00.000Z',
  });

  assert.equal(run1.success, true);
  assert.equal(run2.success, true);
  assert.equal(run1.offeringsWritten, 1);
  assert.equal(run1.publicSectionsWritten, 2);

  const pubSubj = store.get('publicSubjectOfferings')!.get('subj_1')!;
  assert.equal(pubSubj.name, 'Operating Systems');
  assert.equal(pubSubj.assignedTeacher, 'Dr. Ali Khan');
  assert.equal(pubSubj.teacherUid, 'teacher_1');
  assert.equal('teacherEmail' in pubSubj, false);
  assert.equal('assignedTeacherEmail' in pubSubj, false);
  assert.equal('teacherWhatsappNumber' in pubSubj, false);
  assert.equal('invitationCode' in pubSubj, false);
  assert.equal('invitationPasswordHash' in pubSubj, false);
  assert.equal('assignmentId' in pubSubj, false);
  assert.equal('createdBy' in pubSubj, false);

  // Canonical section takes precedence over legacy classes doc sharing sec_a ID
  const pubSecA = store.get('publicSections')!.get('sec_a')!;
  assert.equal(pubSecA.name, 'Section A');
  assert.equal(pubSecA.status, 'Active');
  assert.equal('assignedCREmail' in pubSecA, false);
  assert.equal('assignedGRUid' in pubSecA, false);
  assert.equal('createdBy' in pubSecA, false);

  const pubLegacy = store.get('publicSections')!.get('legacy_bs_cs_b')!;
  assert.equal(pubLegacy.className, 'BSCS');
  assert.equal('assignedCREmail' in pubLegacy, false);
});

test('backfill endpoint surfaces partial write failures (HTTP 207) instead of swallowing errors', async () => {
  const { adapter } = createRulesEnforcedTestDb(
    {
      admins: {
        admin_1: { uid: 'admin_1', email: 'hasnainbuilds724656@gmail.com', role: 'master_admin', status: 'active' },
      },
      subjects: {
        subj_ok: { id: 'subj_ok', name: 'Algorithms', code: 'CS202' },
        subj_fail: { id: 'subj_fail', name: 'Networks', code: 'CS303' },
      },
      sections: {},
    },
    { failWritesOnIds: new Set(['publicSubjectOfferings:subj_fail']) }
  );

  await withTestServer(
    {
      verifyCallerOverride: async (req) =>
        req.headers.authorization === 'Bearer tok_admin'
          ? { uid: 'admin_1', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'tok_admin' }
          : null,
      academicStructureDbOverride: adapter,
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/academic/admin/backfill-public-catalog`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      const data: any = await res.json();
      assert.equal(res.status, 207);
      assert.equal(data.success, false);
      assert.equal(data.offeringsWritten, 1);
      assert.equal(data.failedCount, 1);
      assert.equal(data.failures[0].collection, 'publicSubjectOfferings');
      assert.equal(data.failures[0].id, 'subj_fail');
    }
  );
});

test('buildSanitizedPublicSubjectOfferingProjection excludes all private contacts and invitation fields', () => {
  const projected = buildSanitizedPublicSubjectOfferingProjection(
    {
      name: 'Database Systems',
      code: 'CS220',
      assignedTeacher: 'Prof. Tariq',
      teacherUid: 't_1',
      teacherEmail: 'tariq@awkum.edu.pk',
      assignedTeacherEmail: 'tariq@awkum.edu.pk',
      teacherWhatsappNumber: '+923009998877',
      invitationId: 'inv_99',
      invitationCode: 'SECRET123',
      invitationPassword: 'plain_password',
      assignmentId: 'sta_99',
      createdBy: 'admin@awkum.edu.pk',
    },
    'subj_db'
  );

  assert.equal(projected.id, 'subj_db');
  assert.equal(projected.assignedTeacher, 'Prof. Tariq');
  assert.equal(projected.teacherUid, 't_1');
  for (const forbidden of [
    'teacherEmail',
    'assignedTeacherEmail',
    'teacherWhatsappNumber',
    'invitationId',
    'invitationCode',
    'invitationPassword',
    'assignmentId',
    'createdBy',
  ]) {
    assert.equal(forbidden in projected, false, `${forbidden} leaked into public projection`);
  }
});

test('Registration discovery and invitation verify succeed via public collections even when sections/subjects are restricted', async () => {
  const { adapter } = createRulesEnforcedTestDb(
    {
      academicClasses: {
        cls_bsse: {
          id: 'cls_bsse',
          name: 'BSSE',
          fullName: 'BS Software Engineering',
          classCode: 'BSSE',
          status: 'Active',
          registrationStatus: 'open',
        },
      },
      publicSections: {
        sec_a: {
          id: 'sec_a',
          classId: 'cls_bsse',
          className: 'BSSE',
          name: 'Section A',
          sectionCode: 'A',
          label: 'BSSE — Section A',
          status: 'Active',
          registrationStatus: 'open',
        },
      },
      sections: {
        sec_a: { id: 'sec_a', classId: 'cls_bsse', name: 'Section A', assignedCREmail: 'cra@awkum.edu.pk' },
      },
      publicSubjectOfferings: {
        subj_cs101: {
          id: 'subj_cs101',
          name: 'Programming Fundamentals',
          code: 'CS101',
          classId: 'cls_bsse',
          className: 'BSSE',
          sectionId: 'sec_a',
          sectionName: 'Section A',
          assignedClass: 'BSSE Section A',
          status: 'Unassigned',
        },
      },
      subjects: {
        subj_cs101: {
          id: 'subj_cs101',
          name: 'Programming Fundamentals',
          code: 'CS101',
          classId: 'cls_bsse',
          sectionId: 'sec_a',
        },
      },
      subjectInvitations: {
        inv_1: {
          id: 'inv_1',
          subjectId: 'subj_cs101',
          subjectName: 'Programming Fundamentals',
          subjectCode: 'CS101',
          classId: 'cls_bsse',
          sectionId: 'sec_a',
          assignedClass: 'BSSE Section A',
          invitationCode: 'K7M4-P9Q2',
          invitationPasswordHash: hashInvitationPassword('k9P-4mQ-7xR'),
          status: 'active',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      },
      users: {
        teacher_1: {
          uid: 'teacher_1',
          email: 'teacher1@awkum.edu.pk',
          name: 'Teacher One',
          role: 'teacher',
          teacherStatus: 'active',
          assignedSubjects: ['subj_cs101'],
        },
      },
      subjectTeacherAssignments: {
        sta_1: {
          id: 'sta_1',
          subjectId: 'subj_cs101',
          subjectName: 'Programming Fundamentals',
          subjectCode: 'CS101',
          classId: 'cls_bsse',
          className: 'BSSE',
          sectionId: 'sec_a',
          sectionName: 'Section A',
          assignedClass: 'BSSE Section A',
          teacherUid: 'teacher_1',
          teacherEmail: 'teacher1@awkum.edu.pk',
          teacherName: 'Teacher One',
          status: 'active',
        },
      },
      studentEnrollments: {
        enr_1: {
          id: 'enr_1',
          studentUid: 'student_1',
          studentEmail: 'student1@awkum.edu.pk',
          studentName: 'Student One',
          classId: 'cls_bsse',
          sectionId: 'sec_a',
          status: 'active',
          registrationStatus: 'approved',
        },
      },
    },
    { denyCollectionsForNonAdmin: new Set(['sections', 'subjects']) }
  );

  await withTestServer(
    {
      verifyCallerOverride: async (req) => {
        if (req.headers.authorization === 'Bearer tok_teacher') {
          return {
            uid: 'teacher_1',
            email: 'teacher1@awkum.edu.pk',
            emailVerified: true,
            idToken: 'tok_teacher',
          };
        }
        return null;
      },
      academicStructureDbOverride: adapter,
      teacherInvitationDbOverride: adapter,
    },
    async (baseUrl) => {
      // 1. Unauthenticated registration classes & sections work using publicSections
      const clsRes = await fetch(`${baseUrl}/api/academic/registration/classes`);
      const clsData: any = await clsRes.json();
      assert.equal(clsRes.status, 200);
      assert.equal(clsData.classes.length, 1);
      assert.equal(clsData.classes[0].openSectionsCount, 1);

      const secRes = await fetch(`${baseUrl}/api/academic/registration/sections?classId=cls_bsse`);
      const secData: any = await secRes.json();
      assert.equal(secRes.status, 200);
      assert.equal(secData.sections.length, 1);
      assert.equal(secData.sections[0].id, 'sec_a');

      // 2. Invitation verification works without direct read permission on private subjects or sections
      const verifyRes = await fetch(`${baseUrl}/api/teacher-invitations/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invitationCode: 'K7M4-P9Q2', invitationPassword: 'k9P-4mQ-7xR' }),
      });
      const verifyData: any = await verifyRes.json();
      assert.equal(verifyRes.status, 200, JSON.stringify(verifyData));
      assert.equal(verifyData.success, true);
      assert.equal(verifyData.invitation.subjectId, 'subj_cs101');
    }
  );
});
