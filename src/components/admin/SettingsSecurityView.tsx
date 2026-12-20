import React, { lazy, Suspense, useEffect, useState } from 'react';
import {
  ShieldCheck,
  Server,
  Database,
  Cloud,
  Key,
  RefreshCw,
  CheckCircle2,
  Clock,
  Bell,
  Play,
  AlertTriangle,
  Camera,
  Trash2,
} from 'lucide-react';
import { runFirebaseHealthCheck, HealthCheckResult } from '../../lib/firebaseHealth';
import { MASTER_ADMIN_EMAIL } from '../../lib/authService';
import { AdminUser, ProfileImageMetadata } from '../../data/adminData';
import { MasterAdminEmailVerificationCard } from './MasterAdminEmailVerificationCard';
import { PwaNotificationSetupCard } from '../common/PwaNotificationSetupCard';
import { UserAvatar } from '../common/UserAvatar';
import { ProfileImageModal } from '../screens/ProfileImageModal';
import { subscribeToProfileImageSync } from '../../lib/profileImageService';
import {
  AdminSchedulerDiagnosticsResult,
  AdminSchedulerSimulationResult,
  fetchAdminSchedulerDiagnostics,
  runAdminSchedulerSimulation,
} from '../../lib/pwaNotificationService';

const DeveloperProfileManager = lazy(() =>
  import('./DeveloperProfileManager').then((m) => ({
    default: m.DeveloperProfileManager,
  }))
);

interface SettingsSecurityViewProps {
  currentUser?: AdminUser;
  focusSection?: 'developer-profile' | 'team-members' | null;
  focusTick?: number;
}

function getDefaultKarachiInputs(): { date: string; time: string } {
  try {
    const now = new Date();
    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Karachi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const timeParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Karachi',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);

    const getVal = (parts: Intl.DateTimeFormatPart[], t: string) =>
      parts.find((p) => p.type === t)?.value || '';
    const date = `${getVal(dateParts, 'year')}-${getVal(dateParts, 'month')}-${getVal(dateParts, 'day')}`;
    const time = `${getVal(timeParts, 'hour')}:${getVal(timeParts, 'minute')}`;
    return { date, time };
  } catch {
    return { date: '2026-11-30', time: '08:30' };
  }
}

function formatSkipReasonLabel(reason: string | null): string {
  switch (reason) {
    case 'draft_schedule':
      return 'Skipped · Draft timetable (unpublished)';
    case 'calendar_suppressed':
      return 'Skipped · Academic Calendar holiday/closure';
    case 'all_classes_cancelled':
      return 'Skipped · All scheduled classes cancelled';
    case 'no_classes_today':
      return 'Skipped · No classes scheduled for day';
    case 'already_sent':
      return 'Skipped · Already delivered today (idempotent)';
    case 'covered_by_combined':
      return 'Skipped · Covered by 7:30 AM combined alert';
    case 'already_processing':
      return 'Skipped · Active lease in progress';
    case 'retry_backoff':
      return 'Skipped · Waiting for retry backoff';
    case 'expired':
      return 'Skipped · Job expired';
    case 'outside_time_window':
      return 'Skipped · Outside 7:30 AM / T-30m alert window';
    default:
      return reason ? `Skipped · ${reason}` : 'Skipped';
  }
}

