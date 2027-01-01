import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../../server';
import {
  createScheduleNotificationController,
  type ScheduleNotificationHandlerOptions,
} from '../../server/scheduleNotificationHandler';
import type { PushDbAdapter, PushSendFn } from '../../server/pushNotificationHandler';
import type {
  FirestoreFieldFilter,
  FirestoreQueryOptions,
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import type { AcademicDeletionDbAdapter } from '../../server/academicDeletionHandler';
import {
  evaluateDuePlanAction,
  normalizePlanFromFirestore,
  queryDueDailyPlans,
  buildSectionPlanDocId,
  buildTeacherPlanDocId,
  karachiDateTimeToEpochMs,
} from '../../server/notificationPlanEngine';
import { cleanScheduleClassKey } from '../classCancellationPolicy';

const PLANS_COL = 'notificationDailyPlans';
const INDEXES_COL = 'sectionNotificationIndexes';
const STATE_COL = 'notificationSchedulerState';
const LOG_COL = 'notificationSchedulerLog';

interface OpEntry {
  op: 'getDoc' | 'listDocs' | 'queryDocs' | 'setDoc' | 'deleteDoc' | 'runTransaction';
  collection: string;
  docId?: string;
  docsReturned?: number;
  filters?: FirestoreFieldFilter[];
}

type FullDbAdapter = PushDbAdapter & TeacherInvitationDbAdapter & AcademicDeletionDbAdapter;

class AuditMemoryFirestore {
  private store = new Map<string, Map<string, Record<string, any>>>();
  public opLog: OpEntry[] = [];
  private txChain: Promise<void> = Promise.resolve();
  private autoCounter = 1;
  public onBeforeSetDoc?: (collection: string, docId: string, data: Record<string, any>) => Promise<void> | void;

  private getCol(name: string): Map<string, Record<string, any>> {
    let col = this.store.get(name);
    if (!col) {
      col = new Map();
      this.store.set(name, col);
    }
    return col;
  }

  public seed(collection: string, docId: string, data: Record<string, any>): void {
    this.getCol(collection).set(docId, structuredClone(data));
  }

  public remove(collection: string, docId: string): void {
    this.getCol(collection).delete(docId);
  }

  public readRaw(collection: string, docId: string): Record<string, any> | null {
    const rec = this.getCol(collection).get(docId);
    return rec ? structuredClone(rec) : null;
  }

  public listRaw(collection: string): Array<{ id: string; data: Record<string, any> }> {
    return Array.from(this.getCol(collection).entries()).map(([id, data]) => ({
      id,
      data: structuredClone(data),
    }));
  }

  public resetOpLog(): void {
    this.opLog = [];
  }

  public getReadOps(collection?: string): OpEntry[] {
    return this.opLog.filter(
      (e) =>
        (e.op === 'getDoc' || e.op === 'listDocs' || e.op === 'queryDocs') &&
        (!collection || e.collection === collection)
    );
  }

  public getWriteOps(collection?: string): OpEntry[] {
    return this.opLog.filter(
      (e) =>
        (e.op === 'setDoc' || e.op === 'deleteDoc') &&
        (!collection || e.collection === collection)
    );
  }

  public getTxCount(): number {
    return this.opLog.filter((e) => e.op === 'runTransaction').length;
  }

  private normalizeComparable(v: any): any {
    if (v instanceof Date) return v.getTime();
    if (v && typeof v === 'object' && typeof v.toDate === 'function') {
      return v.toDate().getTime();
    }
    if (v && typeof v === 'object' && typeof v._seconds === 'number') {
      return v._seconds * 1000;
    }
    return v;
  }

  private matchesFilter(docData: Record<string, any>, f: FirestoreFieldFilter): boolean {
    const raw = docData[f.field];
    const left = this.normalizeComparable(raw);
    const right = Array.isArray(f.value)
      ? f.value.map((x: any) => this.normalizeComparable(x))
      : this.normalizeComparable(f.value);
    switch ((f.op || 'EQUAL') as string) {
      case 'EQUAL':
        return left === right;
      case 'NOT_EQUAL':
        return left !== right;
      case 'LESS_THAN':
        return left !== undefined && left !== null && left < right;
      case 'LESS_THAN_OR_EQUAL':
        return left !== undefined && left !== null && left <= right;
      case 'GREATER_THAN':
        return left !== undefined && left !== null && left > right;
      case 'GREATER_THAN_OR_EQUAL':
        return left !== undefined && left !== null && left >= right;
      case 'IN':
        return Array.isArray(right) && right.includes(left);
      case 'ARRAY_CONTAINS':
        return Array.isArray(raw) && raw.includes(f.value);
      default:
        return false;
    }
  }

  public createAdapter(): FullDbAdapter {
    const self = this;

    const findInv = async (normalizedCode: string) => {
      for (const [id, data] of self.getCol('subjectInvitations').entries()) {
        const code = String(data.invitationCode || '')
          .trim()
          .toUpperCase();
        if (code === normalizedCode.trim().toUpperCase()) {
          return { id, data: structuredClone(data) };
        }
      }
      return null;
    };

    const adapter: FullDbAdapter = {
      async getDoc(collection: string, docId: string) {
        const rec = self.getCol(collection).get(docId);
        self.opLog.push({ op: 'getDoc', collection, docId, docsReturned: rec ? 1 : 0 });
        return rec ? structuredClone(rec) : null;
      },
      async setDoc(collection: string, docId: string, data: Record<string, any>) {
        if (self.onBeforeSetDoc) {
          await self.onBeforeSetDoc(collection, docId, data);
        }
        self.opLog.push({ op: 'setDoc', collection, docId });
        self.getCol(collection).set(docId, structuredClone(data));
      },
      async patchDoc(collection: string, docId: string, data: Record<string, any>) {
        const cur = self.getCol(collection).get(docId) || {};
        const merged = { ...cur, ...structuredClone(data) };
        if (self.onBeforeSetDoc) {
          await self.onBeforeSetDoc(collection, docId, merged);
        }
        self.opLog.push({ op: 'setDoc', collection, docId });
        self.getCol(collection).set(docId, merged);
      },
      async deleteDoc(collection: string, docId: string) {
        self.opLog.push({ op: 'deleteDoc', collection, docId });
        self.getCol(collection).delete(docId);
      },
      async listDocs(collection: string, _idToken: string, pageSize = 500) {
        const all = Array.from(self.getCol(collection).entries())
          .slice(0, pageSize)
          .map(([id, data]) => ({ id, data: structuredClone(data) }));
        self.opLog.push({ op: 'listDocs', collection, docsReturned: all.length });
        return all;
      },
      async addDoc(collection: string, data: Record<string, any>) {
        const docId = `auto_${self.autoCounter++}`;
        self.opLog.push({ op: 'setDoc', collection, docId });
        self.getCol(collection).set(docId, structuredClone(data));
        return docId;
      },
      async findInvitationByCode(normalizedCode: string) {
        return findInv(normalizedCode);
      },
      async queryDocs(
        collection: string,
        filters: FirestoreFieldFilter[],
        _idToken: string,
        limit = 500,
        queryOptions?: FirestoreQueryOptions
      ) {
        let items = Array.from(self.getCol(collection).entries())
          .filter(([, data]) => filters.every((f) => self.matchesFilter(data, f)))
          .map(([id, data]) => ({ id, data: structuredClone(data) }));
        if (queryOptions?.orderBy?.field) {
          const field = queryOptions.orderBy.field;
          const dir = queryOptions.orderBy.direction === 'desc' ? -1 : 1;
          items.sort((a, b) => {
            const av = self.normalizeComparable(a.data[field]);
            const bv = self.normalizeComparable(b.data[field]);
            if (av === bv) return 0;
            return av < bv ? -dir : dir;
          });
        }
        items = items.slice(0, limit);
        self.opLog.push({
          op: 'queryDocs',
          collection,
          docsReturned: items.length,
          filters: structuredClone(filters),
        });
        return items;
      },
      async runTransaction<T>(_idToken: string, fn: (tx: TeacherInvitationTxContext) => Promise<T>): Promise<T> {
        self.opLog.push({ op: 'runTransaction', collection: 'transaction' });
        let release!: () => void;
        const prev = self.txChain;
        self.txChain = new Promise<void>((r) => {
          release = r;
        });
        await prev;
        try {
          const stagedWrites: Array<{ type: 'set' | 'delete'; collection: string; docId: string; data?: any }> = [];
          const tx: TeacherInvitationTxContext & {
            deleteDoc: (collection: string, docId: string) => void;
          } = {
            async getDoc(collection: string, docId: string) {
              const rec = self.getCol(collection).get(docId);
              self.opLog.push({ op: 'getDoc', collection, docId, docsReturned: rec ? 1 : 0 });
              return rec ? structuredClone(rec) : null;
            },
            async listDocs(collection: string, pageSize = 500) {
              return adapter.listDocs(collection, '', pageSize);
            },
            async queryDocs(
              collection: string,
              filters: FirestoreFieldFilter[],
              limit = 500,
              queryOptions?: FirestoreQueryOptions
            ) {
              return adapter.queryDocs!(collection, filters, '', limit, queryOptions);
            },
            async setDoc(collection: string, docId: string, data: Record<string, any>) {
              stagedWrites.push({ type: 'set', collection, docId, data: structuredClone(data) });
            },
            async patchDoc(collection: string, docId: string, data: Record<string, any>) {
              const cur = self.getCol(collection).get(docId) || {};
              stagedWrites.push({
                type: 'set',
                collection,
                docId,
                data: { ...structuredClone(cur), ...structuredClone(data) },
              });
            },
            async addDoc(collection: string, data: Record<string, any>) {
              const docId = `tx_auto_${self.autoCounter++}`;
              stagedWrites.push({ type: 'set', collection, docId, data: structuredClone(data) });
              return docId;
            },
            async findInvitationByCode(normalizedCode: string) {
              return findInv(normalizedCode);
            },
            deleteDoc(collection: string, docId: string) {
              stagedWrites.push({ type: 'delete', collection, docId });
            },
          };
          const result = await fn(tx);
          for (const w of stagedWrites) {
            if (w.type === 'set') {
              self.opLog.push({ op: 'setDoc', collection: w.collection, docId: w.docId });
              self.getCol(w.collection).set(w.docId, w.data);
            } else {
              self.opLog.push({ op: 'deleteDoc', collection: w.collection, docId: w.docId });
              self.getCol(w.collection).delete(w.docId);
            }
          }
          return result;
        } finally {
          release();
        }
      },
    };
    return adapter;
  }
}

const DAY_0 = '2026-11-30'; // Monday
const DAY_1 = '2026-12-01'; // Tuesday
const CRON_SECRET = 'audit-v249-cron-secret-123456';

function addPushSub(db: AuditMemoryFirestore, id: string, uid: string, extra?: Record<string, any>) {
  db.seed('pushSubscriptions', id, {
    uid,
    status: 'active',
    enabled: true,
    subscription: {
      endpoint: `https://push.example.test/${id}`,
      expirationTime: null,
      keys: { p256dh: `pub_${id}`, auth: `auth_${id}` },
    },
    preferences: { scheduleReminders: true, scheduleAlerts: true, enabled: true },
    ...extra,
  });
}

function seedMultiSectionAuditDb(db: AuditMemoryFirestore) {
  db.seed('academicCalendarSettings', 'default', {
    timezone: 'Asia/Karachi',
    weeklyOffDays: ['Saturday', 'Sunday'],
    defaultWorkingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    updatedAt: '2026-11-29T00:00:00Z',
  });

  db.seed('academicClasses', 'cls_bscs_3', {
    id: 'cls_bscs_3',
    name: 'BSCS 3',
    status: 'Active',
    registrationStatus: 'open',
  });

  db.seed('sections', 'sec_a', {
    id: 'sec_a',
    classId: 'cls_bscs_3',
    className: 'BSCS 3',
    sectionName: 'A',
    name: 'A',
    label: 'BSCS 3A',
    status: 'Active',
    registrationStatus: 'open',
  });
  db.seed('sections', 'sec_b', {
    id: 'sec_b',
    classId: 'cls_bscs_3',
    className: 'BSCS 3',
    sectionName: 'B',
    name: 'B',
    label: 'BSCS 3B',
    status: 'Active',
    registrationStatus: 'open',
  });

  db.seed('subjects', 'sub_algo', {
    id: 'sub_algo',
    name: 'Algorithms',
    code: 'CS-301',
    classId: 'cls_bscs_3',
    className: 'BSCS 3',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'Assigned',
    teacherUid: 'teacher_1',
    teacherEmail: 't1@awkum.edu.pk',
    assignedTeacher: 'Dr. Tariq',
  });
  db.seed('subjects', 'sub_dsa', {
    id: 'sub_dsa',
    name: 'Data Structures',
    code: 'CS-302',
    classId: 'cls_bscs_3',
    className: 'BSCS 3',
    sectionId: 'sec_b',
    assignedClass: 'BSCS 3B',
    status: 'Assigned',
    teacherUid: 'teacher_1',
    teacherEmail: 't1@awkum.edu.pk',
    assignedTeacher: 'Dr. Tariq',
  });
  db.seed('subjects', 'sub_os', {
    id: 'sub_os',
    name: 'Operating Systems',
    code: 'CS-303',
    classId: 'cls_bscs_3',
    className: 'BSCS 3',
    sectionId: 'sec_b',
    assignedClass: 'BSCS 3B',
    status: 'Assigned',
    teacherUid: 'teacher_2',
    teacherEmail: 't2@awkum.edu.pk',
    assignedTeacher: 'Prof. Hina',
  });

  // Teacher 1 teaches BOTH BSCS 3A (11:00) and BSCS 3B (09:00) on Mondays -> earliest class is 09:00 BSCS 3B!
  db.seed('schedules', 'schedule_bscs_3a', {
    id: 'schedule_bscs_3a',
    classId: 'BSCS 3A',
    sectionId: 'sec_a',
    status: 'published',
    items: [
      {
        id: 'ent_algo_mon',
        day: 'mon',
        subjectId: 'sub_algo',
        subjectName: 'Algorithms',
        subjectCode: 'CS-301',
        startTime: '11:00',
        endTime: '12:30',
        room: 'Room 101',
        teacherUid: 'teacher_1',
        teacherEmail: 't1@awkum.edu.pk',
        teacherName: 'Dr. Tariq',
      },
      {
        id: 'ent_algo_tue',
        day: 'tue',
        subjectId: 'sub_algo',
        subjectName: 'Algorithms',
        subjectCode: 'CS-301',
        startTime: '10:00',
        endTime: '11:30',
        room: 'Room 101',
        teacherUid: 'teacher_1',
        teacherEmail: 't1@awkum.edu.pk',
        teacherName: 'Dr. Tariq',
      },
    ],
  });

  db.seed('schedules', 'schedule_bscs_3b', {
    id: 'schedule_bscs_3b',
    classId: 'BSCS 3B',
    sectionId: 'sec_b',
    status: 'published',
    items: [
      {
        id: 'ent_dsa_mon',
        day: 'mon',
        subjectId: 'sub_dsa',
        subjectName: 'Data Structures',
        subjectCode: 'CS-302',
        startTime: '09:00',
        endTime: '10:30',
        room: 'Lab 1',
        teacherUid: 'teacher_1',
        teacherEmail: 't1@awkum.edu.pk',
        teacherName: 'Dr. Tariq',
      },
      {
        id: 'ent_os_mon',
        day: 'mon',
        subjectId: 'sub_os',
        subjectName: 'Operating Systems',
        subjectCode: 'CS-303',
        startTime: '13:00',
        endTime: '14:30',
        room: 'Room 204',
        teacherUid: 'teacher_2',
        teacherEmail: 't2@awkum.edu.pk',
        teacherName: 'Prof. Hina',
      },
    ],
  });

  // Teacher records + active subjectTeacherAssignments
  db.seed('users', 'teacher_1', {
    uid: 'teacher_1',
    email: 't1@awkum.edu.pk',
    name: 'Dr. Tariq',
    role: 'teacher',
    roles: ['teacher'],
    teacherStatus: 'active',
    subjectAccessStatus: 'active',
    assignedSubjects: ['sub_algo', 'sub_dsa'],
    assignedClasses: ['BSCS 3A', 'BSCS 3B'],
    status: 'active',
  });
  db.seed('users', 'teacher_2', {
    uid: 'teacher_2',
    email: 't2@awkum.edu.pk',
    name: 'Prof. Hina',
    role: 'teacher',
    roles: ['teacher'],
    teacherStatus: 'active',
    subjectAccessStatus: 'active',
    assignedSubjects: ['sub_os'],
    assignedClasses: ['BSCS 3B'],
    status: 'active',
  });
  db.seed('admins', 'admin_1', { uid: 'admin_1', role: 'master_admin', status: 'active' });
  db.seed('users', 'admin_1', {
    uid: 'admin_1',
    email: 'hasnainbuilds724656@gmail.com',
    name: 'Master Admin',
    role: 'master_admin',
    roles: ['master_admin'],
    status: 'active',
  });

  db.seed('subjectTeacherAssignments', 'sta_t1_algo', {
    id: 'sta_t1_algo',
    subjectId: 'sub_algo',
    subjectName: 'Algorithms',
    subjectCode: 'CS-301',
    assignedClass: 'BSCS 3A',
    sectionId: 'sec_a',
    teacherUid: 'teacher_1',
    teacherEmail: 't1@awkum.edu.pk',
    teacherName: 'Dr. Tariq',
    status: 'active',
  });
  db.seed('subjectTeacherAssignments', 'sta_t1_dsa', {
    id: 'sta_t1_dsa',
    subjectId: 'sub_dsa',
    subjectName: 'Data Structures',
    subjectCode: 'CS-302',
    assignedClass: 'BSCS 3B',
    sectionId: 'sec_b',
    teacherUid: 'teacher_1',
    teacherEmail: 't1@awkum.edu.pk',
    teacherName: 'Dr. Tariq',
    status: 'active',
  });
  db.seed('subjectTeacherAssignments', 'sta_t2_os', {
    id: 'sta_t2_os',
    subjectId: 'sub_os',
    subjectName: 'Operating Systems',
    subjectCode: 'CS-303',
    assignedClass: 'BSCS 3B',
    sectionId: 'sec_b',
    teacherUid: 'teacher_2',
    teacherEmail: 't2@awkum.edu.pk',
    teacherName: 'Prof. Hina',
    status: 'active',
  });

  // Students in sec_a and sec_b
  db.seed('users', 'stu_a1', {
    uid: 'stu_a1',
    email: 'a1@awkum.edu.pk',
    name: 'Ali A1',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registrationStatus: 'approved',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
  });
  db.seed('studentEnrollments', 'enr_a1', {
    studentUid: 'stu_a1',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
    registrationStatus: 'approved',
  });
  db.seed('users', 'stu_b1', {
    uid: 'stu_b1',
    email: 'b1@awkum.edu.pk',
    name: 'Sana B1',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registrationStatus: 'approved',
    sectionId: 'sec_b',
    assignedClass: 'BSCS 3B',
  });
  db.seed('studentEnrollments', 'enr_b1', {
    studentUid: 'stu_b1',
    sectionId: 'sec_b',
    assignedClass: 'BSCS 3B',
    status: 'active',
    registrationStatus: 'approved',
  });

  addPushSub(db, 'sub_stu_a1', 'stu_a1');
  addPushSub(db, 'sub_stu_b1', 'stu_b1');
  addPushSub(db, 'sub_teacher_1', 'teacher_1');
  addPushSub(db, 'sub_teacher_2', 'teacher_2');
}

function makeController(
  memDb: AuditMemoryFirestore,
  nowMsRef: { value: number },
  opts?: {
    sendFn?: PushSendFn;
  }
) {
  const pushCalls: Array<{ endpoint: string; payload: any }> = [];
  const sendNotificationFn: PushSendFn =
    opts?.sendFn ||
    (async (sub, payloadStr) => {
      pushCalls.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      return { statusCode: 201 };
    });

  const controller = createScheduleNotificationController({
    authenticate: async () => null,
    db: memDb.createAdapter(),
    now: () => nowMsRef.value,
    hasAdminDb: true,
    isProduction: true,
    cronSecret: CRON_SECRET,
    enablePlanQueue: true,
    planHorizonDays: 10,
    dailyReadQuota: 50_000,
    metadataCacheTtlMs: 5 * 60 * 1000,
    runtimeStateWriteIntervalMs: 15 * 60 * 1000,
    sendNotificationFn,
  } satisfies ScheduleNotificationHandlerOptions);

  return { controller, pushCalls };
}

async function startTestServer(memDb: AuditMemoryFirestore, nowMsRef: { value: number }) {
  const pushCalls: Array<{ endpoint: string; payload: any }> = [];
  let activeUid = 'admin_1';
  let activeEmail = 'hasnainbuilds724656@gmail.com';
  const dbAdapter = memDb.createAdapter();

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    verifyCallerOverride: async () => ({
      uid: activeUid,
      email: activeEmail,
      emailVerified: true,
      authTime: Math.floor(nowMsRef.value / 1000),
      signInProvider: 'password',
      idToken: `tok_${activeUid}`,
    }),
    fetchUserOverride: async (uid) => (memDb.readRaw('users', uid) || { uid, email: activeEmail }) as any,
    teacherInvitationDbOverride: dbAdapter,
    teacherInvitationNowOverride: () => nowMsRef.value,
    academicDeletionDbOverride: dbAdapter,
    academicDeletionAuthDeleteOverride: async () => {},
    academicDeletionNowOverride: () => nowMsRef.value,
    academicCalendarDbOverride: dbAdapter,
    academicCalendarNowOverride: () => nowMsRef.value,
    academicStructureDbOverride: dbAdapter,
    academicStructureNowOverride: () => nowMsRef.value,
    classCancellationDbOverride: dbAdapter,
    classCancellationNowOverride: () => nowMsRef.value,
    notificationDbOverride: dbAdapter,
    notificationNowOverride: () => nowMsRef.value,
    notificationHasAdminDbOverride: true,
    notificationCronSecret: CRON_SECRET,
    notificationIsProduction: true,
    notificationEnablePlanQueue: true,
    notificationPlanHorizonDays: 10,
    pushSendOverride: async (sub, payloadStr) => {
      pushCalls.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      return { statusCode: 201 };
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const requestJson = async (
    method: string,
    path: string,
    body?: any,
    headers?: Record<string, string>
  ) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(headers || {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };

  return {
    baseUrl,
    pushCalls,
    setCaller: (uid: string, email: string) => {
      activeUid = uid;
      activeEmail = email;
    },
    requestJson,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ===========================================================================
// PILLAR 1: Existing Timetable Backfill, Partial Resumption, Bounded Batches,
//           and Concurrent Cold-Start Lease Protection
// ===========================================================================

test('Pillar 1: First cron tick auto-backfills existing CR timetables over 10-day horizon without CR republish, is idempotent, bounded, resumable, and lease-locked against concurrent cold starts', async () => {
  const memDb = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(memDb);
  const nowMsRef = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };

  // Confirm zero plans or indexes exist beforehand (simulates pre-v2.49.0 production state)
  assert.equal(memDb.listRaw(PLANS_COL).length, 0);
  assert.equal(memDb.listRaw(INDEXES_COL).length, 0);
  assert.equal(memDb.readRaw(STATE_COL, 'planMeta'), null);

  // 1a. First cron tick runs automatic initial backfill cleanly
  const { controller, pushCalls } = makeController(memDb, nowMsRef);
  const firstTick = await controller.runSchedulerTick('');
  assert.equal(firstTick.success, true);
  assert.equal(firstTick.planQueueUsed, true);

  const meta = memDb.readRaw(STATE_COL, 'planMeta');
  assert.equal(meta?.builtForDate, DAY_0);
  assert.equal(meta?.complete, true);
  assert.equal(meta?.horizonDays, 10);
  assert.equal(memDb.listRaw(INDEXES_COL).length, 2); // BSCS 3A + BSCS 3B
  assert.equal(memDb.listRaw(PLANS_COL).length, 40); // (2 sections + 2 teachers) * 10 days

  // 1b. Re-running rebuildAllDailyPlans is strictly idempotent: 0 notificationDailyPlans & 0 index rewrites!
  memDb.resetOpLog();
  const idempotentRes = await controller.rebuildAllDailyPlans('');
  assert.equal(idempotentRes.complete, true);
  assert.equal(idempotentRes.sectionPlansWritten, 0);
  assert.equal(idempotentRes.teacherPlansWritten, 0);
  assert.equal(idempotentRes.sectionIndexesWritten, 0);
  assert.equal(memDb.getWriteOps(PLANS_COL).length, 0);
  assert.equal(memDb.getWriteOps(INDEXES_COL).length, 0);

  // 1c. Partial-failure + bounded batch resumption
  const partialDb = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(partialDb);
  let planWriteCount = 0;
  let injectFailure = true;
  partialDb.onBeforeSetDoc = (col) => {
    if (col === PLANS_COL && injectFailure) {
      planWriteCount += 1;
      if (planWriteCount === 9) {
        throw new Error('Simulated transient Firestore failure at write #9');
      }
    }
  };
  const partialCtrl = makeController(partialDb, nowMsRef);
  await assert.rejects(() => partialCtrl.controller.rebuildAllDailyPlans(''));

  const metaAfterFail = partialDb.readRaw(STATE_COL, 'planMeta');
  const leaseAfterFail = partialDb.readRaw(STATE_COL, 'planBuildLease');
  assert.equal(metaAfterFail?.complete, false, 'Partial failure must persist complete=false');
  assert.notEqual(leaseAfterFail?.status, 'running', 'Lease must be released in finally after failure');

  // Clear failure and resume via runSchedulerTick -> resumes cleanly without rewriting first 8 plans!
  injectFailure = false;
  partialDb.resetOpLog();
  const resumeRes = await partialCtrl.controller.rebuildAllDailyPlans('', partialDb.createAdapter(), {
    maxWritesPerPass: 15,
  });
  assert.equal(resumeRes.resumedFromPartial, true);
  assert.equal(resumeRes.complete, false, 'Bounded maxWritesPerPass=15 stops cleanly after 15 writes');
  const writesPass1 =
    resumeRes.sectionPlansWritten + resumeRes.teacherPlansWritten + resumeRes.sectionIndexesWritten;
  assert.equal(writesPass1, 15);

  // Next cron tick automatically detects complete === false and finishes remaining plans!
  const resumeTick = await partialCtrl.controller.runSchedulerTick('');
  assert.equal(resumeTick.success, true);
  assert.equal(partialDb.readRaw(STATE_COL, 'planMeta')?.complete, true);
  assert.equal(partialDb.listRaw(PLANS_COL).length, 40);
  assert.equal(partialDb.listRaw(INDEXES_COL).length, 2);

  // 1d. Concurrent Cloud Run cold-start lease protection: two instances start simultaneously
  const raceDb = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(raceDb);
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((r) => {
    releaseBarrier = r;
  });
  let hitBarrier = false;
  raceDb.onBeforeSetDoc = async (col) => {
    if (col === PLANS_COL && !hitBarrier) {
      hitBarrier = true;
      await barrier;
    }
  };
  const coldInstance1 = makeController(raceDb, nowMsRef);
  const coldInstance2 = makeController(raceDb, nowMsRef);

  const p1 = coldInstance1.controller.rebuildAllDailyPlans('', raceDb.createAdapter(), {
    skipIfAlreadyBuiltToday: true,
  });
  // Yield one microtask turn so instance 1 acquires planBuildLease and pauses inside setDoc
  await new Promise((r) => setTimeout(r, 10));
  const res2 = await coldInstance2.controller.rebuildAllDailyPlans('', raceDb.createAdapter(), {
    skipIfAlreadyBuiltToday: true,
  });
  assert.equal(res2.skippedLocked, true, 'Concurrent Cloud Run cold start must back off when planBuildLease is active');
  releaseBarrier();
  const res1 = await p1;
  assert.equal(res1.complete, true);
  assert.equal(res1.skippedLocked, false);

  // 1e. Confirm backfilled notifications fire cleanly at 07:30 without CR republish
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '07:30');
  const morningRes = await controller.runSchedulerTick('');
  assert.equal(morningRes.morningAlertsTriggered, 2);
  assert.equal(morningRes.teacherMorningAlertsTriggered, 2);
  assert.equal(pushCalls.length, 4); // stu_a1, stu_b1, teacher_1, teacher_2
});

// ===========================================================================
// PILLAR 2: Ten-Day Horizon Midnight Rollover Maintenance
// ===========================================================================

test('Pillar 2: Daily horizon maintenance advances after midnight, writes ONLY new Day+10 plans, preserves completed Day 0 jobs, and skips unchanged plans/indexes', async () => {
  const memDb = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(memDb);
  const nowMsRef = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };
  const { controller } = makeController(memDb, nowMsRef);

  await controller.rebuildAllDailyPlans('');

  // Complete Day 0 jobs (07:30, 08:30, 10:30, 12:30)
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '07:30');
  await controller.runSchedulerTick('');
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '08:30');
  await controller.runSchedulerTick('');
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '10:30');
  await controller.runSchedulerTick('');
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '12:30');
  await controller.runSchedulerTick('');

  const day0SecB = memDb.readRaw(PLANS_COL, buildSectionPlanDocId(cleanScheduleClassKey('BSCS 3B'), DAY_0));
  assert.equal(day0SecB?.status, 'completed');

  // Cross midnight to Day 1 (2026-12-01 06:15 AM)
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_1, '06:15');
  memDb.resetOpLog();
  const rolloverTick = await controller.runSchedulerTick('');
  assert.equal(rolloverTick.success, true);

  const metaDay1 = memDb.readRaw(STATE_COL, 'planMeta');
  assert.equal(metaDay1?.builtForDate, DAY_1);
  assert.equal(metaDay1?.horizonEndDate, '2026-12-10');
  assert.equal(metaDay1?.complete, true);

  // Verify ONLY the 4 newly rolled Day+10 (2026-12-10) plans were written; Days 1..9 & indexes were NOT rewritten!
  const writtenPlanIds = memDb.getWriteOps(PLANS_COL).map((w) => w.docId || '');
  assert.equal(writtenPlanIds.length, 4, `Expected ONLY 4 new Day+10 plans written, got ${writtenPlanIds.join(', ')}`);
  assert.ok(writtenPlanIds.every((id) => id.endsWith('_2026-12-10')));
  assert.equal(memDb.getWriteOps(INDEXES_COL).length, 0, 'Unchanged sectionNotificationIndexes must NOT be rewritten');

  // Verify Day 0 completed plan remained completed
  const day0SecBAfter = memDb.readRaw(PLANS_COL, buildSectionPlanDocId(cleanScheduleClassKey('BSCS 3B'), DAY_0));
  assert.equal(day0SecBAfter?.status, 'completed');

  // Verify subsequent idle tick on Day 1 performs 0 global DB scans
  memDb.resetOpLog();
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_1, '06:20');
  const idleDay1 = await controller.runSchedulerTick('');
  assert.equal(idleDay1.readMetrics?.queryCount, 1);
  assert.equal(idleDay1.readMetrics?.docLookupCount, 0);
  assert.equal(memDb.getReadOps('schedules').length, 0);
  assert.equal(memDb.getReadOps('users').length, 0);
});

