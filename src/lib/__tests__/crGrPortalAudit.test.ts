import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeGenderTrackAttendanceSession,
  type AttendanceSession,
} from '../attendanceService';
import {
  isAttendanceTrackFinalizedForPdf,
  downloadAttendancePDF,
} from '../pdfReportService';
import {
  enrichScheduleEntriesWithSubjects,
  buildScheduleEntriesDeletionExecutor,
  type ScheduleHistoryRecord,
} from '../scheduleService';
import type { RecurringSchedule, ScheduleOverrideItem } from '../scheduleEngine';

function buildBaseSession(overrides: Partial<AttendanceSession> = {}): AttendanceSession {
  return {
    id: 'bsse_3a_2026_10_15',
    classId: 'BSSE 3A',
    sectionId: 'sec_bsse_3a',
    date: '2026-10-15',
    displayDate: 'Oct 15, 2026',
    dayOfWeek: 'Thu',
    recordedByUid: 'cr_uid_1',
    recordedByName: 'Ali Raza',
    recordedByEmail: 'ali@awkum.edu.pk',
    totalEnrolled: 2,
    presentCount: 1,
    absentCount: 0,
    unmarkedCount: 1,
    attendancePercentage: 100,
    finalized: true,
    finalizedAt: '2026-10-15T10:00:00.000Z',
    records: {
      'BSSE-001': {
        studentId: 'stu_m1',
        rollNumber: 'BSSE-001',
        studentName: 'Hamza Khan',
        gender: 'male',
        status: 'present',
      },
      'BSSE-002': {
        studentId: 'stu_m2',
        rollNumber: 'BSSE-002',
        studentName: 'Bilal Ahmed',
        gender: 'male',
        status: 'unmarked',
      },
    },
    pdfReportStatus: 'pending',
    ...overrides,
  };
}

