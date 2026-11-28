import React, { useState, useEffect } from 'react';
import { Calendar, UserCheck, AlertCircle, CheckCircle, Clock } from 'lucide-react';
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
  formatDateKey,
  getDailyAttendanceSession,
} from '../../lib/attendanceService';

interface AttendanceOverviewViewProps {
  users?: AdminUser[];
}

export const AttendanceOverviewView: React.FC<AttendanceOverviewViewProps> = ({ users }) => {
  const [selectedDate, setSelectedDate] = useState<string>(formatDateKey());
  const [classesList, setClassesList] = useState<ClassSection[]>([]);
  const [academicSections, setAcademicSections] = useState<AcademicSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);
  const [sessionsMap, setSessionsMap] = useState<Record<string, AttendanceSession | null>>({});
  const [isLoading, setIsLoading] = useState(false);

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

  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);

    const loadSessions = async () => {
      const results: Record<string, AttendanceSession | null> = {};
      for (const cls of classesList) {
        const classKey = `${cls.class} ${cls.section}`;
        try {
          const session = await getDailyAttendanceSession(classKey, selectedDate);
          results[classKey] = session;
        } catch {
          results[classKey] = null;
        }
      }
      if (isMounted) {
        setSessionsMap(results);
        setIsLoading(false);
      }
    };

    loadSessions();

    return () => {
      isMounted = false;
    };
  }, [selectedDate, classesList]);

  // Derive real statistics strictly scoped per section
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
    const assignedCR = sectionStudents.find((u) => isUserCR(u));
    const assignedGR = sectionStudents.find((u) => isUserGR(u));
    const maleCount = sectionStudents.filter(
      (u) => normalizeStudentGender(u.gender, 'male') === 'male'
    ).length;
    const femaleCount = sectionStudents.filter(
      (u) => normalizeStudentGender(u.gender, 'male') === 'female'
    ).length;
    const enrolledStudents = sectionStudents.length;

    const session = sessionsMap[classKey];
    const maleFinalized = Boolean(session?.maleTrack?.finalized || (session?.finalized && !session?.maleTrack && !session?.femaleTrack));
    const femaleFinalized = Boolean(session?.femaleTrack?.finalized || (session?.finalized && !session?.maleTrack && !session?.femaleTrack));
    const hasAnyTrackFinalized = maleFinalized || femaleFinalized || Boolean(session?.finalized);
    const allActiveTracksFinalized =
      Boolean(session?.finalized) ||
      ((maleCount === 0 || maleFinalized) && (femaleCount === 0 || femaleFinalized) && (maleCount > 0 || femaleCount > 0));

    const authorityParts: string[] = [];
    if (assignedCR) authorityParts.push(`CR: ${assignedCR.name}`);
    if (assignedGR) authorityParts.push(`GR: ${assignedGR.name}`);
    const authorityLabel =
      authorityParts.length > 0
        ? authorityParts.join(' · ')
        : session?.recordedByName || 'Unassigned';

    if (session && hasAnyTrackFinalized) {
      const statusLabel = allActiveTracksFinalized
        ? ('Marked' as const)
        : maleFinalized
          ? ('BoysOnly' as const)
          : ('GirlsOnly' as const);
      return {
        id: rowId,
        section: classKey,
        cr: authorityLabel,
        total: session.totalEnrolled || enrolledStudents,
        present: session.presentCount,
        absent: session.absentCount,
        percentage: session.attendancePercentage,
        status: statusLabel,
      };
    }

    return {
      id: rowId,
      section: classKey,
      cr: authorityLabel,
      total: enrolledStudents,
      present: 0,
      absent: 0,
      percentage: 0,
      status: (assignedCR || assignedGR ? 'Pending' : 'No Rep') as 'Pending' | 'No Rep',
    };
  });

  const finalizedSections = attendanceSections.filter(
    (s) => s.status === 'Marked' || s.status === 'BoysOnly' || s.status === 'GirlsOnly'
  );
  const totalPresent = finalizedSections.reduce((acc, s) => acc + s.present, 0);
  const totalAbsent = finalizedSections.reduce((acc, s) => acc + s.absent, 0);
  const totalFinalizedEnrolled = finalizedSections.reduce((acc, s) => acc + s.total, 0);
  const averageRate =
    totalFinalizedEnrolled > 0
      ? Math.round((totalPresent / totalFinalizedEnrolled) * 100)
      : 0;

  return (
    <div className="space-y-5">
      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">Institutional Attendance Overview</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Real daily whole-class attendance records merged from authorized Class Representatives (CR) &amp; Girl Representatives (GR)
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Calendar className="w-4 h-4 text-[#806A56]" />
          <input
            type="date"
            value={selectedDate}
            onChange={(e) => setSelectedDate(e.target.value)}
            className="px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#38271C]"
          />
        </div>
      </div>

      {/* 2. Real Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
          <span className="text-xs font-bold text-[#806A56]">Campus Daily Average</span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="text-3xl font-bold text-[#38271C]">
              {finalizedSections.length > 0 ? `${averageRate}%` : '0%'}
            </span>
            <span className="text-xs font-semibold text-[#806A56]">
              {finalizedSections.length > 0 ? `${finalizedSections.length} sections reporting` : 'Awaiting submissions'}
            </span>
          </div>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
          <span className="text-xs font-bold text-[#806A56]">Sections Finalized</span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="text-3xl font-bold text-[#38271C]">
              {finalizedSections.length} / {attendanceSections.length}
            </span>
            <span className="text-xs font-semibold text-[#806A56]">
              {finalizedSections.length === attendanceSections.length && attendanceSections.length > 0
                ? 'All complete'
                : 'In progress'}
            </span>
          </div>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
          <span className="text-xs font-bold text-[#806A56]">Active Students Present</span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="text-3xl font-bold text-[#38271C]">
              {totalPresent} / {totalFinalizedEnrolled}
            </span>
            <span className="text-xs font-semibold text-[#806A56]">
              {totalAbsent} recorded absent
            </span>
          </div>
        </div>
      </div>

      {/* 3. Section-Wise Breakdown Table */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
              <tr>
                <th className="py-3 px-4">Section</th>
                <th className="py-3 px-4">Marking Authority (CR / GR)</th>
                <th className="py-3 px-4">Present</th>
                <th className="py-3 px-4">Absent</th>
                <th className="py-3 px-4">Rate</th>
                <th className="py-3 px-4">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
              {attendanceSections.map((sec) => (
                <tr key={sec.id} className="hover:bg-[#F3E9DD]/40 transition-colors">
                  <td className="py-3.5 px-4 font-bold text-[#38271C]">{sec.section}</td>
                  <td className="py-3.5 px-4 text-[#806A56] font-medium">{sec.cr}</td>
                  <td className="py-3.5 px-4 font-bold text-[#668064] tabular-nums">{sec.present}</td>
                  <td className="py-3.5 px-4 font-bold text-[#C84B31] tabular-nums">{sec.absent}</td>
                  <td className="py-3.5 px-4">
                    <div className="flex items-center gap-2">
                      <div className="w-20 bg-[#E6D8C7]/50 h-2 rounded-full overflow-hidden">
                        <div style={{ width: `${sec.percentage}%` }} className="bg-[#668064] h-full" />
                      </div>
                      <span className="font-bold tabular-nums">{sec.percentage}%</span>
                    </div>
                  </td>
                  <td className="py-3.5 px-4">
                    <span
                      className={`px-2.5 py-0.5 text-[10px] font-bold rounded-full ${
                        sec.status === 'Marked'
                          ? 'bg-[#EAF2E9] text-[#668064]'
                          : sec.status === 'BoysOnly' || sec.status === 'GirlsOnly'
                          ? 'bg-[#F0F5FA] text-[#3A7BD5]'
                          : sec.status === 'Pending'
                          ? 'bg-[#FFF3CD] text-[#B78103]'
                          : 'bg-[#F8F0E5] text-[#806A56]'
                      }`}
                    >
                      {sec.status === 'Marked'
                        ? 'Finalized'
                        : sec.status === 'BoysOnly'
                        ? 'Boys Marked · Awaiting GR'
                        : sec.status === 'GirlsOnly'
                        ? 'Girls Marked · Awaiting CR'
                        : sec.status === 'Pending'
                        ? 'Awaiting Roll Call'
                        : 'No CR / GR Assigned'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