// ===========================================================================
// PILLAR 3: Multi-Section Teacher Plans & Targeted Event Invalidations
//           (Via real createServerApp HTTP routers: cancel/restore,
//            revoke/reactivate subject assignment, redeem, delete-section)
// ===========================================================================

test('Pillar 3: Multi-section teacher picks earliest class and reacts to real class cancellations, restores, assignment revocations, reactivations, and section deletions', async () => {
  const memDb = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(memDb);
  const nowMsRef = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };
  const srv = await startTestServer(memDb, nowMsRef);

  try {
    // 1. Trigger initial backfill tick via HTTP cron endpoint
    const unauthRes = await srv.requestJson('POST', '/api/notifications/scheduler/tick', {});
    assert.equal(unauthRes.status, 403);

    const initTick = await srv.requestJson(
      'POST',
      '/api/notifications/scheduler/tick',
      {},
      { 'X-Cron-Secret': CRON_SECRET, 'X-Forwarded-Proto': 'https' }
    );
    assert.equal(initTick.status, 200);
    assert.equal(initTick.json.planQueueUsed, true);

    const t1PlanId = buildTeacherPlanDocId('teacher_1', DAY_0);
    let t1Plan = memDb.readRaw(PLANS_COL, t1PlanId);
    assert.equal(t1Plan?.firstClass?.subjectName, 'Data Structures');
    assert.equal(t1Plan?.firstClass?.startTime, '09:00');
    assert.equal(t1Plan?.pre30DueAtMs, karachiDateTimeToEpochMs(DAY_0, '08:30'));

    // 2. Teacher 1 cancels 09:00 Data Structures for TODAY ONLY via POST /api/class-cancellations/cancel
    srv.setCaller('teacher_1', 't1@awkum.edu.pk');
    nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '07:00');
    const cancelRes = await srv.requestJson('POST', '/api/class-cancellations/cancel', {
      entryId: 'ent_dsa_mon',
      recurringScheduleId: 'schedule_bscs_3b',
      classId: 'BSCS 3B',
      subjectId: 'sub_dsa',
      occurrenceDate: DAY_0,
      reason: 'Faculty meeting',
    });
    assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.json));

    // Only TODAY's teacher_1 plan updates -> promotes earliest class to 11:00 Algorithms (BSCS 3A)!
    t1Plan = memDb.readRaw(PLANS_COL, t1PlanId);
    assert.equal(t1Plan?.firstClass?.subjectName, 'Algorithms');
    assert.equal(t1Plan?.firstClass?.startTime, '11:00');
    assert.equal(t1Plan?.pre30DueAtMs, karachiDateTimeToEpochMs(DAY_0, '10:30'));

    // Future Monday (2026-12-07) still has 09:00 Data Structures untouched!
    const nextMondayPlan = memDb.readRaw(PLANS_COL, buildTeacherPlanDocId('teacher_1', '2026-12-07'));
    assert.equal(nextMondayPlan?.firstClass?.startTime, '09:00');

    // 3. Teacher 1 restores 09:00 Data Structures via POST /api/class-cancellations/restore
    const exceptionId = cancelRes.json.exception?.id || cancelRes.json.exceptionId || '';
    const restoreRes = await srv.requestJson('POST', '/api/class-cancellations/restore', {
      exceptionId,
      reason: 'Meeting rescheduled',
    });
    assert.equal(restoreRes.status, 200, JSON.stringify(restoreRes.json));

    t1Plan = memDb.readRaw(PLANS_COL, t1PlanId);
    assert.equal(t1Plan?.firstClass?.subjectName, 'Data Structures');
    assert.equal(t1Plan?.firstClass?.startTime, '09:00');
    assert.equal(t1Plan?.pre30DueAtMs, karachiDateTimeToEpochMs(DAY_0, '08:30'));

    // 4. Master Admin revokes teacher_1's assignment for sub_dsa via POST /api/admin/revoke-subject-assignment
    // Notice the CR timetable schedule_bscs_3b STILL contains stale teacherUid: 'teacher_1'!
    srv.setCaller('admin_1', 'hasnainbuilds724656@gmail.com');
    const revokeRes = await srv.requestJson('POST', '/api/admin/revoke-subject-assignment', {
      assignmentId: 'sta_t1_dsa',
      reason: 'Workload reallocation',
    });
    assert.equal(revokeRes.status, 200, JSON.stringify(revokeRes.json));
    // Verify internal notification metadata was stripped cleanly from public JSON
    assert.equal(revokeRes.json._notifyTeacherUid, undefined);

    // Wait briefly for non-blocking hook completion & inspect teacher_1 plan
    await new Promise((r) => setTimeout(r, 30));
    t1Plan = memDb.readRaw(PLANS_COL, t1PlanId);
    assert.equal(
      t1Plan?.firstClass?.subjectName,
      'Algorithms',
      'Revoked subject must NOT fire for teacher_1 even if CR timetable still holds stale teacherUid'
    );
    assert.equal(t1Plan?.firstClass?.startTime, '11:00');

    // 5. Master Admin reactivates teacher_1's sub_dsa assignment via POST /api/admin/reactivate-subject-assignment
    const reactivateRes = await srv.requestJson('POST', '/api/admin/reactivate-subject-assignment', {
      assignmentId: 'sta_t1_dsa',
      reason: 'Teacher resumed section',
    });
    assert.equal(reactivateRes.status, 200, JSON.stringify(reactivateRes.json));
    await new Promise((r) => setTimeout(r, 30));

    t1Plan = memDb.readRaw(PLANS_COL, t1PlanId);
    assert.equal(t1Plan?.firstClass?.subjectName, 'Data Structures');
    assert.equal(t1Plan?.firstClass?.startTime, '09:00');

    // 6. Test section deletion cascade purges index & suppresses future pending plans
    memDb.seed('academicClasses', 'cls_temp', { id: 'cls_temp', name: 'BSCS 9', status: 'Active' });
    memDb.seed('sections', 'sec_temp', {
      id: 'sec_temp',
      classId: 'cls_temp',
      className: 'BSCS 9',
      sectionName: 'Z',
      name: 'Z',
      label: 'BSCS 9Z',
      status: 'Active',
    });
    const tempClassKey = cleanScheduleClassKey('BSCS 9Z');
    memDb.seed(INDEXES_COL, tempClassKey, {
      id: tempClassKey,
      sectionId: 'sec_temp',
      classKey: tempClassKey,
      classLabel: 'BSCS 9Z',
      eligibleUids: [],
      subscribedUids: [],
      activeDeviceCount: 0,
      version: 'v_temp',
      updatedAt: new Date().toISOString(),
    });
    memDb.seed(PLANS_COL, buildSectionPlanDocId(tempClassKey, DAY_0), {
      id: buildSectionPlanDocId(tempClassKey, DAY_0),
      planType: 'section',
      classKey: tempClassKey,
      classLabel: 'BSCS 9Z',
      sectionId: 'sec_temp',
      dateString: DAY_0,
      status: 'pending',
      morningStatus: 'pending',
      pre30Status: 'pending',
      combinedStatus: 'pending',
      hasClasses: true,
      nextActionAt: new Date(karachiDateTimeToEpochMs(DAY_0, '07:30')).toISOString(),
      nextActionAtMs: karachiDateTimeToEpochMs(DAY_0, '07:30'),
    });

    const delSecRes = await srv.requestJson('POST', '/api/admin/academic/delete-section', {
      sectionId: 'sec_temp',
      confirmName: 'BSCS 9Z',
    });
    assert.equal(delSecRes.status, 200, JSON.stringify(delSecRes.json));
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(memDb.readRaw(INDEXES_COL, tempClassKey), null, 'Deleted section index must be removed');
    const deletedSecPlan = memDb.readRaw(PLANS_COL, buildSectionPlanDocId(tempClassKey, DAY_0));
    assert.equal(deletedSecPlan?.status, 'no_classes');
  } finally {
    await srv.close();
  }
});

