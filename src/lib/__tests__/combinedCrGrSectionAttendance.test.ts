import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSectionRepresentativeCoverage,
  computeCombinedSectionAttendanceSummary,
} from '../smartAttendancePolicy';
import { mergeGenderTrackAttendanceSession, AttendanceSession } from '../attendanceService';

test('computeSectionRepresentativeCoverage evaluates coverage correctly', () => {
  const both = computeSectionRepresentativeCoverage({ hasCR: true, hasGR: true });
  assert.equal(both.hasFullCoverage, true);
  assert.equal(both.missingCR, false);
  assert.equal(both.missingGR, false);

  const missingCr = computeSectionRepresentativeCoverage({ hasCR: false, hasGR: true });
  assert.equal(missingCr.hasFullCoverage, false);
  assert.equal(missingCr.missingCR, true);
  assert.equal(missingCr.missingGR, false);

  const missingGr = computeSectionRepresentativeCoverage({ hasCR: true, hasGR: false });
  assert.equal(missingGr.hasFullCoverage, false);
  assert.equal(missingGr.missingCR, false);
  assert.equal(missingGr.missingGR, true);

  const missingBoth = computeSectionRepresentativeCoverage({ hasCR: false, hasGR: false });
  assert.equal(missingBoth.missingBoth, true);
  assert.equal(missingBoth.hasFullCoverage, false);
});

test('computeCombinedSectionAttendanceSummary computes truthful summary for partial and completed tracks', () => {
  const dummySession: AttendanceSession = {
    id: 'BSCS_3A_2026-12-11',
    classId: 'BSCS 3A',
    date: '2026-12-11',
    displayDate: 'Dec 11, 2026',
    dayOfWeek: 'Fri',
    recordedByUid: 'u_cr',
    recordedByName: 'Hamza CR',
    recordedByEmail: 'cr@awkum.edu.pk',
    totalEnrolled: 4,
    presentCount: 2,
    absentCount: 0,
    attendancePercentage: 50,
    finalized: false,
    finalizedAt: '10:00 AM',
    pdfReportStatus: 'generated',
    records: {
      '001': { studentId: '1', studentName: 'Boy 1', rollNumber: '001', gender: 'male', status: 'present' },
    },
    maleTrack: {
      gender: 'male',
      genderScope: 'male',
      representativeRole: 'cr',
      workflowStatus: 'confirmed',
      finalized: true,
      finalizedAt: '10:00 AM',
      finalizedByName: 'Hamza CR',
      finalizedByEmail: 'cr@awkum.edu.pk',
      presentCount: 2,
      absentCount: 0,
      totalEnrolled: 2,
      attendancePercentage: 100,
    },
  };

  const summary = computeCombinedSectionAttendanceSummary({
    session: dummySession,
    enrolledMaleCount: 2,
    enrolledFemaleCount: 2,
    assignedCRName: 'Hamza CR',
    assignedGRName: 'Ayesha GR',
  });

  assert.equal(summary.status, 'boys_only');
  assert.equal(summary.statusLabel, 'Boys Marked · Awaiting GR');
  assert.equal(summary.boys.finalized, true);
  assert.equal(summary.girls.finalized, false);
  assert.equal(summary.boys.present, 2);
  assert.equal(summary.girls.present, 0);
  assert.equal(summary.combinedEnrolled, 4);
  assert.equal(summary.combinedMarkedEnrolled, 2);
  assert.equal(summary.combinedPercentage, 100);

  // Verify partial boys attendance (1/2 = 50%) is not diluted to 25% when girls track is pending
  const halfBoysSession: AttendanceSession = {
    ...dummySession,
    presentCount: 1,
    absentCount: 1,
    maleTrack: {
      ...dummySession.maleTrack!,
      presentCount: 1,
      absentCount: 1,
      attendancePercentage: 50,
    },
  };
  const halfBoysSummary = computeCombinedSectionAttendanceSummary({
    session: halfBoysSession,
    enrolledMaleCount: 2,
    enrolledFemaleCount: 2,
    assignedCRName: 'Hamza CR',
    assignedGRName: 'Ayesha GR',
  });
  assert.equal(halfBoysSummary.combinedMarkedEnrolled, 2);
  assert.equal(halfBoysSummary.combinedPercentage, 50);

  // Now mark girls track finalized
  const completedSession: AttendanceSession = {
    ...dummySession,
    pdfReportStatus: 'generated',
    femaleTrack: {
      gender: 'female',
      genderScope: 'female',
      representativeRole: 'gr',
      workflowStatus: 'confirmed',
      finalized: true,
      finalizedAt: '10:15 AM',
      finalizedByName: 'Ayesha GR',
      finalizedByEmail: 'gr@awkum.edu.pk',
      presentCount: 2,
      absentCount: 0,
      totalEnrolled: 2,
      attendancePercentage: 100,
    },
  };

  const completedSummary = computeCombinedSectionAttendanceSummary({
    session: completedSession,
    enrolledMaleCount: 2,
    enrolledFemaleCount: 2,
    assignedCRName: 'Hamza CR',
    assignedGRName: 'Ayesha GR',
  });

  assert.equal(completedSummary.status, 'completed');
  assert.equal(completedSummary.statusLabel, 'Completed (CR & GR)');
  assert.equal(completedSummary.allTracksFinalized, true);
  assert.equal(completedSummary.combinedPresent, 4);
  assert.equal(completedSummary.combinedPercentage, 100);
});

test('mergeGenderTrackAttendanceSession preserves opposite gender records atomically', () => {
  const existing: AttendanceSession = {
    id: 'BSCS_3A_2026-12-11',
    classId: 'BSCS 3A',
    date: '2026-12-11',
    displayDate: 'Dec 11, 2026',
    dayOfWeek: 'Fri',
    recordedByUid: 'u_cr',
    recordedByName: 'Hamza CR',
    recordedByEmail: 'cr@awkum.edu.pk',
    totalEnrolled: 2,
    presentCount: 2,
    absentCount: 0,
    attendancePercentage: 100,
    finalized: false,
    finalizedAt: '',
    pdfReportStatus: 'generated',
    records: {
      '001': { studentId: '1', studentName: 'Boy 1', rollNumber: '001', gender: 'male', status: 'present' },
    },
    maleTrack: {
      gender: 'male',
      genderScope: 'male',
      representativeRole: 'cr',
      workflowStatus: 'confirmed',
      finalized: true,
      finalizedAt: '10:00 AM',
      finalizedByName: 'Hamza CR',
      finalizedByEmail: 'cr@awkum.edu.pk',
      presentCount: 1,
      absentCount: 0,
      totalEnrolled: 1,
      attendancePercentage: 100,
    },
  };

  const grIncomingSession: AttendanceSession = {
    ...existing,
    recordedByUid: 'u_gr',
    recordedByName: 'Ayesha GR',
    recordedByEmail: 'gr@awkum.edu.pk',
    records: {
      '002': { studentId: '2', studentName: 'Girl 1', rollNumber: '002', gender: 'female', status: 'present' },
    },
  };

  const result = mergeGenderTrackAttendanceSession(existing, grIncomingSession, existing.id, {
    genderScope: 'female',
    representativeRole: 'gr',
    hasOppositeGender: true,
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.session.maleTrack?.finalized, true);
    assert.equal(result.session.femaleTrack?.finalized, true);
    assert.equal(result.session.finalized, true);
    assert.ok(result.session.records['001']);
    assert.ok(result.session.records['002']);
    assert.equal(result.session.records['001'].status, 'present');
    assert.equal(result.session.records['002'].status, 'present');
  }
});
