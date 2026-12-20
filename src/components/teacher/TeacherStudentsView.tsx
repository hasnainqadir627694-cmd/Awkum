import React, { useMemo, useState } from 'react';
import { Search, Users, Mail, RefreshCw } from 'lucide-react';
import { ClassStudentItem } from '../../data/classRosterData';
import { SubjectConfig, AdminUser, normalizeStudentGender } from '../../data/adminData';
import { UserAvatar } from '../common/UserAvatar';
import { StudentGenderIcon, partitionRecordsByGender } from '../common/StudentGenderIcon';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';

type RosterGenderFilter = 'all' | 'male' | 'female';

interface TeacherStudentsViewProps {
  selectedSubject: SubjectConfig;
  roster: ClassStudentItem[];
  viewer?: AdminUser;
  assignedSubjectsList?: SubjectConfig[];
  onBackToDashboard: () => void;
  onRefreshRoster?: () => void;
}

export const TeacherStudentsView: React.FC<TeacherStudentsViewProps> = ({
  selectedSubject,
  roster,
  viewer,
  assignedSubjectsList,
  onRefreshRoster,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [genderFilter, setGenderFilter] = useState<RosterGenderFilter>('all');
  const [isRefreshing, setIsRefreshing] = useState(false);

  const { male: maleStudents, female: femaleStudents } = useMemo(
    () => partitionRecordsByGender(roster, (st) => st.gender),
    [roster]
  );

  const filteredStudents = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    return roster.filter((st) => {
      if (genderFilter !== 'all' && normalizeStudentGender(st.gender) !== genderFilter) {
        return false;
      }
      if (!q) return true;
      return (
        st.name.toLowerCase().includes(q) ||
        st.rollNumber.toLowerCase().includes(q) ||
        st.email.toLowerCase().includes(q) ||
        (st.fatherName && st.fatherName.toLowerCase().includes(q))
      );
    });
  }, [roster, genderFilter, searchQuery]);

  return (
    <div className="space-y-4">
      {/* 1. Header */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] font-mono text-[10px] font-bold rounded-md">
                {selectedSubject.code || 'COURSE'}
              </span>
              <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] text-[10px] font-extrabold rounded-md border border-[#D8C7B4]">
                {formatTeacherClassSectionBadge(selectedSubject)}
              </span>
            </div>
            <h1 className="text-xl font-extrabold text-[#38271C]">
              Enrolled Students — <span className="text-[#493222] underline decoration-amber-600/40">{selectedSubject.name}</span>
            </h1>
            <p className="text-xs text-[#806A56] mt-0.5">
              Official roster for {selectedSubject.code} · {formatTeacherClassSectionBadge(selectedSubject)} · Total Enrolled:{' '}
              <span className="font-mono font-bold tabular-nums text-[#38271C]">{roster.length}</span>
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <span className="px-2.5 py-1 bg-blue-50 text-blue-700 text-xs font-bold rounded-lg border border-blue-200 inline-flex items-center gap-1.5 font-mono tabular-nums">
              <StudentGenderIcon gender="male" size="xs" />
              <span>{maleStudents.length} Boys</span>
            </span>
            <span className="px-2.5 py-1 bg-pink-50 text-pink-700 text-xs font-bold rounded-lg border border-pink-200 inline-flex items-center gap-1.5 font-mono tabular-nums">
              <StudentGenderIcon gender="female" size="xs" />
              <span>{femaleStudents.length} Girls</span>
            </span>
            <span className="px-3 py-1 bg-[#EAF2E9] text-[#668064] text-xs font-bold rounded-lg border border-[#C5DEC3] font-mono tabular-nums">
              {filteredStudents.length} Active
            </span>
            {onRefreshRoster && (
              <button
                type="button"
                onClick={() => {
                  setIsRefreshing(true);
                  onRefreshRoster();
                  setTimeout(() => setIsRefreshing(false), 600);
                }}
                aria-label="Refresh student roster"
                title="Refresh student roster"
                className="min-h-[30px] px-2.5 py-1 bg-white hover:bg-[#EFE3D3] text-[#493222] text-xs font-bold rounded-lg border border-[#D8C7B4] inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
          </div>
        </div>

        {/* Search Bar + Optional All / Boys / Girls Filter */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search students by name, roll number, or email..."
              className="w-full pl-10 pr-14 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>

          <div
            className="inline-flex items-center gap-1 p-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl self-start sm:self-auto shrink-0"
            role="group"
            aria-label="Filter students by gender"
          >
            {(
              [
                { id: 'all', label: 'All', count: roster.length },
                { id: 'male', label: 'Boys', count: maleStudents.length },
                { id: 'female', label: 'Girls', count: femaleStudents.length },
              ] as const
            ).map((opt) => {
              const active = genderFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setGenderFilter(opt.id)}
                  className={`min-h-[36px] px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1.5 ${
                    active
                      ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                      : 'text-[#493222] hover:bg-[#EFE3D3]'
                  }`}
                >
                  {opt.id === 'male' && <StudentGenderIcon gender="male" size="xs" />}
                  {opt.id === 'female' && <StudentGenderIcon gender="female" size="xs" />}
                  <span>{opt.label}</span>
                  <span
                    className={`text-[10px] font-mono tabular-nums px-1.5 py-0.2 rounded-md ${
                      active
                        ? 'bg-amber-400 text-[#38271C]'
                        : 'bg-[#FFFDF9] text-[#806A56] border border-[#E6D8C7]'
                    }`}
                  >
                    {opt.count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 2. Students List */}
      {filteredStudents.length === 0 ? (
        <div className="p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-2">
          <Users className="w-10 h-10 text-[#806A56] mx-auto opacity-40" />
          <h3 className="text-sm font-bold text-[#38271C]">
            {searchQuery
              ? 'No Matching Students Found'
              : genderFilter === 'female'
              ? 'No Female Students Enrolled Yet'
              : genderFilter === 'male'
              ? 'No Male Students Enrolled Yet'
              : 'No Enrolled Students Found'}
          </h3>
          <p className="text-xs text-[#806A56]">
            {searchQuery
              ? `No student matching "${searchQuery}" was found.`
              : genderFilter === 'female'
              ? 'No female students are currently registered for this section.'
              : genderFilter === 'male'
              ? 'No male students are currently registered for this section.'
              : 'No students are currently registered for this subject.'}
          </p>
          {roster.length > 0 && (searchQuery.trim() || genderFilter !== 'all') && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setGenderFilter('all');
              }}
              className="mt-1 px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Reset Search &amp; Filter</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {filteredStudents.map((st) => (
            <div
              key={st.id}
              className="p-4 bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#D8C7B4] rounded-2xl flex items-center justify-between gap-3 shadow-2xs transition-colors"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <UserAvatar
                  name={st.name}
                  target={{
                    uid: st.uid,
                    id: st.id,
                    email: st.email,
                    assignedClass: st.class || selectedSubject.assignedClass,
                    subjectIds: [selectedSubject.id, selectedSubject.name, selectedSubject.code].filter(Boolean) as string[],
                    profileImage: st.profileImage ?? null,
                  }}
                  viewer={viewer}
                  portalContext="teacher_portal"
                  teacherSubjects={
                    assignedSubjectsList && assignedSubjectsList.length > 0
                      ? assignedSubjectsList
                      : [selectedSubject]
                  }
                  fallbackAvatarUrl={st.avatarUrl}
                  size="md"
                  shape="circle"
                  tone="warm"
                  className="w-10 h-10 border-[#D8C7B4]"
                />

                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-bold text-xs sm:text-sm text-[#38271C] truncate">
                      {st.name}
                    </h3>
                    <StudentGenderIcon gender={st.gender} size="sm" />
                    <span className="px-2 py-0.2 bg-[#EFE3D3] text-[#493222] font-mono text-[10px] font-bold rounded">
                      {st.rollNumber}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 text-[11px] text-[#806A56] mt-0.5 flex-wrap">
                    {st.fatherName && <span>S/D of {st.fatherName}</span>}
                    <span className="font-mono text-[#493222] flex items-center gap-1">
                      <Mail className="w-3 h-3 text-[#806A56]" />
                      {st.email}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span className="px-2.5 py-1 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full border border-[#C5DEC3]">
                  Enrolled
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
