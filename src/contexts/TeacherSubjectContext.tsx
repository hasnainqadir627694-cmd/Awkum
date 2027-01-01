import { apiFetch as fetch } from '../lib/apiFetch';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  AdminUser,
  SubjectConfig,
  SubjectTeacherAssignment,
} from '../data/adminData';
import { auth } from '../lib/firebase';
import { subscribeToTeacherSubjectAssignments } from '../lib/subjectService';
import {
  computeRevocationNoticePolicy,
  getTeacherLastReactivationAckStorageKey,
  getTeacherPreferredAssignmentStorageKey,
  resolveSelectedAssignment,
  sanitizeAssignmentToSubjectConfig,
  shouldApplyReactivationFocus,
  TeacherRevocationNoticeMode,
} from '../lib/multiSubjectTeachingPolicy';
import {
  buildInstantTeacherStorageKey,
  readInstantTeacherPortalSnapshot,
  saveInstantTeacherAssignmentsSnapshot,
} from '../lib/instantHydrationCache';

interface TeacherSubjectContextValue {
  activeAssignments: SubjectTeacherAssignment[];
  activeSubjects: SubjectConfig[];
  selectedAssignment: SubjectTeacherAssignment | null;
  selectedSubject: SubjectConfig | null;
  isLoading: boolean;
  hasSyncedOnce: boolean;
  syncError: string | null;
  isSwitching: boolean;
  revocationNoticeMode: TeacherRevocationNoticeMode;
  revocationNotice: string | null;
  switchSubject: (assignmentId: string) => void;
  refreshAssignments: () => Promise<void>;
  hasMultipleSectionsForSameSubject: boolean;
  reactivationFocusTick: number;
}

const TeacherSubjectContext = createContext<TeacherSubjectContextValue | null>(null);

interface TeacherSubjectProviderProps {
  currentUser: AdminUser;
  children: React.ReactNode;
}

