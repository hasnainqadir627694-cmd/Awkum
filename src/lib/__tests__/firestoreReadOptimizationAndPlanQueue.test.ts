import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createScheduleNotificationController,
  type ScheduleNotificationHandlerOptions,
} from '../../server/scheduleNotificationHandler';
import type { PushDbAdapter, PushSendFn } from '../../server/pushNotificationHandler';
import type {
  FirestoreFieldFilter,
  FirestoreQueryOptions,
} from '../../server/teacherInvitationHandler';
import { DailyReadBudgetTracker } from '../../server/firestoreReadMetrics';
import {
  buildSectionPlanDocId,
  karachiDateTimeToEpochMs,
} from '../../server/notificationPlanEngine';
import { cleanScheduleClassKey } from '../classCancellationPolicy';
import {
  createSharedSubscription,
  getActiveSharedSubscriptionCount,
  resetAllSharedSubscriptions,
} from '../firestoreSharedCache';

const NOTIFICATION_DAILY_PLANS_COLLECTION = 'notificationDailyPlans';
const SECTION_NOTIFICATION_INDEXES_COLLECTION = 'sectionNotificationIndexes';

// ---------------------------------------------------------------------------
// Instrumented In-Memory Firestore Test Harness
// ---------------------------------------------------------------------------

interface OperationLogEntry {
  op: 'getDoc' | 'listDocs' | 'queryDocs' | 'setDoc' | 'deleteDoc' | 'runTransaction';
  collection: string;
  docId?: string;
  docsReturned?: number;
  filters?: FirestoreFieldFilter[];
}

class InstrumentedMemoryFirestore {
  private store = new Map<string, Map<string, Record<string, any>>>();
  public opLog: OperationLogEntry[] = [];
  private txChain: Promise<void> = Promise.resolve();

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

  public resetOpLog(): void {
    this.opLog = [];
  }

