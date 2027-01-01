import { AdminTableScroll } from './AdminTableScroll';
import React, { useState, useEffect, useCallback } from 'react';
import { Search, MoreVertical, FileText, RefreshCw } from 'lucide-react';
import { auth, db } from '../../lib/firebase';
import { collection, getDocs, onSnapshot, query, orderBy, limit } from 'firebase/firestore';
import {
  createSharedSubscription,
  invalidateSharedChannels,
  waitForFirebaseAuthReady,
} from '../../lib/firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart, recordOneShotRead } from '../../lib/clientFirestoreMetrics';
import { subscribeToCurriculumSubjects } from '../../lib/subjectService';
import { subscribeToClasses } from '../../lib/classService';
import { SubjectConfig, ClassSection } from '../../data/adminData';

interface AssignmentRecord {
  id: string;
  title: string;
  subjectName?: string;
  subject?: string;
  targetClass?: string;
  class?: string;
  dueDate?: string;
  totalSubmissions?: number;
  totalStudents?: number;
  status?: string;
  teacherName?: string;
}

export const AssignmentsOverviewView: React.FC = () => {
  const [assignments, setAssignments] = useState<AssignmentRecord[]>([]);
  const [subjects, setSubjects] = useState<SubjectConfig[]>([]);
  const [classes, setClasses] = useState<ClassSection[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [lastUpdatedLabel, setLastUpdatedLabel] = useState<string | null>(null);

  const [subjectFilter, setSubjectFilter] = useState('All');
  const [classFilter, setClassFilter] = useState('All');
  const [searchTerm, setSearchTerm] = useState('');

  // 1. Subscribe to real-time subjects
  useEffect(() => {
    const unsub = subscribeToCurriculumSubjects((subs) => {
      setSubjects(subs);
    });
    return () => unsub();
  }, []);

  // 2. Subscribe to real-time classes
  useEffect(() => {
    const unsub = subscribeToClasses((cls) => {
      setClasses(cls);
    });
    return () => unsub();
  }, []);

  const fetchAssignmentsLatest100 = useCallback(async (isManual = false): Promise<AssignmentRecord[]> => {
    if (!db) return [];
    await waitForFirebaseAuthReady(auth);
    const startedAt = Date.now();
    const qAsg = query(collection(db, 'assignments'), orderBy('createdAt', 'desc'), limit(100));
    const snap = await getDocs(qAsg);
    recordOneShotRead({
      collection: 'assignments',
      label: 'admin_assignments_latest_100',
      source: 'AssignmentsOverviewView',
      operation: 'getDocs',
      docCount: snap.size,
      fromCache: isSnapshotFromCache(snap),
      durationMs: Date.now() - startedAt,
      fetchMode: isManual ? 'manual' : 'initial',
    });
    const list: AssignmentRecord[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      list.push({
        id: docSnap.id,
        title: data.title || 'Untitled Assignment',
        subjectName: data.subjectName || data.subject || 'General',
        targetClass: data.targetClass || data.class || 'All Classes',
        dueDate: data.dueDate || data.deadline || 'No due date',
        totalSubmissions: Number(data.totalSubmissions) || 0,
        totalStudents: Number(data.totalStudents) || 0,
        status: data.status || 'Active',
        teacherName: data.teacherName || data.createdByName || 'Faculty Instructor',
      });
    });
    return list;
  }, []);

  // 3. Cached TTL fetch (10 min, zero persistent listener) with instant manual refresh
  useEffect(() => {
    if (!db) {
      setAssignments([]);
      setIsLoading(false);
      return;
    }

    const unsub = createSharedSubscription<AssignmentRecord[]>(
      'admin:assignments:latest100',
      (emit) => {
        const tracker = recordListenerStart({
          collection: 'assignments',
          label: 'admin_assignments_latest_100',
          source: 'AssignmentsOverviewView',
        });
        try {
          const q = query(collection(db, 'assignments'), orderBy('createdAt', 'desc'), limit(100));
          const innerUnsub = onSnapshot(
            q,
            (snapshot) => {
              tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
              const list: AssignmentRecord[] = [];
              snapshot.forEach((docSnap) => {
                const data = docSnap.data();
                list.push({
                  id: docSnap.id,
                  title: data.title || 'Untitled Assignment',
                  subjectName: data.subjectName || data.subject || 'General',
                  targetClass: data.targetClass || data.class || 'All Classes',
                  dueDate: data.dueDate || data.deadline || 'No due date',
                  totalSubmissions: Number(data.totalSubmissions) || 0,
                  totalStudents: Number(data.totalStudents) || 0,
                  status: data.status || 'Active',
                  teacherName: data.teacherName || data.createdByName || 'Faculty Instructor',
                });
              });
              emit(list);
            },
            (error) => {
              console.info('[Assignments Overview] Listener notice:', error.message);
              setIsLoading(false);
            }
          );
          return () => {
            innerUnsub();
            tracker.recordEnd();
          };
        } catch {
          tracker.recordEnd();
          setIsLoading(false);
          return () => {};
        }
      },
      (list) => {
        setAssignments(list);
        setIsLoading(false);
        setLastUpdatedLabel(
          new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        );
      },
      {
        mode: 'cached_ttl',
        fetchOnceTtlMs: 10 * 60 * 1000,
        fetchOnce: () => fetchAssignmentsLatest100(false),
        metrics: {
          collection: 'assignments',
          label: 'admin_assignments_latest_100',
          source: 'AssignmentsOverviewView',
        },
      }
    );
    return () => unsub();
  }, [fetchAssignmentsLatest100]);

  const handleManualRefresh = async () => {
    if (isRefreshing || !db) return;
    setIsRefreshing(true);
    try {
      invalidateSharedChannels('admin:assignments:latest100');
      const fresh = await fetchAssignmentsLatest100(true);
      setAssignments(fresh);
      setLastUpdatedLabel(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      );
    } finally {
      setIsRefreshing(false);
    }
  };

  const filtered = assignments.filter((asg) => {
    const subj = asg.subjectName || asg.subject || '';
    const cls = asg.targetClass || asg.class || '';

    if (subjectFilter !== 'All' && subj.toLowerCase() !== subjectFilter.toLowerCase()) return false;
    if (classFilter !== 'All' && cls.toLowerCase() !== classFilter.toLowerCase()) return false;
    if (searchTerm.trim() && !asg.title.toLowerCase().includes(searchTerm.toLowerCase())) return false;
    return true;
  });

  return (
    <div className="space-y-5">
      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">Assignments Overview</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Track deadlines and submissions by subject and section.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          {lastUpdatedLabel && (
            <span className="text-[11px] font-medium text-[#806A56]">
              Synced {lastUpdatedLabel}
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleManualRefresh()}
            disabled={isRefreshing || isLoading}
            className="min-h-[34px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#493222] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            title="Refresh latest assignments"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {/* 2. Filters & Search */}
      <div className="bg-[#FFF9F1] p-3 rounded-2xl border border-[#E6D8C7] flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {/* Subject Filter */}
          <select
            value={subjectFilter}
            onChange={(e) => setSubjectFilter(e.target.value)}
            className="px-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
          >
            <option value="All">All Subjects</option>
            {subjects.map((s) => (
              <option key={s.id} value={s.name}>
                {s.name} ({s.code})
              </option>
            ))}
          </select>

          {/* Class Filter */}
          <select
            value={classFilter}
            onChange={(e) => setClassFilter(e.target.value)}
            className="px-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
          >
            <option value="All">All Classes</option>
            {classes.map((cls) => {
              const label = `${cls.class} ${cls.section}`.trim();
              return (
                <option key={cls.id} value={label}>
                  {label}
                </option>
              );
            })}
          </select>
        </div>

        {/* Search */}
        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search assignments..."
            className="w-full pl-9 pr-3.5 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60"
          />
        </div>
      </div>

      {/* 3. Table */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        {isLoading ? (
          <div className="p-8 text-center text-xs text-[#806A56]">
            Loading assignments from university database...
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <FileText className="w-10 h-10 text-[#806A56]/40 mx-auto" />
            <p className="text-sm font-bold text-[#38271C]">No assignments created yet</p>
            <p className="text-xs text-[#806A56] max-w-sm mx-auto">
              Assignments published by course instructors will appear here in real-time with submission tracking.
            </p>
          </div>
        ) : (
          <AdminTableScroll label="Assignments">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
                <tr>
                  <th className="py-3 px-4 w-12">#</th>
                  <th className="py-3 px-4">Title</th>
                  <th className="py-3 px-4">Subject</th>
                  <th className="py-3 px-4">Class</th>
                  <th className="py-3 px-4">Instructor</th>
                  <th className="py-3 px-4">Due Date</th>
                  <th className="py-3 px-4">Submissions</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
                {filtered.map((asg, idx) => (
                  <tr key={asg.id} className="hover:bg-[#F3E9DD]/40 transition-colors">
                    <td className="py-3.5 px-4 font-semibold text-[#806A56]">{idx + 1}</td>
                    <td className="py-3.5 px-4 font-bold text-[#38271C]">{asg.title}</td>
                    <td className="py-3.5 px-4 font-semibold text-[#493222]">{asg.subjectName}</td>
                    <td className="py-3.5 px-4 font-mono font-bold text-[#806A56]">{asg.targetClass}</td>
                    <td className="py-3.5 px-4 text-[#806A56]">{asg.teacherName}</td>
                    <td className="py-3.5 px-4 text-[#806A56]">{asg.dueDate}</td>
                    <td className="py-3.5 px-4">
                      <span className="font-bold text-[#38271C]">
                        {asg.totalSubmissions}{asg.totalStudents ? `/${asg.totalStudents}` : ''}
                      </span>
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`px-2.5 py-0.5 text-[10px] font-bold rounded-full ${
                          asg.status?.toLowerCase() === 'active'
                            ? 'bg-[#EAF2E9] text-[#668064]'
                            : 'bg-[#FDE8E4] text-[#C84B31]'
                        }`}
                      >
                        {asg.status}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 text-right">
                      <button
                        title="Actions"
                        className="p-1.5 hover:bg-[#EFE3D3] rounded-lg text-[#806A56] hover:text-[#38271C] cursor-pointer"
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </AdminTableScroll>
        )}
      </div>
    </div>
  );
};