// ===========================================================================
// PILLAR 4: Large Section Scaling (10, 30, 60, 100 Students) + Edge Cases
// ===========================================================================

for (const sectionSize of [10, 30, 60, 100]) {
  test(`Pillar 4 (${sectionSize} students): Strict IN <= 30 chunking, 0 unsubscribed reads, multi-device, transfer, suspension, 410 self-heal, zero index secrets`, async () => {
    const memDb = new AuditMemoryFirestore();
    memDb.seed('academicCalendarSettings', 'default', {
      timezone: 'Asia/Karachi',
      weeklyOffDays: ['Saturday', 'Sunday'],
      defaultWorkingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
      updatedAt: '2026-11-29T00:00:00Z',
    });

    const classLabel = `BSCS ${sectionSize}A`;
    const classKey = cleanScheduleClassKey(classLabel);
    memDb.seed('sections', 'sec_big', {
      id: 'sec_big',
      classId: 'cls_big',
      className: `BSCS ${sectionSize}`,
      sectionName: 'A',
      name: 'A',
      label: classLabel,
      status: 'Active',
    });
    memDb.seed('schedules', 'sched_big', {
      id: 'sched_big',
      classId: classLabel,
      sectionId: 'sec_big',
      status: 'published',
      items: [
        {
          id: 'ent_big_1',
          day: 'mon',
          subjectId: 'sub_big',
          subjectName: 'Software Engineering',
          subjectCode: 'SE-401',
          startTime: '09:00',
          endTime: '10:30',
          room: 'Auditorium',
        },
      ],
    });

    const expectedActiveSubscribedUids = new Set<string>();
    const unsubscribedUids = new Set<string>();
    let expectedPushCalls = 0;

    for (let i = 1; i <= sectionSize; i++) {
      const uid = `stu_${sectionSize}_${i}`;
      const isCR = i === 1;
      const isGR = i === 2;
      const isSuspended = i === sectionSize; // last student suspended initially
      const isUnsubscribed = i % 3 === 0 && !isSuspended;

      memDb.seed('users', uid, {
        uid,
        email: `${uid}@awkum.edu.pk`,
        name: `Student ${i}`,
        role: 'student',
        roles: isCR ? ['student', 'cr'] : isGR ? ['student', 'gr'] : ['student'],
        crStatus: isCR ? 'active' : 'none',
        grStatus: isGR ? 'active' : 'none',
        status: isSuspended ? 'suspended' : 'active',
        registrationStatus: 'approved',
        sectionId: 'sec_big',
        assignedClass: classLabel,
      });
      memDb.seed('studentEnrollments', `enr_${uid}`, {
        studentUid: uid,
        sectionId: 'sec_big',
        assignedClass: classLabel,
        status: 'active',
        registrationStatus: 'approved',
      });

      if (isUnsubscribed) {
        unsubscribedUids.add(uid);
      } else {
        if (!isSuspended) expectedActiveSubscribedUids.add(uid);
        // Student #4 gets 2 active devices; Student #5 gets 1 valid + 1 stale 410 device!
        if (i === 4) {
          addPushSub(memDb, `sub_${uid}_d1`, uid);
          addPushSub(memDb, `sub_${uid}_d2`, uid);
          if (!isSuspended) expectedPushCalls += 2;
        } else if (i === 5) {
          addPushSub(memDb, `sub_${uid}_valid`, uid);
          addPushSub(memDb, `sub_${uid}_gone410`, uid);
          // 410 will still attempt send once and then self-delete
          if (!isSuspended) expectedPushCalls += 2;
        } else {
          addPushSub(memDb, `sub_${uid}`, uid);
          if (!isSuspended) expectedPushCalls += 1;
        }
      }
    }

    const nowMsRef = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };
    const pushCalls: Array<{ endpoint: string; payload: any }> = [];
    const h = makeController(memDb, nowMsRef, {
      sendFn: async (sub, payloadStr) => {
        pushCalls.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
        if (sub.endpoint.includes('gone410')) {
          const err: any = new Error('410 Gone');
          err.statusCode = 410;
          throw err;
        }
        return { statusCode: 201 };
      },
    });

    await h.controller.rebuildAllDailyPlans('');

    // Verify ZERO endpoints / p256dh / auth stored in index doc
    const idxBefore = memDb.readRaw(INDEXES_COL, classKey);
    assert.ok(idxBefore);
    const serializedIdx = JSON.stringify(idxBefore);
    assert.ok(!serializedIdx.includes('push.example.test'));
    assert.ok(!serializedIdx.includes('p256dh'));
    assert.ok(!serializedIdx.includes('auth_'));
    assert.ok(idxBefore.subscribedUids.includes(`stu_${sectionSize}_1`), 'Active CR included');
    assert.ok(idxBefore.subscribedUids.includes(`stu_${sectionSize}_2`), 'Active GR included');
    assert.ok(!idxBefore.subscribedUids.includes(`stu_${sectionSize}_${sectionSize}`), 'Suspended student excluded');

    // Verify ALL chunked IN queries during rebuild respected <= 30 cap
    for (const q of memDb.getReadOps()) {
      for (const f of q.filters || []) {
        if (f.op === 'IN' && Array.isArray(f.value)) {
          assert.ok(
            f.value.length <= 30,
            `Firestore IN query exceeded 30 items (${f.value.length}) on ${q.collection}`
          );
        }
      }
    }

    // Transfer Student #7 out of section BEFORE 07:30 dispatch (tests live transfer authorization + self-healing)
    const transferredUid = `stu_${sectionSize}_7`;
    if (expectedActiveSubscribedUids.has(transferredUid)) {
      expectedActiveSubscribedUids.delete(transferredUid);
      expectedPushCalls -= 1;
    }
    memDb.seed('users', transferredUid, {
      uid: transferredUid,
      email: `${transferredUid}@awkum.edu.pk`,
      name: 'Transferred Student',
      role: 'student',
      roles: ['student'],
      status: 'active',
      registrationStatus: 'approved',
      sectionId: 'sec_other',
      assignedClass: 'BSCS OTHER',
    });

    memDb.resetOpLog();
    nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '07:30');
    const tickRes = await h.controller.runSchedulerTick('');
    assert.equal(tickRes.success, true);
    assert.equal(tickRes.morningAlertsTriggered, 1);

    // Verify every single IN query during dispatch strictly <= 30
    for (const q of memDb.getReadOps()) {
      for (const f of q.filters || []) {
        if (f.op === 'IN' && Array.isArray(f.value)) {
          assert.ok(
            f.value.length <= 30,
            `Dispatch IN query exceeded 30 items (${f.value.length}) on ${q.collection}`
          );
        }
      }
    }

    // Verify unsubscribed students generated ZERO pushSubscriptions reads
    const pushQueries = memDb.getReadOps('pushSubscriptions');
    const queriedPushUids = new Set(
      pushQueries.flatMap((q) => (q.filters || []).flatMap((f) => (Array.isArray(f.value) ? f.value : [f.value])))
    );
    for (const unsubUid of unsubscribedUids) {
      assert.ok(!queriedPushUids.has(unsubUid), `Unsubscribed student ${unsubUid} must cause 0 pushSubscriptions reads`);
    }
    assert.ok(!queriedPushUids.has(transferredUid), 'Live transferred student must NOT trigger pushSubscriptions read');

    // Verify exact multi-device push delivery & 410 cleanup
    assert.equal(pushCalls.length, expectedPushCalls);
    assert.equal(memDb.readRaw('pushSubscriptions', `sub_stu_${sectionSize}_5_gone410`), null, '410 device must be removed');
    assert.ok(memDb.readRaw('pushSubscriptions', `sub_stu_${sectionSize}_5_valid`), 'Valid second device preserved');
    assert.ok(
      pushCalls.some((c) => c.endpoint.endsWith(`sub_stu_${sectionSize}_4_d1`)) &&
        pushCalls.some((c) => c.endpoint.endsWith(`sub_stu_${sectionSize}_4_d2`)),
      'Multi-device student must receive push on all valid devices'
    );

    // Index self-healed to remove transferred student!
    const idxAfter = memDb.readRaw(INDEXES_COL, classKey);
    assert.ok(!idxAfter?.subscribedUids.includes(transferredUid));
  });
}