  public getReadOps(collection?: string): OperationLogEntry[] {
    return this.opLog.filter(
      (e) =>
        (e.op === 'getDoc' || e.op === 'listDocs' || e.op === 'queryDocs') &&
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
    switch (f.op as string) {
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

  public createAdapter(): PushDbAdapter {
    const self = this;
    const adapter: PushDbAdapter = {
      async getDoc(collection: string, docId: string) {
        const rec = self.getCol(collection).get(docId);
        self.opLog.push({ op: 'getDoc', collection, docId, docsReturned: rec ? 1 : 0 });
        return rec ? structuredClone(rec) : null;
      },
      async setDoc(collection: string, docId: string, data: Record<string, any>) {
        self.opLog.push({ op: 'setDoc', collection, docId });
        self.getCol(collection).set(docId, structuredClone(data));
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
        const docId = `auto_${self.opLog.length}_${Math.random().toString(36).slice(2, 6)}`;
        self.opLog.push({ op: 'setDoc', collection, docId });
        self.getCol(collection).set(docId, structuredClone(data));
        return docId;
      },
      async findInvitationByCode() {
        return null;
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
      async runTransaction<T>(_idToken: string, fn: (tx: any) => Promise<T>): Promise<T> {
        self.opLog.push({ op: 'runTransaction', collection: 'transaction' });
        let release!: () => void;
        const prev = self.txChain;
        self.txChain = new Promise<void>((r) => {
          release = r;
        });
        await prev;
        try {
          const stagedWrites: Array<{ type: 'set' | 'delete'; collection: string; docId: string; data?: any }> = [];
          const tx = {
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
            setDoc(collection: string, docId: string, data: Record<string, any>) {
              stagedWrites.push({ type: 'set', collection, docId, data: structuredClone(data) });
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

// ---------------------------------------------------------------------------
// Fixture Builder
// ---------------------------------------------------------------------------

// 2026-11-30 is Monday in Asia/Karachi
const MONDAY_DATE = '2026-11-30';
const SEC_A_KEY = cleanScheduleClassKey('BSCS 3A');
const SEC_B_KEY = cleanScheduleClassKey('BSCS 3B');
const SEC_A_PLAN_ID = buildSectionPlanDocId(SEC_A_KEY, MONDAY_DATE);
const SEC_B_PLAN_ID = buildSectionPlanDocId(SEC_B_KEY, MONDAY_DATE);

function seedStandardTwoSectionFixture(db: InstrumentedMemoryFirestore) {
  db.seed('academicCalendarSettings', 'default', {
    timezone: 'Asia/Karachi',
    weeklyOffDays: ['Saturday', 'Sunday'],
    defaultWorkingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    updatedAt: '2026-11-29T00:00:00Z',
  });

  db.seed('sections', 'sec_a', {
    id: 'sec_a',
    classId: 'cls_bscs',
    className: 'BSCS 3',
    sectionName: 'A',
    name: 'BSCS 3A',
    status: 'active',
  });
  db.seed('sections', 'sec_b', {
    id: 'sec_b',
    classId: 'cls_bscs',
    className: 'BSCS 3',
    sectionName: 'B',
    name: 'BSCS 3B',
    status: 'active',
  });

  // Section A: first class Monday 09:00 AM -> Morning 07:30, T-30 08:30
  db.seed('schedules', 'BSCS_3A', {
    id: 'BSCS_3A',
    classId: 'BSCS 3A',
    sectionId: 'sec_a',
    status: 'published',
    items: [
      {
        id: 'ent_a1',
        day: 'mon',
        subjectId: 'sub_dsa',
        subjectName: 'Data Structures',
        subjectCode: 'CS-301',
        startTime: '09:00',
        endTime: '10:30',
        room: 'Lab 1',
        teacherUid: 'teacher_1',
        teacherName: 'Dr. Tariq',
      },
      {
        id: 'ent_a2',
        day: 'mon',
        subjectId: 'sub_db',
        subjectName: 'Database Systems',
        subjectCode: 'CS-302',
        startTime: '11:00',
        endTime: '12:30',
        room: 'Room 204',
        teacherUid: 'teacher_2',
        teacherName: 'Prof. Hina',
      },
    ],
  });

  // Section B: first class Monday 10:00 AM -> Morning 07:30, T-30 09:30
  db.seed('schedules', 'BSCS_3B', {
    id: 'BSCS_3B',
    classId: 'BSCS 3B',
    sectionId: 'sec_b',
    status: 'published',
    items: [
      {
        id: 'ent_b1',
        day: 'mon',
        subjectId: 'sub_os',
        subjectName: 'Operating Systems',
        subjectCode: 'CS-303',
        startTime: '10:00',
        endTime: '11:30',
        room: 'Room 105',
        teacherUid: 'teacher_2',
        teacherName: 'Prof. Hina',
      },
    ],
  });

  // Section A users: stu_a1 (subscribed), stu_a2 (unsubscribed), stu_a_suspended (suspended), cr_a (subscribed)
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
  db.seed('users', 'stu_a2', {
    uid: 'stu_a2',
    email: 'a2@awkum.edu.pk',
    name: 'Bilal A2',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registrationStatus: 'approved',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
  });
  db.seed('users', 'stu_a_suspended', {
    uid: 'stu_a_suspended',
    email: 'suspended@awkum.edu.pk',
    name: 'Suspended Student',
    role: 'student',
    roles: ['student'],
    status: 'suspended',
    registrationStatus: 'approved',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
  });
  db.seed('users', 'cr_a', {
    uid: 'cr_a',
    email: 'cra@awkum.edu.pk',
    name: 'CR Section A',
    role: 'student',
    roles: ['student', 'cr'],
    crStatus: 'active',
    status: 'active',
    registrationStatus: 'approved',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
  });

  // Section B user: stu_b1 (subscribed)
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

  // Enrollments
  db.seed('studentEnrollments', 'enr_a1', {
    studentUid: 'stu_a1',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
    registrationStatus: 'approved',
  });
  db.seed('studentEnrollments', 'enr_a2', {
    studentUid: 'stu_a2',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
    registrationStatus: 'approved',
  });
  db.seed('studentEnrollments', 'enr_a_susp', {
    studentUid: 'stu_a_suspended',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
    registrationStatus: 'approved',
  });
  db.seed('studentEnrollments', 'enr_cra', {
    studentUid: 'cr_a',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
    registrationStatus: 'approved',
  });
  db.seed('studentEnrollments', 'enr_b1', {
    studentUid: 'stu_b1',
    sectionId: 'sec_b',
    assignedClass: 'BSCS 3B',
    status: 'active',
    registrationStatus: 'approved',
  });

  db.seed('crAssignments', 'cr_assign_a', {
    studentUid: 'cr_a',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
  });

  const addPushSub = (id: string, uid: string) => {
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
    });
  };
  addPushSub('sub_stu_a1', 'stu_a1');
  addPushSub('sub_cr_a', 'cr_a');
  addPushSub('sub_stu_b1', 'stu_b1');
  addPushSub('sub_stu_a_suspended', 'stu_a_suspended');
}

interface PushCallRecord {
  endpoint: string;
  payload: any;
}

function createTestHarness(opts?: {
  nowMs?: number;
  planHorizonDays?: number;
  dailyReadQuota?: number;
  sendNotificationFn?: PushSendFn;
  existingDb?: InstrumentedMemoryFirestore;
}) {
  const memDb = opts?.existingDb || new InstrumentedMemoryFirestore();
  if (!opts?.existingDb) {
    seedStandardTwoSectionFixture(memDb);
  }
  let currentNowMs = opts?.nowMs ?? karachiDateTimeToEpochMs(MONDAY_DATE, '06:00');
  const pushCalls: PushCallRecord[] = [];
  const logEvents: Array<Record<string, any>> = [];

  const sendFn: PushSendFn =
    opts?.sendNotificationFn ||
    (async (sub, payloadStr) => {
      pushCalls.push({
        endpoint: sub.endpoint,
        payload: JSON.parse(payloadStr),
      });
      return { statusCode: 201 };
    });

  const handlerOpts: ScheduleNotificationHandlerOptions = {
    authenticate: async () => null,
    db: memDb.createAdapter(),
    now: () => currentNowMs,
    hasAdminDb: true,
    isProduction: true,
    cronSecret: 'super-secret-cron-token-123456',
    enablePlanQueue: true,
    planHorizonDays: opts?.planHorizonDays ?? 10,
    dailyReadQuota: opts?.dailyReadQuota ?? 50_000,
    metadataCacheTtlMs: 5 * 60 * 1000,
    runtimeStateWriteIntervalMs: 15 * 60 * 1000,
    onLog: (entry) => logEvents.push(entry),
    sendNotificationFn: sendFn,
  };

  const controller = createScheduleNotificationController(handlerOpts);

  return {
    memDb,
    controller,
    pushCalls,
    logEvents,
    setNow: (dateString: string, timeHHMM: string) => {
      currentNowMs = karachiDateTimeToEpochMs(dateString, timeHHMM);
    },
  };
}

// ---------------------------------------------------------------------------
// 15 Required Performance & Correctness Scenarios
// ---------------------------------------------------------------------------

test('Scenario 1: Idle tick with no due plans reads ONLY 1 due-plan query and ZERO heavy collections', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });

  await h.controller.rebuildAllDailyPlans('');
  h.memDb.resetOpLog();

  h.setNow(MONDAY_DATE, '06:15');
  const res = await h.controller.runSchedulerTick('');

  assert.equal(res.success, true);
  assert.equal(res.planQueueUsed, true);
  assert.equal(res.jobsCompleted, 0);
  assert.equal(h.pushCalls.length, 0);

  const heavyCollections = [
    'users',
    'studentEnrollments',
    'crAssignments',
    'grAssignments',
    'subjectTeacherAssignments',
    'teacherAssignments',
    'schedules',
    'pushSubscriptions',
    'academicCalendar',
  ];
  for (const col of heavyCollections) {
    assert.equal(
      h.memDb.getReadOps(col).length,
      0,
      `Idle tick must NOT read ${col}, found ${h.memDb.getReadOps(col).length} ops`
    );
  }

  const planQueries = h.memDb.getReadOps(NOTIFICATION_DAILY_PLANS_COLLECTION);
  assert.equal(planQueries.length, 1);
  assert.equal(planQueries[0].op, 'queryDocs');
  assert.equal(planQueries[0].docsReturned, 0);
  assert.equal(h.memDb.getTxCount(), 0);
  assert.ok(res.readMetrics);
  assert.equal(res.readMetrics.estimated, true);
  assert.equal(res.readMetrics.queryCount, 1);
  assert.equal(res.readMetrics.emptyQueryCount, 1);
  assert.equal(res.readMetrics.estimatedBilledReads, 1);
});

test('Scenario 2: One due section plan does NOT trigger global timetable or enrollment scans', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  // 07:30 morning tick first
  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');
  h.pushCalls.length = 0;
  h.memDb.resetOpLog();

  // 08:30 AM: ONLY Section A T-30 and its 09:00 teacher (teacher_1) T-30 are due
  h.setNow(MONDAY_DATE, '08:30');
  const res = await h.controller.runSchedulerTick('');

  assert.equal(res.success, true);
  assert.equal(res.planQueueUsed, true);
  assert.equal(res.jobsCompleted, 2); // Section A T-30 + teacher_1 T-30
  assert.equal(res.pre30AlertsTriggered, 1);
  assert.equal(res.teacherPre30AlertsTriggered, 1);

  assert.equal(h.memDb.getReadOps('schedules').length, 0);
  assert.equal(h.memDb.getReadOps('studentEnrollments').length, 0);
  assert.equal(h.memDb.getReadOps('crAssignments').length, 0);
  assert.equal(h.memDb.getReadOps('grAssignments').length, 0);
  assert.equal(h.memDb.getReadOps('academicCalendar').length, 0);

  assert.equal(h.memDb.getReadOps(SECTION_NOTIFICATION_INDEXES_COLLECTION).length, 1);
  assert.deepEqual(
    h.pushCalls.map((c) => c.endpoint).sort(),
    ['https://push.example.test/sub_cr_a', 'https://push.example.test/sub_stu_a1']
  );
});

test('Scenario 3 & 4: Two sections (09:00 & 10:00) have exact Asia/Karachi Morning (07:00) and independent T-30 (08:30 / 09:30) timings', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  // Both summaries start at 07:00 PKT.
  h.setNow(MONDAY_DATE, '06:59');
  let res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 0);
  assert.equal(h.pushCalls.length, 0);

  h.setNow(MONDAY_DATE, '07:00');
  res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 4);
  assert.equal(res.morningAlertsTriggered, 2);
  assert.equal(res.teacherMorningAlertsTriggered, 2);

  h.setNow(MONDAY_DATE, '07:30');
  res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 0);
  assert.equal(res.morningAlertsTriggered, 0);
  assert.equal(res.teacherMorningAlertsTriggered, 0);
  assert.deepEqual(
    h.pushCalls.map((c) => c.endpoint).sort(),
    [
      'https://push.example.test/sub_cr_a',
      'https://push.example.test/sub_stu_a1',
      'https://push.example.test/sub_stu_b1',
    ]
  );

  // 08:29 AM -> still nothing due
  h.pushCalls.length = 0;
  h.setNow(MONDAY_DATE, '08:29');
  res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 0);

  // 08:30 AM -> ONLY Section A (and its 09:00 teacher_1) receives T-30
  h.setNow(MONDAY_DATE, '08:30');
  res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 2);
  assert.equal(res.pre30AlertsTriggered, 1);
  assert.equal(res.teacherPre30AlertsTriggered, 1);
  assert.deepEqual(
    h.pushCalls.map((c) => c.endpoint).sort(),
    ['https://push.example.test/sub_cr_a', 'https://push.example.test/sub_stu_a1']
  );

