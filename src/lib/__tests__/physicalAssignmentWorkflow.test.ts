import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveAssignmentSubmissionMode,
  isOnlineSubmissionAllowed,
  isPhysicalAssignment,
  canSwitchAssignmentSubmissionMode,
  validatePhysicalMarkInput,
  buildPhysicalSubmissionDocId,
  computePhysicalGradingSummary,
  buildPhysicalFinalizationRecords,
  resolveStudentAssignmentViewState,
  getStudentGradingKey,
  buildKarachiDeadlineIso,
  resolveAssignmentDeadlineEpoch,
  canStudentSubmitOnlineAssignment,
} from '../assignmentSubmissionPolicy';
import type { ClassStudentItem } from '../../data/classRosterData';
import type { TeacherSubmissionItem } from '../teacherService';

const SAMPLE_ROSTER: ClassStudentItem[] = [
  {
    id: 'uid-ali',
    uid: 'uid-ali',
    rollNumber: '26SE1001',
    name: 'Ali Khan',
    fatherName: 'Tariq Khan',
    email: 'ali@awkum.edu.pk',
    class: 'BSSE B',
    status: 'active',
  },
  {
    id: 'uid-sara',
    uid: 'uid-sara',
    rollNumber: '26SE1002',
    name: 'Sara Ahmed',
    fatherName: 'Kamran Ahmed',
    email: 'sara@awkum.edu.pk',
    class: 'BSSE B',
    status: 'active',
  },
  {
    id: 'uid-bilal',
    uid: 'uid-bilal',
    rollNumber: '26SE1003',
    name: 'Bilal Shah',
    fatherName: 'Nadeem Shah',
    email: 'bilal@awkum.edu.pk',
    class: 'BSSE B',
    status: 'active',
  },
];