// ===========================================================================
// PILLAR 5: Exact Firestore Write Budget Measurements vs Spark 20,000/day
// ===========================================================================

test('Pillar 5: Measure exact Firestore document writes for all 6 operational workflows against Spark 20,000/day quota', async () => {
  const memDb = new AuditMemoryFirestore();
  memDb.seed('academicCalendarSettings', 'default', {
    timezone: 'Asia/Karachi',
    weeklyOffDays: ['Saturday', 'Sunday'],
    defaultWorkingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    updatedAt: '2026-11-29T00:00:00Z',
  });

  // Realistic 10 sections x 30 students + 5 teachers setup
  for (let s = 1; s <= 10; s++) {
    const classLabel = `BSCS 5S${s}`;
    const secId = `sec_5_${s}`;
    const teacherUid = `teacher_${((s - 1) % 5) + 1}`;
    memDb.seed('sections', secId, {
      id: secId,
      classId: 'cls_5',
      className: 'BSCS 5',
      sectionName: `S${s}`,
      name: `S${s}`,
      label: classLabel,
      status: 'Active',
    });
    memDb.seed('schedules', `sched_5_${s}`, {
      id: `sched_5_${s}`,
      classId: classLabel,
      sectionId: secId,
      status: 'published',
      items: [
        {
          id: `ent_5_${s}`,
          day: 'mon',
          subjectId: `sub_5_${s}`,
          subjectName: `Course ${s}`,
          subjectCode: `CS-50${s}`,
          startTime: s === 1 ? '09:00' : '10:00',
          endTime: s === 1 ? '10:30' : '11:30',
          room: `Room ${s}`,
          teacherUid,
          teacherEmail: `${teacherUid}@awkum.edu.pk`,
          teacherName: `Teacher ${teacherUid}`,
        },
      ],
    });
    memDb.seed('users', teacherUid, {
      uid: teacherUid,
      email: `${teacherUid}@awkum.edu.pk`,
      name: `Teacher ${teacherUid}`,
      role: 'teacher',
      roles: ['teacher'],
      teacherStatus: 'active',
      subjectAccessStatus: 'active',
      assignedSubjects: [`sub_5_${s}`],
      assignedClasses: [classLabel],
      status: 'active',
    });
    memDb.seed('subjectTeacherAssignments', `sta_5_${s}`, {
      id: `sta_5_${s}`,
      subjectId: `sub_5_${s}`,
      teacherUid,
      teacherEmail: `${teacherUid}@awkum.edu.pk`,
      status: 'active',
    });

    for (let u = 1; u <= 30; u++) {
      const uid = `stu_5_${s}_${u}`;
      memDb.seed('users', uid, {
        uid,
        email: `${uid}@awkum.edu.pk`,
        name: `Student ${s}-${u}`,
        role: 'student',
        roles: ['student'],
        status: 'active',
        registrationStatus: 'approved',
        sectionId: secId,
        assignedClass: classLabel,
      });
      memDb.seed('studentEnrollments', `enr_${uid}`, {
        studentUid: uid,
        sectionId: secId,
        assignedClass: classLabel,
        status: 'active',
        registrationStatus: 'approved',
      });
      addPushSub(memDb, `sub_${uid}`, uid);
    }
  }

  let failOnce = false;
  const nowMsRef = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };
  const h = makeController(memDb, nowMsRef, {
    sendFn: async (sub, payloadStr) => {
      if (failOnce && sub.endpoint.endsWith('sub_stu_5_1_1')) {
        failOnce = false;
        const err: any = new Error('503 Temporary');
        err.statusCode = 503;
        throw err;
      }
      void payloadStr;
      return { statusCode: 201 };
    },
  });

  // (a) Initial 10-day backfill (10 sections, 5 teachers)
  memDb.resetOpLog();
  await h.controller.rebuildAllDailyPlans('');
  const backfillWrites = memDb.getWriteOps().length;

  // (b) 1 CR timetable update
  memDb.resetOpLog();
  const editedSched = {
    id: 'sched_5_1',
    classId: 'BSCS 5S1',
    status: 'published' as const,
    items: [
      {
        id: 'ent_5_1',
        day: 'mon' as const,
        subjectId: 'sub_5_1',
        subjectName: 'Course 1',
        subjectCode: 'CS-501',
        startTime: '09:30',
        endTime: '11:00',
        room: 'Room 1',
        teacherUid: 'teacher_1',
        teacherEmail: 'teacher_1@awkum.edu.pk',
        teacherName: 'Teacher 1',
      },
    ],
  };
  memDb.seed('schedules', 'sched_5_1', editedSched);
  await h.controller.regeneratePlansForSection({ schedule: editedSched, idToken: '' });
  const crUpdateWrites = memDb.getWriteOps().length;

  // (c) 1 Admin holiday update (single day across 10 sections + 5 teachers)
  memDb.seed('academicCalendar', 'hol_5', {
    id: 'hol_5',
    title: 'Convocation',
    type: 'holiday',
    status: 'active',
    scope: 'institution',
    startDate: DAY_1,
    endDate: DAY_1,
    affectsClasses: true,
    suppressesClassNotifications: true,
  });
  memDb.resetOpLog();
  await h.controller.regeneratePlansForCalendarChange({
    scope: 'institution',
    startDate: DAY_1,
    endDate: DAY_1,
    idToken: '',
  });
  const holidayUpdateWrites = memDb.getWriteOps().length;

  // (d) 1 Daily horizon maintenance rollover (advance to DAY_1)
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_1, '06:00');
  memDb.resetOpLog();
  await h.controller.runSchedulerTick('');
  const dailyRolloverWrites = memDb.getWriteOps().length;

  // Reset back to DAY_0 09:00 T-30 (Section 1 only: 30 students) to measure (e) 1 successful dispatch
  nowMsRef.value = karachiDateTimeToEpochMs(DAY_0, '09:00');
  memDb.resetOpLog();
  const dispatchRes = await h.controller.runSchedulerTick('');
  // Note: at 09:00 on DAY_0, Morning (07:30) + Sec 1 T-30 (09:00) + Sec 2..10 Morning & Teacher morning fire;
  // Advance to 09:30 when ONLY Sections 2..10 T-30? Let's test 1 single section T-30 cleanly!
  void dispatchRes;

  // Measure single-section (30 students) successful T-30 dispatch using an isolated 1-section harness
  const secOnlyDb = new AuditMemoryFirestore();
  secOnlyDb.seed('academicCalendarSettings', 'default', {
    timezone: 'Asia/Karachi',
    weeklyOffDays: ['Saturday', 'Sunday'],
    defaultWorkingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    updatedAt: '2026-11-29T00:00:00Z',
  });
  secOnlyDb.seed('sections', 'sec_only', {
    id: 'sec_only',
    classId: 'cls_only',
    className: 'BSCS 6',
    sectionName: 'A',
    name: 'A',
    label: 'BSCS 6A',
    status: 'Active',
  });
  secOnlyDb.seed('schedules', 'sched_only', {
    id: 'sched_only',
    classId: 'BSCS 6A',
    sectionId: 'sec_only',
    status: 'published',
    items: [
      {
        id: 'ent_only',
        day: 'mon',
        subjectId: 'sub_only',
        subjectName: 'AI',
        subjectCode: 'CS-601',
        startTime: '09:00',
        endTime: '10:30',
        room: 'Lab 3',
      },
    ],
  });
  for (let u = 1; u <= 30; u++) {
    const uid = `stu_5_1_${u}`;
    secOnlyDb.seed('users', uid, {
      uid,
      email: `${uid}@awkum.edu.pk`,
      name: `S ${u}`,
      role: 'student',
      roles: ['student'],
      status: 'active',
      registrationStatus: 'approved',
      sectionId: 'sec_only',
      assignedClass: 'BSCS 6A',
    });
    secOnlyDb.seed('studentEnrollments', `enr_${uid}`, {
      studentUid: uid,
      sectionId: 'sec_only',
      assignedClass: 'BSCS 6A',
      status: 'active',
      registrationStatus: 'approved',
    });
    addPushSub(secOnlyDb, `sub_${uid}`, uid);
  }
  const secOnlyNow = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };
  const secOnlyCtrl = makeController(secOnlyDb, secOnlyNow, {
    sendFn: async (sub) => {
      if (failOnce && sub.endpoint.endsWith('sub_stu_5_1_1')) {
        failOnce = false;
        const err: any = new Error('503 Temporary');
        err.statusCode = 503;
        throw err;
      }
      return { statusCode: 201 };
    },
  });
  await secOnlyCtrl.controller.rebuildAllDailyPlans('');

  // Complete morning at 07:30 first
  secOnlyNow.value = karachiDateTimeToEpochMs(DAY_0, '07:30');
  await secOnlyCtrl.controller.runSchedulerTick('');

  // (e) 1 successful T-30 dispatch for 30-student section
  secOnlyDb.resetOpLog();
  secOnlyNow.value = karachiDateTimeToEpochMs(DAY_0, '08:30');
  await secOnlyCtrl.controller.runSchedulerTick('');
  const singleSuccessDispatchWrites = secOnlyDb.getWriteOps().length;
  const singleSuccessPlanAndLogWrites =
    secOnlyDb.getWriteOps(PLANS_COL).length +
    secOnlyDb.getWriteOps(LOG_COL).length +
    secOnlyDb.getWriteOps(STATE_COL).length;
  const singleSuccessNotificationWrites = secOnlyDb.getWriteOps('notifications').length;

  // (f) Failed attempt + retry recovery on a 2-student section (isolates exact retry overhead vs fanout)
  const retryDb = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(retryDb);
  let retryFailFirst = true;
  const retryNow = { value: karachiDateTimeToEpochMs(DAY_0, '06:00') };
  const retryCtrl = makeController(retryDb, retryNow, {
    sendFn: async (sub) => {
      if (retryFailFirst && sub.endpoint.includes('sub_stu_a1')) {
        retryFailFirst = false;
        const err: any = new Error('503 Push Outage');
        err.statusCode = 503;
        throw err;
      }
      return { statusCode: 201 };
    },
  });
  await retryCtrl.controller.rebuildAllDailyPlans('');
  retryDb.resetOpLog();
  retryNow.value = karachiDateTimeToEpochMs(DAY_0, '07:30');
  await retryCtrl.controller.runSchedulerTick('');
  const failedAttemptWrites = retryDb.getWriteOps().length;

  retryDb.resetOpLog();
  retryNow.value = karachiDateTimeToEpochMs(DAY_0, '07:35');
  await retryCtrl.controller.runSchedulerTick('');
  const retryRecoveryWrites = retryDb.getWriteOps().length;

  console.log(
    JSON.stringify({
      writeBudgetAudit: {
        backfill10Sec5Teachers10Days: backfillWrites,
        crTimetableUpdate1Section: crUpdateWrites,
        calendarHolidayUpdate1Day10Sec: holidayUpdateWrites,
        dailyHorizonRollover1Day: dailyRolloverWrites,
        single30StudentDispatchTotal: singleSuccessDispatchWrites,
        single30StudentDispatchPlanLogState: singleSuccessPlanAndLogWrites,
        single30StudentDispatchNotifications: singleSuccessNotificationWrites,
        failedTickWrites: failedAttemptWrites,
        retryRecoveryWrites,
        sparkDailyWriteLimit: 20000,
      },
    })
  );

  // Strict safety assertions against Spark 20,000 writes/day quota
  assert.ok(backfillWrites <= 200, `Backfill writes (${backfillWrites}) must be compact`);
  assert.ok(crUpdateWrites <= 30, `CR timetable edit writes (${crUpdateWrites}) must stay localized`);
  assert.ok(holidayUpdateWrites <= 20, `1-day holiday writes (${holidayUpdateWrites}) must stay localized`);
  assert.ok(dailyRolloverWrites <= 35, `Daily rollover writes (${dailyRolloverWrites}) must only write Day+10 + meta`);
  assert.ok(singleSuccessPlanAndLogWrites <= 6, `Plan+log+state writes (${singleSuccessPlanAndLogWrites}) must stay <= 6`);
  assert.equal(singleSuccessNotificationWrites, 30, 'Exactly 30 student notifications written');
  assert.ok(singleSuccessDispatchWrites <= 70, `30-student dispatch total writes incl. notificationLogs (${singleSuccessDispatchWrites}) must stay <= 70`);
  assert.ok(failedAttemptWrites + retryRecoveryWrites <= 30, 'Failed + retry writes must remain small');
});

