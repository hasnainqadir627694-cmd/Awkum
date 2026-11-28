/**
 * PWA Device Notification & Web Push Manager for AWKUM ClassHub
 *
 * Manages:
 * - User-configurable notification category preferences:
 *   Announcements, Class Cancellations, Assignments, and Published Marks
 * - Browser Notification permission requests (only triggered by explicit user click)
 * - Web Push VAPID subscription lifecycle synced with `/api/push/*` & Firestore
 * - Foreground / real-time Service Worker OS notifications deduplicated by eventId
 */

import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import type {
  AnnouncementGenderTarget,
  PwaNotificationPreferences,
  StudentGender,
} from '../data/adminData';

export type PwaNotificationCategory =
  | 'announcements'
  | 'cancellations'
  | 'assignments'
  | 'marks'
  | 'scheduleReminders'
  | 'attendance';

export const DEFAULT_PWA_NOTIFICATION_PREFS: PwaNotificationPreferences = {
  enabled: false,
  announcements: true,
  cancellations: true,
  assignments: true,
  marks: true,
  scheduleReminders: true,
  attendance: true,
};

const PREFS_STORAGE_PREFIX = 'awkum_pwa_notif_prefs_v1_';
const NOTIFIED_EVENTS_KEY = 'awkum_pwa_notified_event_ids_v1';
const MAX_STORED_EVENT_IDS = 200;

export function normalizePwaNotificationPreferences(
  raw?: Partial<PwaNotificationPreferences> | null
): PwaNotificationPreferences {
  return {
    enabled: Boolean(raw?.enabled),
    announcements: raw?.announcements !== undefined ? Boolean(raw.announcements) : true,
    cancellations: raw?.cancellations !== undefined ? Boolean(raw.cancellations) : true,
    assignments: raw?.assignments !== undefined ? Boolean(raw.assignments) : true,
    marks: raw?.marks !== undefined ? Boolean(raw.marks) : true,
    scheduleReminders: raw?.scheduleReminders !== undefined ? Boolean(raw.scheduleReminders) : true,
    attendance: raw?.attendance !== undefined ? Boolean(raw.attendance) : true,
  };
}

export function isCategoryEnabledForPwa(
  prefs: PwaNotificationPreferences,
  category: PwaNotificationCategory
): boolean {
  if (!prefs.enabled) return false;
  if (category === 'scheduleReminders') return prefs.scheduleReminders !== false;
  if (category === 'attendance') return prefs.attendance !== false;
  return Boolean(prefs[category]);
}

export function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export function isPushMessagingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'Notification' in window &&
    'PushManager' in window
  );
}

export function readLocalPwaNotificationPrefs(uid?: string): PwaNotificationPreferences {
  if (typeof window === 'undefined') return { ...DEFAULT_PWA_NOTIFICATION_PREFS };
  try {
    const key = `${PREFS_STORAGE_PREFIX}${uid || 'guest'}`;
    const raw = localStorage.getItem(key);
    if (!raw) {
      const permission = getBrowserNotificationPermission();
      return {
        ...DEFAULT_PWA_NOTIFICATION_PREFS,
        enabled: permission === 'granted',
      };
    }
    return normalizePwaNotificationPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PWA_NOTIFICATION_PREFS };
  }
}

export function writeLocalPwaNotificationPrefs(
  uid: string | undefined,
  prefs: PwaNotificationPreferences
): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(`${PREFS_STORAGE_PREFIX}${uid || 'guest'}`, JSON.stringify(prefs));
    window.dispatchEvent(
      new CustomEvent('classhub_pwa_prefs_changed', { detail: { uid, prefs } })
    );
  } catch {
    // ignore storage quota errors
  }
}

export async function loadPwaNotificationPreferences(
  uid?: string
): Promise<PwaNotificationPreferences> {
  const local = readLocalPwaNotificationPrefs(uid);
  if (!uid || !db) return local;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (snap.exists()) {
      const data = snap.data();
      if (data?.notificationPreferences) {
        const normalized = normalizePwaNotificationPreferences(data.notificationPreferences);
        writeLocalPwaNotificationPrefs(uid, normalized);
        return normalized;
      }
    }
  } catch {
    // fallback to local preferences
  }
  return local;
}

async function getCallerIdToken(): Promise<string | null> {
  try {
    if (!auth?.currentUser) return null;
    return await auth.currentUser.getIdToken();
  } catch {
    return null;
  }
}

