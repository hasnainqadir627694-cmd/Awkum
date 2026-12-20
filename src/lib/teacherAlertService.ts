import { auth, db } from './firebase';
import {
  collection,
  addDoc,
  query,
  where,
  limit,
  getDocs,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';
import { createSharedSubscription, waitForFirebaseAuthReady } from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import { recordAuditLog } from './authService';

export interface TeacherAlertRecord {
  id: string;
  classId: string;
  sectionId?: string | null;
  entryId?: string | null;
  subjectId?: string | null;
  subjectName: string;
  subjectCode?: string | null;
  teacherUid?: string;
  teacherName: string;
  teacherEmail: string;
  scheduledTime: string;
  room: string;
  sentByCRUid?: string;
  sentByCRName: string;
  sentByCREmail?: string;
  senderRole?: 'cr' | 'gr';
  sentAt: string;
  status: 'Sent' | 'Delivered' | 'Failed';
  message: string;
  targetDate?: string;
  occurrenceDate?: string;
  timestamp?: string;
  pushSent?: number;
}

// In-memory alert cache & cooldown tracking
const alertCache: TeacherAlertRecord[] = [];
const lastAlertTimestamp: Map<string, number> = new Map(); // key -> timestamp ms

const CLIENT_COOLDOWN_MS = 5 * 60 * 1000; // 5-minute cooldown per class/section/date

/**
 * Checks if a cooldown is currently active for a specific subject (prevents duplicate spam)
 */
export function getAlertCooldownSeconds(classId: string, subjectName: string): number {
  const key = `${classId}_${subjectName}`.toLowerCase();
  const lastTime = lastAlertTimestamp.get(key);
  if (!lastTime) return 0;

  const elapsed = Date.now() - lastTime;
  if (elapsed < CLIENT_COOLDOWN_MS) {
    return Math.ceil((CLIENT_COOLDOWN_MS - elapsed) / 1000);
  }
  return 0;
}

export function setLocalAlertCooldown(classId: string, subjectKey: string, retryAfterSeconds: number): void {
  const key = `${classId}_${subjectKey}`.toLowerCase();
  const expiresAt = Date.now() + Math.max(0, retryAfterSeconds) * 1000;
  lastAlertTimestamp.set(key, expiresAt - CLIENT_COOLDOWN_MS);
}

/**
 * Sends a real-time notification alert to the assigned teacher (legacy fallback helper)
 */
export async function sendTeacherAlert(params: {
  classId: string;
  subjectName: string;
  teacherName: string;
  teacherEmail: string;
  teacherUid?: string;
  scheduledTime: string;
  room: string;
  sentByCRName: string;
  sentByCREmail: string;
  senderRole?: 'cr' | 'gr';
}): Promise<{ success: boolean; alert?: TeacherAlertRecord; error?: string }> {
  const key = `${params.classId}_${params.subjectName}`.toLowerCase();
  const cooldown = getAlertCooldownSeconds(params.classId, params.subjectName);

  if (cooldown > 0) {
    return {
      success: false,
      error: `Please wait ${cooldown} seconds before sending another reminder for ${params.subjectName}.`,
    };
  }

  const roleLabel = params.senderRole === 'gr' ? 'GR' : 'CR';
  const newAlert: TeacherAlertRecord = {
    id: `alert-${Date.now()}`,
    classId: params.classId,
    subjectName: params.subjectName,
    teacherUid: params.teacherUid,
    teacherName: params.teacherName,
    teacherEmail: params.teacherEmail,
    scheduledTime: params.scheduledTime,
    room: params.room,
    sentByCRName: params.sentByCRName,
    sentByCREmail: params.sentByCREmail,
    senderRole: params.senderRole || 'cr',
    sentAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    status: 'Sent',
    message: `${roleLabel} ${params.sentByCRName} reminded you · ${params.classId} · ${params.scheduledTime} · ${params.room}`,
    targetDate: new Date().toISOString().split('T')[0],
  };

  alertCache.unshift(newAlert);
  lastAlertTimestamp.set(key, Date.now());

  if (db) {
    try {
      await addDoc(collection(db, 'teacherAlerts'), {
        ...newAlert,
        timestamp: serverTimestamp(),
      });
    } catch (err) {
      console.info('[Teacher Alert Service] Firestore record notice:', err);
    }
  }

  await recordAuditLog({
    action: 'Teacher Notification Dispatched',
    performedBy: params.sentByCREmail,
    details: `${roleLabel} alert sent to ${params.teacherName} (${params.teacherEmail}) for ${params.subjectName} class (${params.classId})`,
    category: 'academic',
    status: 'success',
  });

  return {
    success: true,
    alert: newAlert,
  };
}

/**
 * Returns recent alerts dispatched by the CR/GR for their class
 */
export async function getTeacherAlertHistory(classId: string): Promise<TeacherAlertRecord[]> {
  const local = alertCache.filter((a) => a.classId.toLowerCase() === classId.toLowerCase());

  if (!db || !classId) {
    return local;
  }

  try {
    const q = query(collection(db, 'teacherAlerts'), where('classId', '==', classId), limit(40));
    const snap = await getDocs(q);
    const remote: TeacherAlertRecord[] = [];
    snap.forEach((d) => {
      remote.push({ id: d.id, ...(d.data() as Omit<TeacherAlertRecord, 'id'>) });
    });

    if (remote.length > 0) {
      return remote.sort((a, b) =>
        String(b.timestamp || b.id).localeCompare(String(a.timestamp || a.id))
      );
    }
    return local;
  } catch (err) {
    console.info('[Teacher Alert Service] Alert history fetch notice:', err);
    return local;
  }
}

/**
 * Subscribes to real-time incoming class arrival alerts from CRs/GRs strictly scoped
 * to the authenticated teacher's UID (or exact email fallback). Bounded to 40 docs & deduplicated.
 */
export function subscribeToTeacherIncomingAlerts(
  teacherEmail: string,
  onUpdate: (alerts: TeacherAlertRecord[]) => void,
  teacherUid?: string
): () => void {
  const cleanEmail = (teacherEmail || '').toLowerCase().trim();
  const cleanUid = (teacherUid || '').trim();
  const memoryAlerts = alertCache.filter(
    (a) =>
      (cleanUid && a.teacherUid === cleanUid) ||
      (cleanEmail && a.teacherEmail.toLowerCase() === cleanEmail)
  );
  if (memoryAlerts.length > 0 || !db || (!cleanUid && !cleanEmail)) {
    onUpdate(memoryAlerts);
  }

  if (!db || (!cleanUid && !cleanEmail)) return () => {};

  const scopeKey = cleanUid ? `uid:${cleanUid}` : `email:${cleanEmail}`;
  return createSharedSubscription<TeacherAlertRecord[]>(
    `teacherAlerts:${scopeKey}`,
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'teacherAlerts',
          label: 'teacher_incoming_alerts_bounded_40',
          source: 'teacherAlertService.subscribeToTeacherIncomingAlerts',
        });
        const alertsQuery = cleanUid
          ? query(collection(db, 'teacherAlerts'), where('teacherUid', '==', cleanUid), limit(40))
          : query(collection(db, 'teacherAlerts'), where('teacherEmail', '==', cleanEmail), limit(40));

        const unsub = onSnapshot(
          alertsQuery,
          (snapshot: any) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const list: TeacherAlertRecord[] = [];
            snapshot.forEach((d: any) => {
              if (d.exists()) {
                list.push({ ...(d.data() as TeacherAlertRecord), id: d.id });
              }
            });
            list.sort((a, b) =>
              String(b.timestamp || b.id).localeCompare(String(a.timestamp || a.id))
            );
            emit(list);
          },
          (err: any) => {
            console.info('[Teacher Alert Service] Alert listener notice:', err?.message || err);
          }
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      } catch {
        return () => {};
      }
    },
    onUpdate,
    {
      userScoped: true,
      pauseOnHidden: true,
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const alertsQuery = cleanUid
          ? query(collection(db, 'teacherAlerts'), where('teacherUid', '==', cleanUid), limit(40))
          : query(collection(db, 'teacherAlerts'), where('teacherEmail', '==', cleanEmail), limit(40));
        const snapshot = await getDocs(alertsQuery);
        const list: TeacherAlertRecord[] = [];
        snapshot.forEach((d) => {
          if (d.exists()) {
            list.push({ ...(d.data() as TeacherAlertRecord), id: d.id });
          }
        });
        list.sort((a, b) =>
          String(b.timestamp || b.id).localeCompare(String(a.timestamp || a.id))
        );
        return list;
      },
      metrics: {
        collection: 'teacherAlerts',
        label: 'teacher_incoming_alerts_bounded_40',
        source: 'teacherAlertService.subscribeToTeacherIncomingAlerts',
      },
    }
  );
}

/**
 * Triggers an audible university chime alarm and device vibration to alert the incoming teacher
 */
export function playTeacherArrivalAlarmAndVibration(): void {
  // 1. Device Vibration for mobile devices
  try {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate([400, 200, 400, 200, 600]);
    }
  } catch {}

  // 2. Synthesized Alarm Sound via Web Audio API
  try {
    const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass();

    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const playChimeTone = (freq: number, startOffset: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + startOffset);

      gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + startOffset + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + duration);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(ctx.currentTime + startOffset);
      osc.stop(ctx.currentTime + startOffset + duration);
    };

    // University bell chime sequence
    playChimeTone(784, 0.0, 0.35);  // G5
    playChimeTone(988, 0.25, 0.35); // B5
    playChimeTone(1318, 0.5, 0.6);  // E6

    // Second chime burst after brief pause
    playChimeTone(784, 0.85, 0.35);
    playChimeTone(988, 1.1, 0.35);
    playChimeTone(1318, 1.35, 0.7);
  } catch (e) {
    console.info('[Teacher Alert Sound] Web Audio synthesis notice:', e);
  }
}