  // 09:30 AM -> ONLY Section B (and its 10:00 teacher_2) receives T-30
  h.pushCalls.length = 0;
  h.setNow(MONDAY_DATE, '09:30');
  res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 2);
  assert.equal(res.pre30AlertsTriggered, 1);
  assert.equal(res.teacherPre30AlertsTriggered, 1);
  assert.deepEqual(h.pushCalls.map((c) => c.endpoint), ['https://push.example.test/sub_stu_b1']);
});

test('Scenario 5: Missed 07:30 resuming at 08:30 -> Section A gets ONE combined alert; Section B gets morning at 08:30 and separate T-30 at 09:30', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  // Skip 07:30 completely; scheduler resumes at 08:30 AM
  h.setNow(MONDAY_DATE, '08:30');
  const tick830 = await h.controller.runSchedulerTick('');

  assert.equal(tick830.jobsCompleted, 4); // Sec A combined, Teacher 1 combined, Sec B morning, Teacher 2 morning
  assert.equal(tick830.combinedAlertsTriggered, 1);
  assert.equal(tick830.teacherCombinedAlertsTriggered, 1);
  assert.equal(tick830.morningAlertsTriggered, 1);
  assert.equal(tick830.teacherMorningAlertsTriggered, 1);
  assert.equal(tick830.pre30AlertsTriggered, 0);

  // Section A devices (stu_a1, cr_a) each receive EXACTLY ONE combined push (not 2 duplicates)
  const secAPushes = h.pushCalls.filter(
    (c) => c.endpoint.includes('stu_a1') || c.endpoint.includes('cr_a')
  );
  assert.equal(secAPushes.length, 2);

  // Section B device (stu_b1) receives MORNING alert at 08:30 (NOT early T-30)
  const secBPushes830 = h.pushCalls.filter((c) => c.endpoint.includes('stu_b1'));
  assert.equal(secBPushes830.length, 1);

  const planA = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  const planB = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_B_PLAN_ID);
  assert.equal(planA?.status, 'completed');
  assert.equal(planA?.combinedStatus, 'accepted_by_push_service');
  assert.equal(planA?.morningStatus, 'covered_by_combined');
  assert.equal(planA?.pre30Status, 'covered_by_combined');
  assert.equal(planB?.status, 'pending');
  assert.equal(planB?.morningStatus, 'accepted_by_push_service');
  assert.equal(planB?.pre30Status, 'pending');

  // At 09:30 AM, Section B (and Teacher 2) get standalone T-30 reminder!
  h.pushCalls.length = 0;
  h.setNow(MONDAY_DATE, '09:30');
  const tick930 = await h.controller.runSchedulerTick('');
  assert.equal(tick930.jobsCompleted, 2);
  assert.equal(tick930.pre30AlertsTriggered, 1);
  assert.equal(tick930.teacherPre30AlertsTriggered, 1);
  assert.equal(h.pushCalls.length, 1);
  assert.equal(h.pushCalls[0].endpoint, 'https://push.example.test/sub_stu_b1');

  const planBAfter = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_B_PLAN_ID);
  assert.equal(planBAfter?.status, 'completed');
});

