import React, { useEffect, useState } from 'react';
import { Bell, CheckCircle2, Loader2, AlertCircle } from 'lucide-react';
import type { StudentGender } from '../../data/adminData';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import {
  DEFAULT_PWA_NOTIFICATION_PREFS,
  enablePwaDeviceNotifications,
  getBrowserNotificationPermission,
  inspectPushSubscriptionLifecycle,
  isPushMessagingSupported,
  loadPwaNotificationPreferences,
  type PushSubscriptionStatus,
} from '../../lib/pwaNotificationService';

interface PushPermissionBannerProps {
  uid: string;
  email?: string;
  role: 'student' | 'cr' | 'gr' | 'teacher';
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  className?: string;
  studentPortal?: boolean;
}

export const PushPermissionBanner: React.FC<PushPermissionBannerProps> = ({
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
  className = '',
  studentPortal = false,
}) => {
  const isOnline = useOnlineStatus();
  const [supported] = useState<boolean>(() => isPushMessagingSupported());
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [statusChecked, setStatusChecked] = useState<boolean>(false);
  const [lifecycleStatus, setLifecycleStatus] = useState<PushSubscriptionStatus>('active_synced');
  const [isPausedByUser, setIsPausedByUser] = useState<boolean>(false);
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !uid) return false;
    try {
      return sessionStorage.getItem(`awkum_push_prompt_dismissed_${uid}`) === '1';
    } catch {
      return false;
    }
  });
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [justEnabled, setJustEnabled] = useState<boolean>(false);

  useEffect(() => {
    let active = true;

    const refreshStatus = async (force = false) => {
      const currentPerm = getBrowserNotificationPermission();
      if (!active) return;
      setPermission(currentPerm);

      const prefs = await loadPwaNotificationPreferences(uid);
      if (!active) return;

      if (currentPerm === 'granted' && !prefs.enabled) {
        setIsPausedByUser(true);
      } else {
        setIsPausedByUser(false);
      }

      const diag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true, force });
      if (active) {
        setPermission(diag.permission);
        setLifecycleStatus(diag.status);
        setStatusChecked(true);
        if (diag.status === 'sync_failed' && diag.error) {
          const detail = [
            diag.errorCode,
            typeof diag.httpStatus === 'number' ? `HTTP ${diag.httpStatus}` : null,
            typeof diag.retryAfterSeconds === 'number' ? `Retry in ${diag.retryAfterSeconds}s` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          setErrorMsg(detail ? `${diag.error} (${detail})` : diag.error);
        } else if (diag.status === 'active_synced' || diag.status === 'offline_paused') {
          setErrorMsg(null);
        }
      }
    };

    if (isOnline) {
      void refreshStatus(false);
    } else {
      setErrorMsg(null);
      setLifecycleStatus('offline_paused');
      setStatusChecked(true);
    }

    const handlePrefsChange = (evt: Event) => {
      const custom = evt as CustomEvent<{
        uid?: string;
        prefs?: { enabled?: boolean };
        pushSubscribed?: boolean;
        skipServerCheck?: boolean;
      }>;
      const detail = custom?.detail;
      if (detail?.uid && uid && detail.uid !== uid) return;

      const currentPerm = getBrowserNotificationPermission();
      setPermission(currentPerm);

      if (detail?.pushSubscribed === true) {
        setIsPausedByUser(false);
        setLifecycleStatus('active_synced');
        setStatusChecked(true);
        setErrorMsg(null);
        return;
      }

      if (detail?.prefs && typeof detail.prefs.enabled === 'boolean') {
        setIsPausedByUser(currentPerm === 'granted' && !detail.prefs.enabled);
      }

      if (detail?.skipServerCheck) {
        return;
      }

      void refreshStatus(false);
    };
    window.addEventListener('classhub_pwa_prefs_changed', handlePrefsChange);
    return () => {
      active = false;
      window.removeEventListener('classhub_pwa_prefs_changed', handlePrefsChange);
    };
  }, [uid, isOnline]);

  if (!supported || permission === 'unsupported') return null;
  if (!isOnline || lifecycleStatus === 'offline_paused') {
    if (!justEnabled) return null;
  }
  if (permission === 'granted' && (!statusChecked || lifecycleStatus === 'active_synced' || isPausedByUser)) {
    if (!justEnabled) return null;
  }
  if (dismissed && !justEnabled) return null;

  const handleEnable = async () => {
    setErrorMsg(null);
    setIsBusy(true);
    try {
      const currentPrefs = await loadPwaNotificationPreferences(uid);
      const res = await enablePwaDeviceNotifications({
        uid,
        email,
        role,
        roles: roles || [role],
        gender: gender ?? null,
        isCR: Boolean(isCR || role === 'cr'),
        isGR: Boolean(isGR || role === 'gr'),
        classId: classId || null,
        sectionId: sectionId || null,
        assignedClass: assignedClass || null,
        preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, ...currentPrefs, enabled: true },
      });

      setPermission(res.permission);
      setLifecycleStatus(res.pushStatus);
      setStatusChecked(true);
      if (res.success && res.pushSubscribed) {
        setJustEnabled(true);
        setTimeout(() => {
          setJustEnabled(false);
        }, 3200);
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
          'Browser permission was granted, but push subscription synchronization failed. Please tap Sync Phone Notifications again or verify in Profile Settings.';
        setErrorMsg(errDetail ? `${baseMsg} (${errDetail})` : baseMsg);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleDismissForSession = () => {
    setDismissed(true);
    if (typeof window !== 'undefined' && uid) {
      try {
        sessionStorage.setItem(`awkum_push_prompt_dismissed_${uid}`, '1');
      } catch {
        // ignore storage restrictions
      }
    }
  };

  if (justEnabled) {
    return (
      <div
        role="status"
        className={`bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl px-4 py-3 flex items-center gap-2.5 text-xs font-semibold text-[#2F4F2E] ${className}`}
      >
        <CheckCircle2 className="w-4 h-4 shrink-0" />
        <span>
          {studentPortal ? 'Class alerts enabled.' : 'Phone notifications enabled and synchronized. You will receive campus alerts on this device whenever you are online, even when the app is closed.'}
        </span>
      </div>
    );
  }

  const needsSyncRepair = permission === 'granted' && lifecycleStatus !== 'active_synced';

  return (
    <section
      aria-label="Enable Phone Notifications"
      className={`bg-[#FFF9F1] border border-[#D8C7B4] rounded-2xl px-4 py-3 shadow-2xs ${className}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] flex items-center justify-center shrink-0">
            <Bell className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-bold text-[#38271C] leading-snug">
              {studentPortal ? 'Class alerts' : permission === 'denied'
                ? 'Phone Notifications Blocked in Browser Settings'
                : needsSyncRepair
                  ? 'Finish Syncing Phone Notifications'
                  : 'Enable Phone & Browser Notifications'}
            </p>
            <p className="text-[11px] text-[#7A6452] leading-relaxed mt-0.5">
              {studentPortal ? (
                permission === 'denied' ? 'Allow notifications in your browser settings.'
                  : needsSyncRepair ? 'Sync this device to receive alerts.'
                  : 'Get reminders even when the app is closed.'
              ) : permission === 'denied'
                ? 'Allow notifications for AWKUM ClassHub in your browser site settings so class alerts reach your phone when online.'
                : needsSyncRepair
                  ? 'Notification permission is allowed, but this device is not synchronized with the push server yet. Tap Sync Phone Notifications to finish registration.'
                  : 'Receive class schedules, 30-min reminders, cancellations, assignments, and marks directly on your phone whenever online—even when the app is closed.'}
            </p>
            {errorMsg && permission !== 'denied' && (
              <p className="mt-1 text-[11px] font-semibold text-[#C84B31] flex items-center gap-1">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
          <button
            type="button"
            onClick={handleDismissForSession}
            className="min-h-[44px] px-3 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3]/60 rounded-xl transition-colors cursor-pointer"
          >
            Later
          </button>
          {permission !== 'denied' && (
            <button
              type="button"
              disabled={isBusy}
              onClick={handleEnable}
              className="min-h-[44px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-colors flex items-center gap-2 cursor-pointer disabled:opacity-60"
            >
              {isBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Bell className="w-4 h-4" />
              )}
              <span>{needsSyncRepair ? 'Sync Phone Notifications' : 'Enable Phone Notifications'}</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