test('mergeGenderTrackAttendanceSession keeps unmarked students as unmarked and calculates rate over marked students', () => {
  const crSubmit = buildBaseSession();
  const res = mergeGenderTrackAttendanceSession(null, crSubmit, crSubmit.id, {
    genderScope: 'male',
    representativeRole: 'cr',
    hasOppositeGender: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.session.records['BSSE-001'].status, 'present');
  assert.equal(res.session.records['BSSE-002'].status, 'unmarked');
  assert.equal(res.session.maleTrack?.presentCount, 1);
  assert.equal(res.session.maleTrack?.absentCount, 0);
  assert.equal(res.session.maleTrack?.unmarkedCount, 1);
  assert.equal(res.session.maleTrack?.attendancePercentage, 100);
  // GR track is still pending when hasOppositeGender is true
  assert.equal(res.session.femaleTrack?.finalized ?? false, false);
  assert.equal(res.session.finalized, false);
});

test('mergeGenderTrackAttendanceSession merges GR and CR submissions without overwriting opposite gender track and blocks duplicate finalization', () => {
  const crSession = buildBaseSession();
  const firstCR = mergeGenderTrackAttendanceSession(null, crSession, crSession.id, {
    genderScope: 'male',
    representativeRole: 'cr',
    hasOppositeGender: true,
  });
  assert.equal(firstCR.ok, true);

  // Duplicate non-correction CR save must be rejected cleanly
  const dupCR = mergeGenderTrackAttendanceSession(firstCR.session, crSession, crSession.id, {
    genderScope: 'male',
    representativeRole: 'cr',
    hasOppositeGender: true,
  });
  assert.equal(dupCR.ok, false);

  // GR submits female track onto same daily document
  const grSession = buildBaseSession({
    recordedByUid: 'gr_uid_1',
    recordedByName: 'Ayesha Noor',
    recordedByEmail: 'ayesha@awkum.edu.pk',
    totalEnrolled: 2,
    presentCount: 1,
    absentCount: 1,
    unmarkedCount: 0,
    attendancePercentage: 50,
    records: {
      'BSSE-101': {
        studentId: 'stu_f1',
        rollNumber: 'BSSE-101',
        studentName: 'Ayesha Noor',
        gender: 'female',
        status: 'present',
      },
      'BSSE-102': {
        studentId: 'stu_f2',
        rollNumber: 'BSSE-102',
        studentName: 'Sana Tariq',
        gender: 'female',
        status: 'absent',
      },
    },
  });

  const mergedGR = mergeGenderTrackAttendanceSession(firstCR.session, grSession, crSession.id, {
    genderScope: 'female',
    representativeRole: 'gr',
    hasOppositeGender: true,
  });

  assert.equal(mergedGR.ok, true);
  assert.equal(mergedGR.session.records['BSSE-001'].status, 'present');
  assert.equal(mergedGR.session.records['BSSE-002'].status, 'unmarked');
  assert.equal(mergedGR.session.records['BSSE-101'].status, 'present');
  assert.equal(mergedGR.session.records['BSSE-102'].status, 'absent');
  assert.equal(mergedGR.session.maleTrack?.finalized, true);
  assert.equal(mergedGR.session.femaleTrack?.finalized, true);
  assert.equal(mergedGR.session.finalized, true);
  assert.equal(mergedGR.session.presentCount, 2);
  assert.equal(mergedGR.session.absentCount, 1);
  // 2 present out of 3 marked (BSSE-002 unmarked excluded from denominator) => 67%
  assert.equal(mergedGR.session.attendancePercentage, 67);
});

test('isAttendanceTrackFinalizedForPdf and downloadAttendancePDF block pending tracks cleanly', () => {
  const onlyMaleFinalized = buildBaseSession({
    finalized: false,
    maleTrack: {
      finalized: true,
      finalizedAt: '2026-10-15T10:00:00.000Z',
      finalizedByUid: 'cr_uid_1',
      finalizedByName: 'Ali Raza',
      finalizedByEmail: 'ali@awkum.edu.pk',
      representativeRole: 'cr',
      totalEnrolled: 2,
      presentCount: 1,
      absentCount: 0,
      unmarkedCount: 1,
      attendancePercentage: 100,
    },
    femaleTrack: {
      finalized: false,
      finalizedAt: '',
      totalEnrolled: 2,
      presentCount: 0,
      absentCount: 0,
      unmarkedCount: 2,
      attendancePercentage: 0,
    },
  });

  assert.equal(
    isAttendanceTrackFinalizedForPdf(onlyMaleFinalized, {
      representativeMode: 'cr',
      genderScope: 'male',
    }),
    true
  );
  assert.equal(
    isAttendanceTrackFinalizedForPdf(onlyMaleFinalized, {
      representativeMode: 'gr',
      genderScope: 'female',
    }),
    false
  );
  assert.equal(
    downloadAttendancePDF(onlyMaleFinalized, {
      representativeMode: 'gr',
      genderScope: 'female',
    }),
    false
  );
});

test('enrichScheduleEntriesWithSubjects syncs assigned teachers and clears removed faculty', () => {
  const staleEntries = [
    {
      id: 'entry_mon_1',
      day: 'mon' as const,
      startTime: '09:00 AM',
      endTime: '10:25 AM',
      subjectId: 'subj_cs301',
      subjectName: 'Software Engineering',
      subjectCode: 'CS-301',
      room: 'Room 204',
    },
    {
      id: 'entry_tue_1',
      day: 'tue' as const,
      startTime: '10:30 AM',
      endTime: '12:00 PM',
      subjectId: 'subj_cs302',
      subjectName: 'Operating Systems',
      subjectCode: 'CS-302',
      teacherName: 'Old Faculty',
      teacherUid: 'old_uid',
      room: 'Lab 1',
    },
  ];

  const subjects = [
    {
      id: 'subj_cs301',
      name: 'Software Engineering',
      code: 'CS-301',
      assignedTeacher: 'Dr. Kamran Siddiqui',
      teacherUid: 't_kamran',
      teacherEmail: 'kamran@awkum.edu.pk',
      status: 'Active',
    },
    {
      id: 'subj_cs302',
      name: 'Operating Systems',
      code: 'CS-302',
      assignedTeacher: '',
      status: 'Unassigned',
    },
  ];

  const res = enrichScheduleEntriesWithSubjects(staleEntries, subjects);
  assert.equal(res.updatedCount, 2);
  assert.equal(res.items[0].teacherName, 'Dr. Kamran Siddiqui');
  assert.equal(res.items[0].teacherUid, 't_kamran');
  assert.equal(res.items[1].teacherName, undefined);
  assert.equal(res.items[1].teacherUid, undefined);
});

test('buildScheduleEntriesDeletionExecutor preserves sectionId, semester, and GR role in version history', async () => {
  const savedHistories: ScheduleHistoryRecord[] = [];
  let savedPublished: RecurringSchedule | null = {
    id: 'schedule_bsse_3a',
    classId: 'BSSE 3A',
    assignedClass: 'BSSE 3A',
    sectionId: 'sec_bsse_3a',
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2027-01-31',
    status: 'published',
    publishedVersion: 2,
    items: [
      {
        id: 'e1',
        day: 'mon',
        startTime: '09:00 AM',
        endTime: '10:30 AM',
        subjectId: 'subj_1',
        subjectName: 'Algorithms',
      },
      {
        id: 'e2',
        day: 'tue',
        startTime: '11:00 AM',
        endTime: '12:30 PM',
        subjectId: 'subj_2',
        subjectName: 'Databases',
      },
    ],
  };

  const deletedOverrides: string[] = [];
  const executor = buildScheduleEntriesDeletionExecutor({
    getPublishedSchedule: async () => savedPublished,
    saveDraftDocument: async () => {},
    savePublishedDocument: async (_id, pub) => {
      savedPublished = pub;
    },
    saveHistoryDocument: async (_id, hist) => {
      savedHistories.push(hist);
    },
    listClassOverrides: async () => [
      {
        id: 'ov_e1',
        classId: 'BSSE 3A',
        date: '2026-10-19',
        entryId: 'e1',
        type: 'cancelled',
      } as ScheduleOverrideItem,
    ],
    deleteOverrideDocument: async (ovId) => {
      deletedOverrides.push(ovId);
    },
    recordAudit: async () => {},
    now: () => '2026-10-15T12:00:00.000Z',
  });

  const result = await executor({
    workingDraft: {
      ...savedPublished!,
      id: 'draft_bsse_3a',
      status: 'draft',
    },
    entryIdsToDelete: ['e1'],
    crUser: {
      uid: 'gr_uid_1',
      email: 'ayesha@awkum.edu.pk',
      name: 'Ayesha Noor',
      role: 'gr',
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.publishedSynced, true);
  assert.equal(result.removedOverridesCount, 1);
  assert.deepEqual(deletedOverrides, ['ov_e1']);
  assert.equal(savedHistories.length, 1);
  assert.equal(savedHistories[0].sectionId, 'sec_bsse_3a');
  assert.equal(savedHistories[0].semester, 'Fall 2026');
  assert.equal(savedHistories[0].publishedBy.role, 'gr');
  assert.equal(savedPublished?.items.length, 1);
});