test('Scenario 6: Already-sent morning alert does NOT suppress standalone T-30 reminder', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');
  const planAfterMorning = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  assert.equal(planAfterMorning?.morningStatus, 'accepted_by_push_service');
  assert.equal(planAfterMorning?.pre30Status, 'pending');
  assert.equal(planAfterMorning?.status, 'pending');

  h.pushCalls.length = 0;
  h.setNow(MONDAY_DATE, '08:30');
  const t30Res = await h.controller.runSchedulerTick('');
  assert.equal(t30Res.pre30AlertsTriggered, 1);
  assert.equal(t30Res.teacherPre30AlertsTriggered, 1);
  assert.equal(t30Res.morningAlertsTriggered, 0);
  const secAT30 = h.pushCalls.filter((c) => c.endpoint.includes('stu_a1'));
  assert.equal(secAT30.length, 1);
});

test('Scenario 7: Same-day CR timetable edit updates affected section & teacher plans while preserving completed morning status', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');
  h.pushCalls.length = 0;

  // At 08:00 AM, CR edits Section A timetable: moves first class from 09:00 to 09:15 (so T-30 moves to 08:45)
  h.setNow(MONDAY_DATE, '08:00');
  const updatedSchedule = {
    id: 'BSCS_3A',
    classId: 'BSCS 3A',
    status: 'published' as const,
    items: [
      {
        id: 'ent_a1',
        day: 'mon' as const,
        subjectId: 'sub_dsa',
        subjectName: 'Data Structures',
        subjectCode: 'CS-301',
        startTime: '09:15',
        endTime: '10:45',
        room: 'Lab 2',
        teacherUid: 'teacher_1',
        teacherName: 'Dr. Tariq',
      },
    ],
  };
  h.memDb.seed('schedules', 'BSCS_3A', updatedSchedule);
  await h.controller.regeneratePlansForSection({ schedule: updatedSchedule, idToken: '' });

  const planA = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  assert.equal(planA?.morningStatus, 'accepted_by_push_service');
  assert.equal(planA?.pre30Status, 'pending');
  assert.equal(planA?.firstClass?.startTime, '09:15');
  assert.equal(planA?.pre30DueAtMs, karachiDateTimeToEpochMs(MONDAY_DATE, '08:45'));

  const teacher1Plan = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, `teacher_teacher_1_${MONDAY_DATE}`);
  assert.equal(teacher1Plan?.morningStatus, 'accepted_by_push_service');
  assert.equal(teacher1Plan?.pre30Status, 'pending');
  assert.equal(teacher1Plan?.pre30DueAtMs, karachiDateTimeToEpochMs(MONDAY_DATE, '08:45'));

  // At 08:30 (old T-30 time), neither Section A nor Teacher 1 fires!
  h.setNow(MONDAY_DATE, '08:30');
  let res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 0);
  assert.equal(h.pushCalls.length, 0);

  // At 08:45 (new T-30 time), Section A and Teacher 1 fire standalone T-30 without resending morning!
  h.setNow(MONDAY_DATE, '08:45');
  res = await h.controller.runSchedulerTick('');
  assert.equal(res.jobsCompleted, 2);
  assert.equal(res.pre30AlertsTriggered, 1);
  assert.equal(res.teacherPre30AlertsTriggered, 1);
  assert.equal(res.morningAlertsTriggered, 0);
  assert.equal(h.pushCalls.length, 2); // stu_a1 + cr_a
});