export async function savePwaNotificationPreferences(
  uid: string | undefined,
  prefs: PwaNotificationPreferences
): Promise<{ success: boolean; error?: string }> {
  const normalized = normalizePwaNotificationPreferences(prefs);
  writeLocalPwaNotificationPrefs(uid, normalized);

  if (uid && db) {
    try {
      await setDoc(
        doc(db, 'users', uid),
        { notificationPreferences: normalized },
        { merge: true }
      );
    } catch {
      // ignore if user doc isn't writable yet; backend sync also attempted below
    }
  }

  try {
    const token = await getCallerIdToken();
    if (token) {
      await fetch('/api/push/preferences', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ preferences: normalized }),
      });
    }
  } catch {
    // offline-safe
  }

  return { success: true };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function detectPwaDisplayMode(): 'standalone' | 'browser' {
  if (typeof window === 'undefined') return 'browser';
  try {
    const standaloneMatch =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches;
    const iosStandalone = Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    return standaloneMatch || iosStandalone ? 'standalone' : 'browser';
  } catch {
    return 'browser';
  }
}

export async function hasActivePushSubscription(): Promise<boolean> {
  if (!isPushMessagingSupported()) return false;
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    return Boolean(subscription && subscription.endpoint);
  } catch {
    return false;
  }
}

async function ensureActivePushSubscription(params: {
  uid: string;
  email?: string;
  role: string;
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  preferences: PwaNotificationPreferences;
}): Promise<boolean> {
  if (!('serviceWorker' in navigator && 'PushManager' in window)) return false;

  try {
    const registration = await navigator.serviceWorker.ready;
    const keyRes = await fetch('/api/push/vapid-public-key');
    if (!keyRes.ok) return false;

    const keyJson = await keyRes.json();
    const publicKey = String(keyJson?.publicKey || '').trim();
    if (!publicKey) return false;

    const expectedAppKey = urlBase64ToUint8Array(publicKey);
    let subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      const currentAppKeyBuf = subscription.options?.applicationServerKey;
      if (currentAppKeyBuf) {
        const currentAppKey = new Uint8Array(currentAppKeyBuf);
        if (!uint8ArraysEqual(currentAppKey, expectedAppKey)) {
          await subscription.unsubscribe().catch(() => {});
          subscription = null;
        }
      }
    }

    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedAppKey as unknown as BufferSource,
      });
    }

    const token = await getCallerIdToken();
    if (!subscription || !token) return false;

    const subRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        subscription: subscription.toJSON(),
        displayMode: detectPwaDisplayMode(),
        role: params.role,
        roles: params.roles || [params.role],
        gender: params.gender || null,
        isCR: Boolean(params.isCR),
        isGR: Boolean(params.isGR),
        classId: params.classId || null,
        sectionId: params.sectionId || null,
        assignedClass: params.assignedClass || null,
        preferences: params.preferences,
      }),
    });
    return subRes.ok;
  } catch (err) {
    console.info('[PWA Push] Push subscription sync notice:', err);
    return false;
  }
}

export async function enablePwaDeviceNotifications(params: {
  uid: string;
  email?: string;
  role: string;
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  preferences: PwaNotificationPreferences;
}): Promise<{
  success: boolean;
  permission: NotificationPermission | 'unsupported';
  pushSubscribed: boolean;
  error?: string;
}> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return {
      success: false,
      permission: 'unsupported',
      pushSubscribed: false,
      error: 'This browser does not support device notifications.',
    };
  }

  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = 'denied';
    }
  }

  if (permission !== 'granted') {
    const disabledPrefs = { ...params.preferences, enabled: false };
    await savePwaNotificationPreferences(params.uid, disabledPrefs);
    return {
      success: false,
      permission,
      pushSubscribed: false,
      error:
        permission === 'denied'
          ? 'Notifications are blocked in your browser settings. Allow notifications for this site and try again.'
          : 'Notification permission was not granted.',
    };
  }

  const nextPrefs: PwaNotificationPreferences = {
    ...normalizePwaNotificationPreferences(params.preferences),
    enabled: true,
  };
  await savePwaNotificationPreferences(params.uid, nextPrefs);

  const pushSubscribed = await ensureActivePushSubscription({
    ...params,
    preferences: nextPrefs,
  });

  if (pushSubscribed && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('classhub_pwa_prefs_changed', {
        detail: { uid: params.uid, prefs: nextPrefs, pushSubscribed: true },
      })
    );
  }

  return {
    success: true,
    permission: 'granted',
    pushSubscribed,
  };
}

/**
 * Non-prompting background subscription verification & healing on portal boot / PWA launch.
 * Ensures installed PWAs and browser tabs always have a live PushSubscription synced to Firestore
 * whenever OS permission is already granted and alerts are not paused by the user.
 */
