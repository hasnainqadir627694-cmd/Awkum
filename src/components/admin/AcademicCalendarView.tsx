import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Calendar,
  CalendarDays,
  CalendarOff,
  CalendarRange,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Edit3,
  Eye,
  History,
  Info,
  Layers,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  AcademicClass,
  AcademicSection,
  AdminUser,
} from '../../data/adminData';
import {
  ACADEMIC_CALENDAR_TIMEZONE,
  type AcademicCalendarEntry,
  type AcademicCalendarEntryType,
  type AcademicCalendarScope,
  type AcademicCalendarSettings,
  type AcademicCalendarStatus,
  compareIsoDates,
  findCalendarConflictsForScheduleWindow,
  getKarachiDateString,
  validateAcademicCalendarEntryInput,
  validateAcademicCalendarSettingsInput,
} from '../../lib/academicCalendarPolicy';
import {
  createAcademicCalendarEntry,
  deleteAcademicCalendarEntry,
  fetchAcademicCalendarEntries,
  fetchAcademicCalendarSettings,
  invalidateAcademicCalendarCache,
  saveAcademicCalendarSettings,
  subscribeToPublishedSchedulesReadOnly,
  updateAcademicCalendarEntry,
} from '../../lib/academicCalendarService';
import { subscribeHeartbeatSync } from '../../lib/heartbeatSync';
import {
  subscribeToAcademicClasses,
  subscribeToAcademicSections,
} from '../../lib/academicStructureService';
import {
  RecurringSchedule,
  WEEKDAYS_ORDER,
  WeekdayCode,
  extractActiveWeekdays,
} from '../../lib/scheduleEngine';

interface AcademicCalendarViewProps {
  currentUser: AdminUser;
}

type AdminCalendarTab = 'calendar' | 'cr-timetables';
type TimeWindowFilter = 'upcoming' | 'past' | 'all';

const ENTRY_TYPE_META: Record<
  AcademicCalendarEntryType,
  { label: string; shortLabel: string; tone: string }
> = {
  holiday: {
    label: 'University / Public Holiday',
    shortLabel: 'Holiday',
    tone: 'bg-[#FDE8E4] text-[#9A331D] border-[#EBC0B6]',
  },
  closure: {
    label: 'Institutional / Emergency Closure',
    shortLabel: 'Closure',
    tone: 'bg-[#FDE8E4] text-[#9A331D] border-[#EBC0B6]',
  },
  semester_break: {
    label: 'Semester Break',
    shortLabel: 'Semester Break',
    tone: 'bg-[#F3E9DD] text-[#493222] border-[#DFCBB4]',
  },
  working_day: {
    label: 'Special Working Day',
    shortLabel: 'Working Day',
    tone: 'bg-[#EAF2E9] text-[#3F593D] border-[#C5DCC3]',
  },
};

const SCOPE_LABELS: Record<AcademicCalendarScope, string> = {
  institution: 'Institution-Wide',
  class: 'Class-Specific',
  section: 'Section-Specific',
};

const WEEKDAY_SHORT: Record<string, string> = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
  Mon: 'Mon',
  Tue: 'Tue',
  Wed: 'Wed',
  Thu: 'Thu',
  Fri: 'Fri',
  Sat: 'Sat',
  Sun: 'Sun',
};

