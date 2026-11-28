/**
 * PWA Installation & App Notification Controls Card
 *
 * Placement policy (strictly enforced):
 * Mounted ONLY inside Profile Settings (`ProfileScreen.tsx`, `TeacherProfileView.tsx`, `CRProfileView.tsx`).
 * Never rendered on login screens, headers, or unrelated drawers.
 */

import React, { useEffect, useState } from 'react';
import {
  Bell,
  BellOff,
  CheckCircle2,
  Download,
  Loader2,
  Megaphone,
  CalendarX2,
  ClipboardList,
  Award,
  Clock,
  UserCheck,
  Share,
  MoreVertical,
  AlertCircle,
  Smartphone,
} from 'lucide-react';
import type { PwaNotificationPreferences } from '../../data/adminData';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import {
  DEFAULT_PWA_NOTIFICATION_PREFS,
  disablePwaDeviceNotifications,
  enablePwaDeviceNotifications,
  getBrowserNotificationPermission,
  loadPwaNotificationPreferences,
  PwaNotificationCategory,
  savePwaNotificationPreferences,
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
    description: '7:30 AM PKT class-day summary & 30m first-class alert',
    icon: Clock,
  },
  {
    key: 'cancellations',
    label: 'Class Cancellations & Restorations',
    description: 'Live cancelled or restored lecture alerts from faculty',
    icon: CalendarX2,
  },
  {
    key: 'announcements',
    label: 'Live Announcements',
    description: 'Updates from CR/GR, Teachers, and Master Admin',
    icon: Megaphone,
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
    description: 'Assignment grades, physical marks, and quiz results',
    icon: Award,
  },
  {
    key: 'attendance',
    label: 'Attendance & Assistant Alerts',
    description: 'Daily attendance confirmations & assistant delegations',
    icon: UserCheck,
  },
];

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
  const { isInstallable, isInstalled, isIOS, isAndroid, install } = usePWAInstall();
  const [isInstalling, setIsInstalling] = useState(false);
  const [showManualInstallGuide, setShowManualInstallGuide] = useState(false);

  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [prefs, setPrefs] = useState<PwaNotificationPreferences>(DEFAULT_PWA_NOTIFICATION_PREFS);
  const [isBusy, setIsBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    setPermission(getBrowserNotificationPermission());
    loadPwaNotificationPreferences(uid).then((loaded) => {
      if (active) setPrefs(loaded);
    });

    const handleSync = (evt: Event) => {
      const custom = evt as CustomEvent<{ uid?: string; prefs?: PwaNotificationPreferences }>;
      if (custom.detail?.prefs && (!uid || custom.detail.uid === uid)) {
        setPrefs(custom.detail.prefs);
      }
      setPermission(getBrowserNotificationPermission());
    };
    window.addEventListener('classhub_pwa_prefs_changed', handleSync);
    return () => {
      active = false;
      window.removeEventListener('classhub_pwa_prefs_changed', handleSync);
    };
  }, [uid]);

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

  const handleToggleMasterNotifications = async () => {
    setFeedback(null);
    setIsBusy(true);
    try {
      if (prefs.enabled && permission === 'granted') {
        await disablePwaDeviceNotifications(uid, prefs);
        setPrefs((prev) => ({ ...prev, enabled: false }));
        setFeedback({
          type: 'success',
          text: 'Device app notifications paused for this device.',
        });
      } else {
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
          preferences: prefs,
        });
        setPermission(res.permission);
        if (res.success) {
          setPrefs((prev) => ({ ...prev, enabled: true }));
          setFeedback({
            type: 'success',
            text: res.pushSubscribed
              ? 'App notifications enabled and connected to push delivery.'
              : 'App notifications enabled on this device.',
          });
        } else if (res.error) {
          setFeedback({ type: 'error', text: res.error });
        }
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleToggleCategory = async (category: PwaNotificationCategory) => {
    const nextPrefs: PwaNotificationPreferences = {
      ...prefs,
      [category]: !prefs[category],
    };
    setPrefs(nextPrefs);
    await savePwaNotificationPreferences(uid, nextPrefs);
  };

  const notificationsActive = permission === 'granted' && prefs.enabled;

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
            <Smartphone className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-serif text-base font-bold text-[#38271C]">
              App Installation &amp; Phone Push Alerts
            </h3>
            <p className="text-xs text-[#7A6452] mt-0.5 leading-relaxed">
              Install AWKUM ClassHub or use it in your browser—alerts are delivered directly as phone/OS notifications whenever you are online, even when the app is closed.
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
            {isIOS ? <Share className="w-4 h-4" /> : <MoreVertical className="w-4 h-4" />}
            <span>
              {isIOS
                ? 'Install on iPhone / iPad (Safari)'
                : isAndroid
                  ? 'Install on Android (Chrome)'
                  : 'Install from Browser Menu'}
            </span>
          </div>
          {isIOS ? (
            <ol className="list-decimal pl-4 space-y-1 text-[#6A5645]">
              <li>Tap the <strong>Share</strong> icon in Safari.</li>
              <li>Choose <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
              <li>Open the installed app to enable push notifications.</li>
            </ol>
          ) : (
            <ol className="list-decimal pl-4 space-y-1 text-[#6A5645]">
              <li>Open your browser menu (three dots or address bar install icon).</li>
              <li>Select <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
              <li>Return here to allow device alerts.</li>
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
              : 'bg-[#FDE8E4] border-[#F5C2B8] text-[#C84B31]'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Master Notification Permission Row */}
      <div className="p-4 rounded-2xl bg-[#FFF9F1] border border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
              notificationsActive
                ? 'bg-[#EAF2E9] text-[#2F4F2E]'
                : 'bg-[#EFE3D3] text-[#6A5645]'
            }`}
          >
            {notificationsActive ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </div>
          <div>
            <p className="text-xs font-bold text-[#38271C]">
              Device App Notifications{' '}
              <span
                className={`ml-1 text-[11px] font-bold ${
                  notificationsActive
                    ? 'text-[#668064]'
                    : permission === 'denied'
                      ? 'text-[#C84B31]'
                      : 'text-[#806A56]'
                }`}
              >
                ·{' '}
                {notificationsActive
                  ? 'Active'
                  : permission === 'denied'
                    ? 'Blocked in Browser'
                    : permission === 'unsupported'
                      ? 'Unsupported Browser'
                      : 'Off'}
              </span>
            </p>
            <p className="text-[11px] text-[#7A6452] mt-0.5">
              Receive real OS/phone push alerts (when installed or in browser, even when closed) for schedules, 30m class reminders, cancellations, assignments, marks, and attendance.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={isBusy || permission === 'unsupported'}
          onClick={handleToggleMasterNotifications}
          className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold transition-colors shrink-0 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 ${
            notificationsActive
              ? 'bg-[#EFE3D3] hover:bg-[#E5D3BE] text-[#38271C] border border-[#D8C7B4]'
              : 'bg-[#668064] hover:bg-[#526950] text-white'
          }`}
        >
          {isBusy ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : notificationsActive ? (
            <BellOff className="w-4 h-4" />
          ) : (
            <Bell className="w-4 h-4" />
          )}
          <span>{notificationsActive ? 'Pause Alerts' : 'Allow Notifications'}</span>
        </button>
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
                      {item.description}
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
    </section>
  );
};
