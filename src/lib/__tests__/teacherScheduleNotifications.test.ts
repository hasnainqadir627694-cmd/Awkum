import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS,
  evaluateTeacherScheduleAlertWindows,
  formatRepresentativeNotifyTeacherPayload,
  formatTeacherMorningSummaryNotification,
  formatTeacherPreClass30MinNotification,
} from '../notificationPolicy';
import { createScheduleNotificationController } from '../../server/scheduleNotificationHandler';
import type { PushDbAdapter } from '../../server/pushNotificationHandler';
import type { RecurringSchedule } from '../scheduleEngine';

function createMemoryDb(): {
  db: PushDbAdapter;
  store: Map<string, Map<string, Record<string, any>>>;
} {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const ensureCol = (col: string) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col)!;
  };
  const db: PushDbAdapter = {
    async getDoc(collection, docId) {
      return ensureCol(collection).get(docId) ?? null;
    },
    async listDocs(collection) {
      return Array.from(ensureCol(collection).entries()).map(([id, data]) => ({ id, data }));
    },
    async setDoc(collection, docId, data) {
      ensureCol(collection).set(docId, { ...data });
    },
    async addDoc(collection, data) {
      const id = `${collection}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      ensureCol(collection).set(id, { ...data, id });
      return id;
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction(_idToken, fn) {
      return fn({
        async getDoc(collection, docId) {
          return ensureCol(collection).get(docId) ?? null;
        },
        async setDoc(collection, docId, data) {
          ensureCol(collection).set(docId, { ...data });
        },
        async listDocs(collection) {
          return Array.from(ensureCol(collection).entries()).map(([id, data]) => ({ id, data }));
        },
        async addDoc(collection, data) {
          const id = `${collection}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          ensureCol(collection).set(id, { ...data, id });
          return id;
        },
        async findInvitationByCode() {
          return null;
        },
      });
    },
    async deleteDoc(collection, docId) {
      ensureCol(collection).delete(docId);
    },
  };
  return { db, store };
}

