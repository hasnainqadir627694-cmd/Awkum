import React, { useState, useEffect, useMemo } from 'react';
import {
  Calendar,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Send,
  Eye,
  X,
  Edit3,
  BookOpen,
  ArrowLeft,
  Check,
  ShieldCheck,
  Trash2,
  Plus,
  Copy,
  History,
  RotateCcw,
  Ban,
  CalendarDays,
  Search,
  Layers,
  UserCheck,
  UserX,
  CalendarRange,
  ChevronRight,
  RefreshCw,
  AlertCircle,
} from 'lucide-react';
import {
  RecurringSchedule,
  RecurringScheduleEntry,
  ScheduleOverrideItem,
  WeekdayCode,
  WEEKDAYS_ORDER,
  WEEKDAY_FULL_NAMES,
  validateScheduleDraft,
  timeStringToMinutes,
  formatMinutesTo12Hour,
  getKarachiDateTime,
  getOccurrencesForDate,
  extractActiveWeekdays,
  normalizeWeekday,
} from '../../lib/scheduleEngine';
import {
  saveScheduleDraft,
  publishSchedule,
  getPublishedSchedule,
  getScheduleDraft,
  subscribeToPublishedSchedule,
  subscribeToScheduleOverrides,
  saveScheduleOverride,
  deleteScheduleOverride,
  deleteScheduleEntries,
  resolveInitialWorkingSchedule,
  getScheduleHistory,
  restoreScheduleVersion,
  enrichScheduleEntriesWithSubjects,
  ScheduleHistoryRecord,
} from '../../lib/scheduleService';
import {
  getCachedSubjects,
  subscribeToCurriculumSubjects,
  getAllSubjectsFromFirestore,
} from '../../lib/subjectService';
import { doesOfferingMatchStudentSection } from '../../lib/academicStructurePolicy';
import { SubjectConfig } from '../../data/adminData';
import { WheelTimePicker } from '../common/WheelTimePicker';
import {
  type AcademicCalendarContext,
  type AcademicCalendarEntry,
  type AcademicCalendarSettings,
  compareIsoDates,
  evaluateAcademicCalendarDate,
  findCalendarConflictsForScheduleWindow,
  isValidIsoDateString,
} from '../../lib/academicCalendarPolicy';
import { fetchAcademicCalendarBundle } from '../../lib/academicCalendarService';
import { subscribeHeartbeatSync } from '../../lib/heartbeatSync';

interface CRSchedulePlannerViewProps {
  assignedClass: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  crUser: { id: string; name: string; email: string; uid?: string };
  representativeMode?: 'cr' | 'gr';
  onBackToDashboard: () => void;
}

type MainViewMode = 'planner' | 'exceptions' | 'validity' | 'history';