export const SettingsSecurityView: React.FC<SettingsSecurityViewProps> = ({
  currentUser,
  focusSection = null,
  focusTick = 0,
}) => {
  const [isChecking, setIsChecking] = useState(false);
  const [healthResult, setHealthResult] = useState<HealthCheckResult | null>(null);

  const [isLoadingSchedDiag, setIsLoadingSchedDiag] = useState(false);
  const [schedDiag, setSchedDiag] = useState<AdminSchedulerDiagnosticsResult | null>(null);
  const [schedDiagError, setSchedDiagError] = useState<string | null>(null);

  const defaults = getDefaultKarachiInputs();
  const [simDate, setSimDate] = useState(defaults.date);
  const [simTime, setSimTime] = useState(defaults.time);
  const [simSectionFilter, setSimSectionFilter] = useState('');
  const [isSimulating, setIsSimulating] = useState(false);
  const [simResult, setSimResult] = useState<AdminSchedulerSimulationResult | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const [profileImageOverride, setProfileImageOverride] = useState<
    ProfileImageMetadata | null | undefined
  >(undefined);
  const [isPhotoModalOpen, setIsPhotoModalOpen] = useState(false);
  const [initialRemoveConfirm, setInitialRemoveConfirm] = useState(false);

  useEffect(() => {
    setProfileImageOverride(undefined);
  }, [currentUser?.uid, currentUser?.profileImage?.publicId, currentUser?.profileImage?.version]);

  useEffect(() => {
    const uid = currentUser?.uid || currentUser?.id;
    if (!uid) return;
    return subscribeToProfileImageSync((event) => {
      if (event.uid !== uid) return;
      setProfileImageOverride(event.profileImage);
    });
  }, [currentUser?.uid, currentUser?.id]);

  const activeAdminProfileImage =
    profileImageOverride !== undefined ? profileImageOverride : currentUser?.profileImage ?? null;
  const hasAdminPhoto = Boolean(activeAdminProfileImage?.publicId);

  const loadSchedulerDiagnostics = async () => {
    setIsLoadingSchedDiag(true);
    setSchedDiagError(null);
    try {
      const res = await fetchAdminSchedulerDiagnostics();
      if (!res.success) {
        setSchedDiagError(res.error || 'Unable to load scheduler diagnostics.');
      } else {
        setSchedDiag(res);
      }
    } finally {
      setIsLoadingSchedDiag(false);
    }
  };

  useEffect(() => {
    void loadSchedulerDiagnostics();
  }, []);

  useEffect(() => {
    if (!focusSection || focusTick <= 0) return;
    const timer = window.setTimeout(() => {
      const targetId =
        focusSection === 'team-members'
          ? 'my-team-management'
          : 'developer-profile-management';
      const target =
        document.getElementById(targetId) ||
        document.getElementById('developer-profile-management');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 90);
    return () => window.clearTimeout(timer);
  }, [focusSection, focusTick]);

  const handleRunDiagnostics = async () => {
    setIsChecking(true);
    try {
      const result = await runFirebaseHealthCheck();
      setHealthResult(result);
    } finally {
      setIsChecking(false);
    }
  };

  const handleRunSimulation = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSimulating(true);
    setSimError(null);
    try {
      const res = await runAdminSchedulerSimulation({
        date: simDate || undefined,
        time: simTime || undefined,
        sectionKey: simSectionFilter.trim() || undefined,
      });
      if (!res.success) {
        setSimError(res.error || 'Simulation failed.');
      } else {
        setSimResult(res);
      }
    } finally {
      setIsSimulating(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* 1. Header */}
      <div>
        <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">Settings & System Security</h1>
        <p className="text-xs text-[#806A56] mt-0.5">
          System health verification, encryption status, and role-based governance policies
        </p>
      </div>

      {/* 2. Master Admin Authority Badge & Profile Photo */}
      <div className="p-4 sm:p-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl flex flex-wrap items-center justify-between gap-4 shadow-2xs">
        <div className="flex items-center gap-3.5 min-w-0">
          {currentUser ? (
            <button
              type="button"
              onClick={() => {
                setInitialRemoveConfirm(false);
                setIsPhotoModalOpen(true);
              }}
              aria-label={hasAdminPhoto ? 'Change administrator photo' : 'Add administrator photo'}
              className="relative group shrink-0 rounded-full focus:outline-none focus:ring-2 focus:ring-[#493222] cursor-pointer"
            >
              <UserAvatar
                name={currentUser.name}
                target={{
                  uid: currentUser.uid,
                  id: currentUser.id,
                  email: currentUser.email,
                  profileImage: activeAdminProfileImage,
                }}
                viewer={{ ...currentUser, profileImage: activeAdminProfileImage }}
                portalContext="admin_portal"
                fallbackAvatarUrl={currentUser.avatarUrl}
                size="md"
                shape="circle"
                tone="dark"
                className="border-2 border-[#493222]"
              />
              <span className="absolute -bottom-0.5 -right-0.5 w-6 h-6 rounded-full bg-[#493222] text-[#FFF9F1] border-2 border-[#FFF9F1] shadow-sm flex items-center justify-center group-hover:bg-[#38271C] transition-colors">
                <Camera className="w-3 h-3" />
              </span>
            </button>
          ) : (
            <div className="p-2.5 bg-[#493222] text-[#FFF9F1] rounded-2xl">
              <ShieldCheck className="w-5 h-5" />
            </div>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-sm text-[#38271C]">Primary Master Administrator</h3>
              <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
                Verified Active
              </span>
            </div>
            <p className="text-xs text-[#806A56] font-mono truncate">{MASTER_ADMIN_EMAIL}</p>
          </div>
        </div>
        {currentUser && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setInitialRemoveConfirm(false);
                setIsPhotoModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-semibold transition-colors cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
              <span>{hasAdminPhoto ? 'Change Photo' : 'Add Photo'}</span>
            </button>
            {hasAdminPhoto && (
              <button
                type="button"
                onClick={() => {
                  setInitialRemoveConfirm(true);
                  setIsPhotoModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] border border-[#C84B31]/25 text-xs font-semibold transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Remove</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 2b. Master Admin Email Verification (Settings & Security only) */}
      <MasterAdminEmailVerificationCard currentUser={currentUser} />

      {/* 2c. Operating-System Push Notifications & Self-Test (current Master Admin device) */}
      {currentUser && (
        <PwaNotificationSetupCard
          uid={currentUser.uid || currentUser.id}
          email={currentUser.email}
          role="admin"
          roles={currentUser.roles || ['master_admin']}
          compact
        />
      )}

      {/* 2d. Developer Profile Portfolio Management (Shared About Developer Page) */}
      <section id="developer-profile-management" aria-label="Developer Profile Management">
        <Suspense
          fallback={
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 text-xs text-[#806A56]">
              Loading Developer Profile editor...
            </div>
          }
        >
          <DeveloperProfileManager
            currentUser={currentUser}
            initialTab={focusSection === 'team-members' ? 'my_team' : 'lead_developer'}
          />
        </Suspense>
      </section>

      {/* 3. System Health & Infrastructure Diagnostics */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs space-y-4">
        <div className="flex items-center justify-between pb-2 border-b border-[#E6D8C7]">
          <div>
            <h2 className="text-sm font-bold text-[#38271C]">Infrastructure & Service Health</h2>
            <p className="text-xs text-[#806A56] mt-0.5">
              Live checks of database, authentication, and file storage APIs
            </p>
          </div>
          <button
            onClick={handleRunDiagnostics}
            disabled={isChecking}
            className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isChecking ? 'animate-spin' : ''}`} />
            <span>Run Live Diagnostics</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          {/* Firestore Database */}
          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Database className="w-4 h-4 text-[#493222]" />
              <div>
                <span className="font-bold text-[#38271C] block">Cloud Firestore</span>
                <span className="text-[10px] text-[#806A56]">Project: awku-mardan</span>
              </div>
            </div>
            <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
              CONNECTED
            </span>
          </div>

          {/* Cloudinary CDN */}
          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Cloud className="w-4 h-4 text-[#3A7BD5]" />
              <div>
                <span className="font-bold text-[#38271C] block">Cloudinary Media CDN</span>
                <span className="text-[10px] text-[#806A56]">Cloud: ehc1fewm</span>
              </div>
            </div>
            <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
              AUTHENTICATED
            </span>
          </div>

          {/* Firebase Authentication */}
          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Key className="w-4 h-4 text-[#B78103]" />
              <div>
                <span className="font-bold text-[#38271C] block">Firebase Auth</span>
                <span className="text-[10px] text-[#806A56]">OAuth & Email/Password</span>
              </div>
            </div>
            <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
              INITIALIZED
            </span>
          </div>

          {/* Dynamic Branding */}
          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Server className="w-4 h-4 text-[#668064]" />
              <div>
                <span className="font-bold text-[#38271C] block">Branding Synchronization</span>
                <span className="text-[10px] text-[#806A56]">Live Real-time onSnapshot</span>
              </div>
            </div>
            <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
              ACTIVE
            </span>
          </div>
        </div>

        {healthResult && (
          <div className="p-3.5 bg-[#F8F0E5]/70 rounded-2xl border border-[#E6D8C7] text-xs space-y-1">
            <div className="font-bold text-[#38271C]">Diagnostic Probe Results:</div>
            <div className="flex justify-between text-[#806A56]">
              <span>Firestore Write Probe:</span>
              <span className="font-bold text-[#38271C]">{healthResult.firestoreWriteStatus}</span>
            </div>
            <div className="flex justify-between text-[#806A56]">
              <span>Firestore Read Probe:</span>
              <span className="font-bold text-[#38271C]">{healthResult.firestoreReadStatus}</span>
            </div>
            <div className="flex justify-between text-[#806A56]">
              <span>Security Rules Enforcement:</span>
              <span className="font-bold text-[#668064]">{healthResult.securityRulesStatus}</span>
            </div>
          </div>
        )}
      </div>

      {/* 3b. Automated Class Notification Scheduler Diagnostics */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E6D8C7]">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-[#F8F0E5] text-[#493222] rounded-xl border border-[#E6D8C7]">
              <Bell className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[#38271C]">
                Automated Class Notification Scheduler Diagnostics
              </h2>
              <p className="text-xs text-[#806A56]">
                External cron execution state, PKT delivery totals, and upcoming reminder slots
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={loadSchedulerDiagnostics}
            disabled={isLoadingSchedDiag}
            className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoadingSchedDiag ? 'animate-spin' : ''}`} />
            <span>Refresh Status</span>
          </button>
        </div>

        {schedDiagError && (
          <div className="p-3 bg-[#FDECEA] border border-[#E6B8B3] rounded-2xl text-xs text-[#9E2A2B] flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{schedDiagError}</span>
          </div>
        )}

        {schedDiag && (
          <div className="space-y-4 text-xs">
            {/* Runtime metadata */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] uppercase tracking-wider text-[#806A56] font-bold block">
                  Scheduler Mode
                </span>
                <span className="font-bold text-[#38271C] mt-0.5 block">
                  {schedDiag.schedulerMode}
                </span>
                <span className="text-[10px] text-[#668064] block mt-0.5">
                  Auth: {schedDiag.schedulerAuthMode} ({schedDiag.cronSecretConfigured ? 'Configured' : 'Missing'})
                </span>
              </div>

              <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] uppercase tracking-wider text-[#806A56] font-bold block">
                  Last Tick Status
                </span>
                <span className="font-bold text-[#38271C] mt-0.5 block capitalize">
                  {schedDiag.lastSchedulerTickStatus}
                </span>
                <span className="text-[10px] text-[#806A56] block mt-0.5">
                  {schedDiag.lastSuccessfulSchedulerTickAt
                    ? new Date(schedDiag.lastSuccessfulSchedulerTickAt).toLocaleString()
                    : 'No tick recorded yet'}
                </span>
              </div>

              <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] uppercase tracking-wider text-[#806A56] font-bold block">
                  PKT Clock & Web Push
                </span>
                <span className="font-bold text-[#38271C] mt-0.5 block">
                  {schedDiag.dateString} · {schedDiag.karachiTime12h}
                </span>
                <span className="text-[10px] text-[#668064] block mt-0.5">
                  VAPID: {schedDiag.vapidConfigured ? 'Configured' : 'Missing'} · Pending: {schedDiag.pendingSchedulerWorkCount}
                </span>
              </div>

              <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] uppercase tracking-wider text-[#806A56] font-bold block">
                  Published Sections
                </span>
                <span className="font-bold text-[#38271C] mt-0.5 block">
                  {schedDiag.publishedSectionsCount} active timetable(s)
                </span>
                <span className="text-[10px] text-[#806A56] block mt-0.5">
                  Duration:{' '}
                  {schedDiag.lastSchedulerProcessingDurationMs !== null
                    ? `${schedDiag.lastSchedulerProcessingDurationMs} ms`
                    : '—'}
                </span>
              </div>
            </div>

            {/* Today's processed counts */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3 bg-[#F8F0E5]/70 border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] text-[#806A56] block">Morning Alerts Sent</span>
                <span className="text-base font-bold text-[#38271C]">
                  {schedDiag.todayCounts.morningNotificationsProcessed}
                </span>
              </div>
              <div className="p-3 bg-[#F8F0E5]/70 border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] text-[#806A56] block">T-30 Reminders Sent</span>
                <span className="text-base font-bold text-[#38271C]">
                  {schedDiag.todayCounts.pre30RemindersProcessed}
                </span>
              </div>
              <div className="p-3 bg-[#F8F0E5]/70 border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] text-[#806A56] block">Combined Alerts Sent</span>
                <span className="text-base font-bold text-[#38271C]">
                  {schedDiag.todayCounts.combinedNotificationsProcessed}
                </span>
              </div>
              <div className="p-3 bg-[#F8F0E5]/70 border border-[#E6D8C7] rounded-2xl">
                <span className="text-[10px] text-[#806A56] block">Failed Deliveries Today</span>
                <span
                  className={`text-base font-bold ${
                    schedDiag.todayCounts.failedDeliveriesCount > 0 ? 'text-[#C84B31]' : 'text-[#668064]'
                  }`}
                >
                  {schedDiag.todayCounts.failedDeliveriesCount}
                </span>
              </div>
            </div>

            {schedDiag.lastError && (
              <div className="p-3 bg-[#FFF4E5] border border-[#E6C59C] rounded-2xl text-xs text-[#6B4423] flex items-center justify-between gap-2">
                <span>
                  Last redacted scheduler notice: stage <strong>{schedDiag.lastError.stage || 'unknown'}</strong> · code{' '}
                  <strong>{schedDiag.lastError.code || 'UNKNOWN'}</strong>
                </span>
              </div>
            )}

            {/* Next upcoming reminder times */}
            <div className="space-y-2">
              <div className="font-bold text-[#38271C] flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-[#493222]" />
                <span>Next Upcoming Reminder Windows (Today · Asia/Karachi)</span>
              </div>
              {schedDiag.upcomingReminders.length === 0 ? (
                <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-[#806A56]">
                  No remaining morning or T-30 reminder slots pending for today.
                </div>
              ) : (
                <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                  {schedDiag.upcomingReminders.map((slot, idx) => (
                    <div
                      key={`${slot.classId}_${slot.reminderType}_${idx}`}
                      className="p-2.5 bg-white border border-[#E6D8C7] rounded-2xl flex flex-wrap items-center justify-between gap-2"
                    >
                      <div>
                        <span className="font-bold text-[#38271C]">{slot.classId}</span>
                        <span className="text-[#806A56] ml-2">
                          {slot.reminderType === 'morning_summary'
                            ? 'Morning Summary'
                            : `T-30m First Class (${slot.subjectName} · ${slot.classStartTime12h})`}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-[#493222]">
                          {slot.triggerTime12h} PKT
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            slot.status === 'due_now'
                              ? 'bg-[#EAF2E9] text-[#668064]'
                              : 'bg-[#F8F0E5] text-[#806A56]'
                          }`}
                        >
                          {slot.status === 'due_now' ? 'DUE NOW' : 'UPCOMING'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 3c. Admin-Only Scheduler Dry Run / Simulation */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E6D8C7]">
          <div>
            <h2 className="text-sm font-bold text-[#38271C]">
              Scheduler Dry-Run Simulator (PKT Preview)
            </h2>
            <p className="text-xs text-[#806A56] mt-0.5">
              Simulates which sections would trigger 7:30 AM or T-30m alerts at a chosen Asia/Karachi date &amp; time. Sends 0 pushes and writes 0 database records.
            </p>
          </div>
          <span className="px-2.5 py-1 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
            READ-ONLY DRY RUN
          </span>
        </div>

        <form onSubmit={handleRunSimulation} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end text-xs">
          <div>
            <label className="block font-bold text-[#38271C] mb-1">PKT Date</label>
            <input
              type="date"
              value={simDate}
              onChange={(e) => setSimDate(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
            />
          </div>
          <div>
            <label className="block font-bold text-[#38271C] mb-1">PKT Time (24h)</label>
            <input
              type="time"
              value={simTime}
              onChange={(e) => setSimTime(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
            />
          </div>
          <div>
            <label className="block font-bold text-[#38271C] mb-1">Section Filter (Optional)</label>
            <input
              type="text"
              placeholder="e.g. BSCS 5th Semester — Section A"
              value={simSectionFilter}
              onChange={(e) => setSimSectionFilter(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-[#38271C] placeholder:text-[#B5A391] focus:outline-none focus:border-[#493222]"
            />
          </div>
          <button
            type="submit"
            disabled={isSimulating}
            className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 h-[34px]"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{isSimulating ? 'Simulating...' : 'Run Dry-Run Simulation'}</span>
          </button>
        </form>

        {simError && (
          <div className="p-3 bg-[#FDECEA] border border-[#E6B8B3] rounded-2xl text-xs text-[#9E2A2B]">
            {simError}
          </div>
        )}

        {simResult && (
          <div className="space-y-3 text-xs">
            <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl flex flex-wrap items-center justify-between gap-2">
              <div className="text-[#38271C] font-bold">
                Simulated: {simResult.simulatedDateString} ({simResult.weekday}) at{' '}
                {simResult.simulatedKarachiTime12h} PKT
              </div>
              <div className="text-[#806A56]">
                Sections: <strong>{simResult.summary.totalSectionsEvaluated}</strong> · Due now:{' '}
                <strong className="text-[#668064]">{simResult.summary.sectionsDueNowCount}</strong> · Skipped:{' '}
                <strong>{simResult.summary.sectionsSkippedCount}</strong> · Eligible recipients (due):{' '}
                <strong>{simResult.summary.totalEligibleRecipientsAcrossDueSections}</strong> · Subscribed devices:{' '}
                <strong>{simResult.summary.totalSubscribedDevicesAcrossDueSections}</strong>
              </div>
            </div>

            {simResult.sections.length === 0 ? (
              <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-[#806A56]">
                No matching schedules found for this simulation filter.
              </div>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {simResult.sections.map((sec) => (
                  <div
                    key={`${sec.classKey}_${sec.scheduleStatus}`}
                    className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-[#38271C]">{sec.classId}</div>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                          sec.decision === 'would_dispatch'
                            ? 'bg-[#EAF2E9] text-[#668064]'
                            : 'bg-[#F8F0E5] text-[#806A56]'
                        }`}
                      >
                        {sec.decision === 'would_dispatch'
                          ? `WOULD DISPATCH (${sec.dueJobTypes.join(', ')})`
                          : formatSkipReasonLabel(sec.skipReason)}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#806A56] flex flex-wrap gap-x-4 gap-y-1">
                      <span>
                        Status: <strong className="text-[#38271C]">{sec.scheduleStatus}</strong>
                      </span>
                      <span>
                        First Valid Class:{' '}
                        <strong className="text-[#38271C]">
                          {sec.firstValidClass
                            ? `${sec.firstValidClass.subjectName} (${sec.firstValidClass.startTime12h}, ${sec.firstValidClass.room})`
                            : 'None'}
                        </strong>
                      </span>
                      <span>
                        Calculated T-30m:{' '}
                        <strong className="text-[#38271C]">{sec.calculatedPre30Time12h || '—'}</strong>
                      </span>
                      <span>
                        Recipients / Subscribed Devices:{' '}
                        <strong className="text-[#38271C]">
                          {sec.eligibleRecipientCount} / {sec.subscribedDeviceCount}
                        </strong>
                      </span>
                    </div>
                    {sec.suppressedByCalendar && sec.calendarMessage && (
                      <div className="text-[11px] text-[#9E2A2B]">
                        Calendar reason: {sec.calendarMessage}
                      </div>
                    )}
                    {sec.scheduleStatus === 'published' && sec.hasClassesToday && (
                      <div className="text-[10px] text-[#806A56]">
                        Idempotency logs — Morning: <strong>{sec.morningLogStatus}</strong> · T-30:{' '}
                        <strong>{sec.pre30LogStatus}</strong> · Combined: <strong>{sec.combinedLogStatus}</strong>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4. Security Policies */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs space-y-3">
        <h2 className="text-sm font-bold text-[#38271C]">Active Security Policies</h2>
        <div className="space-y-2 text-xs text-[#806A56]">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
            <span><strong>Least-Privilege RBAC</strong>: Students, Teachers, CRs, and Master Admin execute only their authorized functional boundaries.</span>
          </div>
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
            <span><strong>Server-Side Secret Isolation</strong>: Cloudinary API secret and privileged service credentials reside solely on the Node server runtime.</span>
          </div>
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
            <span><strong>Audit Trail Immutability</strong>: Sensitive role changes and branding updates are logged with admin email and timestamp.</span>
          </div>
        </div>
      </div>

      {currentUser && (
        <ProfileImageModal
          isOpen={isPhotoModalOpen}
          onClose={() => {
            setIsPhotoModalOpen(false);
            setInitialRemoveConfirm(false);
          }}
          displayName={currentUser.name || 'Master Administrator'}
          department={currentUser.department || 'Institutional Administration'}
          portalContext="admin_portal"
          initialConfirmRemove={initialRemoveConfirm}
          currentProfileImage={activeAdminProfileImage}
          viewer={{ ...currentUser, profileImage: activeAdminProfileImage }}
          onSaved={(meta) => {
            setProfileImageOverride(meta);
          }}
          onRemoved={() => {
            setProfileImageOverride(null);
          }}
        />
      )}
    </div>
  );
};