test('Cron selects only due plans for the PKT day before applying the batch limit', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_1, '00:01') };
  await makeController(db, now).controller.runSchedulerTick('');
  const id = buildSectionPlanDocId(cleanScheduleClassKey('BSCS 3A'), DAY_1);
  const data = db.readRaw(PLANS_COL, id);
  assert.ok(data);
  db.seed(PLANS_COL, 'old', { ...data, dateString: DAY_0, status: 'pending', nextActionAt: new Date(now.value - 120000) });
  db.seed(PLANS_COL, id, { ...data, status: 'pending', nextActionAt: new Date(now.value) });
  db.opLog.length = 0;
  const params = { db: db.createAdapter(), nowMs: now.value, limit: 1, idToken: '' };
  const plans = await queryDueDailyPlans(params);
  assert.deepEqual(plans.map(p => p.dateString), [DAY_1]);
  await assert.rejects(queryDueDailyPlans({ ...params, db: { ...params.db, queryDocs: undefined } }), /indexed/);
  assert.deepEqual(db.opLog.map(op => [op.op, op.docsReturned]), [['queryDocs', 1]]);
});

test('PWA queue: Tuesday A only, exact PKT boundaries, cold restart, idle reads and device expiry', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_1, '06:58') };
  const pushes: Array<{ endpoint: string; ttl?: number; url: string }> = [];
  const sendFn: PushSendFn = async (sub, raw, opts) => {
    pushes.push({ endpoint: sub.endpoint, ttl: opts?.TTL, url: JSON.parse(raw).url });
    return { statusCode: 201 };
  };
  const { controller } = makeController(db, now, { sendFn });
  await controller.runSchedulerTick('');
  db.opLog.length = 0;
  now.value = karachiDateTimeToEpochMs(DAY_1, '06:59');
  await controller.runSchedulerTick('');
  assert.deepEqual(db.opLog.filter(op => ['getDoc','queryDocs','listDocs'].includes(op.op)).map(op => op.collection), [PLANS_COL]);
  assert.equal(pushes.length, 0);
  now.value = karachiDateTimeToEpochMs(DAY_1, '07:00');
  await controller.runSchedulerTick('');
  const restarted = makeController(db, now, { sendFn }).controller;
  await restarted.runSchedulerTick('');
  assert.deepEqual(pushes.map(p => p.endpoint), ['https://push.example.test/sub_stu_a1', 'https://push.example.test/sub_teacher_1']);
  assert.equal(pushes[0].url, '/schedule');
  now.value = karachiDateTimeToEpochMs(DAY_1, '09:29');
  await restarted.runSchedulerTick('');
  now.value = karachiDateTimeToEpochMs(DAY_1, '09:30');
  await restarted.runSchedulerTick('');
  await restarted.runSchedulerTick('');
  const students = pushes.filter(p => p.endpoint.includes('sub_stu'));
  assert.deepEqual(students.map(p => p.endpoint), [pushes[0].endpoint, pushes[0].endpoint]);
  assert.equal(students[1].ttl, 1800);
});