export const CRSchedulePlannerView: React.FC<CRSchedulePlannerViewProps> = ({
  assignedClass,
  classId,
  className,
  sectionId,
  sectionName,
  crUser,
  representativeMode = 'cr',
  onBackToDashboard,
}) => {
  const [viewMode, setViewMode] = useState<MainViewMode>('planner');

  // Main Schedule States
  const [publishedSchedule, setPublishedSchedule] = useState<RecurringSchedule | null>(null);
  const [workingSchedule, setWorkingSchedule] = useState<RecurringSchedule>({
    id: `draft_${assignedClass.toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
    classId: assignedClass,
    assignedClass,
    sectionId: sectionId || undefined,
    className,
    sectionName,
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2027-01-31',
    status: 'draft',
    publishedVersion: 0,
    items: [],
    activeDays: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const [availableSubjects, setAvailableSubjects] = useState<SubjectConfig[]>([]);
  const [isLoadingSubjects, setIsLoadingSubjects] = useState<boolean>(false);
  const [subjectsError, setSubjectsError] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<ScheduleOverrideItem[]>([]);
  const [historyRecords, setHistoryRecords] = useState<ScheduleHistoryRecord[]>([]);
  // Read-only Institutional Academic Calendar (Admin-owned; CR cannot modify institutional holidays/closures)
  const [institutionalCalendarSettings, setInstitutionalCalendarSettings] =
    useState<AcademicCalendarSettings | null>(null);
  const [institutionalCalendarEntries, setInstitutionalCalendarEntries] =
    useState<AcademicCalendarEntry[]>([]);
  const [isRefreshingInstitutionalCalendar, setIsRefreshingInstitutionalCalendar] =
    useState<boolean>(false);

  const loadInstitutionalCalendar = React.useCallback(async (forceRefresh = false) => {
    if (forceRefresh) setIsRefreshingInstitutionalCalendar(true);
    try {
      const bundle = await fetchAcademicCalendarBundle({ forceRefresh });
      if (bundle.success) {
        if (bundle.settings) setInstitutionalCalendarSettings(bundle.settings);
        setInstitutionalCalendarEntries(bundle.entries);
      }
    } finally {
      if (forceRefresh) setIsRefreshingInstitutionalCalendar(false);
    }
  }, []);

  // Planner Weekday Selection (canonical lowercase matching WEEKDAYS_ORDER)
  const [selectedDay, setSelectedDay] = useState<WeekdayCode>('mon');

  // Class Entry Form States
  const [isFormOpen, setIsFormOpen] = useState<boolean>(false);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [formSubjectId, setFormSubjectId] = useState<string>('');
  const [subjectSearchQuery, setSubjectSearchQuery] = useState<string>('');
  const [formStartTime, setFormStartTime] = useState<string>('09:00 AM');
  const [formEndTime, setFormEndTime] = useState<string>('10:25 AM');
  const [formRoom, setFormRoom] = useState<string>('Room 204');
  const [formNotes, setFormNotes] = useState<string>('');
  const [formValidationError, setFormValidationError] = useState<string | null>(null);

  // Authoritative resolved teacher for currently selected subject
  const [resolvedTeacher, setResolvedTeacher] = useState<{
    name: string;
    email?: string;
    uid?: string;
    status: 'active' | 'unassigned' | 'loading';
  }>({ name: '', status: 'unassigned' });

  // Validity Date Form States
  const [validitySemester, setValiditySemester] = useState<string>('Fall 2026');
  const [validityStartDate, setValidityStartDate] = useState<string>('2026-09-01');
  const [validityEndDate, setValidityEndDate] = useState<string>('2027-01-31');

  // Exception Form States
  const [exceptionDate, setExceptionDate] = useState<string>(() => getKarachiDateTime().dateString);
  const [exceptionModalItem, setExceptionModalItem] = useState<{
    entryId: string;
    subjectName: string;
    time: string;
    date: string;
    type: 'cancelled' | 'rescheduled';
  } | null>(null);
  const [exceptionReason, setExceptionReason] = useState<string>('');
  const [rescheduleStartTime, setRescheduleStartTime] = useState<string>('11:00 AM');
  const [rescheduleEndTime, setRescheduleEndTime] = useState<string>('12:25 PM');
  const [rescheduleRoom, setRescheduleRoom] = useState<string>('');
  const [exceptionValidationError, setExceptionValidationError] = useState<string | null>(null);
  const [isSavingException, setIsSavingException] = useState<boolean>(false);
  const [deletingOverrideId, setDeletingOverrideId] = useState<string | null>(null);

  // UI & Feedback States
  const [isSavingDraft, setIsSavingDraft] = useState<boolean>(false);
  const [isPublishing, setIsPublishing] = useState<boolean>(false);
  const [isDeleting, setIsDeleting] = useState<boolean>(false);
  const [isRestoringVersion, setIsRestoringVersion] = useState<boolean>(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [publishWarning, setPublishWarning] = useState('');
  const [showConfirmPublishModal, setShowConfirmPublishModal] = useState<boolean>(false);
  const [entryToDelete, setEntryToDelete] = useState<RecurringScheduleEntry | null>(null);
  const [dayToClear, setDayToClear] = useState<{
    day: WeekdayCode;
    entries: RecurringScheduleEntry[];
  } | null>(null);
  const [versionToRestore, setVersionToRestore] = useState<ScheduleHistoryRecord | null>(null);
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);

  const showToast = (text: string, type: 'success' | 'error' | 'info' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 4500);
  };

  useEffect(() => {
    const warn = (event: Event) => {
      if ((event as CustomEvent).detail === assignedClass) {
        setToastMessage({ type: 'error', text: 'Timetable saved. Reminder sync failed. Check your connection and publish again.' });
      }
    };
    window.addEventListener('awkum:schedule-sync-failed', warn);
    return () => window.removeEventListener('awkum:schedule-sync-failed', warn);
  }, [assignedClass]);

  // 1. Initial Load and Real-time Listeners
  useEffect(() => {
    let cancelled = false;

    // A & B. Load authoritative draft & published schedules together so an intentionally
    // emptied draft (items: []) is NEVER overwritten by an older published schedule.
    Promise.all([
      getScheduleDraft(assignedClass),
      getPublishedSchedule(assignedClass),
    ]).then(([draft, pub]) => {
      if (cancelled) return;
      if (pub) {
        setPublishedSchedule(pub);
      }

      const initialWorking = resolveInitialWorkingSchedule(draft, pub);
      if (initialWorking) {
        setWorkingSchedule({
          ...initialWorking,
          assignedClass: initialWorking.assignedClass || assignedClass,
          sectionId: sectionId || initialWorking.sectionId,
          className: className || initialWorking.className,
          sectionName: sectionName || initialWorking.sectionName,
        });
        if (initialWorking.semester) setValiditySemester(initialWorking.semester);
        if (initialWorking.startDate) setValidityStartDate(initialWorking.startDate);
        if (initialWorking.endDate) setValidityEndDate(initialWorking.endDate);
      } else {
        setWorkingSchedule((prev) => ({
          ...prev,
          classId: assignedClass,
          assignedClass,
          sectionId: sectionId || prev.sectionId,
          className: className || prev.className,
          sectionName: sectionName || prev.sectionName,
        }));
      }
    });

    // C. Real-time published schedule listener
    const unsubPublished = subscribeToPublishedSchedule(assignedClass, (pub) => {
      if (!cancelled) {
        setPublishedSchedule(pub);
      }
    });

    // D. Real-time overrides listener
    const unsubOverrides = subscribeToScheduleOverrides(assignedClass, (ovs) => {
      if (!cancelled) {
        setOverrides(ovs);
      }
    });

    // E. Real-time curriculum subjects (reuses shared bounded subscription scoped to sectionId when available)
    setSubjectsError(null);
    const cleanSectionId = String(sectionId || '').trim();
    const cached = cleanSectionId
      ? getCachedSubjects().filter((s) =>
          doesOfferingMatchStudentSection(s, {
            sectionId: cleanSectionId,
            classId,
            assignedClass,
          })
        )
      : getCachedSubjects();
    if (cached.length > 0) {
      setAvailableSubjects(cached);
      setIsLoadingSubjects(false);
    } else {
      setIsLoadingSubjects(true);
    }

    const unsubSubjects = subscribeToCurriculumSubjects(
      (subs) => {
        if (cancelled) return;
        setAvailableSubjects(subs);
        setIsLoadingSubjects(false);
      },
      cleanSectionId ? { sectionId: cleanSectionId } : undefined
    );

    // F. Schedule version history
    getScheduleHistory(assignedClass).then((hist) => {
      if (!cancelled) {
        setHistoryRecords(hist);
      }
    });

    // G. Read-only Institutional Academic Calendar context (boot + 6-hour heartbeat)
    void loadInstitutionalCalendar(false);
    const unsubHeartbeat = subscribeHeartbeatSync(() => {
      if (!cancelled) void loadInstitutionalCalendar(true);
    });

    return () => {
      cancelled = true;
      unsubPublished();
      unsubOverrides();
      unsubSubjects();
      unsubHeartbeat();
    };
  }, [assignedClass, classId, className, sectionId, sectionName, loadInstitutionalCalendar]);

  // 1b. Live-sync faculty metadata onto saved timetable entries whenever subject assignments update
  useEffect(() => {
    if (availableSubjects.length === 0) return;
    setWorkingSchedule((prev) => {
      if (!prev.items || prev.items.length === 0) return prev;
      const synced = enrichScheduleEntriesWithSubjects(prev.items, availableSubjects);
      if (synced.updatedCount === 0) return prev;
      return {
        ...prev,
        items: synced.items,
      };
    });
  }, [availableSubjects]);

  // 2. Filter subjects relevant to CR's authorized section
  const authorizedSubjects = useMemo(() => {
    const cleanSectionId = String(sectionId || '').trim();
    if (cleanSectionId) {
      return availableSubjects.filter(
        (subj) =>
          subj.isActive &&
          doesOfferingMatchStudentSection(subj, {
            sectionId: cleanSectionId,
            classId,
            assignedClass,
          })
      );
    }

    const cleanTargetClass = assignedClass.trim().toLowerCase().replace(/\s+/g, '');
    const scoped = availableSubjects.filter((subj) => {
      if (!subj.isActive) return false;
      if (!subj.assignedClass) return true; // Universal course
      const cleanSubjClass = subj.assignedClass.trim().toLowerCase().replace(/\s+/g, '');
      return (
        cleanSubjClass === cleanTargetClass ||
        cleanSubjClass === 'all' ||
        cleanSubjClass === 'general'
      );
    });

    // If legacy class filter returns empty without sectionId, fallback to active subjects so legacy CR is not blocked
    return scoped.length > 0 ? scoped : availableSubjects.filter((s) => s.isActive);
  }, [availableSubjects, assignedClass, sectionId, classId]);

  // 3. Search-filtered subjects in dropdown
  const filteredDropdownSubjects = useMemo(() => {
    if (!subjectSearchQuery.trim()) return authorizedSubjects;
    const q = subjectSearchQuery.toLowerCase();
    return authorizedSubjects.filter(
      (s) =>
        s.code.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        (s.assignedTeacher && s.assignedTeacher.toLowerCase().includes(q))
    );
  }, [authorizedSubjects, subjectSearchQuery]);

  // 4. Resolve Active Teacher whenever formSubjectId changes
  useEffect(() => {
    if (!formSubjectId) {
      setResolvedTeacher({ name: '', status: 'unassigned' });
      return;
    }

    const matchedSubject = availableSubjects.find((s) => s.id === formSubjectId);
    if (!matchedSubject) {
      setResolvedTeacher({ name: '', status: 'unassigned' });
      return;
    }

    // Check sanitized curriculum offering metadata (live-synced from publicSubjectOfferings)
    if (matchedSubject.assignedTeacher && matchedSubject.status !== 'Unassigned') {
      setResolvedTeacher({
        name: matchedSubject.assignedTeacher,
        email: matchedSubject.teacherEmail || undefined,
        uid: matchedSubject.teacherUid || undefined,
        status: 'active',
      });
    } else {
      setResolvedTeacher({
        name: '',
        status: 'unassigned',
      });
    }
  }, [formSubjectId, availableSubjects, sectionId, assignedClass]);

  // 5. Reset Class Entry Form
  const handleResetForm = () => {
    setFormSubjectId('');
    setSubjectSearchQuery('');
    setFormStartTime('09:00 AM');
    setFormEndTime('10:25 AM');
    setFormRoom('Room 204');
    setFormNotes('');
    setEditingEntryId(null);
    setFormValidationError(null);
    setIsFormOpen(false);
  };

  // 6. Open Entry Form to Add New Class
  const handleOpenAddClass = () => {
    handleResetForm();
    setIsFormOpen(true);
  };

  // 7. Open Entry Form to Edit Existing Class
  const handleOpenEditClass = (entry: RecurringScheduleEntry) => {
    setEditingEntryId(entry.id);
    setSelectedDay(normalizeWeekday(entry.day));
    setFormSubjectId(entry.subjectId);
    setSubjectSearchQuery('');
    setFormStartTime(entry.startTime);
    setFormEndTime(entry.endTime);
    setFormRoom(entry.room || 'Room 204');
    setFormNotes(entry.notes || '');
    setFormValidationError(null);
    setIsFormOpen(true);
  };

  // 8. Validate and Save Class Entry
  const handleSaveClassEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormValidationError(null);

    if (!formSubjectId) {
      setFormValidationError('Please select a registered curriculum subject from Firebase.');
      return;
    }

    const matchedSubject = availableSubjects.find((s) => s.id === formSubjectId);
    if (!matchedSubject) {
      setFormValidationError('Selected subject record could not be found in curriculum catalog.');
      return;
    }

    const startMinutes = timeStringToMinutes(formStartTime);
    const endMinutes = timeStringToMinutes(formEndTime);

    if (endMinutes <= startMinutes) {
      setFormValidationError('End time must be after start time.');
      return;
    }

    if (endMinutes - startMinutes < 15) {
      setFormValidationError('Class duration must be at least 15 minutes.');
      return;
    }

    const canonicalDay = normalizeWeekday(selectedDay);

    // Check overlapping periods on the same day (excluding current entry if editing)
    const otherEntriesOnDay = workingSchedule.items.filter(
      (item) => normalizeWeekday(item.day) === canonicalDay && item.id !== editingEntryId
    );

    for (const item of otherEntriesOnDay) {
      const itemStart = timeStringToMinutes(item.startTime);
      const itemEnd = timeStringToMinutes(item.endTime);

      const hasOverlap = Math.max(startMinutes, itemStart) < Math.min(endMinutes, itemEnd);
      if (hasOverlap) {
        setFormValidationError(
          `Time conflict: Overlaps with ${item.subjectCode || item.subjectName} (${item.startTime} – ${item.endTime}) on ${WEEKDAY_FULL_NAMES[canonicalDay]}.`
        );
        return;
      }
    }

    const entryId = editingEntryId || `entry_${canonicalDay}_${Date.now()}`;
    const newEntry: RecurringScheduleEntry = {
      id: entryId,
      day: canonicalDay,
      startTime: formStartTime,
      endTime: formEndTime,
      subjectId: matchedSubject.id,
      subjectCode: matchedSubject.code,
      subjectName: matchedSubject.name,
      teacherUid: resolvedTeacher.status === 'active' && resolvedTeacher.uid ? resolvedTeacher.uid : undefined,
      teacherName: resolvedTeacher.status === 'active' && resolvedTeacher.name ? resolvedTeacher.name : undefined,
      teacherEmail: resolvedTeacher.email,
      room: formRoom.trim() || 'Room 204',
      notes: formNotes.trim() || undefined,
    };

    let updatedItems: RecurringScheduleEntry[];
    if (editingEntryId) {
      updatedItems = workingSchedule.items.map((it) => (it.id === editingEntryId ? newEntry : it));
    } else {
      updatedItems = [...workingSchedule.items, newEntry];
    }

    // Sort items chronologically
    updatedItems.sort((a, b) => {
      const dayDiff =
        WEEKDAYS_ORDER.indexOf(normalizeWeekday(a.day)) -
        WEEKDAYS_ORDER.indexOf(normalizeWeekday(b.day));
      if (dayDiff !== 0) return dayDiff;
      return timeStringToMinutes(a.startTime) - timeStringToMinutes(b.startTime);
    });

    const nextSchedule: RecurringSchedule = {
      ...workingSchedule,
      assignedClass: workingSchedule.assignedClass || assignedClass,
      sectionId: sectionId || workingSchedule.sectionId,
      className: className || workingSchedule.className,
      sectionName: sectionName || workingSchedule.sectionName,
      items: updatedItems,
      activeDays: extractActiveWeekdays(updatedItems),
      updatedAt: new Date().toISOString(),
    };

    // Persist draft to Firestore and verify success before updating UI state
    setIsSavingDraft(true);
    const saveRes = await saveScheduleDraft(nextSchedule);
    setIsSavingDraft(false);

    if (!saveRes.success) {
      setFormValidationError(saveRes.error || 'Failed to save class period. Please try again.');
      showToast(saveRes.error || 'Failed to save schedule draft.', 'error');
      return;
    }

    setWorkingSchedule(nextSchedule);
    handleResetForm();
    showToast(editingEntryId ? 'Class updated in schedule draft.' : 'Class added to weekly schedule.');
  };

  // 9. Confirm Permanent Delete of Single Class Entry (Draft + Live Student Schedule + Linked Overrides)
  const handleConfirmDeleteEntry = async () => {
    if (!entryToDelete || isDeleting) return;

    setIsDeleting(true);
    setDeleteError(null);

    const res = await deleteScheduleEntries({
      workingDraft: {
        ...workingSchedule,
        assignedClass: workingSchedule.assignedClass || assignedClass,
        sectionId: sectionId || workingSchedule.sectionId,
      },
      entryIdsToDelete: [entryToDelete.id],
      crUser: {
        uid: crUser.uid || crUser.id,
        email: crUser.email,
        name: crUser.name,
        role: representativeMode,
      },
      reasonLabel: `${entryToDelete.subjectCode || entryToDelete.subjectName} on ${WEEKDAY_FULL_NAMES[normalizeWeekday(entryToDelete.day)]}`,
    });

    setIsDeleting(false);

    if (!res.success || !res.updatedDraft) {
      setDeleteError(res.error || 'Unable to delete class entry. Please try again.');
      return;
    }

    setWorkingSchedule(res.updatedDraft);
    if (res.publishedSynced && res.updatedPublished) {
      setPublishedSchedule(res.updatedPublished);
      getScheduleHistory(assignedClass).then((hist) => setHistoryRecords(hist));
    }

    const removedLabel = `${entryToDelete.subjectCode || entryToDelete.subjectName}`;
    setEntryToDelete(null);
    setDeleteError(null);

    if (res.publishedSynced) {
      const overrideNote =
        res.removedOverridesCount > 0
          ? ` and ${res.removedOverridesCount} linked exception${res.removedOverridesCount === 1 ? '' : 's'} cleared`
          : '';
      showToast(`${removedLabel} permanently deleted — Student schedule updated live${overrideNote}.`);
    } else {
      showToast(`${removedLabel} permanently deleted from schedule draft.`);
    }
  };

  // 9b. Confirm Permanent Clear Day (All classes on selected weekday)
  const handleConfirmClearDay = async () => {
    if (!dayToClear || dayToClear.entries.length === 0 || isDeleting) return;

    setIsDeleting(true);
    setDeleteError(null);

    const targetIds = dayToClear.entries.map((entry) => entry.id);
    const dayLabel = WEEKDAY_FULL_NAMES[normalizeWeekday(dayToClear.day)];

    const res = await deleteScheduleEntries({
      workingDraft: {
        ...workingSchedule,
        assignedClass: workingSchedule.assignedClass || assignedClass,
        sectionId: sectionId || workingSchedule.sectionId,
      },
      entryIdsToDelete: targetIds,
      crUser: {
        uid: crUser.uid || crUser.id,
        email: crUser.email,
        name: crUser.name,
        role: representativeMode,
      },
      reasonLabel: `Cleared all ${targetIds.length} classes on ${dayLabel}`,
    });

    setIsDeleting(false);

    if (!res.success || !res.updatedDraft) {
      setDeleteError(res.error || `Unable to clear ${dayLabel}'s classes. Please try again.`);
      return;
    }

    setWorkingSchedule(res.updatedDraft);
    if (res.publishedSynced && res.updatedPublished) {
      setPublishedSchedule(res.updatedPublished);
      getScheduleHistory(assignedClass).then((hist) => setHistoryRecords(hist));
    }

    setDayToClear(null);
    setDeleteError(null);

    if (res.publishedSynced) {
      const overrideNote =
        res.removedOverridesCount > 0
          ? ` (${res.removedOverridesCount} linked exception${res.removedOverridesCount === 1 ? '' : 's'} removed)`
          : '';
      showToast(`Cleared ${targetIds.length} class${targetIds.length === 1 ? '' : 'es'} on ${dayLabel} — Student schedule updated live${overrideNote}.`);
    } else {
      showToast(`Cleared ${targetIds.length} class${targetIds.length === 1 ? '' : 'es'} on ${dayLabel} from draft.`);
    }
  };

  // 10. Copy Day Schedule to Another Weekday
  const handleCopyDaySchedule = async (targetDay: WeekdayCode) => {
    const canonicalSource = normalizeWeekday(selectedDay);
    const canonicalTarget = normalizeWeekday(targetDay);
    if (canonicalTarget === canonicalSource) return;

    const sourceEntries = workingSchedule.items.filter(
      (i) => normalizeWeekday(i.day) === canonicalSource
    );
    if (sourceEntries.length === 0) {
      showToast(`No classes scheduled on ${WEEKDAY_FULL_NAMES[canonicalSource]} to copy.`, 'error');
      return;
    }

    const clonedTargetEntries: RecurringScheduleEntry[] = sourceEntries.map((src, idx) => ({
      ...src,
      id: `entry_${canonicalTarget}_${Date.now()}_${idx}`,
      day: canonicalTarget,
    }));

    const otherEntries = workingSchedule.items.filter(
      (i) => normalizeWeekday(i.day) !== canonicalTarget
    );
    const combined = [...otherEntries, ...clonedTargetEntries];

    combined.sort((a, b) => {
      const dayDiff =
        WEEKDAYS_ORDER.indexOf(normalizeWeekday(a.day)) -
        WEEKDAYS_ORDER.indexOf(normalizeWeekday(b.day));
      if (dayDiff !== 0) return dayDiff;
      return timeStringToMinutes(a.startTime) - timeStringToMinutes(b.startTime);
    });

    const nextSchedule: RecurringSchedule = {
      ...workingSchedule,
      items: combined,
      activeDays: extractActiveWeekdays(combined),
      updatedAt: new Date().toISOString(),
    };

    setIsSavingDraft(true);
    const saveRes = await saveScheduleDraft(nextSchedule);
    setIsSavingDraft(false);

    if (!saveRes.success) {
      showToast(saveRes.error || 'Failed to copy day schedule.', 'error');
      return;
    }

    setWorkingSchedule(nextSchedule);
    setSelectedDay(canonicalTarget);
    showToast(`Copied ${sourceEntries.length} classes to ${WEEKDAY_FULL_NAMES[canonicalTarget]}.`);
  };

  // 11. Save Validity Range
  const handleSaveValidityDates = async () => {
    if (!validityStartDate || !validityEndDate) {
      showToast('Both start and end dates are required.', 'error');
      return;
    }

    if (new Date(validityEndDate).getTime() <= new Date(validityStartDate).getTime()) {
      showToast('End date must be after start date.', 'error');
      return;
    }

    const nextSchedule: RecurringSchedule = {
      ...workingSchedule,
      semester: validitySemester.trim() || 'Fall 2026',
      startDate: validityStartDate,
      endDate: validityEndDate,
      updatedAt: new Date().toISOString(),
    };

    setIsSavingDraft(true);
    const saveRes = await saveScheduleDraft(nextSchedule);
    setIsSavingDraft(false);

    if (!saveRes.success) {
      showToast(saveRes.error || 'Failed to update schedule validity settings.', 'error');
      return;
    }

    setWorkingSchedule(nextSchedule);
    showToast('Schedule validity period updated.');
    setViewMode('planner');
  };

  // 12. Publish Schedule to Students
  const handlePublishSchedule = async () => {
    if (isPublishing) return;
    const synced = enrichScheduleEntriesWithSubjects(workingSchedule.items, availableSubjects);
    const scheduleToPublish: RecurringSchedule = {
      ...workingSchedule,
      assignedClass: workingSchedule.assignedClass || assignedClass,
      sectionId: sectionId || workingSchedule.sectionId,
      className: className || workingSchedule.className,
      sectionName: sectionName || workingSchedule.sectionName,
      items: synced.items,
      activeDays: extractActiveWeekdays(synced.items),
    };

    const validation = validateScheduleDraft(scheduleToPublish);
    if (!validation.isValid) {
      showToast(validation.errors[0] || 'Please fix schedule validation errors before publishing.', 'error');
      setShowConfirmPublishModal(false);
      return;
    }

    setIsPublishing(true);
    try {
      setPublishWarning('');
      const res = await publishSchedule(scheduleToPublish, {
        uid: crUser.uid || crUser.id,
        email: crUser.email,
        name: crUser.name,
        role: representativeMode,
      });

      if (!res.success) {
        setPublishWarning(res.error || 'Failed to publish schedule.');
        return;
      }

      setWorkingSchedule((prev) => ({
        ...scheduleToPublish,
        publishedVersion: res.version || prev.publishedVersion,
        status: 'published',
      }));
      setShowConfirmPublishModal(false);
      showToast(`Weekly Schedule v${res.version || 1} published! Live for all students.`);

      // Refresh history records
      getScheduleHistory(assignedClass).then((hist) => setHistoryRecords(hist));
    } catch (err: any) {
      showToast(err?.message || 'Publishing failed.', 'error');
    } finally {
      setIsPublishing(false);
    }
  };

  // 13. Save Single-Day Override (Cancel or Reschedule)
  const handleSaveException = async () => {
    if (!exceptionModalItem || isSavingException) return;
    setExceptionValidationError(null);

    if (exceptionModalItem.type === 'rescheduled') {
      const startMins = timeStringToMinutes(rescheduleStartTime);
      const endMins = timeStringToMinutes(rescheduleEndTime);
      if (endMins <= startMins) {
        setExceptionValidationError('New end time must be after start time.');
        return;
      }
      if (endMins - startMins < 15) {
        setExceptionValidationError('Rescheduled class duration must be at least 15 minutes.');
        return;
      }
    }

    const overrideItem: ScheduleOverrideItem = {
      id: `${assignedClass.toLowerCase().replace(/[^a-z0-9]/g, '_')}_${exceptionModalItem.date}_${exceptionModalItem.entryId}`,
      classId: assignedClass,
      sectionId: sectionId || workingSchedule.sectionId || undefined,
      date: exceptionModalItem.date,
      entryId: exceptionModalItem.entryId,
      type: exceptionModalItem.type,
      reason: exceptionReason.trim() || undefined,
      rescheduledStartTime: exceptionModalItem.type === 'rescheduled' ? rescheduleStartTime : undefined,
      rescheduledEndTime: exceptionModalItem.type === 'rescheduled' ? rescheduleEndTime : undefined,
      rescheduledRoom: exceptionModalItem.type === 'rescheduled' && rescheduleRoom.trim() ? rescheduleRoom.trim() : undefined,
      createdAt: new Date().toISOString(),
      createdBy: {
        uid: crUser.uid || crUser.id,
        email: crUser.email,
        name: crUser.name,
        role: representativeMode,
      },
    };

    setIsSavingException(true);
    try {
      const res = await saveScheduleOverride(overrideItem);
      if (res.success) {
        showToast(
          exceptionModalItem.type === 'cancelled'
            ? `Class cancelled for ${exceptionModalItem.date} only.`
            : `Class rescheduled for ${exceptionModalItem.date} only.`
        );
        setExceptionModalItem(null);
        setExceptionReason('');
        setExceptionValidationError(null);
      } else {
        setExceptionValidationError(res.error || 'Failed to save date exception.');
        showToast(res.error || 'Failed to save date exception.', 'error');
      }
    } finally {
      setIsSavingException(false);
    }
  };

  // 14. Delete Exception
  const handleDeleteException = async (overrideId: string) => {
    if (deletingOverrideId) return;
    setDeletingOverrideId(overrideId);
    try {
      const res = await deleteScheduleOverride(overrideId, crUser.email, assignedClass, exceptionDate);
      if (res.success) {
        showToast('Exception removed. Recurring schedule restored for that date.');
      } else {
        showToast(res.error || 'Failed to delete exception.', 'error');
      }
    } finally {
      setDeletingOverrideId(null);
    }
  };

  // 15. Restore Historical Version (with in-app confirmation modal)
  const handleConfirmRestoreVersion = async () => {
    if (!versionToRestore || isRestoringVersion) return;

    setIsRestoringVersion(true);
    const enrichedRestore = enrichScheduleEntriesWithSubjects(
      (versionToRestore.items || []).map((it) => ({
        ...it,
        day: normalizeWeekday(it.day),
      })),
      availableSubjects
    );
    const record: ScheduleHistoryRecord = {
      ...versionToRestore,
      assignedClass: versionToRestore.assignedClass || assignedClass,
      sectionId: sectionId || versionToRestore.sectionId || workingSchedule.sectionId,
      items: enrichedRestore.items,
    };

    const res = await restoreScheduleVersion(assignedClass, record, {
      uid: crUser.uid || crUser.id,
      email: crUser.email,
      name: crUser.name,
      role: representativeMode,
    });
    setIsRestoringVersion(false);

    if (res.success) {
      const nextSemester = record.semester || workingSchedule.semester || 'Fall 2026';
      const nextStartDate = record.startDate || workingSchedule.startDate;
      const nextEndDate = record.endDate || workingSchedule.endDate;
      const nextActiveDays = extractActiveWeekdays(record.items);

      setWorkingSchedule((prev) => ({
        ...prev,
        assignedClass: record.assignedClass || assignedClass,
        sectionId: record.sectionId || prev.sectionId,
        semester: nextSemester,
        startDate: nextStartDate,
        endDate: nextEndDate,
        publishedVersion: res.version || record.version,
        status: 'published',
        items: record.items,
        activeDays: nextActiveDays,
        updatedAt: new Date().toISOString(),
      }));
      if (nextSemester) setValiditySemester(nextSemester);
      if (nextStartDate) setValidityStartDate(nextStartDate);
      if (nextEndDate) setValidityEndDate(nextEndDate);

      setVersionToRestore(null);
      showToast(`Schedule Version ${record.version} restored and published!`);
      getPublishedSchedule(assignedClass).then((pub) => {
        if (pub) setPublishedSchedule(pub);
      });
      getScheduleHistory(assignedClass).then((hist) => setHistoryRecords(hist));
      setViewMode('planner');
    } else {
      showToast(res.error || 'Failed to restore version.', 'error');
    }
  };

  // Derived Values for UI (all weekday comparisons normalized)
  const normalizedSelectedDay = normalizeWeekday(selectedDay);
  const selectedDayClasses = workingSchedule.items.filter(
    (item) => normalizeWeekday(item.day) === normalizedSelectedDay
  );
  const totalClassesCount = workingSchedule.items.length;
  const activeDaysCount = extractActiveWeekdays(workingSchedule.items).length;

  const hasUnpublishedChanges = useMemo(() => {
    if (!publishedSchedule) return workingSchedule.items.length > 0;
    if (
      (workingSchedule.semester || 'Fall 2026') !== (publishedSchedule.semester || 'Fall 2026') ||
      (workingSchedule.startDate || '') !== (publishedSchedule.startDate || '') ||
      (workingSchedule.endDate || '') !== (publishedSchedule.endDate || '')
    ) {
      return true;
    }
    const serialize = (items: RecurringScheduleEntry[]) =>
      items
        .map((it) =>
          [
            it.id,
            normalizeWeekday(it.day),
            it.startTime,
            it.endTime,
            it.subjectId,
            it.teacherUid || '',
            it.teacherName || '',
            it.room || '',
            it.notes || '',
          ].join('|')
        )
        .sort()
        .join('\n');
    return serialize(workingSchedule.items) !== serialize(publishedSchedule.items || []);
  }, [workingSchedule, publishedSchedule]);

  const entryToDeleteIsLive = useMemo(() => {
    if (!entryToDelete || !publishedSchedule) return false;
    return (publishedSchedule.items || []).some((it) => it.id === entryToDelete.id);
  }, [entryToDelete, publishedSchedule]);

  const entryToDeleteLinkedOverridesCount = useMemo(() => {
    if (!entryToDelete) return 0;
    return overrides.filter((ov) => ov.entryId === entryToDelete.id).length;
  }, [entryToDelete, overrides]);

  const dayToClearLiveCount = useMemo(() => {
    if (!dayToClear || !publishedSchedule) return 0;
    const liveIds = new Set((publishedSchedule.items || []).map((it) => it.id));
    return dayToClear.entries.filter((it) => liveIds.has(it.id)).length;
  }, [dayToClear, publishedSchedule]);

  const dayToClearLinkedOverridesCount = useMemo(() => {
    if (!dayToClear) return 0;
    const targetIds = new Set(dayToClear.entries.map((it) => it.id));
    return overrides.filter((ov) => targetIds.has(ov.entryId)).length;
  }, [dayToClear, overrides]);

  const currentDurationMinutes = useMemo(() => {
    const s = timeStringToMinutes(formStartTime);
    const e = timeStringToMinutes(formEndTime);
    return Math.max(0, e - s);
  }, [formStartTime, formEndTime]);

  const validationReport = validateScheduleDraft(workingSchedule);

  const crCalendarContext: AcademicCalendarContext = useMemo(
    () => ({
      settings: institutionalCalendarSettings,
      entries: institutionalCalendarEntries,
      classId: classId || null,
      className: className || null,
      sectionId: sectionId || null,
      sectionName: sectionName || null,
      assignedClass,
    }),
    [
      institutionalCalendarSettings,
      institutionalCalendarEntries,
      classId,
      className,
      sectionId,
      sectionName,
      assignedClass,
    ]
  );

  const upcomingCalendarConflicts = useMemo(
    () =>
      findCalendarConflictsForScheduleWindow({
        schedule: publishedSchedule || workingSchedule,
        classId: classId || null,
        className: className || null,
        sectionId: sectionId || null,
        sectionName: sectionName || null,
        assignedClass,
        entries: institutionalCalendarEntries,
        limit: 6,
      }),
    [
      publishedSchedule,
      workingSchedule,
      classId,
      className,
      sectionId,
      sectionName,
      assignedClass,
      institutionalCalendarEntries,
    ]
  );

  const exceptionDateCalendarDecision = useMemo(
    () =>
      evaluateAcademicCalendarDate({
        date: exceptionDate,
        classId: classId || null,
        className: className || null,
        sectionId: sectionId || null,
        sectionName: sectionName || null,
        assignedClass,
        settings: institutionalCalendarSettings,
        entries: institutionalCalendarEntries,
        schedule: publishedSchedule,
      }),
    [
      exceptionDate,
      classId,
      className,
      sectionId,
      sectionName,
      assignedClass,
      institutionalCalendarSettings,
      institutionalCalendarEntries,
      publishedSchedule,
    ]
  );

  const validityOutOfSemesterBounds = useMemo(() => {
    const semStart = institutionalCalendarSettings?.semesterStartDate;
    const semEnd = institutionalCalendarSettings?.semesterEndDate;
    if (!semStart || !semEnd || !isValidIsoDateString(validityStartDate) || !isValidIsoDateString(validityEndDate)) {
      return false;
    }
    return (
      compareIsoDates(validityStartDate, semStart) < 0 ||
      compareIsoDates(validityEndDate, semEnd) > 0
    );
  }, [institutionalCalendarSettings, validityStartDate, validityEndDate]);

  const exceptionDateOccurrences = publishedSchedule
    ? getOccurrencesForDate(publishedSchedule, exceptionDate, overrides, crCalendarContext)
    : [];

  return (
    <div className="space-y-5 md:pb-6 w-full">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 bg-[#493222] text-[#FFF9F1] px-4 py-2.5 rounded-full text-xs font-semibold shadow-lg flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          {toastMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-[#668064]" />
          ) : toastMessage.type === 'error' ? (
            <AlertTriangle className="w-4 h-4 text-[#C84B31]" />
          ) : (
            <Clock className="w-4 h-4 text-amber-400" />
          )}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* 1. Header Bar with Identity & Mode Navigation */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBackToDashboard}
            className="p-2.5 rounded-xl bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] cursor-pointer transition-colors shrink-0"
            title={representativeMode === 'gr' ? 'Back to GR Portal Dashboard' : 'Back to CR Dashboard'}
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#38271C]">
                Schedule Planner
              </h1>
              <span className="font-mono text-xs font-bold text-[#493222] bg-[#EFE3D3] px-2 py-0.5 rounded-md border border-[#E6D8C7]">
                {assignedClass}
              </span>
            </div>
            <p className="text-xs text-[#806A56] mt-0.5">
              Fixed recurring timetable · Synchronized with Student Portal
            </p>
          </div>
        </div>

        {/* View Mode Tabs (Planner, Exceptions, Validity, History) */}
        <div className="flex items-center gap-1 p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7] self-start sm:self-auto overflow-x-auto scrollbar-none max-w-full">
          <button
            type="button"
            onClick={() => setViewMode('planner')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
              viewMode === 'planner'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#493222] hover:bg-white/60'
            }`}
          >
            <Calendar className="w-3.5 h-3.5" />
            <span>Timetable</span>
          </button>

          <button
            type="button"
            onClick={() => setViewMode('exceptions')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
              viewMode === 'exceptions'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#493222] hover:bg-white/60'
            }`}
          >
            <Ban className="w-3.5 h-3.5" />
            <span>Exceptions</span>
            {overrides.length > 0 && (
              <span className="w-4 h-4 rounded-full bg-amber-500 text-white text-[9px] font-bold flex items-center justify-center">
                {overrides.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setViewMode('validity')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
              viewMode === 'validity'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#493222] hover:bg-white/60'
            }`}
          >
            <CalendarRange className="w-3.5 h-3.5" />
            <span>Validity</span>
          </button>

          <button
            type="button"
            onClick={() => setViewMode('history')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
              viewMode === 'history'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#493222] hover:bg-white/60'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>History</span>
          </button>
        </div>
      </div>

      {/* VIEW: SCHEDULE PLANNER (Main 4-Section Workflow) */}
      {viewMode === 'planner' && (
        <div className="space-y-5 animate-in fade-in">
          {/* SECTION A: Current Weekly Schedule Status Banner */}
          <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-4 sm:p-5 shadow-2xs">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
                    Weekly Schedule Status
                  </span>
                  {publishedSchedule ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-[#EAF2E9] border border-[#C5DCC3] text-[#4A5B49] text-xs font-bold rounded-full">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#668064] animate-pulse" />
                      Live Version {publishedSchedule.publishedVersion}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold rounded-full">
                      <AlertCircle className="w-3 h-3" />
                      Draft · Unpublished
                    </span>
                  )}
                  {publishedSchedule && hasUnpublishedChanges && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-[#FFF3CD] border border-amber-200 text-[#856404] text-xs font-bold rounded-full">
                      <AlertCircle className="w-3 h-3" />
                      Unpublished Changes
                    </span>
                  )}
                  {isSavingDraft && (
                    <span className="text-[11px] text-[#806A56] flex items-center gap-1">
                      <RefreshCw className="w-3 h-3 animate-spin" />
                      Saving draft...
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3 text-xs text-[#806A56] pt-1 flex-wrap">
                  <span className="flex items-center gap-1">
                    <CalendarRange className="w-3.5 h-3.5 text-[#493222]" />
                    <span>
                      {workingSchedule.semester || 'Fall 2026'} ({workingSchedule.startDate} to {workingSchedule.endDate})
                    </span>
                  </span>
                  <span>·</span>
                  <span className="flex items-center gap-1">
                    <Layers className="w-3.5 h-3.5 text-[#493222]" />
                    <strong className="text-[#38271C] font-bold">{totalClassesCount}</strong> Total Classes across{' '}
                    <strong className="text-[#38271C] font-bold">{activeDaysCount}</strong> Active Days
                  </span>
                </div>
              </div>

              {/* Action Buttons: Review & Publish */}
              <div className="flex items-center gap-2 self-start md:self-auto shrink-0">
                <button
                  type="button"
                  onClick={() => { setPublishWarning(''); setShowConfirmPublishModal(true); }}
                  disabled={(totalClassesCount === 0 && !hasUnpublishedChanges) || isPublishing || isDeleting}
                  className="px-4 py-2 bg-[#493222] hover:bg-[#341F12] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Review & Publish</span>
                </button>
              </div>
            </div>

            {/* Validation Warnings (if any) */}
            {validationReport.errors.length > 0 && (
              <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 space-y-1">
                <div className="flex items-center gap-1.5 font-bold">
                  <AlertTriangle className="w-4 h-4 text-red-600" />
                  <span>Action Needed: Timetable Validation Issues</span>
                </div>
                <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                  {validationReport.errors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Read-Only Institutional Academic Calendar Context (Admin-Owned) */}
            {(institutionalCalendarSettings?.semesterStartDate ||
              upcomingCalendarConflicts.length > 0) && (
              <div className="mt-3 p-3.5 bg-[#F8F0E5]/80 border border-[#E6D8C7] rounded-2xl text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-[#38271C] flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#493222]" />
                    <span>Institutional Academic Calendar (Read-Only · Admin Managed)</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {institutionalCalendarSettings?.semesterStartDate &&
                      institutionalCalendarSettings?.semesterEndDate && (
                        <span className="text-[11px] font-semibold text-[#6B5442] tabular-nums">
                          {institutionalCalendarSettings.activeAcademicSession || 'Active Semester'}:{' '}
                          {institutionalCalendarSettings.semesterStartDate} to{' '}
                          {institutionalCalendarSettings.semesterEndDate}
                        </span>
                      )}
                    <button
                      type="button"
                      onClick={() => void loadInstitutionalCalendar(true)}
                      disabled={isRefreshingInstitutionalCalendar}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#EFE3D3] disabled:opacity-50 text-[11px] font-bold text-[#493222] cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${isRefreshingInstitutionalCalendar ? 'animate-spin' : ''}`}
                      />
                      <span>{isRefreshingInstitutionalCalendar ? 'Refreshing...' : 'Refresh'}</span>
                    </button>
                  </div>
                </div>

                {upcomingCalendarConflicts.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-[11px] text-[#806A56]">
                      Upcoming official holidays/closures applicable to {assignedClass}. Reminders are suppressed automatically on blocked dates:
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {upcomingCalendarConflicts.slice(0, 4).map((conflict) => (
                        <div
                          key={conflict.entry.id}
                          className={`px-2.5 py-1.5 rounded-xl border text-[11px] flex items-center justify-between gap-2 ${
                            conflict.isBlocking
                              ? 'bg-[#FDE8E4]/70 border-[#EBC0B6] text-[#7F2A18]'
                              : 'bg-[#EAF2E9]/80 border-[#C5DCC3] text-[#334D31]'
                          }`}
                        >
                          <span className="font-semibold truncate">{conflict.entry.title}</span>
                          <span className="shrink-0 tabular-nums text-[10px] font-mono">
                            {conflict.entry.startDate === conflict.entry.endDate
                              ? conflict.entry.startDate
                              : `${conflict.entry.startDate} → ${conflict.entry.endDate}`}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* SECTION B: Edit Timetable */}
          <div className="space-y-4">
            {/* Weekday Switcher Strip */}
            <div className="student-card bg-white border border-[#E9E2D9] rounded-2xl p-2 shadow-2xs">
              <div className="grid grid-cols-7 gap-1">
                {WEEKDAYS_ORDER.map((day) => {
                  const countForDay = workingSchedule.items.filter(
                    (i) => normalizeWeekday(i.day) === normalizeWeekday(day)
                  ).length;
                  const isSelected = normalizedSelectedDay === normalizeWeekday(day);

                  return (
                    <button
                      key={day}
                      type="button"
                      onClick={() => {
                        setSelectedDay(day);
                        setIsFormOpen(false);
                      }}
                      className={`flex flex-col items-center justify-center py-2 px-1 rounded-xl transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-[#493222] text-[#FFF9F1] font-bold shadow-xs'
                          : 'hover:bg-white text-[#493222]'
                      }`}
                    >
                      <span className="text-xs sm:text-sm font-bold uppercase">{day}</span>
                      <span
                        className={`text-[10px] font-semibold mt-0.5 px-1.5 py-0.2 rounded-full ${
                          isSelected
                            ? 'bg-white/20 text-white'
                            : countForDay > 0
                            ? 'bg-[#EAF2E9] text-[#668064]'
                            : 'text-[#806A56]'
                        }`}
                      >
                        {countForDay} {countForDay === 1 ? 'class' : 'classes'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Section Header for Selected Day with Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div>
                <h2 className="text-base font-bold text-[#38271C]">
                  {WEEKDAY_FULL_NAMES[normalizedSelectedDay]}'s Timetable
                </h2>
                <p className="text-xs text-[#806A56]">
                  {selectedDayClasses.length === 0
                    ? `No classes scheduled on ${WEEKDAY_FULL_NAMES[normalizedSelectedDay]}. Free day.`
                    : `${selectedDayClasses.length} class period${selectedDayClasses.length === 1 ? '' : 's'} configured.`}
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {/* Clear Day Button (Confirmation-Gated) */}
                {selectedDayClasses.length > 0 && (
                  <button
                    type="button"
                    disabled={isDeleting || isSavingDraft}
                    onClick={() => {
                      setDeleteError(null);
                      setDayToClear({
                        day: normalizedSelectedDay,
                        entries: [...selectedDayClasses],
                      });
                    }}
                    className="min-h-[36px] px-3 py-1.5 bg-[#FDE8E4] hover:bg-[#FAD6CF] border border-[#EBC0B6] rounded-xl text-xs font-bold text-[#C84B31] flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    title={`Clear all classes scheduled on ${WEEKDAY_FULL_NAMES[normalizedSelectedDay]}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear Day</span>
                  </button>
                )}

                {/* Copy Day Dropdown */}
                {selectedDayClasses.length > 0 && (
                  <div className="relative group">
                    <button
                      type="button"
                      className="min-h-[36px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] rounded-xl text-xs font-semibold text-[#493222] flex items-center gap-1.5 cursor-pointer transition-colors"
                      title="Copy this day's classes to another day"
                    >
                      <Copy className="w-3.5 h-3.5 text-[#806A56]" />
                      <span className="hidden sm:inline">Copy Day</span>
                    </button>
                    <div className="absolute right-0 top-full mt-1 hidden group-hover:block z-30 bg-white border border-[#E6D8C7] rounded-xl p-1.5 shadow-lg min-w-[150px]">
                      <span className="block px-2 py-1 text-[10px] font-bold text-[#806A56] uppercase tracking-wider">
                        Copy to...
                      </span>
                      {WEEKDAYS_ORDER.filter((d) => normalizeWeekday(d) !== normalizedSelectedDay).map((targetDay) => (
                        <button
                          key={targetDay}
                          type="button"
                          onClick={() => handleCopyDaySchedule(targetDay)}
                          className="w-full text-left px-2 py-1.5 text-xs text-[#38271C] hover:bg-[#FAF4ED] rounded-lg cursor-pointer"
                        >
                          {WEEKDAY_FULL_NAMES[targetDay]}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Add Class Button */}
                {!isFormOpen && (
                  <button
                    type="button"
                    onClick={handleOpenAddClass}
                    className="min-h-[36px] px-3.5 py-1.5 bg-[#493222] hover:bg-[#341F12] text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-xs cursor-pointer transition-all"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Add Class</span>
                  </button>
                )}
              </div>
            </div>

            {/* THE REDESIGNED CLASS-ENTRY FORM (Only necessary fields!) */}
            {isFormOpen && (
              <div className="bg-[#FFFDF9] border-2 border-[#493222]/30 rounded-3xl p-4 sm:p-6 shadow-md animate-in fade-in slide-in-from-top-2">
                <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7] mb-4">
                  <div className="flex items-center gap-2">
                    <div className="p-2 bg-[#EFE3D3] rounded-xl text-[#493222]">
                      <Calendar className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="font-bold text-sm text-[#38271C]">
                        {editingEntryId ? 'Edit Class Period' : `Add Class Period for ${WEEKDAY_FULL_NAMES[selectedDay]}`}
                      </h3>
                      <p className="text-[11px] text-[#806A56]">
                        Select registered curriculum course · Teacher resolves automatically
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleResetForm}
                    className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-lg hover:bg-[#EFE3D3] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <form onSubmit={handleSaveClassEntry} className="space-y-4">
                  {/* Field 1: Registered Subject Dropdown with Search */}
                  <div>
                    <label className="block text-xs font-bold text-[#493222] mb-1.5">
                      1. Registered Curriculum Subject <span className="text-red-500">*</span>
                    </label>

                    {isLoadingSubjects ? (
                      <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#806A56] flex items-center gap-2">
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Loading registered curriculum courses from Firebase...</span>
                      </div>
                    ) : subjectsError ? (
                      <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-center justify-between">
                        <span>{subjectsError}</span>
                        <button
                          type="button"
                          onClick={() =>
                            getAllSubjectsFromFirestore().then((s) => {
                              const cleanSectionId = String(sectionId || '').trim();
                              setAvailableSubjects(
                                cleanSectionId
                                  ? s.filter((item) =>
                                      doesOfferingMatchStudentSection(item, {
                                        sectionId: cleanSectionId,
                                        classId,
                                        assignedClass,
                                      })
                                    )
                                  : s
                              );
                            })
                          }
                          className="font-bold underline cursor-pointer"
                        >
                          Retry
                        </button>
                      </div>
                    ) : authorizedSubjects.length === 0 ? (
                      <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800 space-y-1">
                        <p className="font-bold">No registered subjects found for {assignedClass}.</p>
                        <p className="text-[11px] text-amber-700">
                          Curriculum courses must be registered by the Master Admin before they can be added to class timetables.
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {/* Search Filter Box */}
                        <div className="relative">
                          <Search className="w-3.5 h-3.5 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
                          <input
                            type="text"
                            placeholder="Filter registered subjects by code or title..."
                            value={subjectSearchQuery}
                            onChange={(e) => setSubjectSearchQuery(e.target.value)}
                            className="w-full pl-8 pr-3 py-1.5 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:ring-2 focus:ring-[#493222]/30 outline-none"
                          />
                        </div>

                        {/* Subject Select Element */}
                        <select
                          required
                          value={formSubjectId}
                          onChange={(e) => setFormSubjectId(e.target.value)}
                          className="w-full px-3 py-2.5 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:ring-2 focus:ring-[#493222] outline-none shadow-2xs cursor-pointer"
                        >
                          <option value="">— Select an Official Curriculum Subject —</option>
                          {filteredDropdownSubjects.map((sub) => (
                            <option key={sub.id} value={sub.id}>
                              {sub.code} · {sub.name} ({sub.creditHours} CH){sub.assignedTeacher ? ` — ${sub.assignedTeacher}` : ' [Unassigned]'}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>

                  {/* Field 2: Automatically Resolved Active Teacher (READ-ONLY) */}
                  <div>
                    <label className="block text-xs font-bold text-[#493222] mb-1.5">
                      2. Assigned Teacher (Authoritative Firebase Assignment)
                    </label>

                    {formSubjectId ? (
                      resolvedTeacher.status === 'active' && resolvedTeacher.name ? (
                        <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] rounded-2xl flex items-center justify-between">
                          <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-full bg-[#668064] text-white flex items-center justify-center font-bold text-xs shrink-0">
                              <UserCheck className="w-4 h-4" />
                            </div>
                            <div>
                              <p className="text-xs font-bold text-[#38271C]">
                                {resolvedTeacher.name}
                              </p>
                              <p className="text-[10px] text-[#4A5B49]">
                                {resolvedTeacher.email || 'Verified Faculty Member'} · Active Assignment
                              </p>
                            </div>
                          </div>
                          <span className="text-[10px] font-bold text-[#668064] bg-white/70 px-2 py-0.5 rounded-full border border-[#C5DCC3]">
                            Auto-Resolved
                          </span>
                        </div>
                      ) : (
                        <div className="p-3 bg-amber-50 border border-amber-200 rounded-2xl flex items-center justify-between">
                          <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-full bg-amber-200 text-amber-800 flex items-center justify-center font-bold text-xs shrink-0">
                              <UserX className="w-4 h-4" />
                            </div>
                            <div>
                              <p className="text-xs font-bold text-amber-900">
                                No Active Teacher Assigned
                              </p>
                              <p className="text-[10px] text-amber-700">
                                This subject is currently unassigned in the Master Admin registry.
                              </p>
                            </div>
                          </div>
                          <span className="text-[10px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-full">
                            Vacancy
                          </span>
                        </div>
                      )
                    ) : (
                      <div className="p-3 bg-[#F8F0E5] border border-dashed border-[#D8C7B4] rounded-2xl text-xs text-[#806A56] italic">
                        Select a registered subject above to automatically load its active faculty instructor.
                      </div>
                    )}
                  </div>

                  {/* Field 3 & 4: Time Wheel Pickers (Start & End Time) */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
                    {/* Start Time Wheel */}
                    <div className="student-card bg-white p-3 rounded-2xl border border-[#E9E2D9]">
                      <WheelTimePicker
                        label="Class Start Time"
                        value={formStartTime}
                        onChange={(t) => setFormStartTime(t)}
                      />
                    </div>

                    {/* End Time Wheel */}
                    <div className="student-card bg-white p-3 rounded-2xl border border-[#E9E2D9]">
                      <WheelTimePicker
                        label="Class End Time"
                        value={formEndTime}
                        onChange={(t) => setFormEndTime(t)}
                      />
                    </div>
                  </div>

                  {/* Duration Live Indicator */}
                  <div className="flex items-center justify-between px-2 text-xs text-[#806A56]">
                    <span className="flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5" />
                      <span>Class Duration:</span>
                      <strong className="text-[#38271C] font-bold">
                        {Math.floor(currentDurationMinutes / 60)}h {currentDurationMinutes % 60}m ({currentDurationMinutes} mins)
                      </strong>
                    </span>
                    {currentDurationMinutes < 15 && (
                      <span className="text-red-500 font-semibold text-[11px]">
                        Invalid: End must be after start
                      </span>
                    )}
                  </div>

                  {/* Field 5: Room / Lecture Hall */}
                  <div>
                    <label className="block text-xs font-bold text-[#493222] mb-1.5">
                      5. Room / Lecture Hall
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Room 204 or Software Lab 1"
                      value={formRoom}
                      onChange={(e) => setFormRoom(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:ring-2 focus:ring-[#493222] outline-none shadow-2xs"
                    />
                  </div>

                  {/* Validation Error Message */}
                  {formValidationError && (
                    <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                      <span>{formValidationError}</span>
                    </div>
                  )}

                  {/* Field 6: Action Buttons */}
                  <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[#E6D8C7]">
                    <button
                      type="button"
                      onClick={handleResetForm}
                      className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isSavingDraft}
                      className="px-5 py-2.5 bg-[#493222] hover:bg-[#341F12] text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-50"
                    >
                      <Check className="w-4 h-4" />
                      <span>{editingEntryId ? 'Update Class' : 'Save to Schedule'}</span>
                    </button>
                  </div>
                </form>
              </div>
            )}

            {/* Configured Classes for Selected Day */}
            {selectedDayClasses.length === 0 ? (
              <div className="bg-[#FFF9F1] border border-dashed border-[#D8C7B4] rounded-3xl p-8 text-center space-y-2">
                <Calendar className="w-9 h-9 text-[#B09882] mx-auto opacity-60" />
                <h4 className="font-bold text-sm text-[#38271C]">
                  No Classes Scheduled on {WEEKDAY_FULL_NAMES[selectedDay]}
                </h4>
                <p className="text-xs text-[#806A56] max-w-sm mx-auto">
                  If this day has no university classes for {assignedClass}, leave it empty. Classes only repeat on configured weekdays.
                </p>
                {!isFormOpen && (
                  <button
                    type="button"
                    onClick={handleOpenAddClass}
                    className="mt-3 inline-flex items-center gap-1.5 px-4 py-2 bg-[#493222] text-white text-xs font-bold rounded-xl cursor-pointer shadow-2xs hover:bg-[#341F12]"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Add Class to {selectedDay}</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                {selectedDayClasses.map((item, idx) => (
                  <div
                    key={item.id}
                    className="bg-white border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow flex flex-col sm:flex-row sm:items-center justify-between gap-3 group"
                  >
                    <div className="flex items-start gap-3">
                      <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] text-[#493222] font-black text-xs flex flex-col items-center justify-center shrink-0 border border-[#E6D8C7]/60">
                        <span>P{idx + 1}</span>
                        <span className="text-[9px] font-semibold text-[#806A56] uppercase">{item.day}</span>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-xs font-bold text-[#668064] bg-[#EAF2E9] px-1.5 py-0.5 rounded">
                            {item.subjectCode || 'CLASS'}
                          </span>
                          <span className="text-xs text-[#806A56]">·</span>
                          <h4 className="font-bold text-sm text-[#38271C]">
                            {item.subjectName}
                          </h4>
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5 text-xs text-[#806A56]">
                          <span className="flex items-center gap-1 font-semibold text-[#38271C]">
                            <Clock className="w-3.5 h-3.5 text-[#806A56]" />
                            <span>{item.startTime} – {item.endTime}</span>
                          </span>
                          <span>·</span>
                          <span>{item.room || 'Room 204'}</span>
                          <span>·</span>
                          <span className="font-medium text-[#493222]">
                            {item.teacherName ? `Faculty: ${item.teacherName}` : 'No Faculty Assigned'}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Class Action Controls */}
                    <div className="flex items-center gap-1 self-end sm:self-center">
                      <button
                        type="button"
                        onClick={() => handleOpenEditClass(item)}
                        className="p-2 rounded-xl hover:bg-[#F6EFE6] text-[#806A56] hover:text-[#38271C] transition-colors cursor-pointer"
                        title="Edit class"
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteError(null);
                          setEntryToDelete(item);
                        }}
                        disabled={isDeleting}
                        aria-label={`Delete ${item.subjectName} from ${WEEKDAY_FULL_NAMES[normalizeWeekday(item.day)]}`}
                        className="min-w-[40px] min-h-[40px] flex items-center justify-center p-2 rounded-xl hover:bg-[#FDE8E4] text-[#C84B31] transition-colors cursor-pointer disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#493222]"
                        title="Delete class"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* SECTION C: Weekly Preview Chart (All 7 Days at a Glance) */}
          <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 shadow-2xs space-y-4">
            <div className="flex items-center justify-between border-b border-[#E6D8C7] pb-3">
              <div className="flex items-center gap-2">
                <div className="p-2 bg-[#EFE3D3] rounded-xl text-[#493222]">
                  <Eye className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-[#38271C]">
                    Weekly Timetable Preview
                  </h3>
                  <p className="text-[11px] text-[#806A56]">
                    Recurring timetable layout across all days for {assignedClass}
                  </p>
                </div>
              </div>
              <span className="text-xs font-bold text-[#493222] bg-[#EFE3D3] px-2.5 py-1 rounded-lg border border-[#E6D8C7]">
                {totalClassesCount} Classes
              </span>
            </div>

            {totalClassesCount === 0 ? (
              <div className="py-8 text-center text-xs text-[#806A56]">
                No classes configured in the weekly schedule yet. Select a weekday above and click "+ Add Class".
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                {WEEKDAYS_ORDER.slice(0, 5).map((day) => {
                  const dayItems = workingSchedule.items.filter(
                    (it) => normalizeWeekday(it.day) === normalizeWeekday(day)
                  );

                  return (
                    <div
                      key={day}
                      className="bg-white border border-[#E6D8C7] rounded-2xl p-3 space-y-2 flex flex-col justify-between"
                    >
                      <div>
                        <div className="flex items-center justify-between border-b border-[#E6D8C7]/60 pb-1.5 mb-2">
                          <span className="font-bold text-xs text-[#38271C]">{WEEKDAY_FULL_NAMES[day]}</span>
                          <span className="text-[10px] font-semibold text-[#806A56] bg-[#F8F0E5] px-1.5 py-0.2 rounded">
                            {dayItems.length}
                          </span>
                        </div>

                        {dayItems.length === 0 ? (
                          <p className="text-[11px] text-[#806A56]/60 italic py-3 text-center">No classes</p>
                        ) : (
                          <div className="space-y-1.5">
                            {dayItems.map((c) => (
                              <div
                                key={c.id}
                                className="p-2 rounded-xl bg-[#FFF9F1] border border-[#E6D8C7]/70 text-[11px] space-y-0.5"
                              >
                                <p className="font-bold text-[#38271C] truncate leading-tight">
                                  {c.subjectCode}: {c.subjectName}
                                </p>
                                <p className="text-[10px] text-[#806A56]">
                                  {c.startTime} – {c.endTime}
                                </p>
                                <p className="text-[10px] text-[#668064] truncate">
                                  {c.teacherName || 'No Faculty'}
                                </p>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDay(day);
                          window.scrollTo({ top: 120, behavior: 'smooth' });
                        }}
                        className="w-full text-center text-[10px] font-bold text-[#493222] hover:underline pt-1 cursor-pointer"
                      >
                        Edit {day}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* VIEW: EXCEPTIONS & RESCHEDULING (Date-Specific Overrides) */}
      {viewMode === 'exceptions' && (
        <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 shadow-2xs space-y-5 animate-in fade-in">
          <div className="flex items-center justify-between border-b border-[#E6D8C7] pb-3">
            <div>
              <h3 className="font-bold text-base text-[#38271C]">
                Schedule Exceptions & One-Day Overrides
              </h3>
              <p className="text-xs text-[#806A56]">
                Cancel or reschedule a specific date's class without altering future recurring weeks
              </p>
            </div>
            <span className="text-xs font-bold text-[#493222] bg-[#EFE3D3] px-2.5 py-1 rounded-lg border border-[#E6D8C7]">
              {overrides.length} Active Overrides
            </span>
          </div>

          {/* Date Picker for Date-Specific View */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 bg-white border border-[#E6D8C7] rounded-2xl">
            <div className="flex items-center gap-2">
              <CalendarDays className="w-4 h-4 text-[#493222]" />
              <span className="text-xs font-bold text-[#38271C]">Select Specific Calendar Date:</span>
            </div>
            <input
              type="date"
              value={exceptionDate}
              onChange={(e) => setExceptionDate(e.target.value)}
              className="px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-semibold outline-none cursor-pointer"
            />
          </div>

          {/* Read-only institutional calendar notice when selected date is blocked by Admin calendar */}
          {!exceptionDateCalendarDecision.eligible && (
            <div className="p-3.5 bg-[#FDE8E4] border border-[#EBC0B6] rounded-2xl text-xs text-[#7F2A18] space-y-1">
              <div className="flex items-center gap-1.5 font-bold">
                <AlertTriangle className="w-4 h-4 text-[#C84B31] shrink-0" />
                <span>Institutional Calendar Notice (Read-Only)</span>
              </div>
              <p className="leading-relaxed">{exceptionDateCalendarDecision.reasonMessage}</p>
              <p className="text-[11px] text-[#9A331D]">
                Institutional holidays, semester breaks, and closures are managed by Master Admin and automatically suppress classes and reminders on this date.
              </p>
            </div>
          )}

          {/* Classes Scheduled for Selected Date */}
          <div className="space-y-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
              Classes on {exceptionDate} ({publishedSchedule?.classId || assignedClass})
            </h4>

            {exceptionDateOccurrences.length === 0 ? (
              <div className="p-8 bg-white border border-dashed border-[#D8C7B4] rounded-2xl text-center text-xs text-[#806A56]">
                {!exceptionDateCalendarDecision.eligible
                  ? `No classes occur on ${exceptionDate}: ${exceptionDateCalendarDecision.reasonMessage}`
                  : `No classes scheduled for ${exceptionDate} based on published recurring schedule.`}
              </div>
            ) : (
              <div className="space-y-2.5">
                {exceptionDateOccurrences.map((occ) => (
                  <div
                    key={occ.id}
                    className="p-4 bg-white border border-[#E6D8C7] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-[#668064]">
                          {occ.subjectCode}
                        </span>
                        <span className="text-xs text-[#806A56]">·</span>
                        <h5 className="font-bold text-sm text-[#38271C]">{occ.subjectName}</h5>
                        {occ.status === 'cancelled' && (
                          <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px] font-bold">
                            Cancelled for this date
                          </span>
                        )}
                        {occ.status === 'rescheduled' && (
                          <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                            Rescheduled
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#806A56] mt-0.5">
                        Time: <strong className="text-[#38271C]">{occ.startTime} – {occ.endTime}</strong> · Room: {occ.room || 'Room 204'} · Teacher: {occ.teacherName || 'Faculty'}
                      </p>
                      {occ.override?.reason && (
                        <p className="text-[11px] text-amber-800 mt-1 italic">
                          Reason: {occ.override.reason}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {occ.override ? (
                        <button
                          type="button"
                          disabled={deletingOverrideId === occ.override.id}
                          onClick={() => handleDeleteException(occ.override!.id)}
                          className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-[#38271C] text-xs font-semibold rounded-xl cursor-pointer disabled:opacity-50"
                        >
                          {deletingOverrideId === occ.override.id ? 'Restoring...' : 'Restore Regular'}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setExceptionReason('');
                              setExceptionValidationError(null);
                              setExceptionModalItem({
                                entryId: occ.entryId,
                                subjectName: occ.subjectName,
                                time: `${occ.startTime} – ${occ.endTime}`,
                                date: exceptionDate,
                                type: 'cancelled',
                              });
                            }}
                            className="px-3 py-1.5 bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold rounded-xl border border-red-200 cursor-pointer"
                          >
                            Cancel Today
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRescheduleStartTime(occ.startTime || '11:00 AM');
                              setRescheduleEndTime(occ.endTime || '12:25 PM');
                              setRescheduleRoom(occ.room || '');
                              setExceptionReason('');
                              setExceptionValidationError(null);
                              setExceptionModalItem({
                                entryId: occ.entryId,
                                subjectName: occ.subjectName,
                                time: `${occ.startTime} – ${occ.endTime}`,
                                date: exceptionDate,
                                type: 'rescheduled',
                              });
                            }}
                            className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 text-xs font-semibold rounded-xl border border-amber-200 cursor-pointer"
                          >
                            Reschedule Today
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* VIEW: SCHEDULE VALIDITY & SEMESTER */}
      {viewMode === 'validity' && (
        <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-4 animate-in fade-in">
          <div className="border-b border-[#E6D8C7] pb-3">
            <h3 className="font-bold text-base text-[#38271C]">
              Schedule Validity & Academic Term
            </h3>
            <p className="text-xs text-[#806A56]">
              Timetables repeat automatically each week throughout this validity window
            </p>
          </div>

          {institutionalCalendarSettings?.semesterStartDate &&
            institutionalCalendarSettings?.semesterEndDate && (
              <div
                className={`p-3.5 rounded-2xl border text-xs space-y-1 ${
                  validityOutOfSemesterBounds
                    ? 'bg-[#FFF3CD] border-amber-300 text-[#7A5600]'
                    : 'bg-white border-[#E6D8C7] text-[#493222]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-bold flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>
                      Official Institutional Semester: {institutionalCalendarSettings.activeAcademicSession}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] font-bold tabular-nums">
                    {institutionalCalendarSettings.semesterStartDate} to{' '}
                    {institutionalCalendarSettings.semesterEndDate}
                  </span>
                </div>
                {validityOutOfSemesterBounds && (
                  <p className="text-[11px]">
                    Notice: Dates outside the official institutional semester boundaries will not trigger class occurrences or push reminders.
                  </p>
                )}
              </div>
            )}

          <div className="space-y-3 bg-white p-4 rounded-2xl border border-[#E6D8C7]">
            <div>
              <label className="block text-xs font-bold text-[#493222] mb-1">
                Semester Name / Academic Term
              </label>
              <input
                type="text"
                value={validitySemester}
                onChange={(e) => setValiditySemester(e.target.value)}
                placeholder="e.g. Fall 2026 or Spring 2027"
                className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-semibold outline-none"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-[#493222] mb-1">
                  Effective Start Date
                </label>
                <input
                  type="date"
                  value={validityStartDate}
                  onChange={(e) => setValidityStartDate(e.target.value)}
                  className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-semibold outline-none cursor-pointer"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#493222] mb-1">
                  Validity End Date
                </label>
                <input
                  type="date"
                  value={validityEndDate}
                  onChange={(e) => setValidityEndDate(e.target.value)}
                  className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-semibold outline-none cursor-pointer"
                />
              </div>
            </div>

            <div className="pt-2">
              <button
                type="button"
                onClick={handleSaveValidityDates}
                disabled={isSavingDraft}
                className="px-4 py-2 bg-[#493222] text-white text-xs font-bold rounded-xl cursor-pointer hover:bg-[#341F12]"
              >
                Save Validity Settings
              </button>
            </div>
          </div>
        </div>
      )}

      {/* VIEW: VERSION HISTORY & ROLLBACK */}
      {viewMode === 'history' && (
        <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 shadow-2xs space-y-4 animate-in fade-in">
          <div className="border-b border-[#E6D8C7] pb-3">
            <h3 className="font-bold text-base text-[#38271C]">
              Published Version History
            </h3>
            <p className="text-xs text-[#806A56]">
              Archived historical releases of the {assignedClass} weekly schedule
            </p>
          </div>

          {historyRecords.length === 0 ? (
            <div className="py-8 text-center text-xs text-[#806A56]">
              No past versions recorded yet. Publish your first schedule to start archiving version history.
            </div>
          ) : (
            <div className="space-y-2.5">
              {historyRecords.map((hist) => (
                <div
                  key={hist.id}
                  className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-bold text-[#493222] bg-[#EFE3D3] px-2 py-0.5 rounded">
                        Version {hist.version}
                      </span>
                      <span className="text-xs font-bold text-[#38271C]">
                        {hist.totalClasses} Classes
                      </span>
                    </div>
                    <p className="text-[11px] text-[#806A56] mt-0.5">
                      Published {new Date(hist.publishedAt).toLocaleString()} by {hist.publishedBy?.name || (representativeMode === 'gr' ? 'GR' : 'CR')}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => setVersionToRestore(hist)}
                    className="px-3 py-1.5 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Restore & Publish</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* CONFIRM PUBLISH MODAL */}
      {showConfirmPublishModal && (
        <div className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md student-card bg-white border border-[#E9E2D9] rounded-3xl p-6 shadow-xl space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-[#E6D8C7]">
              <div className="p-2.5 bg-[#EAF2E9] rounded-2xl text-[#668064]">
                <Send className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-base text-[#38271C]">
                  Publish Weekly Timetable?
                </h3>
                <p className="text-xs text-[#806A56]">
                  Section: {assignedClass} · Immediate student synchronization
                </p>
              </div>
            </div>

            <div className="space-y-2 text-xs text-[#38271C] bg-white p-3.5 rounded-2xl border border-[#E6D8C7]">
              <div className="flex justify-between py-1 border-b border-[#E6D8C7]/50">
                <span className="text-[#806A56]">Total Configured Classes:</span>
                <strong className="font-bold">{totalClassesCount} classes</strong>
              </div>
              <div className="flex justify-between py-1 border-b border-[#E6D8C7]/50">
                <span className="text-[#806A56]">Active Days:</span>
                <strong className="font-bold">{activeDaysCount} weekdays</strong>
              </div>
              <div className="flex justify-between py-1 border-b border-[#E6D8C7]/50">
                <span className="text-[#806A56]">Validity Window:</span>
                <strong className="font-bold">
                  {workingSchedule.startDate} to {workingSchedule.endDate}
                </strong>
              </div>
              <div className="flex justify-between py-1">
                <span className="text-[#806A56]">Published Version:</span>
                <strong className="font-bold text-[#668064]">
                  Version {(publishedSchedule?.publishedVersion || 0) + 1}
                </strong>
              </div>
            </div>

            <p className="text-xs text-[#806A56] leading-relaxed">
              Publishing will make this recurring schedule authoritative for all enrolled students in {assignedClass}.
              Live class countdowns will recalculate automatically in the Student Portal.
            </p>

            {publishWarning && <p role="alert" className="max-h-32 overflow-y-auto whitespace-pre-line text-sm font-semibold text-amber-900 bg-amber-50 p-3 rounded-xl">{publishWarning}</p>}
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowConfirmPublishModal(false)}
                disabled={isPublishing}
                className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handlePublishSchedule}
                disabled={isPublishing}
                className="px-4 py-2 bg-[#493222] hover:bg-[#341F12] text-white text-xs font-bold rounded-xl shadow-xs cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                {isPublishing ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Publishing...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>Confirm & Publish</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRM DELETE SINGLE CLASS MODAL */}
      {entryToDelete && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-schedule-entry-title"
          className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 sm:p-6 shadow-xl space-y-4">
            <div className="flex items-start gap-3 pb-3 border-b border-[#E6D8C7]">
              <div className="p-2.5 bg-[#FDE8E4] text-[#C84B31] rounded-2xl shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h4
                  id="delete-schedule-entry-title"
                  className="font-bold text-base text-[#38271C]"
                >
                  Delete Scheduled Class?
                </h4>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Section {assignedClass} · {WEEKDAY_FULL_NAMES[normalizeWeekday(entryToDelete.day)]}
                </p>
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1 text-xs">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-mono font-bold text-[#668064] bg-[#EAF2E9] px-1.5 py-0.5 rounded">
                  {entryToDelete.subjectCode || 'CLASS'}
                </span>
                <span className="font-bold text-[#38271C]">{entryToDelete.subjectName}</span>
              </div>
              <p className="text-[#806A56]">
                {entryToDelete.startTime} – {entryToDelete.endTime} · {entryToDelete.room || 'Room 204'}
                {entryToDelete.teacherName ? ` · ${entryToDelete.teacherName}` : ''}
              </p>
            </div>

            <div className="p-3 bg-[#FDE8E4]/70 border border-[#EBC0B6] rounded-2xl text-xs text-[#7F2A18] space-y-1">
              <p className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-[#C84B31] shrink-0" />
                <span>Permanent Removal Notice</span>
              </p>
              <p className="leading-relaxed">
                {entryToDeleteIsLive
                  ? 'This class is currently live. Confirming will permanently delete it from both your timetable and the Student Portal immediately.'
                  : 'Confirming will permanently remove this class from your weekly schedule draft.'}
              </p>
              {entryToDeleteLinkedOverridesCount > 0 && (
                <p className="font-semibold">
                  {entryToDeleteLinkedOverridesCount} linked one-day exception{entryToDeleteLinkedOverridesCount === 1 ? '' : 's'} will also be removed automatically.
                </p>
              )}
            </div>

            {deleteError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
                <span>{deleteError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => {
                  setEntryToDelete(null);
                  setDeleteError(null);
                }}
                className="min-h-[40px] px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] rounded-xl cursor-pointer disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleConfirmDeleteEntry}
                className="min-h-[40px] px-4 py-2 bg-[#C84B31] hover:bg-[#A63B24] text-white text-xs font-bold rounded-xl cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-xs focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                {isDeleting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Deleting...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Confirm Delete</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRM CLEAR DAY MODAL */}
      {dayToClear && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-day-schedule-title"
          className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 sm:p-6 shadow-xl space-y-4">
            <div className="flex items-start gap-3 pb-3 border-b border-[#E6D8C7]">
              <div className="p-2.5 bg-[#FDE8E4] text-[#C84B31] rounded-2xl shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h4
                  id="clear-day-schedule-title"
                  className="font-bold text-base text-[#38271C]"
                >
                  Clear All {WEEKDAY_FULL_NAMES[normalizeWeekday(dayToClear.day)]} Classes?
                </h4>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Section {assignedClass} · {dayToClear.entries.length} class{dayToClear.entries.length === 1 ? '' : 'es'} scheduled
                </p>
              </div>
            </div>

            <div className="max-h-40 overflow-y-auto space-y-1.5 bg-white border border-[#E6D8C7] rounded-2xl p-3">
              {dayToClear.entries.map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-2 text-xs py-1 border-b last:border-b-0 border-[#E6D8C7]/50"
                >
                  <span className="font-bold text-[#38271C] truncate">
                    {entry.subjectCode ? `${entry.subjectCode}: ` : ''}
                    {entry.subjectName}
                  </span>
                  <span className="text-[11px] text-[#806A56] shrink-0">
                    {entry.startTime} – {entry.endTime}
                  </span>
                </div>
              ))}
            </div>

            <div className="p-3 bg-[#FDE8E4]/70 border border-[#EBC0B6] rounded-2xl text-xs text-[#7F2A18] space-y-1">
              <p className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-[#C84B31] shrink-0" />
                <span>Permanent Day Clear Notice</span>
              </p>
              <p className="leading-relaxed">
                {dayToClearLiveCount > 0
                  ? `All ${dayToClear.entries.length} class${dayToClear.entries.length === 1 ? '' : 'es'} on ${WEEKDAY_FULL_NAMES[normalizeWeekday(dayToClear.day)]} will be permanently deleted, and ${dayToClearLiveCount} live class${dayToClearLiveCount === 1 ? '' : 'es'} will be removed from the Student Portal immediately.`
                  : `All ${dayToClear.entries.length} draft class${dayToClear.entries.length === 1 ? '' : 'es'} on ${WEEKDAY_FULL_NAMES[normalizeWeekday(dayToClear.day)]} will be permanently removed.`}
              </p>
              {dayToClearLinkedOverridesCount > 0 && (
                <p className="font-semibold">
                  {dayToClearLinkedOverridesCount} linked one-day exception{dayToClearLinkedOverridesCount === 1 ? '' : 's'} will also be removed automatically.
                </p>
              )}
            </div>

            {deleteError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
                <span>{deleteError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => {
                  setDayToClear(null);
                  setDeleteError(null);
                }}
                className="min-h-[40px] px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] rounded-xl cursor-pointer disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleConfirmClearDay}
                className="min-h-[40px] px-4 py-2 bg-[#C84B31] hover:bg-[#A63B24] text-white text-xs font-bold rounded-xl cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-xs focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                {isDeleting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Clearing...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear {WEEKDAY_FULL_NAMES[normalizeWeekday(dayToClear.day)]}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRM RESTORE HISTORICAL VERSION MODAL */}
      {versionToRestore && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="restore-version-title"
          className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-sm student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 shadow-xl space-y-3">
            <h4 id="restore-version-title" className="font-bold text-sm text-[#38271C]">
              Restore Schedule Version {versionToRestore.version}?
            </h4>
            <p className="text-xs text-[#806A56] leading-relaxed">
              This will restore {versionToRestore.totalClasses} class{versionToRestore.totalClasses === 1 ? '' : 'es'} from Version {versionToRestore.version} and publish them live for {assignedClass}.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isRestoringVersion}
                onClick={() => setVersionToRestore(null)}
                className="px-3.5 py-2 text-xs font-semibold text-[#806A56] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRestoringVersion}
                onClick={handleConfirmRestoreVersion}
                className="px-4 py-2 bg-[#493222] hover:bg-[#341F12] text-white text-xs font-bold rounded-xl cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                {isRestoringVersion ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Restoring...</span>
                  </>
                ) : (
                  <>
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Restore & Publish</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ONE-DAY EXCEPTION MODAL */}
      {exceptionModalItem && (
        <div className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md student-card bg-white border border-[#E9E2D9] rounded-3xl p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#E6D8C7]">
              <h4 className="font-bold text-sm text-[#38271C]">
                {exceptionModalItem.type === 'cancelled' ? 'Cancel Class for Single Date' : 'Reschedule Class for Single Date'}
              </h4>
              <button
                type="button"
                onClick={() => setExceptionModalItem(null)}
                className="p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl text-xs space-y-1">
              <p className="font-bold text-[#38271C]">{exceptionModalItem.subjectName}</p>
              <p className="text-[11px] text-[#806A56]">
                Date: {exceptionModalItem.date} · Scheduled Time: {exceptionModalItem.time}
              </p>
            </div>

            {exceptionModalItem.type === 'rescheduled' && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="bg-[#F8F0E5] p-2.5 rounded-2xl border border-[#E6D8C7]">
                    <WheelTimePicker
                      label="New Start Time"
                      value={rescheduleStartTime}
                      onChange={(t) => {
                        setRescheduleStartTime(t);
                        setExceptionValidationError(null);
                      }}
                    />
                  </div>
                  <div className="bg-[#F8F0E5] p-2.5 rounded-2xl border border-[#E6D8C7]">
                    <WheelTimePicker
                      label="New End Time"
                      value={rescheduleEndTime}
                      onChange={(t) => {
                        setRescheduleEndTime(t);
                        setExceptionValidationError(null);
                      }}
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-[#493222] mb-1">New Room (Optional)</label>
                  <input
                    type="text"
                    value={rescheduleRoom}
                    onChange={(e) => setRescheduleRoom(e.target.value)}
                    placeholder="e.g. Lab 2"
                    className="w-full px-3 py-1.5 bg-white border border-[#E6D8C7] rounded-xl text-xs outline-none"
                  />
                </div>
              </div>
            )}

            <div>
              <label className="block text-[11px] font-bold text-[#493222] mb-1">Reason / Note for Students</label>
              <input
                type="text"
                placeholder="e.g. Faculty medical leave or Room maintenance"
                value={exceptionReason}
                onChange={(e) => setExceptionReason(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs outline-none"
              />
            </div>

            {exceptionValidationError && (
              <div className="p-2.5 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                <span>{exceptionValidationError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                disabled={isSavingException}
                onClick={() => {
                  setExceptionModalItem(null);
                  setExceptionValidationError(null);
                }}
                className="px-3.5 py-1.5 text-xs font-semibold text-[#806A56] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSavingException}
                onClick={handleSaveException}
                className={`px-4 py-2 text-xs font-bold rounded-xl text-white cursor-pointer disabled:opacity-50 ${
                  exceptionModalItem.type === 'cancelled' ? 'bg-red-600 hover:bg-red-700' : 'bg-[#493222] hover:bg-[#341F12]'
                }`}
              >
                {isSavingException ? 'Saving...' : 'Save Single-Day Exception'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