test('Scenario 8: Admin calendar holiday suppresses ONLY affected date/scope plans and restores when removed', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  h.memDb.seed('academicCalendar', 'hol_sec_a', {
    id: 'hol_sec_a',
    title: 'Department Seminar Holiday (Sec A)',
    type: 'holiday',
    status: 'active',
    scope: 'section',
    sectionId: 'sec_a',
    startDate: MONDAY_DATE,
    endDate: MONDAY_DATE,
    affectsClasses: true,
    suppressesClassNotifications: true,
  });

  await h.controller.regeneratePlansForCalendarChange({
    scope: 'section',
    startDate: MONDAY_DATE,
    endDate: MONDAY_DATE,
    sectionId: 'sec_a',
    idToken: '',
  });

  const planA = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  const planB = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_B_PLAN_ID);
  assert.equal(planA?.status, 'suppressed');
  assert.equal(planB?.status, 'pending');

  // At 07:30, ONLY Section B receives morning alert
  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');
  assert.deepEqual(h.pushCalls.map((c) => c.endpoint), ['https://push.example.test/sub_stu_b1']);

  // Admin removes the holiday -> Section A plan is restored to pending!
  h.memDb.remove('academicCalendar', 'hol_sec_a');
  await h.controller.regeneratePlansForCalendarChange({
    scope: 'section',
    startDate: MONDAY_DATE,
    endDate: MONDAY_DATE,
    sectionId: 'sec_a',
    idToken: '',
  });
  const planARestored = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  assert.equal(planARestored?.status, 'pending');
});

test('Scenario 9: Section membership/CR changes update sectionNotificationIndexes cleanly with ZERO push secrets stored', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  const indexA = h.memDb.readRaw(SECTION_NOTIFICATION_INDEXES_COLLECTION, SEC_A_KEY);
  assert.ok(indexA, `sectionNotificationIndexes/${SEC_A_KEY} should exist`);

  // Verify ZERO sensitive push secrets (endpoint, p256dh, auth) anywhere in index doc
  const serialized = JSON.stringify(indexA);
  assert.ok(!serialized.includes('push.example.test'), 'Must NEVER store push endpoint URLs in index');
  assert.ok(!serialized.includes('p256dh'), 'Must NEVER store p256dh key in index');
  assert.ok(!serialized.includes('auth_'), 'Must NEVER store push auth secret in index');

  // Add new enrolled student stu_a3 with active subscription and sync index
  h.memDb.seed('users', 'stu_a3', {
    uid: 'stu_a3',
    email: 'a3@awkum.edu.pk',
    name: 'Zara A3',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registrationStatus: 'approved',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
  });
  h.memDb.seed('studentEnrollments', 'enr_a3', {
    studentUid: 'stu_a3',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
    status: 'active',
    registrationStatus: 'approved',
  });
  h.memDb.seed('pushSubscriptions', 'sub_stu_a3', {
    uid: 'stu_a3',
    status: 'active',
    enabled: true,
    subscription: {
      endpoint: 'https://push.example.test/sub_stu_a3',
      expirationTime: null,
      keys: { p256dh: 'pub_a3', auth: 'auth_a3' },
    },
    preferences: { scheduleReminders: true, scheduleAlerts: true, enabled: true },
  });

  await h.controller.syncSectionRecipientIndex('BSCS 3A', '');
  const updatedIndexA = h.memDb.readRaw(SECTION_NOTIFICATION_INDEXES_COLLECTION, SEC_A_KEY);
  assert.ok(updatedIndexA?.eligibleUids.includes('stu_a3'));
  assert.ok(updatedIndexA?.subscribedUids.includes('stu_a3'));
  assert.ok(!updatedIndexA?.eligibleUids.includes('stu_b1'), 'No cross-section leakage');

  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');
  assert.ok(h.pushCalls.some((c) => c.endpoint === 'https://push.example.test/sub_stu_a3'));
});

test('Scenario 10: Inactive/suspended/deleted/revoked and unsubscribed users are excluded and unsubscribed users cause ZERO pushSubscriptions reads', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  // Suspend cr_a LIVE after index was built (tests live authorization re-check at dispatch time!)
  h.memDb.seed('users', 'cr_a', {
    uid: 'cr_a',
    email: 'cra@awkum.edu.pk',
    name: 'CR Section A',
    role: 'student',
    roles: ['student', 'cr'],
    crStatus: 'revoked',
    status: 'suspended',
    registrationStatus: 'approved',
    sectionId: 'sec_a',
    assignedClass: 'BSCS 3A',
  });

  h.memDb.resetOpLog();
  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');

  const endpoints = h.pushCalls.map((c) => c.endpoint);
  assert.ok(!endpoints.includes('https://push.example.test/sub_stu_a_suspended'));
  assert.ok(!endpoints.includes('https://push.example.test/sub_cr_a'));
  assert.ok(endpoints.includes('https://push.example.test/sub_stu_a1'));
  assert.ok(endpoints.includes('https://push.example.test/sub_stu_b1'));

  // Assert ZERO pushSubscriptions queries ever requested stu_a2 (unsubscribed), cr_a (suspended/revoked), or stu_a_suspended!
  const pushSubReads = h.memDb.getReadOps('pushSubscriptions');
  const queriedUids = pushSubReads.flatMap((op) =>
    (op.filters || []).flatMap((f) => (Array.isArray(f.value) ? f.value : [f.value]))
  );
  assert.ok(!queriedUids.includes('stu_a2'), 'Unsubscribed user must cause ZERO pushSubscriptions reads');
  assert.ok(!queriedUids.includes('cr_a'), 'Suspended/revoked user must cause ZERO pushSubscriptions reads');
  assert.ok(!queriedUids.includes('stu_a_suspended'), 'Suspended student must cause ZERO pushSubscriptions reads');
  assert.ok(queriedUids.includes('stu_a1'));
  assert.ok(queriedUids.includes('stu_b1'));
});