function pktIso(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+05:00`);
}

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  }

  console.log('\nRunning Teacher Schedule Notifications & CR/GR Notify Teacher Tests...');

  // Monday = 2026-06-08
  const scheduleSecA: RecurringSchedule = {
    id: 'schedule_bsse_section_a',
    classId: 'BSSE - Section A',
    status: 'published',
    items: [
      {
        id: 'slot_a1',
        day: 'Mon',
        startTime: '09:00',
        endTime: '10:30',
        subjectId: 'subj_dsa_a',
        subjectName: 'Data Structures',
        subjectCode: 'CS-201',
        room: 'Room 204',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Tariq Mehmood',
        teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      },
      {
        id: 'slot_a2',
        day: 'Tue',
        startTime: '10:00',
        endTime: '11:30',
        subjectId: 'subj_os_a',
        subjectName: 'Operating Systems',
        subjectCode: 'CS-301',
        room: 'Lab 2',
        teacherUid: 'teacher-2',
        teacherName: 'Dr. Sana Khan',
        teacherEmail: 'sana.khan@awkum.edu.pk',
      },
    ],
  };

  const scheduleSecB: RecurringSchedule = {
    id: 'schedule_bsse_section_b',
    classId: 'BSSE - Section B',
    status: 'published',
    items: [
      {
        id: 'slot_b1',
        day: 'Mon',
        startTime: '11:30',
        endTime: '13:00',
        subjectId: 'subj_dsa_b',
        subjectName: 'Data Structures',
        subjectCode: 'CS-201',
        room: 'Hall 3',
        teacherUid: 'teacher-1',
        teacherName: 'Dr. Tariq Mehmood',
        teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      },
    ],
  };

  await test('1. Teacher 7:30 AM PKT summary triggers on class day across multi-section schedule', () => {
    const eval732 = evaluateTeacherScheduleAlertWindows({
      teacherUid: 'teacher-1',
      teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      schedules: [scheduleSecA, scheduleSecB],
      nowMs: pktIso('2026-06-08', '07:32'),
    });

    assert.equal(eval732.hasClassesToday, true);
    assert.equal(eval732.activeCount, 2);
    assert.equal(eval732.morningWindowActive, true);
    assert.equal(eval732.duePre30Classes.length, 0);
    assert.ok(eval732.morningPayload?.body.includes('2 classes today'));
    assert.ok(eval732.morningPayload?.body.includes('CS-201 Data Structures'));
    assert.ok(eval732.morningPayload?.body.includes('BSSE - Section A'));
    assert.ok(eval732.morningPayload?.body.includes('09:00 AM'));
    assert.ok(eval732.morningPayload?.body.includes('Room 204'));

    // Before 7:30 AM PKT (including 07:05 / 07:29) should NOT be active
    const eval729 = evaluateTeacherScheduleAlertWindows({
      teacherUid: 'teacher-1',
      teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      schedules: [scheduleSecA, scheduleSecB],
      nowMs: pktIso('2026-06-08', '07:29'),
    });
    assert.equal(eval729.morningWindowActive, false);
  });

  await test('2. Zero-class day stays completely silent for teacher (no 7:30 AM summary or T-30m)', () => {
    // Tuesday 2026-06-09 -> teacher-1 has 0 classes (only teacher-2 teaches)
    const evalNoClass = evaluateTeacherScheduleAlertWindows({
      teacherUid: 'teacher-1',
      teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      schedules: [scheduleSecA, scheduleSecB],
      nowMs: pktIso('2026-06-09', '07:35'),
    });

    assert.equal(evalNoClass.hasClassesToday, false);
    assert.equal(evalNoClass.activeCount, 0);
    assert.equal(evalNoClass.morningWindowActive, false);
    assert.equal(evalNoClass.duePre30Classes.length, 0);
  });

  await test('3. 30-min pre-class alert triggers ONLY for teacher first valid class and recalculates when first class is cancelled', () => {
    // 08:30 AM PKT -> 30 min before Class 1 (09:00 Section A)
    const evalClass1 = evaluateTeacherScheduleAlertWindows({
      teacherUid: 'teacher-1',
      teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      schedules: [scheduleSecA, scheduleSecB],
      nowMs: pktIso('2026-06-08', '08:30'),
    });
    assert.equal(evalClass1.duePre30Classes.length, 1);
    assert.equal(evalClass1.duePre30Classes[0].occurrence.entryId, 'slot_a1');
    assert.equal(evalClass1.duePre30Classes[0].pre30Payload.title, 'CS-201 Data Structures in 30 min');
    assert.equal(
      evalClass1.duePre30Classes[0].pre30Payload.body,
      'BSSE - Section A · 09:00 AM · Room 204'
    );

    // 11:00 AM PKT -> 30 min before Class 2 (11:30 Section B), but Class 1 was NOT cancelled -> NO T-30m alert!
    const evalClass2Skipped = evaluateTeacherScheduleAlertWindows({
      teacherUid: 'teacher-1',
      teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      schedules: [scheduleSecA, scheduleSecB],
      nowMs: pktIso('2026-06-08', '11:00'),
    });
    assert.equal(evalClass2Skipped.duePre30Classes.length, 0);
    assert.equal(evalClass2Skipped.pre30WindowActive, false);

    // Cancel Class 1 -> Class 2 (11:30 Section B) becomes the first valid class and triggers at 11:00 AM!
    const evalPromotedClass2 = evaluateTeacherScheduleAlertWindows({
      teacherUid: 'teacher-1',
      teacherEmail: 'tariq.mehmood@awkum.edu.pk',
      schedules: [scheduleSecA, scheduleSecB],
      overridesByClassKey: {
        bsse___section_a: [
          {
            id: 'ov_a1',
            classId: 'BSSE - Section A',
            date: '2026-06-08',
            entryId: 'slot_a1',
            type: 'cancelled',
          },
        ],
      },
      nowMs: pktIso('2026-06-08', '11:00'),
    });
    assert.equal(evalPromotedClass2.duePre30Classes.length, 1);
    assert.equal(evalPromotedClass2.duePre30Classes[0].occurrence.entryId, 'slot_b1');
    assert.equal(
      evalPromotedClass2.duePre30Classes[0].pre30Payload.body,
      'BSSE - Section B · 11:30 AM · Hall 3'
    );
    assert.equal(evalPromotedClass2.cancelledCount, 1);
  });

  await test('4. Scheduler tick dispatches teacher 7:30 AM & first-valid-class-only T-30m alerts idempotently', async () => {
    const { db, store } = createMemoryDb();
    await db.setDoc('schedules', scheduleSecA.id, scheduleSecA as any, '');
    await db.setDoc('schedules', scheduleSecB.id, scheduleSecB as any, '');
    await db.setDoc(
      'users',
      'teacher-1',
      {
        uid: 'teacher-1',
        email: 'tariq.mehmood@awkum.edu.pk',
        name: 'Dr. Tariq Mehmood',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
      },
      ''
    );

    let mockNow = pktIso('2026-06-08', '07:35');
    const controller = createScheduleNotificationController({
      authenticate: async () => null,
      db,
      now: () => mockNow,
      cronSecret: 'test-secret',
    });

    const tick1 = await controller.runSchedulerTick('');
    assert.equal(tick1.teacherMorningAlertsTriggered, 1);
    assert.equal(tick1.teacherPre30AlertsTriggered, 0);

    // Repeat tick at 07:36 -> idempotent, zero duplicate alerts
    mockNow = pktIso('2026-06-08', '07:36');
    const tick2 = await controller.runSchedulerTick('');
    assert.equal(tick2.teacherMorningAlertsTriggered, 0);

    // Advance to 08:30 PKT -> fires Class 1 T-30m (first valid class)
    mockNow = pktIso('2026-06-08', '08:30');
    const tick3 = await controller.runSchedulerTick('');
    assert.equal(tick3.teacherPre30AlertsTriggered, 1);

    // Advance to 11:00 PKT -> Class 2 does NOT trigger T-30m
    mockNow = pktIso('2026-06-08', '11:00');
    const tick4 = await controller.runSchedulerTick('');
    assert.equal(tick4.teacherPre30AlertsTriggered, 0);

    const teacherNotifs = Array.from(store.get('notifications')?.values() || []).filter(
      (n) => n.recipientUid === 'teacher-1'
    );
    assert.equal(teacherNotifs.length, 2); // 1 morning + 1 first-class T-30m
    assert.ok(teacherNotifs.some((n) => n.eventType === 'teacher_schedule_morning_summary'));
    assert.equal(
      teacherNotifs.filter((n) => n.eventType === 'teacher_class_reminder_30m').length,
      1
    );
  });

  await test('5. CR & GR one-click Notify Teacher resolves real teacher UID, tags CR/GR, enforces 5m cooldown & RBAC', async () => {
    const { db, store } = createMemoryDb();
    await db.setDoc('schedules', scheduleSecA.id, scheduleSecA as any, '');
    await db.setDoc(
      'users',
      'teacher-1',
      {
        uid: 'teacher-1',
        email: 'tariq.mehmood@awkum.edu.pk',
        name: 'Dr. Tariq Mehmood',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
      },
      ''
    );
    await db.setDoc(
      'users',
      'cr-sec-a',
      {
        uid: 'cr-sec-a',
        email: 'bilal.cr@awkum.edu.pk',
        name: 'Bilal Ahmad',
        role: 'student',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        assignedClass: 'BSSE - Section A',
        sectionId: 'sec_a',
        status: 'active',
      },
      ''
    );
    await db.setDoc(
      'users',
      'gr-sec-a',
      {
        uid: 'gr-sec-a',
        email: 'ayesha.gr@awkum.edu.pk',
        name: 'Ayesha Noor',
        role: 'student',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        assignedClass: 'BSSE - Section A',
        sectionId: 'sec_a',
        status: 'active',
      },
      ''
    );
    await db.setDoc(
      'users',
      'student-plain',
      {
        uid: 'student-plain',
        email: 'plain.student@awkum.edu.pk',
        name: 'Usman Ali',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSSE - Section A',
        sectionId: 'sec_a',
        status: 'active',
      },
      ''
    );

    let mockNow = pktIso('2026-06-08', '08:50');
    let activeCaller: { uid: string; email: string; name: string; idToken: string } | null = null;

    const controller = createScheduleNotificationController({
      authenticate: async () => activeCaller,
      db,
      now: () => mockNow,
      cronSecret: 'test-cron-secret',
    });

    const app = express();
    app.use(express.json());
    app.use('/api/notifications', controller.router);
    const server = app.listen(0);
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // A. Unauthorized plain student -> 403 FORBIDDEN
      activeCaller = {
        uid: 'student-plain',
        email: 'plain.student@awkum.edu.pk',
        name: 'Usman Ali',
        idToken: 'tok-student',
      };
      const resStudent = await fetch(`${baseUrl}/api/notifications/notify-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedClass: 'BSSE - Section A',
          entryId: 'slot_a1',
          subjectId: 'subj_dsa_a',
          subjectName: 'Data Structures',
        }),
      });
      assert.equal(resStudent.status, 403);

      // B. Wrong-section CR -> 403 SECTION_SCOPE_MISMATCH
      activeCaller = {
        uid: 'cr-sec-a',
        email: 'bilal.cr@awkum.edu.pk',
        name: 'Bilal Ahmad',
        idToken: 'tok-cr',
      };
      const resWrongSec = await fetch(`${baseUrl}/api/notifications/notify-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedClass: 'BSSE - Section B',
          entryId: 'slot_b1',
          subjectName: 'Data Structures',
        }),
      });
      assert.equal(resWrongSec.status, 403);

      // C. Authorized CR sends one-click reminder (WITHOUT passing teacherEmail/teacherUid -> server resolves authoritatively!)
      const resCR = await fetch(`${baseUrl}/api/notifications/notify-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedClass: 'BSSE - Section A',
          sectionId: 'sec_a',
          representativeMode: 'cr',
          entryId: 'slot_a1',
          subjectId: 'subj_dsa_a',
          subjectName: 'Data Structures',
          displayTime: '9:00 AM - 10:30 AM',
          room: 'Room 204',
        }),
      });
      assert.equal(resCR.status, 200);
      const bodyCR = await resCR.json();
      assert.equal(bodyCR.success, true);
      assert.equal(bodyCR.teacherUid, 'teacher-1');
      assert.equal(bodyCR.teacherEmail, 'tariq.mehmood@awkum.edu.pk');
      assert.equal(bodyCR.senderRole, 'cr');
      assert.equal(bodyCR.cooldownSeconds, CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS);

      const notifCR = store.get('notifications')?.get(bodyCR.notificationId);
      assert.ok(notifCR);
      assert.equal(notifCR.recipientUid, 'teacher-1');
      assert.equal(notifCR.eventType, 'cr_gr_class_reminder');
      assert.equal(notifCR.senderRole, 'cr');
      assert.ok(notifCR.title.includes('CR Class Reminder'));
      assert.ok(notifCR.message.includes('CR Bilal Ahmad'));
      assert.ok(notifCR.message.includes('BSSE - Section A'));
      assert.ok(notifCR.message.includes('Room 204'));

      // D. Repeat tap 60 seconds later -> 429 COOLDOWN_ACTIVE
      mockNow += 60 * 1000;
      const resCooldown = await fetch(`${baseUrl}/api/notifications/notify-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedClass: 'BSSE - Section A',
          sectionId: 'sec_a',
          representativeMode: 'cr',
          entryId: 'slot_a1',
          subjectName: 'Data Structures',
        }),
      });
      assert.equal(resCooldown.status, 429);
      const bodyCooldown = await resCooldown.json();
      assert.equal(bodyCooldown.code, 'COOLDOWN_ACTIVE');
      assert.ok(bodyCooldown.retryAfterSeconds >= 239 && bodyCooldown.retryAfterSeconds <= 241);

      // E. After 5 full minutes, GR can send reminder and it is tagged GR!
      mockNow += 245 * 1000;
      activeCaller = {
        uid: 'gr-sec-a',
        email: 'ayesha.gr@awkum.edu.pk',
        name: 'Ayesha Noor',
        idToken: 'tok-gr',
      };
      const resGR = await fetch(`${baseUrl}/api/notifications/notify-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedClass: 'BSSE - Section A',
          sectionId: 'sec_a',
          representativeMode: 'gr',
          entryId: 'slot_a1',
          subjectId: 'subj_dsa_a',
          subjectName: 'Data Structures',
          displayTime: '9:00 AM - 10:30 AM',
          room: 'Room 204',
        }),
      });
      assert.equal(resGR.status, 200);
      const bodyGR = await resGR.json();
      assert.equal(bodyGR.senderRole, 'gr');
      const notifGR = store.get('notifications')?.get(bodyGR.notificationId);
      assert.ok(notifGR);
      assert.ok(notifGR.title.includes('GR Class Reminder'));
      assert.ok(notifGR.message.includes('GR Ayesha Noor'));

      // F. Unassigned class with no linked teacher -> 422 TEACHER_NOT_ASSIGNED (no fake email!)
      const resUnassigned = await fetch(`${baseUrl}/api/notifications/notify-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedClass: 'BSSE - Section A',
          sectionId: 'sec_a',
          representativeMode: 'gr',
          entryId: 'slot_unknown',
          subjectName: 'Unassigned Elective',
        }),
      });
      assert.equal(resUnassigned.status, 422);
      const bodyUnassigned = await resUnassigned.json();
      assert.equal(bodyUnassigned.code, 'TEACHER_NOT_ASSIGNED');

      // G. Teacher-sync rejects plain student with 403 and succeeds idempotently for teacher-1
      activeCaller = {
        uid: 'student-plain',
        email: 'plain.student@awkum.edu.pk',
        name: 'Usman Ali',
        idToken: 'tok-student',
      };
      const resStudentSync = await fetch(`${baseUrl}/api/notifications/teacher-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(resStudentSync.status, 403);

      activeCaller = {
        uid: 'teacher-1',
        email: 'tariq.mehmood@awkum.edu.pk',
        name: 'Dr. Tariq Mehmood',
        idToken: 'tok-teacher',
      };
      mockNow = pktIso('2026-06-08', '08:30');
      const resTeacherSync1 = await fetch(`${baseUrl}/api/notifications/teacher-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(resTeacherSync1.status, 200);
      const sync1 = await resTeacherSync1.json();
      assert.equal(sync1.pushDispatchedBySync, false);
      assert.equal(sync1.authoritativeScheduler, 'external_cron_job');
      assert.equal(sync1.pre30TriggeredCount, 0);

      // Authoritative scheduler tick starting at 08:30 AM (missed 07:30 AM) coalesces morning + T-30m into one combined alert
      const tickRes = await fetch(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'test-cron-secret' },
        body: JSON.stringify({}),
      });
      assert.equal(tickRes.status, 200);
      const tickBody = await tickRes.json();
      assert.equal(tickBody.teacherCombinedAlertsTriggered, 1);
      assert.equal(tickBody.teacherMorningAlertsTriggered, 0);
      assert.equal(tickBody.teacherPre30AlertsTriggered, 0);

      const resTeacherSync2 = await fetch(`${baseUrl}/api/notifications/teacher-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const sync2 = await resTeacherSync2.json();
      assert.equal(sync2.pushDispatchedBySync, false);
      assert.equal(sync2.pre30TriggeredCount, 0);
      assert.equal(sync2.pre30AlreadySentCount, 1);
    } finally {
      server.close();
    }
  });

  await test('6. Minimal template formatting and Firestore security rules contract', () => {
    const single = formatTeacherMorningSummaryNotification({
      activeCount: 1,
      firstSubjectName: 'Compiler Construction',
      firstSubjectCode: 'CS-401',
      firstSectionLabel: 'BSCS - Section B',
      firstStartTime: '08:30',
      firstRoom: 'Lab 4',
    });
    assert.equal(single.title, "Today's Teaching Schedule");
    assert.equal(
      single.body,
      '1 class today · CS-401 Compiler Construction (BSCS - Section B) at 08:30 AM, Lab 4'
    );

    const pre30 = formatTeacherPreClass30MinNotification({
      subjectName: 'Compiler Construction',
      subjectCode: 'CS-401',
      sectionLabel: 'BSCS - Section B',
      startTime: '08:30',
      room: 'Lab 4',
    });
    assert.equal(pre30.title, 'CS-401 Compiler Construction in 30 min');
    assert.equal(pre30.body, 'BSCS - Section B · 08:30 AM · Lab 4');

    const rep = formatRepresentativeNotifyTeacherPayload({
      senderRole: 'gr',
      senderName: 'Ayesha',
      subjectName: 'AI',
      sectionLabel: 'BSSE - Section A',
      displayTime: '10:00',
      room: 'Room 102',
    });
    assert.equal(rep.title, 'GR Class Reminder · AI');
    assert.equal(rep.body, 'GR Ayesha reminded you · BSSE - Section A · 10:00 AM · Room 102');

    const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.ok(rulesText.includes("'teacher_morning_summary'"));
    assert.ok(rulesText.includes("'teacher_pre_30m_class'"));
    assert.ok(rulesText.includes("'teacher_morning_and_pre_30m_combined'"));
    assert.ok(rulesText.includes("'morning_and_pre_30m_combined'"));
    assert.ok(rulesText.includes('match /teacherAlerts/{alertId}'));
    assert.ok(rulesText.includes('match /teacherReminderCooldowns/{cooldownId}'));
  });

  console.log(`\nAll ${passed} teacher schedule & CR/GR notification tests passed!\n`);
}

runTests().catch((err) => {
  console.error('\nTest failure:', err);
  process.exit(1);
});