export async function syncExistingPushSubscription(params: {
  uid: string;
  email?: string;
  role: string;
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
}): Promise<{
  permission: NotificationPermission | 'unsupported';
  pushSubscribed: boolean;
}> {
  const permission = getBrowserNotificationPermission();
  if (permission !== 'granted' || !isPushMessagingSupported()) {
    return { permission, pushSubscribed: false };
  }

  const prefs = await loadPwaNotificationPreferences(params.uid);
  if (!prefs.enabled) {
    return { permission, pushSubscribed: false };
  }

  const pushSubscribed = await ensureActivePushSubscription({
    ...params,
    preferences: prefs,
  });

  if (pushSubscribed && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('classhub_pwa_prefs_changed', {
        detail: { uid: params.uid, prefs, pushSubscribed: true },
      })
    );
  }

  return { permission, pushSubscribed };
}

export async function disablePwaDeviceNotifications(
  uid: string | undefined,
  currentPrefs: PwaNotificationPreferences
): Promise<{ success: boolean }> {
  const updated = { ...normalizePwaNotificationPreferences(currentPrefs), enabled: false };
  await savePwaNotificationPreferences(uid, updated);

  if (typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window) {
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe().catch(() => {});
        const token = await getCallerIdToken();
        if (token) {
          await fetch('/api/push/unsubscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ endpoint }),
          }).catch(() => {});
        }
      }
    } catch {
      // ignore SW unsubscribe errors
    }
  }

  return { success: true };
}

function getNotifiedEventIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(NOTIFIED_EVENTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function rememberNotifiedEventId(eventKey: string): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = getNotifiedEventIds().filter((id) => id !== eventKey);
    existing.push(eventKey);
    const trimmed = existing.slice(-MAX_STORED_EVENT_IDS);
    localStorage.setItem(NOTIFIED_EVENTS_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

/**
 * Displays a real OS/PWA notification via the registered Service Worker
 * when a live portal update arrives and the user has granted permission & enabled that category.
 */
export async function dispatchClientAppNotification(params: {
  uid?: string;
  eventId: string;
  category: PwaNotificationCategory;
  title: string;
  body: string;
  url?: string;
  prefs?: PwaNotificationPreferences;
}): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;

  const prefs = params.prefs || readLocalPwaNotificationPrefs(params.uid);
  if (!isCategoryEnabledForPwa(prefs, params.category)) return false;

  const dedupeKey = `${params.uid || 'u'}:${params.category}:${params.eventId}`;
  const seen = getNotifiedEventIds();
  if (seen.includes(dedupeKey)) return false;
  rememberNotifiedEventId(dedupeKey);

  const notificationOptions: NotificationOptions = {
    body: params.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: dedupeKey,
    data: {
      url: params.url || '/home',
      category: params.category,
      eventId: params.eventId,
    },
  };

  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.ready;
      if (registration && typeof registration.showNotification === 'function') {
        await registration.showNotification(params.title, notificationOptions);
        return true;
      }
    }
    new Notification(params.title, notificationOptions);
    return true;
  } catch {
    return false;
  }
}

export async function triggerServerPushBroadcast(payload: {
  category: PwaNotificationCategory;
  title: string;
  body: string;
  url?: string;
  eventId: string;
  announcementId?: string | null;
  teacherAudienceMode?: string | null;
  audienceRoles?: Array<'student' | 'cr' | 'gr' | 'teacher' | 'all'>;
  targetGender?: AnnouncementGenderTarget;
  classId?: string | null;
  sectionId?: string | null;
  targetClass?: string | null;
  subjectId?: string | null;
  recipientUids?: string[];
}): Promise<void> {
  try {
    const token = await getCallerIdToken();
    if (!token) return;
    await fetch('/api/push/dispatch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking best-effort dispatch
  }
}

/**
 * Triggers a unified server broadcast that writes persistent in-app `notifications`
 * documents for matching section/personal recipients AND dispatches Web Push.
 */
export async function triggerUnifiedNotificationBroadcast(payload: {
  category: PwaNotificationCategory;
  eventType: string;
  title: string;
  body: string;
  url?: string;
  eventId: string;
  announcementId?: string | null;
  teacherAudienceMode?: string | null;
  audienceRoles?: Array<'student' | 'cr' | 'gr' | 'teacher' | 'all'>;
  targetGender?: AnnouncementGenderTarget;
  classId?: string | null;
  sectionId?: string | null;
  targetClass?: string | null;
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  recipientUids?: string[];
  actionTab?: string;
}): Promise<void> {
  try {
    const token = await getCallerIdToken();
    if (!token) return;
    await fetch('/api/notifications/broadcast-event', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking best-effort dispatch
  }
}

/**
 * Mirrors a published section schedule onto the server notification config store
 * so the 7:30 AM PKT morning summary and 30m first-class reminder run automatically.
 */
export async function triggerSectionScheduleSync(schedule: {
  id?: string;
  classId: string;
  semester?: string;
  startDate?: string;
  endDate?: string;
  items: any[];
  status?: string;
}): Promise<void> {
  try {
    const token = await getCallerIdToken();
    if (!token || !schedule?.classId) return;
    await fetch('/api/notifications/sync-schedule', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ schedule }),
    });
  } catch {
    // Non-blocking best-effort sync
  }
}