test('Scenario 11: Concurrent ticks on the same due plan cannot duplicate Web Push dispatches', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  h.setNow(MONDAY_DATE, '07:30');
  const results = await Promise.all([
    h.controller.runSchedulerTick(''),
    h.controller.runSchedulerTick(''),
    h.controller.runSchedulerTick(''),
  ]);

  const countsByEndpoint = new Map<string, number>();
  for (const c of h.pushCalls) {
    countsByEndpoint.set(c.endpoint, (countsByEndpoint.get(c.endpoint) || 0) + 1);
  }
  assert.equal(countsByEndpoint.get('https://push.example.test/sub_stu_a1'), 1);
  assert.equal(countsByEndpoint.get('https://push.example.test/sub_cr_a'), 1);
  assert.equal(countsByEndpoint.get('https://push.example.test/sub_stu_b1'), 1);
  assert.equal(h.pushCalls.length, 3);
  assert.ok(results.every((r) => r.success === true && r.planQueueUsed === true));
});

test('Scenario 12: Transient push failure schedules backoff nextActionAt and recovers cleanly on retry without duplicating already-accepted devices', async () => {
  let failStuA1Once = true;
  const pushLog: string[] = [];

  const h = createTestHarness({
    nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00'),
    sendNotificationFn: async (sub) => {
      pushLog.push(sub.endpoint);
      if (sub.endpoint.includes('sub_stu_a1') && failStuA1Once) {
        failStuA1Once = false;
        const err: any = new Error('503 Push Service Temporary Outage');
        err.statusCode = 503;
        throw err;
      }
      return { statusCode: 201 };
    },
  });

  await h.controller.rebuildAllDailyPlans('');

  // First attempt at 07:30: sub_cr_a succeeds, sub_stu_a1 fails with transient 503
  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');

  const planAfterFailure = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  assert.equal(planAfterFailure?.status, 'pending');
  assert.equal(planAfterFailure?.morningStatus, 'pending');
  assert.ok(
    typeof planAfterFailure?.nextActionAtMs === 'number' &&
      planAfterFailure.nextActionAtMs > karachiDateTimeToEpochMs(MONDAY_DATE, '07:30'),
    'Failed morning attempt must schedule future backoff nextActionAtMs'
  );

  // Advance past backoff window (07:35 AM) -> retry recovers cleanly!
  h.setNow(MONDAY_DATE, '07:35');
  await h.controller.runSchedulerTick('');

  const planAfterRecovery = h.memDb.readRaw(NOTIFICATION_DAILY_PLANS_COLLECTION, SEC_A_PLAN_ID);
  assert.equal(planAfterRecovery?.morningStatus, 'accepted_by_push_service');

  // Verify sub_cr_a (already accepted on attempt 1) was NOT sent a duplicate push on retry!
  const crACount = pushLog.filter((ep) => ep.includes('sub_cr_a')).length;
  const stuA1Count = pushLog.filter((ep) => ep.includes('sub_stu_a1')).length;
  assert.equal(crACount, 1, 'Already-accepted device must NOT receive duplicate push on retry');
  assert.equal(stuA1Count, 2, 'Failed device retried once and succeeded');
});

test('Scenario 13: Cold-start cache miss (fresh controller instance) reads persisted plans seamlessly without rebuilding', async () => {
  const h1 = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h1.controller.rebuildAllDailyPlans('');

  // Simulate Cloud Run cold start: brand-new controller instance sharing same Firestore
  const h2 = createTestHarness({
    existingDb: h1.memDb,
    nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:20'),
  });
  h2.memDb.resetOpLog();

  // Cold idle tick: reads planMeta (1 getDoc) + 1 due-plan query = 2 reads total, ZERO full rebuild!
  const coldIdle = await h2.controller.runSchedulerTick('');
  assert.equal(coldIdle.success, true);
  assert.equal(coldIdle.planQueueUsed, true);
  assert.equal(h2.memDb.getReadOps('schedules').length, 0);
  assert.equal(h2.memDb.getReadOps('users').length, 0);
  assert.equal(h2.memDb.getReadOps('notificationSchedulerState').length, 1);
  assert.equal(h2.memDb.getReadOps(NOTIFICATION_DAILY_PLANS_COLLECTION).length, 1);

  // Next tick at 07:30 on cold instance dispatches accurately!
  h2.setNow(MONDAY_DATE, '07:30');
  const coldDue = await h2.controller.runSchedulerTick('');
  assert.equal(coldDue.jobsCompleted, 4);
  assert.equal(h2.pushCalls.length, 3);
});

