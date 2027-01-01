/**
 * PWA Installation & App Notification Controls Card
 *
 * Placement policy (strictly enforced):
 * Mounted inside Profile Settings (`ProfileScreen.tsx`, `TeacherProfileView.tsx`, `CRProfileView.tsx`)
 * and Master Admin `SettingsSecurityView.tsx`.
 * Never rendered on login screens, headers, or unrelated drawers.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  BellOff,
  CheckCircle2,
  Download,
  Loader2,
  CalendarX2,
  ClipboardList,
  Award,
  Clock,
  UserCheck,
  Share,
  MoreVertical,
  AlertCircle,
  Smartphone,
  Monitor,
  Send,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  WifiOff,
} from 'lucide-react';
import type { PwaNotificationPreferences } from '../../data/adminData';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import {
  canTriggerSelfTestPush,
  DEFAULT_PWA_NOTIFICATION_PREFS,
  disablePwaDeviceNotifications,
  enablePwaDeviceNotifications,
  getBrowserNotificationPermission,
  getPushSubscriptionStatusLabel,
  inspectPushSubscriptionLifecycle,
  isPushMessagingSupported,
  loadPwaNotificationPreferences,
  PwaNotificationCategory,
  PushSubscriptionDiagnostics,
  PushSubscriptionStatus,
  savePwaNotificationPreferences,
  SelfTestPushResult,
  sendSelfTestPushNotification,
} from '../../lib/pwaNotificationService';

interface PwaNotificationSetupCardProps {
  uid?: string;
  email?: string;
  role: 'student' | 'cr' | 'gr' | 'teacher' | 'admin';
  roles?: string[];
  gender?: 'male' | 'female' | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  compact?: boolean;
}

const CATEGORY_OPTIONS: Array<{
  key: PwaNotificationCategory;
  label: string;
  description: string;
  icon: React.FC<{ className?: string }>;
}> = [
  {
    key: 'scheduleReminders',
    label: 'Daily Schedule & 30m Reminders',
    description: '7:00 AM PKT class-day summary & 30m first-class alert',
    icon: Clock,
  },
  {
    key: 'cancellations',
    label: 'Class Cancellations & Restorations',
    description: 'Live cancelled or restored lecture alerts from faculty',
    icon: CalendarX2,
  },
  {
    key: 'assignments',
    label: 'New Assignments',
    description: 'Online & physical tasks published by faculty',
    icon: ClipboardList,
  },
  {
    key: 'marks',
    label: 'Published Marks & Results',
    description: 'Assignment grades and physical marks',
    icon: Award,
  },
  {
    key: 'attendance',
    label: 'Attendance & Assistant Alerts',
    description: 'Daily attendance confirmations & assistant delegations',
    icon: UserCheck,
  },
];

function getInitialDiagnostics(): PushSubscriptionDiagnostics {
  const supported = isPushMessagingSupported();
  const permission = getBrowserNotificationPermission();
  const status: PushSubscriptionStatus =
    !supported || permission === 'unsupported'
      ? 'unsupported'
      : permission === 'denied'
        ? 'permission_denied'
        : permission === 'granted'
          ? 'granted_no_subscription'
          : 'permission_default';
  return {
    status,
    statusLabel: getPushSubscriptionStatusLabel(status),
    supported,
    permission,
    swReady: false,
    hasBrowserSubscription: false,
    serverSynced: false,
    vapidConfigured: null,
    activeDeviceCount: 0,
  };
}

export const PwaNotificationSetupCard: React.FC<PwaNotificationSetupCardProps> = ({
  uid,
  email,
  role,
  roles,
  gender,
  isCR,
  isGR,
  classId,
  sectionId,
  assignedClass,
  compact = false,
}) => {
  const { isInstallable, isInstalled, isIOS, isAndroid, isDesktop, desktopPlatform, install } =
    usePWAInstall();
  const isOnline = useOnlineStatus();
  const [isInstalling, setIsInstalling] = useState(false);
  const [showManualInstallGuide, setShowManualInstallGuide] = useState(false);
  const [showTroubleshooting, setShowTroubleshooting] = useState(false);

  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [prefs, setPrefs] = useState<PwaNotificationPreferences>(DEFAULT_PWA_NOTIFICATION_PREFS);
  const [diagnostics, setDiagnostics] = useState<PushSubscriptionDiagnostics>(() =>
    getInitialDiagnostics()
  );
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [isSendingTest, setIsSendingTest] = useState(false);
  const [testResult, setTestResult] = useState<SelfTestPushResult | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'info' | 'error'; text: string } | null>(null);

  const refreshDiagnostics = useCallback(async (force = false) => {
    setIsCheckingStatus(true);
    try {
      const next = await inspectPushSubscriptionLifecycle({ verifyWithServer: true, force });
      setDiagnostics(next);
      setPermission(next.permission);
      if (next.status === 'offline_paused') {
        setFeedback((prev) => (prev?.type === 'error' ? null : prev));
      }
    } finally {
      setIsCheckingStatus(false);
    }
  }, []);

  useEffect(() => {
    if (!isOnline) {
      setFeedback((prev) => (prev?.type === 'error' ? null : prev));
      setDiagnostics((prev) =>
        prev.permission === 'granted' && prev.supported
          ? {
              ...prev,
              status: 'offline_paused',
              statusLabel: getPushSubscriptionStatusLabel('offline_paused'),
              serverSynced: false,
              error: undefined,
              errorCode: undefined,
              failureStage: undefined,
              httpStatus: undefined,
              retryAfterSeconds: undefined,
            }
          : prev
      );
      return;
    }
    void refreshDiagnostics(false);
  }, [isOnline, refreshDiagnostics]);

  useEffect(() => {
    let active = true;
    setPermission(getBrowserNotificationPermission());
    loadPwaNotificationPreferences(uid).then((loaded) => {
      if (active) setPrefs(loaded);
    });
    void refreshDiagnostics(false);

    const handleSync = (evt: Event) => {
      const custom = evt as CustomEvent<{
        uid?: string;
        prefs?: PwaNotificationPreferences;
        pushSubscribed?: boolean;
        skipServerCheck?: boolean;
      }>;
      const detail = custom.detail;
      if (detail?.uid && uid && detail.uid !== uid) return;

      if (detail?.prefs) {
        setPrefs(detail.prefs);
      }
      if (detail?.pushSubscribed === true) {
        setPermission('granted');
        setDiagnostics((prev) => ({
          ...prev,
          status: 'active_synced',
          statusLabel: getPushSubscriptionStatusLabel('active_synced'),
          supported: true,
          permission: 'granted',
          swReady: true,
          hasBrowserSubscription: true,
          serverSynced: true,
          activeDeviceCount: Math.max(1, prev.activeDeviceCount),
          error: undefined,
          errorCode: undefined,
          failureStage: undefined,
          httpStatus: undefined,
        }));
        return;
      }
      if (detail?.skipServerCheck) {
        return;
      }
      void refreshDiagnostics(false);
    };
    window.addEventListener('classhub_pwa_prefs_changed', handleSync);
    return () => {
      active = false;
      window.removeEventListener('classhub_pwa_prefs_changed', handleSync);
    };
  }, [uid, refreshDiagnostics]);

  const handleInstallPwa = async () => {
    setFeedback(null);
    if (!isInstallable) {
      setShowManualInstallGuide((prev) => !prev);
      return;
    }
    setIsInstalling(true);
    try {
      const accepted = await install();
      if (accepted) {
        setFeedback({
          type: 'success',
          text: 'AWKUM ClassHub has been installed on your device.',
        });
      }
    } finally {
      setIsInstalling(false);
    }
  };

  const handleEnableOrSyncNotifications = async () => {
    setFeedback(null);
    setTestResult(null);
    setIsBusy(true);
    setDiagnostics((prev) => ({
      ...prev,
      error: undefined,
      errorCode: undefined,
      failureStage: undefined,
      httpStatus: undefined,
      retryAfterSeconds: undefined,
    }));
    try {
      const res = await enablePwaDeviceNotifications({
        uid: uid || email || 'guest',
        email,
        role,
        roles: roles || [role],
        gender: gender ?? null,
        isCR: Boolean(isCR || role === 'cr'),
        isGR: Boolean(isGR || role === 'gr'),
        classId: classId || null,
        sectionId: sectionId || null,
        assignedClass: assignedClass || null,
        preferences: { ...prefs, enabled: true },
      });
      setPermission(res.permission);
      if (res.success && res.pushSubscribed) {
        setPrefs((prev) => ({ ...prev, enabled: true }));
        setDiagnostics((prev) => ({
          ...prev,
          status: 'active_synced',
          statusLabel: getPushSubscriptionStatusLabel('active_synced'),
          supported: true,
          permission: 'granted',
          swReady: true,
          hasBrowserSubscription: true,
          serverSynced: true,
          activeDeviceCount: Math.max(1, prev.activeDeviceCount),
          error: undefined,
          errorCode: undefined,
          failureStage: undefined,
          httpStatus: undefined,
          retryAfterSeconds: undefined,
        }));
        setFeedback({
          type: 'success',
          text: 'Operating-system push notifications are active and synchronized for this device.',
        });
      } else if (res.pushStatus === 'offline_paused') {
        setPrefs((prev) => ({ ...prev, enabled: true }));
        setDiagnostics((prev) => ({
          ...prev,
          status: 'offline_paused',
          statusLabel: getPushSubscriptionStatusLabel('offline_paused'),
          permission: res.permission,
          serverSynced: false,
          error: undefined,
          errorCode: undefined,
          failureStage: undefined,
          httpStatus: undefined,
          retryAfterSeconds: undefined,
        }));
        setFeedback({
          type: 'info',
          text: 'Notification sync is paused while offline and will resume automatically with missed alerts once you are back online.',
        });
      } else {
        const errDetail = [
          res.errorCode,
          typeof res.httpStatus === 'number' ? `HTTP ${res.httpStatus}` : null,
          typeof res.retryAfterSeconds === 'number' ? `Retry in ${res.retryAfterSeconds}s` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        const baseMsg =
          res.error ||
          'Browser permission was granted, but push subscription synchronization failed. Please retry.';
        setDiagnostics((prev) => ({
          ...prev,
          status: res.pushStatus,
          statusLabel: getPushSubscriptionStatusLabel(res.pushStatus),
          permission: res.permission,
          serverSynced: false,
          error: baseMsg,
          errorCode: res.errorCode,
          httpStatus: res.httpStatus,
          retryAfterSeconds: res.retryAfterSeconds,
        }));
        setFeedback({
          type: 'error',
          text: errDetail ? `${baseMsg} (${errDetail})` : baseMsg,
        });
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleToggleMasterNotifications = async () => {
    if (diagnostics.status === 'active_synced' && prefs.enabled) {
      setFeedback(null);
      setTestResult(null);
      setIsBusy(true);
      try {
        await disablePwaDeviceNotifications(uid, prefs);
        setPrefs((prev) => ({ ...prev, enabled: false }));
        setFeedback({
          type: 'success',
          text: 'Device push notifications paused and unsubscribed on this device.',
        });
        await refreshDiagnostics();
      } finally {
        setIsBusy(false);
      }
      return;
    }

    await handleEnableOrSyncNotifications();
  };

  const handleToggleCategory = async (category: PwaNotificationCategory) => {
    const nextPrefs: PwaNotificationPreferences = {
      ...prefs,
      [category]: !prefs[category],
    };
    setPrefs(nextPrefs);
    await savePwaNotificationPreferences(uid, nextPrefs);
  };

  const handleSendTestPush = async () => {
    if (isSendingTest) return;
    setFeedback(null);
    setTestResult(null);
    setIsSendingTest(true);
    try {
      const result = await sendSelfTestPushNotification();
      setTestResult(result);
      if (result.status === 'no_subscription' || result.pushRemoved > 0) {
        await refreshDiagnostics();
      }
    } finally {
      setIsSendingTest(false);
    }
  };

  const isOfflinePaused = diagnostics.status === 'offline_paused' || (!isOnline && permission === 'granted');
  const notificationsActive =
    diagnostics.status === 'active_synced' && permission === 'granted' && prefs.enabled && !isOfflinePaused;
  const needsSyncRepair =
    !isOfflinePaused &&
    permission === 'granted' &&
    (diagnostics.status === 'granted_no_subscription' || diagnostics.status === 'sync_failed');
  const canSendTestPush = !isOfflinePaused && canTriggerSelfTestPush(diagnostics, prefs);

  const statusToneClass =
    isOfflinePaused
      ? 'bg-[#F8F0E5] text-[#6A5645] border-[#D8C7B4]'
      : diagnostics.status === 'active_synced' && prefs.enabled
        ? 'bg-[#EAF2E9] text-[#2F4F2E] border-[#C5DEC3]'
        : diagnostics.status === 'permission_denied' || diagnostics.status === 'sync_failed'
          ? 'bg-[#FDE8E4] text-[#C84B31] border-[#F5C2B8]'
          : 'bg-[#F8F0E5] text-[#6A5645] border-[#E6D8C7]';

  return (
    <section
      aria-label="PWA App & Device Notifications"
      className={`bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl ${
        compact ? 'p-4 space-y-4' : 'p-5 sm:p-6 space-y-5'
      } shadow-2xs`}
    >
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#EFE3D3]">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#F8F0E5] border border-[#E6D8C7] flex items-center justify-center shrink-0 text-[#493222]">
            {isDesktop ? <Monitor className="w-5 h-5" /> : <Smartphone className="w-5 h-5" />}
          </div>
          <div>
            <h3 className="font-serif text-base font-bold text-[#38271C]">
              App Installation &amp; Device Push Alerts
            </h3>
            <p className="text-xs text-[#7A6452] mt-0.5 leading-relaxed">
              Standard Web Push delivers OS notifications on Android Chrome and desktop browsers (Windows, macOS, Linux) whenever your device is online, even when the tab or app window is closed.
            </p>
          </div>
        </div>

        {/* PWA Install Status / Button */}
        <div className="shrink-0">
          {isInstalled ? (
            <div className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold">
              <CheckCircle2 className="w-4 h-4" />
              <span>PWA Installed</span>
            </div>
          ) : (
            <button
              type="button"
              disabled={isInstalling}
              onClick={handleInstallPwa}
              className="min-h-[44px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-colors flex items-center gap-2 cursor-pointer disabled:opacity-60"
            >
              {isInstalling ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>{isInstallable ? 'Install ClassHub App' : 'How to Install App'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Inline Install Guide (Zero window.alert) */}
      {!isInstalled && showManualInstallGuide && (
        <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs text-[#38271C] space-y-1.5">
          <div className="font-bold flex items-center gap-1.5 text-[#493222]">
            {isIOS ? (
              <Share className="w-4 h-4" />
            ) : isAndroid ? (
              <MoreVertical className="w-4 h-4" />
            ) : (
              <Monitor className="w-4 h-4" />
            )}
            <span>
              {isIOS
                ? 'Install on iPhone / iPad (Safari)'
                : isAndroid
                  ? 'Optional: Add to Home Screen on Android (Chrome)'
                  : desktopPlatform === 'mac'
                    ? 'Install on Mac Laptop / Desktop (Chrome, Edge or Safari)'
                    : 'Install on PC / Laptop (Chrome or Edge)'}
            </span>
          </div>
          {isIOS ? (
            <ol className="list-decimal pl-4 space-y-1 text-[#6A5645]">
              <li>Tap the <strong>Share</strong> icon in Safari.</li>
              <li>Choose <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
              <li>Open the installed app to enable push notifications.</li>
            </ol>
          ) : isAndroid ? (
            <ol className="list-decimal pl-4 space-y-1 text-[#6A5645]">
              <li>Open your browser menu (three dots).</li>
              <li>Select <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
              <li>On Android Chrome, OS push notifications work in normal browser tabs too—installing is optional.</li>
            </ol>
          ) : (
            <ol className="list-decimal pl-4 space-y-1 text-[#6A5645]">
              <li>
                In <strong>Chrome</strong> or <strong>Edge</strong>, click the{' '}
                <strong>Install AWKUM ClassHub</strong> icon in the address bar (or Menu →{' '}
                <strong>Cast, save, and share</strong> / <strong>Apps</strong> →{' '}
                <strong>Install</strong>).
              </li>
              {desktopPlatform === 'mac' && (
                <li>
                  In <strong>macOS Safari</strong>, click <strong>File → Add to Dock</strong>.
                </li>
              )}
              <li>
                Once installed, open AWKUM ClassHub from your Desktop, Start Menu, or Dock—offline access works automatically.
              </li>
            </ol>
          )}
        </div>
      )}

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`p-3 rounded-xl text-xs font-medium flex items-center gap-2 border ${
            feedback.type === 'success'
              ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#2F4F2E]'
              : feedback.type === 'info'
                ? 'bg-[#F8F0E5] border-[#D8C7B4] text-[#493222]'
                : 'bg-[#FDE8E4] border-[#F5C2B8] text-[#C84B31]'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : feedback.type === 'info' ? (
            <WifiOff className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Master Notification Permission & Subscription Status Row */}
      <div className="p-4 rounded-2xl bg-[#FFF9F1] border border-[#E6D8C7] space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                notificationsActive
                  ? 'bg-[#EAF2E9] text-[#2F4F2E]'
                  : 'bg-[#EFE3D3] text-[#6A5645]'
              }`}
            >
              {isOfflinePaused ? (
                <WifiOff className="w-4 h-4" />
              ) : notificationsActive ? (
                <Bell className="w-4 h-4" />
              ) : (
                <BellOff className="w-4 h-4" />
              )}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs font-bold text-[#38271C]">OS Push Subscription Status</p>
                <span
                  className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg border text-[11px] font-bold ${statusToneClass}`}
                >
                  {isCheckingStatus && <Loader2 className="w-3 h-3 animate-spin" />}
                  <span>
                    {isOfflinePaused
                      ? getPushSubscriptionStatusLabel('offline_paused')
                      : diagnostics.status === 'active_synced' && !prefs.enabled
                        ? 'Paused on this device'
                        : diagnostics.statusLabel}
                  </span>
                </span>
              </div>
              <p className="text-[11px] text-[#7A6452] mt-1 leading-relaxed">
                {isOfflinePaused ? (
                  'Notifications are paused while your device is offline. Once internet connectivity returns, synchronization will resume and any unread alerts from the last 24 hours will be delivered automatically.'
                ) : diagnostics.error ? (
                  <>
                    <span>{diagnostics.error}</span>
                    {(diagnostics.errorCode || diagnostics.httpStatus || diagnostics.retryAfterSeconds) && (
                      <span className="ml-1.5 font-mono text-[10px] font-bold text-[#9E3520]">
                        [
                        {[
                          diagnostics.errorCode,
                          diagnostics.httpStatus ? `HTTP ${diagnostics.httpStatus}` : null,
                          typeof diagnostics.retryAfterSeconds === 'number'
                            ? `Retry in ${diagnostics.retryAfterSeconds}s`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        ]
                      </span>
                    )}
                  </>
                ) : notificationsActive ? (
                  `Active on this device${diagnostics.activeDeviceCount > 1 ? ` (${diagnostics.activeDeviceCount} registered devices on your account)` : ''}. Close the tab (do not force-stop Chrome) to receive background OS notifications.`
                ) : (
                  'Allow browser notifications to register this device for operating-system push alerts for schedules, 30m class reminders, cancellations, assignments, marks, and attendance.'
                )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isBusy || isOfflinePaused || diagnostics.status === 'unsupported'}
              onClick={handleToggleMasterNotifications}
              className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold transition-colors shrink-0 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                notificationsActive
                  ? 'bg-[#EFE3D3] hover:bg-[#E5D3BE] text-[#38271C] border border-[#D8C7B4]'
                  : 'bg-[#668064] hover:bg-[#526950] text-white'
              }`}
            >
              {isBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isOfflinePaused ? (
                <WifiOff className="w-4 h-4" />
              ) : notificationsActive ? (
                <BellOff className="w-4 h-4" />
              ) : needsSyncRepair ? (
                <RefreshCw className="w-4 h-4" />
              ) : (
                <Bell className="w-4 h-4" />
              )}
              <span>
                {isOfflinePaused
                  ? 'Paused Offline'
                  : notificationsActive
                    ? 'Pause Alerts'
                    : needsSyncRepair
                      ? 'Sync Subscription'
                      : 'Allow Notifications'}
              </span>
            </button>
          </div>
        </div>

        {/* Self-Test Push Action Bar */}
        {diagnostics.supported && (
          <div className="pt-3 border-t border-[#EFE3D3] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="text-[11px] text-[#7A6452]">
              {isOfflinePaused
                ? 'Reconnect to the internet to verify sync status or send a test notification.'
                : 'Verify that this device receives operating-system notifications using your active push subscription.'}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={isCheckingStatus}
                onClick={() => void refreshDiagnostics(true)}
                className="min-h-[40px] px-3 py-1.5 rounded-xl border border-[#D8C7B4] bg-white hover:bg-[#F8F0E5] text-[#493222] text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isCheckingStatus ? 'animate-spin' : ''}`} />
                <span>Refresh Status</span>
              </button>
              <button
                type="button"
                disabled={!canSendTestPush || isSendingTest}
                onClick={handleSendTestPush}
                className="min-h-[40px] px-3.5 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {isSendingTest ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>Send Test Push to This Device</span>
              </button>
            </div>
          </div>
        )}

        {/* Privacy-Safe Self-Test Push Diagnostics */}
        {testResult && (
          <div
            role="status"
            className={`p-3.5 rounded-2xl border text-xs space-y-2 ${
              testResult.status === 'accepted_by_push_service'
                ? 'bg-[#EAF2E9]/80 border-[#C5DEC3] text-[#2F4F2E]'
                : 'bg-[#FDE8E4]/80 border-[#F5C2B8] text-[#9E3520]'
            }`}
          >
            <div className="flex items-center gap-2 font-bold">
              {testResult.status === 'accepted_by_push_service' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>
                {testResult.status === 'accepted_by_push_service'
                  ? `Accepted by Push Service (${testResult.targetScope === 'current_device' ? 'This Device' : `All Registered Devices (${testResult.matchedDeviceCount})`})`
                  : testResult.status === 'no_subscription'
                    ? 'No Active Push Subscription Saved'
                    : testResult.status === 'permission_not_granted'
                      ? 'Notification Permission Not Granted'
                      : 'Push Service Delivery Failed'}
              </span>
            </div>

            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
              <div className="p-2 rounded-lg bg-white/80 border border-[#E6D8C7]">
                <dt className="text-[#806A56]">Subscription Exists</dt>
                <dd className="font-bold text-[#38271C]">{testResult.subscriptionExists ? 'Yes' : 'No'}</dd>
              </div>
              <div className="p-2 rounded-lg bg-white/80 border border-[#E6D8C7]">
                <dt className="text-[#806A56]">VAPID Configured</dt>
                <dd className="font-bold text-[#38271C]">{testResult.vapidConfigured ? 'Yes' : 'No'}</dd>
              </div>
              <div className="p-2 rounded-lg bg-white/80 border border-[#E6D8C7]">
                <dt className="text-[#806A56]">Push Attempted</dt>
                <dd className="font-bold text-[#38271C]">{testResult.pushAttempted ? 'Yes' : 'No'}</dd>
              </div>
              <div className="p-2 rounded-lg bg-white/80 border border-[#E6D8C7]">
                <dt className="text-[#806A56]">Result Status</dt>
                <dd className="font-mono font-bold text-[#38271C] break-all">{testResult.status}</dd>
              </div>
            </dl>

            {testResult.failureReason && (
              <p className="text-[11px] font-medium">{testResult.failureReason}</p>
            )}

            {testResult.status === 'accepted_by_push_service' && (
              <p className="text-[11px] text-[#2F4F2E]/90 leading-relaxed">
                <strong>Note:</strong> <code className="font-mono">accepted_by_push_service</code> confirms the browser push service accepted the message—it does not guarantee Android OS display. Lock your screen or minimize/close the tab (without force-stopping Chrome) to verify the OS notification banner appears.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Granular Category Toggles */}
      <div className="space-y-2">
        <p className="text-[11px] font-bold uppercase tracking-wider text-[#806A56]">
          Alert Categories
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {CATEGORY_OPTIONS.map((item) => {
            const Icon = item.icon;
            const checked = prefs[item.key];
            return (
              <label
                key={item.key}
                className={`flex items-start justify-between gap-3 p-3 rounded-2xl border transition-colors cursor-pointer ${
                  checked && notificationsActive
                    ? 'bg-[#FFF9F1] border-[#D6C2AA]'
                    : 'bg-white border-[#EFE3D3]'
                }`}
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <span className="block text-xs font-bold text-[#38271C]">
                      {item.label}
                    </span>
                    <span className="block text-[11px] text-[#7A6452] leading-snug mt-0.5">
                      {item.key === 'scheduleReminders' && role === 'teacher'
                        ? '7:30 AM PKT teaching-day summary & 30m first-class alert'
                        : item.description}
                    </span>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => handleToggleCategory(item.key)}
                  className="mt-1 h-4 w-4 rounded accent-[#493222] cursor-pointer shrink-0"
                />
              </label>
            );
          })}
        </div>
      </div>

      {/* Android & Browser Troubleshooting Guidance (visible only to supported browsers) */}
      {diagnostics.supported && (
        <div className="rounded-2xl border border-[#E6D8C7] bg-[#FFF9F1]/70 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowTroubleshooting((prev) => !prev)}
            className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left text-xs font-bold text-[#38271C] hover:bg-[#F8F0E5]/70 transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <HelpCircle className="w-4 h-4 text-[#493222]" />
              {isDesktop ? (
                <span>Desktop &amp; Browser Notification Checklist</span>
              ) : (
                <span>Android &amp; Browser Notification Checklist</span>
              )}
            </span>
            {showTroubleshooting ? (
              <ChevronUp className="w-4 h-4 text-[#806A56]" />
            ) : (
              <ChevronDown className="w-4 h-4 text-[#806A56]" />
            )}
          </button>
          {showTroubleshooting && (
            <ul className="px-4 pb-4 pt-1 space-y-1.5 text-[11px] text-[#6A5645] list-disc pl-8 border-t border-[#EFE3D3]">
              <li>Ensure your device has an active internet connection and is opening the HTTPS origin (<code className="font-mono">https://awkumclass.ai.studio</code>).</li>
              <li>Use Chrome, Edge, or another Web Push–compatible browser (avoid in-app social media WebViews).</li>
              <li>Allow site notification permission in Browser Site Settings and verify system notifications are enabled for your browser in Android/Windows/macOS settings.</li>
              <li>Confirm status above shows <strong>Subscription active and synchronized</strong> and your alert categories are not turned off.</li>
              <li>On Android, do not force-stop Chrome and check battery optimization / background data restrictions so background push wakes the service worker.</li>
            </ul>
          )}
        </div>
      )}
    </section>
  );
};