test('PWA queue: no delivery to deleted accounts and one reminder at 08:30 for 09:00', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_0, '06:58') };
  const { controller, pushCalls } = makeController(db, now);
  await controller.runSchedulerTick('');
  const id = buildSectionPlanDocId(cleanScheduleClassKey('BSCS 3B'), DAY_0);
  const plan = normalizePlanFromFirestore(id, db.readRaw(PLANS_COL, id));
  assert.ok(plan);
  const delayed = { ...plan, morningStatus: 'accepted_by_push_service' as const,
    retryCount: 1, nextRetryAtMs: karachiDateTimeToEpochMs(DAY_0, '08:35') };
  assert.equal(evaluateDuePlanAction(delayed, karachiDateTimeToEpochMs(DAY_0, '09:00'), DAY_0).kind, 'expired');
  db.remove('users','stu_a1');
  for (const time of ['07:00','07:00','08:29','08:30','08:30']) {
    now.value = karachiDateTimeToEpochMs(DAY_0, time);
    await controller.runSchedulerTick('');
    const students = pushCalls.filter(p => p.endpoint.includes('sub_stu'));
    assert.equal(students.length, time === '08:30' ? 2 : 1);
    assert.ok(students.every(p => p.endpoint.endsWith('/sub_stu_b1')));
  }
});