test('Scenario 14: Repeated ticks after terminal jobs execute ZERO claim transactions and ZERO heavy reads', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00') });
  await h.controller.rebuildAllDailyPlans('');

  // Complete all jobs for Monday
  h.setNow(MONDAY_DATE, '07:30');
  await h.controller.runSchedulerTick('');
  h.setNow(MONDAY_DATE, '08:30');
  await h.controller.runSchedulerTick('');
  h.setNow(MONDAY_DATE, '09:30');
  await h.controller.runSchedulerTick('');

  h.pushCalls.length = 0;
  h.memDb.resetOpLog();

  for (let m = 0; m < 5; m++) {
    h.setNow(MONDAY_DATE, `10:0${m}`);
    const res = await h.controller.runSchedulerTick('');
    assert.equal(res.success, true);
  assert.equal(res.planQueueUsed, true);
    assert.equal(res.jobsCompleted, 0);
  }

  assert.equal(h.pushCalls.length, 0);
  assert.equal(h.memDb.getTxCount(), 0, 'ZERO claim transactions after terminal jobs');
  assert.equal(h.memDb.getReadOps('notificationSchedulerLog').length, 0);
  assert.equal(h.memDb.getReadOps('schedules').length, 0);
  assert.equal(h.memDb.getReadOps('users').length, 0);
  assert.equal(h.memDb.getReadOps('pushSubscriptions').length, 0);
  assert.equal(h.memDb.getReadOps(NOTIFICATION_DAILY_PLANS_COLLECTION).length, 5);
});

test('Scenario 15: Empty due-work query returns clean idle response + DailyReadBudgetTracker emits 50%/70%/85% warnings + frontend shared cache deduplicates listeners', async () => {
  const emptyDb = new InstrumentedMemoryFirestore();
  const h = createTestHarness({
    existingDb: emptyDb,
    nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '14:00'),
  });
  emptyDb.seed('notificationSchedulerState', 'planMeta', {
    id: 'planMeta',
    builtForDate: MONDAY_DATE,
    horizonDays: 10,
    horizonEndDate: '2026-12-09',
    sectionPlanCount: 0,
    teacherPlanCount: 0,
    sectionIndexCount: 0,
    studentMorningMinutes: 420,
    calendarVersion: 'empty',
    updatedAt: new Date().toISOString(),
  });
  emptyDb.resetOpLog();

  const res = await h.controller.runSchedulerTick('');
  assert.equal(res.success, true);
  assert.equal(res.planQueueUsed, true);
  assert.equal(res.jobsCompleted, 0);
  assert.equal(res.readMetrics?.duePlansFound, 0);
  assert.equal(res.readMetrics?.emptyQueryCount, 1);

  // DailyReadBudgetTracker thresholds (50% = 25k, 70% = 35k, 85% = 42.5k)
  const tracker = new DailyReadBudgetTracker({ dailyQuota: 50_000 });
  let ev = tracker.recordOperation(MONDAY_DATE, 20_000, { isTick: true, isIdleTick: false });
  assert.deepEqual(ev.map((e) => e.thresholdPercent), []);
  ev = tracker.recordOperation(MONDAY_DATE, 5_000, { isTick: true, isIdleTick: false });
  assert.deepEqual(ev.map((e) => e.thresholdPercent), [50]);
  ev = tracker.recordOperation(MONDAY_DATE, 10_000, { isTick: true, isIdleTick: false });
  assert.deepEqual(ev.map((e) => e.thresholdPercent), [70]);
  ev = tracker.recordOperation(MONDAY_DATE, 7_500, { isTick: true, isIdleTick: false });
  assert.deepEqual(ev.map((e) => e.thresholdPercent), [85]);
  ev = tracker.recordOperation(MONDAY_DATE, 500, { isTick: true, isIdleTick: true });
  assert.deepEqual(ev.map((e) => e.thresholdPercent), []);
  const snap = tracker.getSnapshot(MONDAY_DATE);
  assert.equal(snap.estimatedDailyReads, 43_000);
  assert.equal(snap.usagePercent, 86);

  // Frontend createSharedSubscription deduplicates 3 concurrent subscribers into 1 live listener
  resetAllSharedSubscriptions();
  let underlyingListenerCount = 0;
  let teardownCount = 0;
  let emitFn: ((v: string) => void) | null = null;

  const factory = (emit: (v: string) => void) => {
    underlyingListenerCount += 1;
    emitFn = emit;
    return () => {
      teardownCount += 1;
    };
  };

  const received1: string[] = [];
  const received2: string[] = [];
  const received3: string[] = [];

  const u1 = createSharedSubscription('test:cal', factory, (v) => received1.push(v), {
    exemptFromAcademicHours: true,
    gracePeriodMs: 0,
  });
  const u2 = createSharedSubscription('test:cal', factory, (v) => received2.push(v), {
    exemptFromAcademicHours: true,
    gracePeriodMs: 0,
  });
  assert.equal(underlyingListenerCount, 1);
  assert.equal(getActiveSharedSubscriptionCount(), 1);

  emitFn!('snapshot_v1');
  assert.deepEqual(received1, ['snapshot_v1']);
  assert.deepEqual(received2, ['snapshot_v1']);

  const u3 = createSharedSubscription('test:cal', factory, (v) => received3.push(v), {
    exemptFromAcademicHours: true,
    gracePeriodMs: 0,
  });
  assert.equal(underlyingListenerCount, 1);
  assert.deepEqual(received3, ['snapshot_v1']);

  u1();
  u2();
  assert.equal(teardownCount, 0);
  u3();
  assert.equal(teardownCount, 1);
  assert.equal(getActiveSharedSubscriptionCount(), 0);
});