export const AcademicCalendarView: React.FC<AcademicCalendarViewProps> = ({
  currentUser: _currentUser,
}) => {
  const todayPkt = getKarachiDateString();

  // Top-level section switcher (Admin Calendar vs Read-Only CR Timetables)
  const [activeTab, setActiveTab] = useState<AdminCalendarTab>('calendar');

  // Authoritative Firestore & API state
  const [settings, setSettings] = useState<AcademicCalendarSettings | null>(null);
  const [entries, setEntries] = useState<AcademicCalendarEntry[]>([]);
  const [classes, setClasses] = useState<AcademicClass[]>([]);
  const [sections, setSections] = useState<AcademicSection[]>([]);
  const [publishedSchedules, setPublishedSchedules] = useState<RecurringSchedule[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Semester boundary form state
  const [sessionName, setSessionName] = useState<string>('');
  const [semesterStart, setSemesterStart] = useState<string>('');
  const [semesterEnd, setSemesterEnd] = useState<string>('');
  const [archivePrevious, setArchivePrevious] = useState<boolean>(false);
  const [isSavingSettings, setIsSavingSettings] = useState<boolean>(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [showSemesterHistory, setShowSemesterHistory] = useState<boolean>(false);

  // Event filters
  const [timeFilter, setTimeFilter] = useState<TimeWindowFilter>('upcoming');
  const [typeFilter, setTypeFilter] = useState<AcademicCalendarEntryType | ''>('');
  const [scopeFilter, setScopeFilter] = useState<AcademicCalendarScope | ''>('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Create / Edit Event Modal state
  const [isEventModalOpen, setIsEventModalOpen] = useState<boolean>(false);
  const [editingEntry, setEditingEntry] = useState<AcademicCalendarEntry | null>(null);
  const [eventTitle, setEventTitle] = useState<string>('');
  const [eventDescription, setEventDescription] = useState<string>('');
  const [eventType, setEventType] = useState<AcademicCalendarEntryType>('holiday');
  const [eventStartDate, setEventStartDate] = useState<string>(todayPkt);
  const [eventEndDate, setEventEndDate] = useState<string>(todayPkt);
  const [eventScope, setEventScope] = useState<AcademicCalendarScope>('institution');
  const [eventClassId, setEventClassId] = useState<string>('');
  const [eventSectionId, setEventSectionId] = useState<string>('');
  const [eventStatus, setEventStatus] = useState<AcademicCalendarStatus>('active');
  const [isSubmittingEvent, setIsSubmittingEvent] = useState<boolean>(false);
  const [eventFormError, setEventFormError] = useState<string | null>(null);

  // Inline toggle & Delete modal states
  const [togglingEntryId, setTogglingEntryId] = useState<string | null>(null);
  const [entryToDelete, setEntryToDelete] = useState<AcademicCalendarEntry | null>(null);
  const [isDeletingEntry, setIsDeletingEntry] = useState<boolean>(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Feedback banner
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );

  const showFeedback = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((prev) => (prev?.message === message ? null : prev));
    }, 5000);
  };

  const loadCalendarData = React.useCallback(async (forceRefresh = false) => {
    if (forceRefresh) {
      invalidateAcademicCalendarCache();
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
    }
    setLoadError(null);
    try {
      const [settingsRes, entriesRes] = await Promise.all([
        fetchAcademicCalendarSettings(),
        fetchAcademicCalendarEntries({ status: 'all', pageSize: 150 }),
      ]);
      if (settingsRes.success) {
        setSettings(settingsRes.settings);
        setSessionName(settingsRes.settings.activeAcademicSession || '');
        setSemesterStart(settingsRes.settings.semesterStartDate || '');
        setSemesterEnd(settingsRes.settings.semesterEndDate || '');
      }
      if (entriesRes.success) {
        setEntries(entriesRes.entries);
      } else if (entriesRes.error) {
        setLoadError(entriesRes.error);
      }
    } catch (err: any) {
      setLoadError(err?.message || 'Unable to load academic calendar data.');
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  // Load on mount, refresh on 6-hour heartbeat or explicit Refresh, and keep critical structure/schedules live
  useEffect(() => {
    let cancelled = false;
    void loadCalendarData(false);

    const unsubHeartbeat = subscribeHeartbeatSync(() => {
      if (!cancelled) void loadCalendarData(true);
    });

    const unsubClasses = subscribeToAcademicClasses((liveClasses) => {
      if (!cancelled) setClasses(liveClasses);
    });

    const unsubSections = subscribeToAcademicSections((liveSections) => {
      if (!cancelled) setSections(liveSections);
    });

    const unsubSchedules = subscribeToPublishedSchedulesReadOnly((liveSchedules) => {
      if (!cancelled) setPublishedSchedules(liveSchedules);
    });

    return () => {
      cancelled = true;
      unsubHeartbeat();
      unsubClasses();
      unsubSections();
      unsubSchedules();
    };
  }, [loadCalendarData]);

  const activeClasses = useMemo(
    () => classes.filter((c) => !c.archivedAt && c.status !== 'Archived'),
    [classes]
  );

  const sectionsForSelectedClass = useMemo(() => {
    if (!eventClassId) return [];
    return sections.filter(
      (s) => s.classId === eventClassId && !s.archivedAt && s.status !== 'Archived'
    );
  }, [sections, eventClassId]);

  const classById = useMemo(() => {
    const map = new Map<string, AcademicClass>();
    classes.forEach((c) => map.set(c.id, c));
    return map;
  }, [classes]);

  const sectionById = useMemo(() => {
    const map = new Map<string, AcademicSection>();
    sections.forEach((s) => map.set(s.id, s));
    return map;
  }, [sections]);

  // Filtered institutional calendar entries
  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (timeFilter === 'upcoming' && compareIsoDates(entry.endDate, todayPkt) < 0) return false;
      if (timeFilter === 'past' && compareIsoDates(entry.endDate, todayPkt) >= 0) return false;
      if (typeFilter && entry.type !== typeFilter) return false;
      if (scopeFilter && entry.scope !== scopeFilter) return false;
      if (statusFilter !== 'all' && entry.status !== statusFilter) return false;
      if (q) {
        const hay = [
          entry.title,
          entry.description || '',
          entry.className || '',
          entry.sectionName || '',
          entry.assignedClass || '',
          entry.startDate,
          entry.endDate,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, timeFilter, typeFilter, scopeFilter, statusFilter, searchQuery, todayPkt]);

  const activeUpcomingCount = useMemo(
    () =>
      entries.filter(
        (e) => e.status === 'active' && compareIsoDates(e.endDate, todayPkt) >= 0
      ).length,
    [entries, todayPkt]
  );

  const activeClosuresToday = useMemo(
    () =>
      entries.filter(
        (e) =>
          e.status === 'active' &&
          e.type !== 'working_day' &&
          compareIsoDates(e.startDate, todayPkt) <= 0 &&
          compareIsoDates(e.endDate, todayPkt) >= 0
      ),
    [entries, todayPkt]
  );

  // Handlers: Save Semester Boundaries
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSettingsError(null);

    const check = validateAcademicCalendarSettingsInput({
      activeAcademicSession: sessionName,
      semesterStartDate: semesterStart || null,
      semesterEndDate: semesterEnd || null,
      timezone: ACADEMIC_CALENDAR_TIMEZONE,
    });

    if (!check.valid || !check.normalized) {
      setSettingsError(check.errors[0] || 'Invalid academic session settings.');
      return;
    }

    setIsSavingSettings(true);
    const res = await saveAcademicCalendarSettings({
      activeAcademicSession: check.normalized.activeAcademicSession,
      semesterStartDate: check.normalized.semesterStartDate,
      semesterEndDate: check.normalized.semesterEndDate,
      archivePreviousSession: archivePrevious,
    });
    setIsSavingSettings(false);

    if (!res.success) {
      setSettingsError(res.error || 'Failed to save academic calendar settings.');
      showFeedback('error', res.error || 'Failed to save academic calendar settings.');
      return;
    }

    if (res.settings) {
      setSettings(res.settings);
      setSessionName(res.settings.activeAcademicSession);
      setSemesterStart(res.settings.semesterStartDate || '');
      setSemesterEnd(res.settings.semesterEndDate || '');
    }
    setArchivePrevious(false);
    showFeedback(
      'success',
      'Institutional academic session & semester boundaries saved.'
    );
  };

  // Handlers: Open Create / Edit Event Modal
  const openCreateModal = () => {
    setEditingEntry(null);
    setEventTitle('');
    setEventDescription('');
    setEventType('holiday');
    setEventStartDate(todayPkt);
    setEventEndDate(todayPkt);
    setEventScope('institution');
    setEventClassId('');
    setEventSectionId('');
    setEventStatus('active');
    setEventFormError(null);
    setIsEventModalOpen(true);
  };

  const openEditModal = (entry: AcademicCalendarEntry) => {
    setEditingEntry(entry);
    setEventTitle(entry.title);
    setEventDescription(entry.description || entry.reason || '');
    setEventType(entry.type);
    setEventStartDate(entry.startDate);
    setEventEndDate(entry.endDate);
    setEventScope(entry.scope);
    setEventClassId(entry.classId || '');
    setEventSectionId(entry.sectionId || '');
    setEventStatus(entry.status);
    setEventFormError(null);
    setIsEventModalOpen(true);
  };

  const closeEventModal = () => {
    if (isSubmittingEvent) return;
    setIsEventModalOpen(false);
    setEditingEntry(null);
    setEventFormError(null);
  };

  const handleSubmitEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    setEventFormError(null);

    const payload = {
      title: eventTitle,
      description: eventDescription,
      type: eventType,
      startDate: eventStartDate,
      endDate: eventEndDate || eventStartDate,
      scope: eventScope,
      classId: eventScope === 'institution' ? null : eventClassId || null,
      sectionId: eventScope === 'section' ? eventSectionId || null : null,
      status: eventStatus,
    };

    const validation = validateAcademicCalendarEntryInput(payload);
    if (!validation.valid || !validation.normalized) {
      setEventFormError(validation.errors[0] || 'Please check the calendar event fields.');
      return;
    }

    setIsSubmittingEvent(true);
    const res = editingEntry
      ? await updateAcademicCalendarEntry(editingEntry.id, validation.normalized)
      : await createAcademicCalendarEntry(validation.normalized);
    setIsSubmittingEvent(false);

    if (!res.success) {
      setEventFormError(res.error || 'Could not save calendar event.');
      return;
    }

    if (res.entry) {
      setEntries((prev) => {
        const next = editingEntry
          ? prev.map((item) => (item.id === res.entry!.id ? res.entry! : item))
          : [...prev.filter((item) => item.id !== res.entry!.id), res.entry!];
        next.sort((a, b) => compareIsoDates(a.startDate, b.startDate));
        return next;
      });
    }

    setIsEventModalOpen(false);
    setEditingEntry(null);
    showFeedback(
      'success',
      editingEntry
        ? `Updated "${validation.normalized.title}".`
        : `Added "${validation.normalized.title}" to the institutional calendar.`
    );
  };

  const handleToggleEntryStatus = async (entry: AcademicCalendarEntry) => {
    if (togglingEntryId) return;
    const nextStatus: AcademicCalendarStatus =
      entry.status === 'active' ? 'inactive' : 'active';
    setTogglingEntryId(entry.id);
    const res = await updateAcademicCalendarEntry(entry.id, { status: nextStatus });
    setTogglingEntryId(null);

    if (!res.success) {
      showFeedback('error', res.error || 'Failed to update event status.');
      return;
    }

    if (res.entry) {
      setEntries((prev) => prev.map((e) => (e.id === entry.id ? res.entry! : e)));
    }
    showFeedback(
      'success',
      `"${entry.title}" marked ${nextStatus === 'active' ? 'active' : 'inactive'}.`
    );
  };

  const handleConfirmDelete = async () => {
    if (!entryToDelete || isDeletingEntry) return;
    setIsDeletingEntry(true);
    setDeleteError(null);
    const res = await deleteAcademicCalendarEntry(entryToDelete.id);
    setIsDeletingEntry(false);

    if (!res.success) {
      setDeleteError(res.error || 'Failed to delete calendar event.');
      return;
    }

    const removedTitle = entryToDelete.title;
    setEntries((prev) => prev.filter((e) => e.id !== entryToDelete.id));
    setEntryToDelete(null);
    showFeedback('success', `Deleted "${removedTitle}" from the institutional calendar.`);
  };

  const formatEntryScopeLabel = (entry: AcademicCalendarEntry): string => {
    if (entry.scope === 'institution') return 'All Classes & Sections';
    if (entry.scope === 'class') {
      const cls = entry.classId ? classById.get(entry.classId) : undefined;
      return entry.className || cls?.name || entry.classId || 'Specific Class';
    }
    const sec = entry.sectionId ? sectionById.get(entry.sectionId) : undefined;
    return (
      entry.assignedClass ||
      sec?.label ||
      (entry.className && entry.sectionName
        ? `${entry.className} — Section ${entry.sectionName}`
        : entry.sectionId || 'Specific Section')
    );
  };

  const formatDateRangeLabel = (start: string, end: string): string => {
    if (start === end) return start;
    return `${start} to ${end}`;
  };

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Page Header & Primary Action */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-[#E6D8C7] pb-4">
        <div className="space-y-1">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#806A56]">
            Institutional Governance · {ACADEMIC_CALENDAR_TIMEZONE} (PKT)
          </p>
          <h1 className="font-serif text-2xl font-bold text-[#38271C] tracking-tight">
            Academic Calendar & Closures
          </h1>
          <p className="text-xs text-[#806A56] max-w-2xl">
            Manage official semester dates, university holidays, semester breaks, and institutional or section-level closures. Weekly class timetables remain owned by Class Representatives in the CR Panel.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadCalendarData(true)}
            disabled={isLoading || isRefreshing}
            className="min-h-[40px] px-3.5 py-2 bg-[#FFF9F1] hover:bg-[#F3E9DD] border border-[#E6D8C7] text-[#493222] rounded-xl text-xs font-bold flex items-center gap-2 transition-colors disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="min-h-[40px] px-4 py-2 bg-[#493222] hover:bg-[#341F12] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Add Calendar Event</span>
          </button>
        </div>
      </div>

      {/* Operation Feedback Banner */}
      {feedback && (
        <div
          role="status"
          className={`p-3.5 rounded-xl border text-xs font-semibold flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-[#EAF2E9] border-[#C5DCC3] text-[#334D31]'
              : 'bg-[#FDE8E4] border-[#EBC0B6] text-[#8F2E1A]'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss message"
            className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Compact Operational Metrics Strip (Real Firestore Data Only) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-[#806A56]">Active Session</p>
          <p className="text-sm font-bold text-[#38271C] mt-1 truncate">
            {settings?.activeAcademicSession || 'Not configured'}
          </p>
          <p className="text-[11px] text-[#806A56] mt-0.5 tabular-nums">
            {settings?.semesterStartDate && settings?.semesterEndDate
              ? `${settings.semesterStartDate} → ${settings.semesterEndDate}`
              : 'No semester date bounds'}
          </p>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-[#806A56]">Upcoming Active Events</p>
          <p className="text-xl font-bold text-[#38271C] mt-1 tabular-nums">
            {activeUpcomingCount}
          </p>
          <p className="text-[11px] text-[#806A56] mt-0.5 tabular-nums">
            {entries.length} total recorded
          </p>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-[#806A56]">Active Closures Today</p>
          <p className="text-xl font-bold text-[#38271C] mt-1 tabular-nums">
            {activeClosuresToday.length}
          </p>
          <p className="text-[11px] text-[#806A56] mt-0.5 tabular-nums">
            PKT Date: {todayPkt}
          </p>
        </div>

        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-[#806A56]">CR Published Timetables</p>
          <p className="text-xl font-bold text-[#38271C] mt-1 tabular-nums">
            {publishedSchedules.length}
          </p>
          <p className="text-[11px] text-[#806A56] mt-0.5">
            Managed by CRs in CR Panel
          </p>
        </div>
      </div>

      {/* Section Navigation Tabs */}
      <div className="flex items-center gap-1 border-b border-[#E6D8C7]">
        <button
          type="button"
          onClick={() => setActiveTab('calendar')}
          className={`px-4 py-2.5 text-xs font-bold border-b-2 transition-colors cursor-pointer flex items-center gap-2 ${
            activeTab === 'calendar'
              ? 'border-[#493222] text-[#38271C]'
              : 'border-transparent text-[#806A56] hover:text-[#38271C]'
          }`}
        >
          <CalendarDays className="w-4 h-4" />
          <span>Institutional Calendar & Semester Dates</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('cr-timetables')}
          className={`px-4 py-2.5 text-xs font-bold border-b-2 transition-colors cursor-pointer flex items-center gap-2 ${
            activeTab === 'cr-timetables'
              ? 'border-[#493222] text-[#38271C]'
              : 'border-transparent text-[#806A56] hover:text-[#38271C]'
          }`}
        >
          <Eye className="w-4 h-4" />
          <span>CR Published Weekly Timetables (Read-Only)</span>
          <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[#EFE3D3] text-[#493222] rounded tabular-nums">
            {publishedSchedules.length}
          </span>
        </button>
      </div>

      {/* TAB 1: INSTITUTIONAL ACADEMIC CALENDAR & SEMESTER BOUNDARIES */}
      {activeTab === 'calendar' && (
        <div className="space-y-6">
          {/* Card A: Active Academic Session & Semester Boundaries */}
          <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E6D8C7] pb-3">
              <div>
                <h2 className="text-sm font-bold text-[#38271C] flex items-center gap-2">
                  <CalendarRange className="w-4 h-4 text-[#493222]" />
                  <span>Active Academic Session & Semester Boundaries</span>
                </h2>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Class notifications and live schedule occurrences are permitted only within the official semester window and each section&apos;s published CR timetable bounds.
                </p>
              </div>
              <span className="text-[11px] font-mono font-semibold text-[#493222] bg-[#F3E9DD] border border-[#E6D8C7] px-2.5 py-1 rounded-lg self-start sm:self-auto">
                Timezone: {ACADEMIC_CALENDAR_TIMEZONE}
              </span>
            </div>

            <form onSubmit={handleSaveSettings} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label
                    htmlFor="admin-cal-session"
                    className="block text-xs font-bold text-[#493222] mb-1.5"
                  >
                    Active Academic Session <span className="text-[#C84B31]">*</span>
                  </label>
                  <input
                    id="admin-cal-session"
                    type="text"
                    required
                    maxLength={80}
                    value={sessionName}
                    onChange={(e) => setSessionName(e.target.value)}
                    placeholder="e.g. Fall 2026"
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="admin-cal-start"
                    className="block text-xs font-bold text-[#493222] mb-1.5"
                  >
                    Semester Start Date (YYYY-MM-DD)
                  </label>
                  <input
                    id="admin-cal-start"
                    type="date"
                    value={semesterStart}
                    onChange={(e) => setSemesterStart(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="admin-cal-end"
                    className="block text-xs font-bold text-[#493222] mb-1.5"
                  >
                    Semester End Date (YYYY-MM-DD)
                  </label>
                  <input
                    id="admin-cal-end"
                    type="date"
                    value={semesterEnd}
                    onChange={(e) => setSemesterEnd(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>
              </div>

              {settingsError && (
                <div className="p-3 bg-[#FDE8E4] border border-[#EBC0B6] rounded-xl text-xs text-[#8F2E1A] flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{settingsError}</span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-[#493222] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={archivePrevious}
                    onChange={(e) => setArchivePrevious(e.target.checked)}
                    disabled={!settings?.activeAcademicSession || !settings?.semesterStartDate}
                    className="rounded border-[#CBBAA6] text-[#493222] focus:ring-[#493222]"
                  />
                  <span>
                    Archive previous session ({settings?.activeAcademicSession || 'none'}) to semester history before saving
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={isSavingSettings}
                  className="min-h-[38px] px-4 py-2 bg-[#493222] hover:bg-[#341F12] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {isSavingSettings ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Save Semester Boundaries</span>
                    </>
                  )}
                </button>
              </div>
            </form>

            {/* Collapsible Historical Semester Records */}
            {settings?.semesterHistory && settings.semesterHistory.length > 0 && (
              <div className="pt-2 border-t border-[#E6D8C7]">
                <button
                  type="button"
                  onClick={() => setShowSemesterHistory((v) => !v)}
                  className="text-xs font-bold text-[#493222] flex items-center gap-1.5 hover:underline cursor-pointer"
                >
                  <History className="w-3.5 h-3.5" />
                  <span>Historical Semester Records ({settings.semesterHistory.length})</span>
                  {showSemesterHistory ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>

                {showSemesterHistory && (
                  <div className="mt-3 divide-y divide-[#E6D8C7] border border-[#E6D8C7] rounded-xl bg-white overflow-hidden">
                    {settings.semesterHistory.map((item, idx) => (
                      <div
                        key={`${item.session}-${item.startDate}-${idx}`}
                        className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                      >
                        <span className="font-bold text-[#38271C]">{item.session}</span>
                        <span className="text-[#806A56] tabular-nums">
                          {item.startDate} → {item.endDate}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Card B: Institutional Calendar Events Ledger */}
          <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-[#E6D8C7] pb-3">
              <div>
                <h2 className="text-sm font-bold text-[#38271C] flex items-center gap-2">
                  <CalendarOff className="w-4 h-4 text-[#493222]" />
                  <span>Holidays, Closures, Semester Breaks & Special Working Days</span>
                </h2>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Explicit holidays, closures, and semester breaks take precedence over working-day declarations and automatically suppress scheduled reminders for affected sections.
                </p>
              </div>

              {/* Upcoming / Past / All Filter Switcher */}
              <div className="flex items-center gap-1 p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7] self-start md:self-auto">
                {(['upcoming', 'past', 'all'] as TimeWindowFilter[]).map((windowKey) => (
                  <button
                    key={windowKey}
                    type="button"
                    onClick={() => setTimeFilter(windowKey)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold capitalize transition-colors cursor-pointer ${
                      timeFilter === windowKey
                        ? 'bg-[#493222] text-[#FFF9F1]'
                        : 'text-[#493222] hover:bg-white/60'
                    }`}
                  >
                    {windowKey}
                  </button>
                ))}
              </div>
            </div>

            {/* Filter Controls Row */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title, reason, date..."
                  className="w-full pl-8 pr-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <select
                aria-label="Filter by event type"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as AcademicCalendarEntryType | '')}
                className="px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                <option value="">All Event Types</option>
                <option value="holiday">Holiday</option>
                <option value="closure">Institutional / Emergency Closure</option>
                <option value="semester_break">Semester Break</option>
                <option value="working_day">Special Working Day</option>
              </select>

              <select
                aria-label="Filter by scope"
                value={scopeFilter}
                onChange={(e) => setScopeFilter(e.target.value as AcademicCalendarScope | '')}
                className="px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                <option value="">All Scopes</option>
                <option value="institution">Institution-Wide</option>
                <option value="class">Class-Specific</option>
                <option value="section">Section-Specific</option>
              </select>

              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')}
                className="px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                <option value="all">All Statuses</option>
                <option value="active">Active Only</option>
                <option value="inactive">Inactive Only</option>
              </select>
            </div>

            {/* Events Table / List */}
            {isLoading ? (
              <div className="p-8 bg-white border border-[#E6D8C7] rounded-xl text-center text-xs text-[#806A56] flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Loading institutional academic calendar...</span>
              </div>
            ) : loadError ? (
              <div className="p-4 bg-[#FDE8E4] border border-[#EBC0B6] rounded-xl text-xs text-[#8F2E1A] flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{loadError}</span>
              </div>
            ) : filteredEntries.length === 0 ? (
              <div className="p-8 bg-white border border-dashed border-[#D8C7B4] rounded-xl text-center space-y-2">
                <Calendar className="w-8 h-8 text-[#B09882] mx-auto opacity-70" />
                <p className="text-sm font-bold text-[#38271C]">
                  No calendar events match the current filter
                </p>
                <p className="text-xs text-[#806A56] max-w-md mx-auto">
                  Add official university holidays, emergency closures, semester breaks, or special working-day declarations to control class eligibility across all or selected sections.
                </p>
                <button
                  type="button"
                  onClick={openCreateModal}
                  className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#493222] hover:bg-[#341F12] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Calendar Event</span>
                </button>
              </div>
            ) : (
              <div className="divide-y divide-[#E6D8C7] border border-[#E6D8C7] rounded-xl bg-white overflow-hidden">
                {filteredEntries.map((entry) => {
                  const typeMeta = ENTRY_TYPE_META[entry.type] || ENTRY_TYPE_META.holiday;
                  const isPast = compareIsoDates(entry.endDate, todayPkt) < 0;
                  const isToggling = togglingEntryId === entry.id;

                  return (
                    <div
                      key={entry.id}
                      className={`p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 ${
                        entry.status === 'inactive' ? 'opacity-65 bg-[#FAF6F0]' : ''
                      }`}
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-sm font-bold text-[#38271C] truncate">
                            {entry.title}
                          </h3>
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded border ${typeMeta.tone}`}
                          >
                            {typeMeta.shortLabel}
                          </span>
                          <span className="text-[10px] font-semibold text-[#493222] bg-[#F8F0E5] border border-[#E6D8C7] px-2 py-0.5 rounded">
                            {SCOPE_LABELS[entry.scope]}: {formatEntryScopeLabel(entry)}
                          </span>
                          {entry.status === 'inactive' && (
                            <span className="text-[10px] font-bold text-[#806A56] bg-[#EFE3D3] px-2 py-0.5 rounded">
                              Inactive
                            </span>
                          )}
                          {isPast && (
                            <span className="text-[10px] font-semibold text-[#806A56]">
                              Past
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-3 text-xs text-[#806A56] flex-wrap tabular-nums">
                          <span className="font-semibold text-[#38271C] flex items-center gap-1">
                            <CalendarDays className="w-3.5 h-3.5 text-[#493222]" />
                            {formatDateRangeLabel(entry.startDate, entry.endDate)}
                          </span>
                          {entry.description && (
                            <>
                              <span>·</span>
                              <span className="truncate max-w-xl">{entry.description}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 self-end lg:self-center">
                        <button
                          type="button"
                          disabled={isToggling}
                          onClick={() => handleToggleEntryStatus(entry)}
                          className={`min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer disabled:opacity-50 ${
                            entry.status === 'active'
                              ? 'bg-[#FFF9F1] hover:bg-[#F3E9DD] border-[#E6D8C7] text-[#493222]'
                              : 'bg-[#EAF2E9] hover:bg-[#DCE9DA] border-[#C5DCC3] text-[#3F593D]'
                          }`}
                        >
                          {isToggling
                            ? 'Updating...'
                            : entry.status === 'active'
                              ? 'Deactivate'
                              : 'Activate'}
                        </button>

                        <button
                          type="button"
                          onClick={() => openEditModal(entry)}
                          aria-label={`Edit ${entry.title}`}
                          className="min-w-[34px] min-h-[34px] p-2 rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F3E9DD] text-[#493222] cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setDeleteError(null);
                            setEntryToDelete(entry);
                          }}
                          aria-label={`Delete ${entry.title}`}
                          className="min-w-[34px] min-h-[34px] p-2 rounded-lg border border-[#EBC0B6] bg-[#FDE8E4] hover:bg-[#FAD6CF] text-[#C84B31] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: READ-ONLY CR PUBLISHED WEEKLY TIMETABLES */}
      {activeTab === 'cr-timetables' && (
        <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-4">
          <div className="p-3.5 bg-[#F3E9DD]/70 border border-[#DFCBB4] rounded-xl flex items-start gap-3">
            <Info className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
            <div className="text-xs text-[#38271C] space-y-1">
              <p className="font-bold">Read-Only CR Timetable Overview</p>
              <p className="text-[#6B5442]">
                Weekly class schedules and section-specific free days are created and published exclusively by authorized Class Representatives in the CR Panel. Master Admin controls official institutional holidays, semester boundaries, and closures without overwriting CR timetables.
              </p>
            </div>
          </div>

          {publishedSchedules.length === 0 ? (
            <div className="p-8 bg-white border border-dashed border-[#D8C7B4] rounded-xl text-center space-y-2">
              <Layers className="w-8 h-8 text-[#B09882] mx-auto opacity-70" />
              <p className="text-sm font-bold text-[#38271C]">
                No CR-published weekly schedules found yet
              </p>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                Once Class Representatives publish their section timetables in the CR Panel, their active teaching days, derived free days, and validity windows appear here automatically.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {publishedSchedules.map((sched) => {
                const activeDays = extractActiveWeekdays(sched.items || []);
                const freeDays = WEEKDAYS_ORDER.filter((d) => !activeDays.includes(d));
                const upcomingConflicts = findCalendarConflictsForScheduleWindow({
                  schedule: sched,
                  assignedClass: sched.classId,
                  entries,
                  fromDate: todayPkt,
                  limit: 3,
                });

                return (
                  <div
                    key={sched.id}
                    className="bg-white border border-[#E6D8C7] rounded-xl p-4 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2 border-b border-[#E6D8C7]/70 pb-2.5">
                      <div>
                        <h3 className="text-sm font-bold text-[#38271C]">{sched.classId}</h3>
                        <p className="text-[11px] text-[#806A56] tabular-nums">
                          {sched.semester || 'Active Term'} ·{' '}
                          {sched.startDate && sched.endDate
                            ? `${sched.startDate} → ${sched.endDate}`
                            : 'Open dates'}
                        </p>
                      </div>
                      <span className="text-[10px] font-mono font-bold text-[#3F593D] bg-[#EAF2E9] border border-[#C5DCC3] px-2 py-0.5 rounded tabular-nums">
                        v{sched.publishedVersion || 1} · {(sched.items || []).length} classes
                      </span>
                    </div>

                    <div className="space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[#806A56] font-medium">Scheduled Days:</span>
                        <span className="font-bold text-[#38271C]">
                          {activeDays.length > 0
                            ? activeDays.map((d) => WEEKDAY_SHORT[d]).join(', ')
                            : 'None'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[#806A56] font-medium">Derived Free Days:</span>
                        <span className="text-[#6B5442]">
                          {freeDays.map((d) => WEEKDAY_SHORT[d]).join(', ')}
                        </span>
                      </div>
                    </div>

                    {upcomingConflicts.length > 0 && (
                      <div className="pt-2 border-t border-[#E6D8C7]/70 space-y-1">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#806A56]">
                          Upcoming Calendar Overlaps
                        </p>
                        {upcomingConflicts.map((c) => (
                          <div
                            key={c.entry.id}
                            className="text-[11px] flex items-center justify-between gap-2 text-[#493222]"
                          >
                            <span className="truncate font-medium">
                              {c.entry.title}
                              {c.isBlocking ? ' (Suppresses classes)' : ' (Special working day)'}
                            </span>
                            <span className="text-[#806A56] shrink-0 tabular-nums">
                              {c.entry.startDate}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* MODAL: CREATE / EDIT INSTITUTIONAL CALENDAR EVENT */}
      {isEventModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="academic-calendar-modal-title"
          className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-xl overflow-hidden max-h-[90vh] flex flex-col">
            <div className="px-5 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <div>
                <h3
                  id="academic-calendar-modal-title"
                  className="text-base font-bold text-[#38271C]"
                >
                  {editingEntry ? 'Edit Academic Calendar Event' : 'Add Academic Calendar Event'}
                </h3>
                <p className="text-[11px] text-[#806A56]">
                  Timezone: {ACADEMIC_CALENDAR_TIMEZONE} · Applies to official calendar precedence
                </p>
              </div>
              <button
                type="button"
                onClick={closeEventModal}
                disabled={isSubmittingEvent}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={handleSubmitEvent}
              className="p-5 space-y-4 overflow-y-auto"
            >
              <div>
                <label
                  htmlFor="cal-event-title"
                  className="block text-xs font-bold text-[#493222] mb-1"
                >
                  Event Title <span className="text-[#C84B31]">*</span>
                </label>
                <input
                  id="cal-event-title"
                  type="text"
                  required
                  maxLength={140}
                  value={eventTitle}
                  onChange={(e) => setEventTitle(e.target.value)}
                  placeholder="e.g. Eid-ul-Fitr Holidays, Winter Break, Campus Weather Closure"
                  className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="cal-event-type"
                    className="block text-xs font-bold text-[#493222] mb-1"
                  >
                    Event Type <span className="text-[#C84B31]">*</span>
                  </label>
                  <select
                    id="cal-event-type"
                    value={eventType}
                    onChange={(e) =>
                      setEventType(e.target.value as AcademicCalendarEntryType)
                    }
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  >
                    <option value="holiday">University / Public Holiday</option>
                    <option value="closure">Institutional / Emergency Closure</option>
                    <option value="semester_break">Semester Break</option>
                    <option value="working_day">Special Working Day</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="cal-event-status"
                    className="block text-xs font-bold text-[#493222] mb-1"
                  >
                    Status
                  </label>
                  <select
                    id="cal-event-status"
                    value={eventStatus}
                    onChange={(e) =>
                      setEventStatus(e.target.value as AcademicCalendarStatus)
                    }
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  >
                    <option value="active">Active</option>
                    <option value="inactive">Inactive</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="cal-event-start"
                    className="block text-xs font-bold text-[#493222] mb-1"
                  >
                    Start Date <span className="text-[#C84B31]">*</span>
                  </label>
                  <input
                    id="cal-event-start"
                    type="date"
                    required
                    value={eventStartDate}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEventStartDate(val);
                      if (!eventEndDate || compareIsoDates(eventEndDate, val) < 0) {
                        setEventEndDate(val);
                      }
                    }}
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] tabular-nums focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="cal-event-end"
                    className="block text-xs font-bold text-[#493222] mb-1"
                  >
                    End Date (Inclusive) <span className="text-[#C84B31]">*</span>
                  </label>
                  <input
                    id="cal-event-end"
                    type="date"
                    required
                    min={eventStartDate}
                    value={eventEndDate}
                    onChange={(e) => setEventEndDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] tabular-nums focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>
              </div>

              {/* Target Scope */}
              <div className="space-y-3 p-3.5 bg-white border border-[#E6D8C7] rounded-xl">
                <div>
                  <label
                    htmlFor="cal-event-scope"
                    className="block text-xs font-bold text-[#493222] mb-1"
                  >
                    Scope <span className="text-[#C84B31]">*</span>
                  </label>
                  <select
                    id="cal-event-scope"
                    value={eventScope}
                    onChange={(e) => {
                      const next = e.target.value as AcademicCalendarScope;
                      setEventScope(next);
                      if (next === 'institution') {
                        setEventClassId('');
                        setEventSectionId('');
                      } else if (next === 'class') {
                        setEventSectionId('');
                      }
                    }}
                    className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  >
                    <option value="institution">Institution-Wide (All Classes & Sections)</option>
                    <option value="class">Class-Specific Closure / Event</option>
                    <option value="section">Section-Specific Closure / Event</option>
                  </select>
                </div>

                {(eventScope === 'class' || eventScope === 'section') && (
                  <div>
                    <label
                      htmlFor="cal-event-class"
                      className="block text-xs font-bold text-[#493222] mb-1"
                    >
                      Target Class <span className="text-[#C84B31]">*</span>
                    </label>
                    <select
                      id="cal-event-class"
                      required
                      value={eventClassId}
                      onChange={(e) => {
                        setEventClassId(e.target.value);
                        setEventSectionId('');
                      }}
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    >
                      <option value="">— Select Class —</option>
                      {activeClasses.map((cls) => (
                        <option key={cls.id} value={cls.id}>
                          {cls.name}
                          {cls.classCode ? ` (${cls.classCode})` : cls.fullName && cls.fullName !== cls.name ? ` (${cls.fullName})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {eventScope === 'section' && (
                  <div>
                    <label
                      htmlFor="cal-event-section"
                      className="block text-xs font-bold text-[#493222] mb-1"
                    >
                      Target Section <span className="text-[#C84B31]">*</span>
                    </label>
                    <select
                      id="cal-event-section"
                      required
                      disabled={!eventClassId}
                      value={eventSectionId}
                      onChange={(e) => setEventSectionId(e.target.value)}
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] font-medium focus:outline-none focus:ring-2 focus:ring-[#493222] disabled:opacity-60"
                    >
                      <option value="">
                        {eventClassId
                          ? '— Select Section —'
                          : 'Select a class first'}
                      </option>
                      {sectionsForSelectedClass.map((sec) => (
                        <option key={sec.id} value={sec.id}>
                          {sec.label || `${sec.className} — Section ${sec.name}`}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div>
                <label
                  htmlFor="cal-event-desc"
                  className="block text-xs font-bold text-[#493222] mb-1"
                >
                  Official Reason / Notice Details
                </label>
                <textarea
                  id="cal-event-desc"
                  rows={3}
                  maxLength={500}
                  value={eventDescription}
                  onChange={(e) => setEventDescription(e.target.value)}
                  placeholder="Optional registrar notification reference or brief explanation..."
                  className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              {eventType === 'working_day' && (
                <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] rounded-xl text-[11px] text-[#334D31] flex items-start gap-2">
                  <Building2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    A Special Working Day permits classes only where a section already has a valid CR-published schedule item or authorized rescheduled class. It never invents new lectures.
                  </span>
                </div>
              )}

              {eventFormError && (
                <div className="p-3 bg-[#FDE8E4] border border-[#EBC0B6] rounded-xl text-xs text-[#8F2E1A] flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{eventFormError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#E6D8C7]">
                <button
                  type="button"
                  onClick={closeEventModal}
                  disabled={isSubmittingEvent}
                  className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingEvent}
                  className="min-h-[38px] px-4 py-2 bg-[#493222] hover:bg-[#341F12] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  {isSubmittingEvent ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>{editingEntry ? 'Save Changes' : 'Create Calendar Event'}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRM DELETE CALENDAR EVENT */}
      {entryToDelete && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-calendar-event-title"
          className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 shadow-xl space-y-4">
            <div className="flex items-start gap-3 pb-3 border-b border-[#E6D8C7]">
              <div className="p-2 bg-[#FDE8E4] text-[#C84B31] rounded-xl shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h4
                  id="delete-calendar-event-title"
                  className="text-sm font-bold text-[#38271C]"
                >
                  Delete Calendar Event?
                </h4>
                <p className="text-xs text-[#806A56] mt-0.5 tabular-nums">
                  {entryToDelete.title} ({formatDateRangeLabel(entryToDelete.startDate, entryToDelete.endDate)})
                </p>
              </div>
            </div>

            <p className="text-xs text-[#493222] leading-relaxed">
              Deleting this event immediately removes it from institutional calendar precedence. If you want to keep an audit trail without applying it, consider marking it Inactive instead.
            </p>

            {deleteError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#EBC0B6] rounded-xl text-xs text-[#8F2E1A] flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{deleteError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                disabled={isDeletingEntry}
                onClick={() => {
                  setEntryToDelete(null);
                  setDeleteError(null);
                }}
                className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeletingEntry}
                onClick={handleConfirmDelete}
                className="min-h-[38px] px-4 py-2 bg-[#C84B31] hover:bg-[#A63B24] text-white rounded-xl text-xs font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {isDeletingEntry ? (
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
    </div>
  );
};