test('CR override sync re-plans the affected date and preserves sent morning alerts', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_0, '07:00') };
  await makeController(db, now).controller.runSchedulerTick('');
  const srv = await startTestServer(db, now);
  try {
    const planId = buildSectionPlanDocId(cleanScheduleClassKey('BSCS 3B'), DAY_0);
    const refresh = (classId: string) => srv.requestJson('POST', '/api/notifications/sync-schedule',
      { schedule: { classId }, exceptionDate: DAY_0 });
    db.seed('users', 'stu_b1', { ...db.readRaw('users','stu_b1'), roles: ['student','cr'], isCR: true });
    srv.setCaller('stu_b1','b1@awkum.edu.pk');
    assert.equal((await refresh('BSCS 3A')).status, 403);
    db.seed('scheduleOverrides', 'ov', { classId: 'BSCS 3B', date: DAY_0, entryId: 'ent_dsa_mon', type: 'cancelled' });
    assert.equal((await refresh('BSCS 3B')).status, 200);
    assert.equal(db.readRaw(PLANS_COL, planId)?.nextActionAtMs, karachiDateTimeToEpochMs(DAY_0, '12:30'));
    db.remove('scheduleOverrides','ov');
    assert.equal((await refresh('BSCS 3B')).status, 200);
    assert.equal(db.readRaw(PLANS_COL, planId)?.nextActionAtMs, karachiDateTimeToEpochMs(DAY_0, '08:30'));
  } finally {
    await srv.close();
  }
});