export interface StudentScheduleSyncResult {
  success: boolean;
  dateString?: string;
  hasClassesToday?: boolean;
  activeCount?: number;
  morningStatus?: 'not_due' | 'sent' | 'no_classes' | 'already_sent';
  pre30Status?: 'not_due' | 'sent' | 'no_classes' | 'already_sent';
  pre30TriggerTime12h?: string | null;
  firstClassSummary?: {
    subjectName: string;
    subjectCode?: string;
    startTime: string;
    room?: string;
    teacherName?: string;
  } | null;
}

/**
 * Evaluates today's PKT schedule alert windows for the authenticated Student/CR/GR
 * and writes deterministic morning / T-30m notifications if due.
 */
export async function syncStudentScheduleAlerts(params?: {
  classId?: string | null;
  sectionId?: string | null;
}): Promise<StudentScheduleSyncResult | null> {
  try {
    const token = await getCallerIdToken();
    if (!token) return null;
    const res = await fetch('/api/notifications/student-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        classId: params?.classId || null,
        sectionId: params?.sectionId || null,
      }),
    });
    if (!res.ok) return null;
    return (await res.json()) as StudentScheduleSyncResult;
  } catch {
    return null;
  }
}

export interface TeacherScheduleSyncResult {
  success: boolean;
  dateString?: string;
  hasClassesToday?: boolean;
  activeCount?: number;
  morningStatus?: 'not_due' | 'sent' | 'no_classes' | 'already_sent';
  pre30TriggeredCount?: number;
  pre30AlreadySentCount?: number;
  classes?: Array<{
    entryId: string;
    subjectName: string;
    subjectCode?: string;
    sectionLabel: string;
    startTime: string;
    endTime: string;
    room: string;
    pre30TriggerTime12h: string;
  }>;
}

/**
 * Evaluates today's PKT teaching schedule windows for the authenticated Teacher
 * (7:00 AM morning summary + 30-min pre-class alerts for EVERY active class).
 */
export async function syncTeacherScheduleAlerts(): Promise<TeacherScheduleSyncResult | null> {
  try {
    const token = await getCallerIdToken();
    if (!token) return null;
    const res = await fetch('/api/notifications/teacher-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    if (!res.ok) return null;
    return (await res.json()) as TeacherScheduleSyncResult;
  } catch {
    return null;
  }
}

export interface NotifyTeacherForClassParams {
  assignedClass: string;
  sectionId?: string | null;
  representativeMode?: 'cr' | 'gr';
  entryId?: string | null;
  subjectId?: string | null;
  subjectName: string;
  subjectCode?: string | null;
  displayTime?: string | null;
  startTime?: string | null;
  room?: string | null;
  teacherUid?: string | null;
  teacherEmail?: string | null;
  teacherName?: string | null;
}

export interface NotifyTeacherForClassResult {
  success: boolean;
  code?: string;
  error?: string;
  cooldownActive?: boolean;
  retryAfterSeconds?: number;
  nextAllowedAt?: string;
  notificationId?: string;
  alertId?: string;
  teacherUid?: string;
  teacherName?: string;
  teacherEmail?: string;
  senderRole?: 'cr' | 'gr';
  senderName?: string;
  subjectName?: string;
  assignedClass?: string;
  displayTime?: string;
  room?: string;
  sentAt?: string;
  inAppSent?: number;
  pushSent?: number;
  pushConfigured?: boolean;
}

/**
 * One-click instant CR / GR "Notify Teacher" dispatch through the server-authoritative
 * endpoint with RBAC validation, real teacher UID/email resolution, and 5-minute cooldown.
 */
export async function notifyTeacherForClass(
  params: NotifyTeacherForClassParams
): Promise<NotifyTeacherForClassResult> {
  try {
    const token = await getCallerIdToken();
    if (!token) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Your session expired. Please sign in again.',
      };
    }

    const res = await fetch('/api/notifications/notify-teacher', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(params),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || `Failed to notify teacher (${res.status})`,
        cooldownActive: res.status === 429 || data?.code === 'COOLDOWN_ACTIVE',
        retryAfterSeconds: Number(data?.retryAfterSeconds || 0) || undefined,
        nextAllowedAt: data?.nextAllowedAt,
      };
    }

    return {
      success: true,
      ...data,
    } as NotifyTeacherForClassResult;
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to reach notification service right now.',
    };
  }
}