test('Scenario 16: 10-section scale benchmark captures idle vs due-section read metrics and validates selective cache/plan invalidation', async () => {
  const memDb = new InstrumentedMemoryFirestore();
  memDb.seed('academicCalendarSettings', 'default', {
    timezone: 'Asia/Karachi',
    weeklyOffDays: ['Saturday', 'Sunday'],
    defaultWorkingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    updatedAt: '2026-11-29T00:00:00Z',
  });

  for (let i = 1; i <= 10; i++) {
    const secId = `sec_${i}`;
    const classLabel = `BSCS 3S${i}`;
    memDb.seed('sections', secId, {
      id: secId,
      classId: 'cls_bscs_3',
      className: 'BSCS 3',
      sectionName: `S${i}`,
      name: classLabel,
      status: 'active',
    });
    memDb.seed('schedules', `sched_${i}`, {
      id: `sched_${i}`,
      classId: classLabel,
      sectionId: secId,
      status: 'published',
      items: [
        {
          id: `ent_${i}_1`,
          day: 'mon',
          subjectId: `sub_${i}`,
          subjectName: `Subject ${i}`,
          subjectCode: `CS-30${i}`,
          startTime: i === 1 ? '09:00' : '10:00',
          endTime: i === 1 ? '10:30' : '11:30',
          room: `Room ${100 + i}`,
        },
      ],
    });
    const uid = `stu_s${i}`;
    memDb.seed('users', uid, {
      uid,
      email: `${uid}@awkum.edu.pk`,
      name: `Student ${i}`,
      role: 'student',
      roles: ['student'],
      status: 'active',
      registrationStatus: 'approved',
      sectionId: secId,
      assignedClass: classLabel,
    });
    memDb.seed('studentEnrollments', `enr_s${i}`, {
      studentUid: uid,
      sectionId: secId,
      assignedClass: classLabel,
      status: 'active',
      registrationStatus: 'approved',
    });
    memDb.seed('pushSubscriptions', `sub_s${i}`, {
      uid,
      status: 'active',
      enabled: true,
      subscription: {
        endpoint: `https://push.example.test/sub_s${i}`,
        expirationTime: null,
        keys: { p256dh: `pub_${i}`, auth: `auth_${i}` },
      },
      preferences: { scheduleReminders: true, scheduleAlerts: true, enabled: true },
    });
  }

  const h = createTestHarness({
    existingDb: memDb,
    nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '06:00'),
  });
  await h.controller.rebuildAllDailyPlans('');

  // 1. Measure idle tick across 10 sections
  memDb.resetOpLog();
  h.setNow(MONDAY_DATE, '06:15');
  const idle10 = await h.controller.runSchedulerTick('');
  assert.equal(idle10.jobsCompleted, 0);
  assert.equal(idle10.readMetrics?.queryCount, 1);
  assert.equal(idle10.readMetrics?.docLookupCount, 0);
  assert.equal(idle10.readMetrics?.documentsReturned, 0);
  assert.equal(idle10.readMetrics?.transactionsExecuted, 0);
  assert.equal(idle10.readMetrics?.estimatedBilledReads, 1);

  // 2. Measure 07:30 morning tick when all 10 sections are due
  memDb.resetOpLog();
  h.setNow(MONDAY_DATE, '07:30');
  const morning10 = await h.controller.runSchedulerTick('');
  assert.equal(morning10.jobsCompleted, 10);
  assert.equal(morning10.morningAlertsTriggered, 10);
  assert.equal(h.pushCalls.length, 10);
  assert.equal(memDb.getReadOps('schedules').length, 0);
  assert.equal(memDb.getReadOps('studentEnrollments').length, 0);
  assert.ok(morning10.readMetrics);

  // 3. Measure 08:30 tick when ONLY 1 of 10 sections (09:00 first class) has T-30 due
  memDb.resetOpLog();
  h.pushCalls.length = 0;
  h.setNow(MONDAY_DATE, '08:30');
  const oneDue10 = await h.controller.runSchedulerTick('');
  assert.equal(oneDue10.jobsCompleted, 1);
  assert.equal(oneDue10.pre30AlertsTriggered, 1);
  assert.equal(h.pushCalls.length, 1);
  assert.equal(oneDue10.readMetrics?.duePlansFound, 1);
  assert.equal(memDb.getReadOps('schedules').length, 0);
  assert.equal(memDb.getReadOps('studentEnrollments').length, 0);

  // 4. Verify syncUserPushStateInSectionIndex updates index in targeted reads (0 scans)
  memDb.seed('pushSubscriptions', 'sub_s2', {
    uid: 'stu_s2',
    status: 'unsubscribed',
    unsubscribedAt: '2026-11-29T08:00:00Z',
    enabled: false,
    subscription: {
      endpoint: 'https://push.example.test/sub_s2',
      expirationTime: null,
      keys: { p256dh: 'pub_2', auth: 'auth_2' },
    },
  });
  memDb.resetOpLog();
  const synced = await h.controller.syncUserPushStateInSectionIndex('stu_s2', '');
  assert.equal(synced, true);
  assert.equal(memDb.getReadOps('studentEnrollments').length, 0);
  const idx2 = memDb.readRaw(SECTION_NOTIFICATION_INDEXES_COLLECTION, cleanScheduleClassKey('BSCS 3S2'));
  assert.ok(!idx2?.subscribedUids.includes('stu_s2'));
});

test('Teacher queue advances across sections without repeating student alerts', async () => {
  const h = createTestHarness({ nowMs: karachiDateTimeToEpochMs(MONDAY_DATE, '07:00') });
  await h.controller.rebuildAllDailyPlans('');
  await h.controller.runSchedulerTick('');
  for (const time of ['09:30', '10:30']) {
    h.setNow(MONDAY_DATE, time);
    const result = await h.controller.runSchedulerTick('');
    assert.equal(result.teacherPre30AlertsTriggered, 1);
    assert.equal(result.pre30AlertsTriggered, time === '09:30' ? 1 : 0);
    assert.equal((await h.controller.runSchedulerTick('')).teacherPre30AlertsTriggered, 0);
  }
});
