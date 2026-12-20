import React, { useState, useEffect, useCallback } from 'react';
import { Calendar, AlertTriangle, RefreshCw } from 'lucide-react';
import {
  AcademicSection,
  ClassSection,
  AdminUser,
  StudentEnrollment,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
} from '../../data/adminData';
import { subscribeToClasses } from '../../lib/classService';
import {
  subscribeToAcademicSections,
  subscribeToStudentEnrollments,
} from '../../lib/academicStructureService';
import {
  filterStudentsStrictlyForSection,
  normalizeAcademicKey,
} from '../../lib/academicStructurePolicy';
import {
  AttendanceSession,
  fetchDailyAttendanceSessionsByDate,
  formatDateKey,
  matchAttendanceSessionForSection,
} from '../../lib/attendanceService';
import {
  computeCombinedSectionAttendanceSummary,
  computeSectionRepresentativeCoverage,
} from '../../lib/smartAttendancePolicy';

interface AttendanceOverviewViewProps {
  users?: AdminUser[];
}

export const AttendanceOverviewView: React.FC<AttendanceOverviewViewProps> = ({ users }) => {
  const [selectedDate, setSelectedDate] = useState<string>(formatDateKey());
  const [classesList, setClassesList] = useState<ClassSection[]>([]);
  const [academicSections, setAcademicSections] = useState<AcademicSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);
  const [sessionsForDate, setSessionsForDate] = useState<AttendanceSession[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [lastUpdatedLabel, setLastUpdatedLabel] = useState<string | null>(null);

  const safeUsers = Array.isArray(users)
    ? users.filter(
        (u): u is AdminUser =>
          Boolean(
            u &&
              typeof u === 'object' &&
              u.id &&
              u.role &&
              (u.status as string) !== 'deleted' &&
              (u as any).deleted !== true &&
              (u as any).accountStatus !== 'deleted'
          )
      )
    : [];

  useEffect(() => {
    const unsub = subscribeToClasses((cls) => {
      setClassesList(cls);
    });
    const unsubSections = subscribeToAcademicSections((secs) => {
      setAcademicSections(secs.filter((s) => s.status !== 'Archived'));
    });
    const unsubEnrollments = subscribeToStudentEnrollments((list) => {
      setEnrollments(list);
    });
    return () => {
      unsub();
      unsubSections();
      unsubEnrollments();
    };
  }, []);

  const loadSessionsForDate = useCallback(
    async (date: string, forceRefresh = false) => {
      setIsLoading(true);
      try {
        const list = await fetchDailyAttendanceSessionsByDate(date, { forceRefresh });
        setSessionsForDate(list);
        setLastUpdatedLabel(
          new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        );
      } catch {
        setSessionsForDate([]);
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadSessionsForDate(selectedDate, false);
  }, [selectedDate, loadSessionsForDate]);

  // Derive real combined & gender-scoped statistics strictly per section
  const attendanceSections = classesList.map((cls, idx) => {
    const classKey = `${cls.class} ${cls.section}`;
    const rowId = cls.id || `${classKey}_${idx}`;
    const labelKey = normalizeAcademicKey(classKey).replace(/\s+/g, '');
    const matchedAcademicSec = academicSections.find(
      (s) =>
        s.id === cls.sectionId ||
        s.id === cls.id ||
        normalizeAcademicKey(s.label).replace(/\s+/g, '') === labelKey
    );

    const sectionStudents = filterStudentsStrictlyForSection({
      users: safeUsers,
      enrollments,
      targetSection: {
        sectionId: cls.sectionId || matchedAcademicSec?.id,
        classId: cls.classId || matchedAcademicSec?.classId,
        className: cls.class,
        sectionName: cls.section,
        sectionLabel: classKey,
      },
      includeSuspended: false,
    });

    const assignedCR =
      sectionStudents.find((u) => isUserCR(u)) ||
      (matchedAcademicSec?.assignedCRUid
        ? safeUsers.find((u) => u.uid === matchedAcademicSec.assignedCRUid && isUserCR(u))
        : undefined);
    const assignedGR =
      sectionStudents.find((u) => isUserGR(u)) ||
      (matchedAcademicSec?.assignedGRUid
        ? safeUsers.find((u) => u.uid === matchedAcademicSec.assignedGRUid && isUserGR(u))
        : undefined);

    const assignedCRName = assignedCR?.name || matchedAcademicSec?.assignedCRName || null;
    const assignedGRName = assignedGR?.name || matchedAcademicSec?.assignedGRName || null;

    const maleCount = sectionStudents.filter(
      (u) => normalizeStudentGender(u.gender, 'male') === 'male'
    ).length;
    const femaleCount = sectionStudents.filter(
      (u) => normalizeStudentGender(u.gender, 'male') === 'female'
    ).length;

    const coverage = computeSectionRepresentativeCoverage({
      hasCR: Boolean(assignedCR || matchedAcademicSec?.assignedCRUid),
      hasGR: Boolean(assignedGR || matchedAcademicSec?.assignedGRUid),
    });

    const matchedSession = matchAttendanceSessionForSection(
      sessionsForDate,
      classKey,
      cls.sectionId || matchedAcademicSec?.id
    );

    const summary = computeCombinedSectionAttendanceSummary({
      session: matchedSession,
      enrolledMaleCount: maleCount,
      enrolledFemaleCount: femaleCount,
      assignedCRName,
      assignedGRName,
    });

    return {
      id: rowId,
      section: classKey,
      coverage,
      summary,
      assignedCRName,
      assignedGRName,
    };
  });

  const reportingSections = attendanceSections.filter((s) => s.summary.hasAnyTrackFinalized);
  const completedSections = attendanceSections.filter((s) => s.summary.allTracksFinalized);
  const totalPresent = reportingSections.reduce((acc, s) => acc + s.summary.combinedPresent, 0);
  const totalAbsent = reportingSections.reduce((acc, s) => acc + s.summary.combinedAbsent, 0);
  const totalReportingEnrolled = reportingSections.reduce(
    (acc, s) =>
      acc +
      (s.summary.boys.finalized ? s.summary.boys.enrolled : 0) +
      (s.summary.girls.finalized ? s.summary.girls.enrolled : 0),
    0
  );
  const averageRate =
    totalReportingEnrolled > 0
      ? Math.round((totalPresent / totalReportingEnrolled) * 100)
      : 0;

  return (
    <div className="space-y-5">
      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">Institutional Attendance Overview</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Real daily whole-class attendance records merged from authorized Class Representatives (CR · Boys) &amp; Girl Representatives (GR · Girls)
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {lastUpdatedLabel && (
            <span className="text-[11px] font-medium text-[#806A56]">
              Synced {lastUpdatedLabel}
            </span>
          )}
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-[#806A56]" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#38271C]"
            />
          </div>
          <button
            type="button"
            onClick={() => void loadSessionsForDate(selectedDate, true)}
            disabled={isLoading}
            className="min-h-[34px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#493222] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            title="Refresh daily attendance across all sections"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>{isLoading ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {/* 2. Real Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
          <span className="text-xs font-bold text-[#806A56]">Campus Daily Average</span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="text-3xl font-bold text-[#38271C]">
              {reportingSections.length > 0 ? `${averageRate}%` : '0%'}
            </span>
            <span className="text-xs font-semibold text-[#806A56]">
              {reportingSections.length > 0 ? `${reportingSections.length} sections reporting` : 'Awaiting submissions'}
            </span>
          </div>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
          <span className="text-xs font-bold text-[#806A56]">Sections Completed (CR &amp; GR)</span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="text-3xl font-bold text-[#38271C]">
              {completedSections.length} / {attendanceSections.length}
            </span>
            <span className="text-xs font-semibold text-[#806A56]">
              {reportingSections.length > completedSections.length
                ? `${reportingSections.length - completedSections.length} partial`
                : completedSections.length === attendanceSections.length && attendanceSections.length > 0
                ? 'All complete'
                : 'In progress'}
            </span>
          </div>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
          <span className="text-xs font-bold text-[#806A56]">Active Students Present</span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="text-3xl font-bold text-[#38271C]">
              {totalPresent} / {totalReportingEnrolled}
            </span>
            <span className="text-xs font-semibold text-[#806A56]">
              {totalAbsent} recorded absent
            </span>
          </div>
        </div>
      </div>

      {/* 3. Section-Wise Combined + Boys/Girls Breakdown Table */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
              <tr>
                <th className="py-3 px-4">Section</th>
                <th className="py-3 px-4">CR (Boys) &amp; GR (Girls)</th>
                <th className="py-3 px-4">Boys (CR)</th>
                <th className="py-3 px-4">Girls (GR)</th>
                <th className="py-3 px-4">Combined</th>
                <th className="py-3 px-4">Rate</th>
                <th className="py-3 px-4">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
              {attendanceSections.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 px-4 text-center text-xs text-[#806A56]">
                    {isLoading ? 'Loading section attendance records...' : 'No active sections configured yet.'}
                  </td>
                </tr>
              ) : (
                attendanceSections.map(({ id, section, coverage, summary, assignedCRName, assignedGRName }) => (
                  <tr key={id} className="hover:bg-[#F3E9DD]/40 transition-colors">
                    <td className="py-3.5 px-4">
                      <div className="font-bold text-[#38271C]">{section}</div>
                      {(coverage.missingCR || coverage.missingGR) && (
                        <div className="flex flex-wrap items-center gap-1 mt-1">
                          {coverage.missingCR && (
                            <span className="px-1.5 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[9px] font-bold rounded inline-flex items-center gap-0.5">
                              <AlertTriangle className="w-2.5 h-2.5" /> Missing CR
                            </span>
                          )}
                          {coverage.missingGR && (
                            <span className="px-1.5 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[9px] font-bold rounded inline-flex items-center gap-0.5">
                              <AlertTriangle className="w-2.5 h-2.5" /> Missing GR
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-[#806A56] font-medium">
                      <div className="space-y-0.5 text-[11px]">
                        <div>
                          <span className="font-bold text-[#493222]">CR:</span>{' '}
                          {assignedCRName || <span className="text-[#856404]">Unassigned</span>}
                        </div>
                        <div>
                          <span className="font-bold text-[#4E694C]">GR:</span>{' '}
                          {assignedGRName || <span className="text-[#856404]">Unassigned</span>}
                        </div>
                      </div>
                    </td>
                    <td className="py-3.5 px-4 tabular-nums">
                      {summary.boys.finalized ? (
                        <div>
                          <span className="font-bold text-[#668064]">
                            {summary.boys.present}/{summary.boys.enrolled}
                          </span>
                          <span className="block text-[10px] text-[#806A56]">
                            {summary.boys.absent} absent · {summary.boys.percentage}%
                          </span>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[#806A56]">
                          {summary.boys.enrolled > 0 ? `0/${summary.boys.enrolled} pending` : '0 boys'}
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 tabular-nums">
                      {summary.girls.finalized ? (
                        <div>
                          <span className="font-bold text-[#668064]">
                            {summary.girls.present}/{summary.girls.enrolled}
                          </span>
                          <span className="block text-[10px] text-[#806A56]">
                            {summary.girls.absent} absent · {summary.girls.percentage}%
                          </span>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[#806A56]">
                          {summary.girls.enrolled > 0 ? `0/${summary.girls.enrolled} pending` : '0 girls'}
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 tabular-nums">
                      <span className="font-bold text-[#668064]">{summary.combinedPresent} P</span>
                      <span className="text-[#806A56] mx-1">/</span>
                      <span className="font-bold text-[#C84B31]">{summary.combinedAbsent} A</span>
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="flex items-center gap-2">
                        <div className="w-16 bg-[#E6D8C7]/50 h-2 rounded-full overflow-hidden">
                          <div
                            style={{ width: `${summary.combinedPercentage}%` }}
                            className="bg-[#668064] h-full"
                          />
                        </div>
                        <span className="font-bold tabular-nums">{summary.combinedPercentage}%</span>
                      </div>
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`px-2.5 py-0.5 text-[10px] font-bold rounded-full whitespace-nowrap ${
                          summary.status === 'completed'
                            ? 'bg-[#EAF2E9] text-[#668064]'
                            : summary.status === 'boys_only' || summary.status === 'girls_only'
                            ? 'bg-[#F0F5FA] text-[#3A7BD5]'
                            : summary.status === 'pending'
                            ? 'bg-[#FFF3CD] text-[#B78103]'
                            : 'bg-[#F8F0E5] text-[#806A56]'
                        }`}
                      >
                        {summary.statusLabel}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