describe('Teacher Assignment Submission Mode & Physical Copy Workflow', () => {
  it('defaults legacy assignments without submissionMode fields to online mode', () => {
    assert.equal(resolveAssignmentSubmissionMode({}), 'online');
    assert.equal(isOnlineSubmissionAllowed({}), true);
    assert.equal(isPhysicalAssignment({}), false);

    assert.equal(resolveAssignmentSubmissionMode({ allowOnlineSubmission: false }), 'physical');
    assert.equal(isOnlineSubmissionAllowed({ allowOnlineSubmission: false }), false);
    assert.equal(isPhysicalAssignment({ submissionMode: 'physical' }), true);
  });

  it('allows switching between online and physical mode ONLY while zero online submissions exist', () => {
    const onlineAsg = { submissionMode: 'online' as const, allowOnlineSubmission: true, resultsFinalized: false };

    const zeroSubs = canSwitchAssignmentSubmissionMode(onlineAsg, []);
    assert.equal(zeroSubs.allowed, true);
    assert.equal(zeroSubs.onlineSubmissionCount, 0);

    const oneOnlineSub: TeacherSubmissionItem[] = [
      {
        id: 'sub-1',
        assignmentId: 'asg-1',
        studentId: '26SE1001',
        studentName: 'Ali Khan',
        submissionType: 'online',
        status: 'submitted',
      },
    ];
    const blockedOnline = canSwitchAssignmentSubmissionMode(onlineAsg, oneOnlineSub);
    assert.equal(blockedOnline.allowed, false);
    assert.equal(blockedOnline.onlineSubmissionCount, 1);

    // Physical assignment finalized cannot switch back to online
    const finalizedPhysical = {
      submissionMode: 'physical' as const,
      allowOnlineSubmission: false,
      resultsFinalized: true,
    };
    const blockedFinalized = canSwitchAssignmentSubmissionMode(finalizedPhysical, []);
    assert.equal(blockedFinalized.allowed, false);
  });

  it('validates physical marks input strictly against [0, totalMarks]', () => {
    assert.deepEqual(validatePhysicalMarkInput('', 20), {
      isEmpty: true,
      valid: true,
      numericValue: null,
    });
    assert.deepEqual(validatePhysicalMarkInput('0', 20), {
      isEmpty: false,
      valid: true,
      numericValue: 0,
    });
    assert.deepEqual(validatePhysicalMarkInput('17.5', 20), {
      isEmpty: false,
      valid: true,
      numericValue: 17.5,
    });
    assert.equal(validatePhysicalMarkInput('-1', 20).valid, false);
    assert.equal(validatePhysicalMarkInput('21', 20).valid, false);
    assert.equal(validatePhysicalMarkInput('abc', 20).valid, false);
  });

  it('keeps unmarked students pending during draft grading without prematurely assigning zero', () => {
    const aliKey = getStudentGradingKey(SAMPLE_ROSTER[0]);
    const summary = computePhysicalGradingSummary({
      assignmentId: 'asg-phys-1',
      eligibleRoster: SAMPLE_ROSTER,
      submissions: [],
      draftMarksMap: { [aliKey]: '18' },
      maxMarks: 20,
      resultsFinalized: false,
    });

    assert.equal(summary.totalEligible, 3);
    assert.equal(summary.markedCount, 1);
    assert.equal(summary.unmarkedCount, 2);
    assert.equal(summary.autoZeroCount, 0);
    assert.equal(summary.averageMarks, 18);
    assert.equal(summary.highestMark, 18);
    assert.equal(summary.hasUnsavedChanges, true);
    assert.equal(summary.hasValidationErrors, false);
  });

  it('assigns 0 marks automatically to unmarked students on Finalize & Publish while honoring explicit 0 marks', () => {
    const aliKey = getStudentGradingKey(SAMPLE_ROSTER[0]);
    const saraKey = getStudentGradingKey(SAMPLE_ROSTER[1]);

    const result = buildPhysicalFinalizationRecords({
      assignment: {
        id: 'asg-phys-1',
        title: 'Lab Sheet 03',
        subjectId: 'subj-pf',
        subjectName: 'Programming Fundamentals',
        totalMarks: 20,
      },
      eligibleRoster: SAMPLE_ROSTER,
      submissions: [],
      draftMarksMap: {
        [aliKey]: '16.5',
        [saraKey]: '0', // Explicitly handed in hardcopy that earned 0
        // Bilal left blank -> auto-zero Not Submitted
      },
      teacherName: 'Dr. Kamran',
      teacherEmail: 'kamran@awkum.edu.pk',
      nowIso: '2026-11-24T12:00:00.000Z',
    });

    assert.equal(result.validationErrors.length, 0);
    assert.equal(result.markedCount, 2);
    assert.equal(result.autoZeroCount, 1);
    assert.equal(result.records.length, 3);

    const aliRec = result.records.find((r) => r.studentId === '26SE1001')!;
    const saraRec = result.records.find((r) => r.studentId === '26SE1002')!;
    const bilalRec = result.records.find((r) => r.studentId === '26SE1003')!;

    assert.equal(aliRec.grade, 16.5);
    assert.equal(aliRec.submittedPhysically, true);
    assert.equal(aliRec.autoZeroed, false);
    assert.equal(aliRec.status, 'graded');
    assert.equal(aliRec.publishedToStudent, true);

    assert.equal(saraRec.grade, 0);
    assert.equal(saraRec.submittedPhysically, true);
    assert.equal(saraRec.autoZeroed, false);
    assert.equal(saraRec.status, 'graded');

    assert.equal(bilalRec.grade, 0);
    assert.equal(bilalRec.submittedPhysically, false);
    assert.equal(bilalRec.autoZeroed, true);
    assert.equal(bilalRec.status, 'not_submitted_zero');
    assert.equal(bilalRec.publishedToStudent, true);
  });

  it('prevents leaking draft marks to Student Portal prior to finalization and publishes scores after finalization', () => {
    const draftPhysicalAssignment = {
      submissionMode: 'physical',
      allowOnlineSubmission: false,
      resultsFinalized: false,
      status: 'active',
    };
    const draftSub: TeacherSubmissionItem = {
      id: buildPhysicalSubmissionDocId('asg-1', SAMPLE_ROSTER[0]),
      assignmentId: 'asg-1',
      studentId: '26SE1001',
      studentUid: 'uid-ali',
      studentName: 'Ali Khan',
      submissionType: 'physical',
      submittedPhysically: true,
      autoZeroed: false,
      grade: 19,
      publishedToStudent: false,
      status: 'graded',
    };

    // Pre-finalization: student must NOT see draft score
    const beforeFinalize = resolveStudentAssignmentViewState(draftPhysicalAssignment, draftSub);
    assert.equal(beforeFinalize.allowOnlineSubmission, false);
    assert.equal(beforeFinalize.status, 'todo');
    assert.equal(beforeFinalize.grade, undefined);
    assert.equal(beforeFinalize.publishedToStudent, false);

    // Post-finalization (submitted physically)
    const finalizedAssignment = { ...draftPhysicalAssignment, resultsFinalized: true };
    const afterFinalizeMarked = resolveStudentAssignmentViewState(finalizedAssignment, {
      ...draftSub,
      publishedToStudent: true,
    });
    assert.equal(afterFinalizeMarked.status, 'graded');
    assert.equal(afterFinalizeMarked.grade, 19);
    assert.equal(afterFinalizeMarked.submittedPhysically, true);
    assert.equal(afterFinalizeMarked.autoZeroed, false);

    // Post-finalization (unmarked student -> auto-zero 0)
    const afterFinalizeAutoZero = resolveStudentAssignmentViewState(finalizedAssignment, {
      ...draftSub,
      submittedPhysically: false,
      autoZeroed: true,
      grade: 0,
      status: 'not_submitted_zero',
      publishedToStudent: true,
    });
    assert.equal(afterFinalizeAutoZero.status, 'graded');
    assert.equal(afterFinalizeAutoZero.grade, 0);
    assert.equal(afterFinalizeAutoZero.submittedPhysically, false);
    assert.equal(afterFinalizeAutoZero.autoZeroed, true);
  });

  it('produces deterministic safe Firestore document IDs for physical submissions', () => {
    const id1 = buildPhysicalSubmissionDocId('asg/123', SAMPLE_ROSTER[0]);
    const id2 = buildPhysicalSubmissionDocId('asg/123', SAMPLE_ROSTER[0]);
    assert.equal(id1, id2);
    assert.ok(id1.startsWith('phys_asg_123_'));
    assert.ok(!id1.includes('/'));
  });

  it('builds Asia/Karachi (+05:00) deadline timestamps and enforces closed/expired assignment blocks', () => {
    assert.equal(
      buildKarachiDeadlineIso('2026-12-20', '11:59 PM'),
      '2026-12-20T18:59:00.000Z'
    );
    assert.equal(
      buildKarachiDeadlineIso('2026-12-20', '12:00 AM'),
      '2026-12-19T19:00:00.000Z'
    );
    assert.equal(
      buildKarachiDeadlineIso('2026-12-20', '14:30'),
      '2026-12-20T09:30:00.000Z'
    );

    const deadlineMs = resolveAssignmentDeadlineEpoch({
      dueDate: '2026-12-20',
      dueTime: '11:59 PM',
      deadlineAt: buildKarachiDeadlineIso('2026-12-20', '11:59 PM'),
    });
    assert.equal(deadlineMs, Date.parse('2026-12-20T23:59:00+05:00'));

    // Invalid date returns 0 instead of NaN
    assert.equal(
      resolveAssignmentDeadlineEpoch({ dueDate: 'invalid-date', dueTime: 'TBD', deadlineAt: 'bad' }),
      0
    );

    const beforeDeadlineMs = Date.parse('2026-12-20T23:00:00+05:00');
    const afterDeadlineMs = Date.parse('2026-12-21T00:05:00+05:00');

    // Open assignment before deadline -> allowed, not late
    const onTime = canStudentSubmitOnlineAssignment(
      {
        status: 'active',
        submissionMode: 'online',
        allowLate: false,
        dueDate: '2026-12-20',
        dueTime: '11:59 PM',
      },
      beforeDeadlineMs
    );
    assert.equal(onTime.allowed, true);
    assert.equal(onTime.isLate, false);

    // Closed assignment before deadline -> blocked
    const closed = canStudentSubmitOnlineAssignment(
      {
        status: 'closed',
        submissionMode: 'online',
        allowLate: true,
        dueDate: '2026-12-20',
        dueTime: '11:59 PM',
      },
      beforeDeadlineMs
    );
    assert.equal(closed.allowed, false);

    // Past deadline with allowLate: false -> blocked
    const blockedLate = canStudentSubmitOnlineAssignment(
      {
        status: 'active',
        submissionMode: 'online',
        allowLate: false,
        dueDate: '2026-12-20',
        dueTime: '11:59 PM',
      },
      afterDeadlineMs
    );
    assert.equal(blockedLate.allowed, false);

    // Past deadline with allowLate: true -> allowed as late
    const allowedLate = canStudentSubmitOnlineAssignment(
      {
        status: 'active',
        submissionMode: 'online',
        allowLate: true,
        dueDate: '2026-12-20',
        dueTime: '11:59 PM',
      },
      afterDeadlineMs
    );
    assert.equal(allowedLate.allowed, true);
    assert.equal(allowedLate.isLate, true);
  });
});