test('Rescheduling the same entry after a delivered reminder sends once at the new time', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_0, '07:00') };
  const { controller, pushCalls } = makeController(db, now);
  await controller.runSchedulerTick('');
  now.value = karachiDateTimeToEpochMs(DAY_0, '08:30');
  await controller.runSchedulerTick('');
  const schedule = db.readRaw('schedules', 'schedule_bscs_3b')!;
  schedule.items[0].startTime = '11:00';
  schedule.items[0].endTime = '12:00';
  db.seed('schedules', schedule.id, schedule);
  now.value = karachiDateTimeToEpochMs(DAY_0, '08:35');
  await controller.regeneratePlansForSection({ schedule: schedule as any, idToken: '' });
  now.value = karachiDateTimeToEpochMs(DAY_0, '10:30');
  await controller.runSchedulerTick('');
  await controller.runSchedulerTick('');
  assert.equal(pushCalls.filter(p => p.endpoint.endsWith('/sub_stu_b1')).length, 3);
});

test('Missing teacher and failed in-app writes do not silently complete deliveries', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_0, '06:50') };
  const { controller, pushCalls } = makeController(db, now);
  await controller.runSchedulerTick('');
  db.remove('users','teacher_1');
  db.onBeforeSetDoc = async col => { if (col === 'notifications') throw new Error('Temporary write failure'); };
  now.value = karachiDateTimeToEpochMs(DAY_0, '07:00');
  await controller.runSchedulerTick('');
  const id = buildSectionPlanDocId(cleanScheduleClassKey('BSCS 3B'), DAY_0);
  assert.equal(db.readRaw(PLANS_COL, id)?.morningStatus, 'pending');
  db.onBeforeSetDoc = undefined;
  now.value = karachiDateTimeToEpochMs(DAY_0, '07:30');
  await controller.runSchedulerTick('');
  assert.equal(db.readRaw(PLANS_COL, id)?.morningStatus, 'accepted_by_push_service');
  assert.equal(pushCalls.filter(p => p.endpoint.endsWith('/sub_stu_b1')).length, 1);
  assert.ok(!pushCalls.some(p => p.endpoint.endsWith('/sub_teacher_1')));
});

test('CR checks overlapping assignments across sections without publishing or exposing the other class', async () => {
  const db = new AuditMemoryFirestore();
  seedMultiSectionAuditDb(db);
  const now = { value: karachiDateTimeToEpochMs(DAY_0, '07:00') };
  const srv = await startTestServer(db, now);
  try {
    db.seed('users', 'stu_b1', { ...db.readRaw('users','stu_b1'), roles: ['student','cr'], isCR: true });
    srv.setCaller('stu_b1','b1@awkum.edu.pk');
    db.seed('schedules', 'other', { status: 'published', sectionId: 'sec_a', classId: 'BSCS 3A',
      items: [{ day: 'wed', subjectId: 'sub_algo', startTime: '10:00', endTime: '11:00' }] });
    const res = await srv.requestJson('POST', '/api/notifications/sync-schedule', {
      checkConflicts: true, schedule: { classId: 'BSCS 3B', items: [
        { id: 'overlap', day: 'wed', subjectId: 'sub_dsa', startTime: '10:30', endTime: '11:00' },
        { id: 'adjacent', day: 'wed', subjectId: 'sub_dsa', startTime: '11:00', endTime: '12:00' },
      ] }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { success: true, conflicts: ['overlap'] });
    const clear = await srv.requestJson('POST', '/api/notifications/sync-schedule', {
      checkConflicts: true, schedule: { classId: 'BSCS 3B', items: [
        { id: 'adjacent', day: 'wed', subjectId: 'sub_dsa', startTime: '11:00', endTime: '12:00' },
      ] }
    });
    assert.deepEqual(clear.json.conflicts, []);
    assert.ok(clear.json.guards.some((g: any) => g.id === 'schedule_bscs_3a'));
  } finally { await srv.close(); }
});