export const TeacherSubjectProvider: React.FC<TeacherSubjectProviderProps> = ({
  currentUser,
  children,
}) => {
  const uid = (currentUser.uid || currentUser.id || '').trim();
  const storageKey = uid ? getTeacherPreferredAssignmentStorageKey(uid) : '';
  const reactivationAckKey = uid ? getTeacherLastReactivationAckStorageKey(uid) : '';

  const initialCachedTeacherSnapshot =
    uid && currentUser.teacherStatus !== 'revoked'
      ? readInstantTeacherPortalSnapshot(uid)
      : null;
  const initialCachedAssignments = initialCachedTeacherSnapshot?.activeAssignments ?? [];
  const initialCachedSubjects =
    initialCachedTeacherSnapshot?.activeSubjects &&
    initialCachedTeacherSnapshot.activeSubjects.length > 0
      ? initialCachedTeacherSnapshot.activeSubjects
      : initialCachedAssignments.map((a) => sanitizeAssignmentToSubjectConfig(a));

  const [activeAssignments, setActiveAssignments] = useState<SubjectTeacherAssignment[]>(
    () => initialCachedAssignments
  );
  const [activeSubjects, setActiveSubjects] = useState<SubjectConfig[]>(
    () => initialCachedSubjects
  );
  const [selectedAssignmentId, setSelectedAssignmentId] = useState<string | null>(() => {
    let preferred: string | null = null;
    if (storageKey && typeof window !== 'undefined') {
      try {
        preferred = window.localStorage.getItem(storageKey);
      } catch {
        preferred = null;
      }
    }
    if (initialCachedAssignments.length > 0) {
      return (
        resolveSelectedAssignment(initialCachedAssignments, preferred, null).selected?.id || null
      );
    }
    return preferred;
  });
  const [isLoading, setIsLoading] = useState<boolean>(
    () => currentUser.teacherStatus !== 'revoked' && initialCachedAssignments.length === 0
  );
  const [hasSyncedOnce, setHasSyncedOnce] = useState<boolean>(
    () => currentUser.teacherStatus === 'revoked' || initialCachedAssignments.length > 0
  );
  const [syncError, setSyncError] = useState<string | null>(null);
  const [isSwitching, setIsSwitching] = useState<boolean>(false);
  const [reactivationFocusTick, setReactivationFocusTick] = useState<number>(0);

  const selectedIdRef = useRef<string | null>(selectedAssignmentId);
  selectedIdRef.current = selectedAssignmentId;
  const activeAssignmentsCountRef = useRef<number>(activeAssignments.length);
  activeAssignmentsCountRef.current = activeAssignments.length;
  const hadActivePreviouslyRef = useRef<boolean>(
    initialCachedAssignments.length > 0 ||
      (Array.isArray(currentUser.assignedSubjects) && currentUser.assignedSubjects.length > 0)
  );
  const snapshotEpochRef = useRef<number>(0);
  const switchVersionRef = useRef<number>(0);
  const refreshSeqRef = useRef<number>(0);
  const didTriggerSectionBackfillRef = useRef<string>('');

  const readPreferredId = useCallback((): string | null => {
    if (!storageKey || typeof window === 'undefined') return null;
    try {
      return window.localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  }, [storageKey]);

  const writePreferredId = useCallback(
    (assignmentId: string | null) => {
      if (!storageKey || typeof window === 'undefined') return;
      try {
        if (assignmentId) {
          window.localStorage.setItem(storageKey, assignmentId);
        } else {
          window.localStorage.removeItem(storageKey);
        }
      } catch {
        // Ignore storage quota errors
      }
    },
    [storageKey]
  );

  const applyAssignmentsUpdate = useCallback(
    (assignments: SubjectTeacherAssignment[], subjects: SubjectConfig[]) => {
      if (assignments.length > 0) {
        hadActivePreviouslyRef.current = true;
      }
      const resolution = resolveSelectedAssignment(
        assignments,
        readPreferredId(),
        selectedIdRef.current
      );

      setActiveAssignments(assignments);
      setActiveSubjects(subjects);
      const nextId = resolution.selected?.id || null;
      setSelectedAssignmentId(nextId);
      // Persist valid selection OR clear stale selection when 0 active assignments remain
      writePreferredId(nextId);
      if (uid) {
        if (assignments.length > 0 && nextId && currentUser.teacherStatus !== 'revoked') {
          saveInstantTeacherAssignmentsSnapshot({
            uid,
            assignmentId: nextId,
            activeAssignments: assignments,
            activeSubjects: subjects,
          });
        } else if (assignments.length === 0 && typeof window !== 'undefined') {
          try {
            window.localStorage.removeItem(buildInstantTeacherStorageKey(uid));
          } catch {}
        }
      }
      setSyncError(null);
      setHasSyncedOnce(true);
      setIsLoading(false);
    },
    [uid, currentUser.teacherStatus, readPreferredId, writePreferredId]
  );

  useEffect(() => {
    if (currentUser.teacherStatus === 'revoked') {
      setActiveAssignments([]);
      setActiveSubjects([]);
      setSelectedAssignmentId(null);
      writePreferredId(null);
      if (uid && typeof window !== 'undefined') {
        try {
          window.localStorage.removeItem(buildInstantTeacherStorageKey(uid));
        } catch {}
      }
      setSyncError(null);
      setHasSyncedOnce(true);
      setIsLoading(false);
      return;
    }

    if (activeAssignmentsCountRef.current === 0) {
      setIsLoading(true);
    }
    setSyncError(null);
    const unsubscribe = subscribeToTeacherSubjectAssignments(
      { uid: currentUser.uid, email: currentUser.email, name: currentUser.name },
      (assignments, subjects) => {
        snapshotEpochRef.current += 1;
        applyAssignmentsUpdate(assignments, subjects);
      },
      (errMessage) => {
        // Keep cached subjects intact when offline; only surface error state if no cached workspace exists
        if (activeAssignmentsCountRef.current === 0) {
          setSyncError(errMessage || 'Unable to verify your teaching assignments.');
        }
        setIsLoading(false);
      }
    );

    return () => unsubscribe();
  }, [
    uid,
    currentUser.uid,
    currentUser.email,
    currentUser.name,
    currentUser.teacherStatus,
    applyAssignmentsUpdate,
    writePreferredId,
  ]);

  // Direct teacher straight into a newly reactivated subject management portal once per reactivation event
  useEffect(() => {
    if (!currentUser.lastReactivatedAt || activeAssignments.length === 0) return;

    let acknowledgedAt: string | null = null;
    if (reactivationAckKey && typeof window !== 'undefined') {
      try {
        acknowledgedAt = window.localStorage.getItem(reactivationAckKey);
      } catch {
        acknowledgedAt = null;
      }
    }

    const focusTarget = shouldApplyReactivationFocus({
      lastReactivatedAssignmentId: currentUser.lastReactivatedAssignmentId,
      lastReactivatedSubjectId: currentUser.lastReactivatedSubjectId,
      lastReactivatedAt: currentUser.lastReactivatedAt,
      acknowledgedAt,
      activeAssignments,
    });

    if (!focusTarget) return;

    setSelectedAssignmentId(focusTarget.id);
    writePreferredId(focusTarget.id);
    if (reactivationAckKey && typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(reactivationAckKey, currentUser.lastReactivatedAt);
      } catch {
        // Ignore storage quota errors
      }
    }
    setReactivationFocusTick((n) => n + 1);
  }, [
    currentUser.lastReactivatedAssignmentId,
    currentUser.lastReactivatedSubjectId,
    currentUser.lastReactivatedAt,
    activeAssignments,
    reactivationAckKey,
    writePreferredId,
  ]);

  const switchSubject = useCallback(
    (assignmentId: string) => {
      const target = activeAssignments.find((a) => a.id === assignmentId);
      if (!target) return;
      const version = ++switchVersionRef.current;
      setIsSwitching(true);
      setSelectedAssignmentId(target.id);
      writePreferredId(target.id);
      queueMicrotask(() => {
        if (switchVersionRef.current === version) {
          setIsSwitching(false);
        }
      });
    },
    [activeAssignments, writePreferredId]
  );

  const refreshAssignments = useCallback(async () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const reqEpoch = snapshotEpochRef.current;
    const reqSeq = ++refreshSeqRef.current;
    const user = auth?.currentUser;
    if (!user) return;
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/teacher/assignments', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        if (res.status >= 500 && !hasSyncedOnce) {
          setSyncError('Unable to reach server while refreshing teaching assignments.');
          setIsLoading(false);
        }
        return;
      }
      const data = await res.json().catch(() => ({}));
      // Ignore stale responses if a newer real-time snapshot or newer refresh started
      if (snapshotEpochRef.current !== reqEpoch || refreshSeqRef.current !== reqSeq) {
        return;
      }
      if (Array.isArray(data.assignments)) {
        const fetched = data.assignments as SubjectTeacherAssignment[];
        const mapped = fetched.map((a) => sanitizeAssignmentToSubjectConfig(a));
        applyAssignmentsUpdate(fetched, mapped);
      }
    } catch {
      if (!hasSyncedOnce) {
        setSyncError('Network error while checking teaching assignments.');
        setIsLoading(false);
      }
    }
  }, [applyAssignmentsUpdate, hasSyncedOnce]);

  // Automatically reconcile when browser regains network connectivity
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleOnline = () => {
      void refreshAssignments();
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [refreshAssignments]);

  // Backfill assignedSectionIds once for existing active teachers whose user doc predates section-scoped rules
  useEffect(() => {
    if (!uid || currentUser.role !== 'teacher' || currentUser.teacherStatus === 'revoked') return;
    if (Array.isArray(currentUser.assignedSectionIds) && currentUser.assignedSectionIds.length > 0) return;
    if (didTriggerSectionBackfillRef.current === uid) return;
    didTriggerSectionBackfillRef.current = uid;
    void refreshAssignments();
  }, [uid, currentUser.role, currentUser.teacherStatus, currentUser.assignedSectionIds, refreshAssignments]);

  const selectedAssignment = useMemo(() => {
    if (!activeAssignments.length) return null;
    return (
      activeAssignments.find((a) => a.id === selectedAssignmentId) || activeAssignments[0]
    );
  }, [activeAssignments, selectedAssignmentId]);

  const selectedSubject = useMemo(() => {
    if (!selectedAssignment) return null;
    return (
      activeSubjects.find((s) => s.assignmentId === selectedAssignment.id) ||
      activeSubjects.find(
        (s) =>
          s.id === selectedAssignment.subjectId &&
          (s.assignedClass || '') === (selectedAssignment.assignedClass || '')
      ) ||
      sanitizeAssignmentToSubjectConfig(selectedAssignment)
    );
  }, [activeSubjects, selectedAssignment]);

  const hasMultipleSectionsForSameSubject = useMemo(() => {
    if (!selectedAssignment) return false;
    return (
      activeAssignments.filter((a) => a.subjectId === selectedAssignment.subjectId).length > 1
    );
  }, [activeAssignments, selectedAssignment]);

  const revocationNoticeMode = useMemo(
    () =>
      computeRevocationNoticePolicy({
        activeAssignmentsCount: activeAssignments.length,
        isLoading,
        hasSyncedOnce,
        syncError,
        globalTeacherStatus: currentUser.teacherStatus,
        subjectAccessStatus: currentUser.subjectAccessStatus,
        hadActivePreviously: hadActivePreviouslyRef.current,
      }),
    [
      activeAssignments.length,
      isLoading,
      hasSyncedOnce,
      syncError,
      currentUser.teacherStatus,
      currentUser.subjectAccessStatus,
    ]
  );

  // CRITICAL: Revocation notice ONLY exists when confirmed activeAssignments === 0 due to revocation
  const revocationNotice = useMemo(() => {
    if (revocationNoticeMode !== 'all_subjects_revoked') return null;
    return "Your access to all assigned teaching subjects has been revoked. Please contact your institution's administration.";
  }, [revocationNoticeMode]);

  const value: TeacherSubjectContextValue = {
    activeAssignments,
    activeSubjects,
    selectedAssignment,
    selectedSubject,
    isLoading,
    hasSyncedOnce,
    syncError,
    isSwitching,
    revocationNoticeMode,
    revocationNotice,
    switchSubject,
    refreshAssignments,
    hasMultipleSectionsForSameSubject,
    reactivationFocusTick,
  };

  return (
    <TeacherSubjectContext.Provider value={value}>
      {children}
    </TeacherSubjectContext.Provider>
  );
};

export function useTeacherSubjectContext(): TeacherSubjectContextValue {
  const ctx = useContext(TeacherSubjectContext);
  if (!ctx) {
    throw new Error('useTeacherSubjectContext must be used inside TeacherSubjectProvider');
  }
  return ctx;
}
