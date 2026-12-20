/**
 * 6-Hour Heartbeat Synchronization Service
 * Replaces continuous non-critical listeners and active session telemetry writes
 * with a lightweight periodic checkpoint that syncs slow-moving operational data
 * (institutional calendar settings/entries and non-urgent notices) every 6 hours.
 */

const HEARTBEAT_STORAGE_KEY = 'awkum_last_heartbeat_sync_ts';
export const HEARTBEAT_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const HEARTBEAT_CHECK_PERIOD_MS = 30 * 60 * 1000; // Check every 30 minutes

const heartbeatListeners = new Set<() => void>();

export function getLastHeartbeatSyncAt(): number {
  try {
    if (typeof localStorage === 'undefined') return 0;
    const raw = localStorage.getItem(HEARTBEAT_STORAGE_KEY);
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

export function subscribeHeartbeatSync(listener: () => void): () => void {
  heartbeatListeners.add(listener);
  return () => {
    heartbeatListeners.delete(listener);
  };
}

function dispatchHeartbeatListeners(): void {
  for (const listener of Array.from(heartbeatListeners)) {
    try {
      listener();
    } catch {
      // Isolate individual listener failures from sibling sync consumers
    }
  }
}

export function checkAndExecuteHeartbeatSync(onSyncRequired?: () => void): boolean {
  try {
    const now = Date.now();
    const lastSync = getLastHeartbeatSyncAt();

    if (!lastSync || now - lastSync >= HEARTBEAT_INTERVAL_MS) {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(HEARTBEAT_STORAGE_KEY, String(now));
      }
      if (typeof onSyncRequired === 'function') {
        onSyncRequired();
      }
      dispatchHeartbeatListeners();
      return true;
    }
  } catch {
    // Ignore localStorage errors in restricted browsing modes
  }
  return false;
}

export function initHeartbeatSync(onSyncRequired?: () => void): () => void {
  checkAndExecuteHeartbeatSync(onSyncRequired);
  const timer = setInterval(() => {
    checkAndExecuteHeartbeatSync(onSyncRequired);
  }, HEARTBEAT_CHECK_PERIOD_MS);

  return () => {
    clearInterval(timer);
  };
}
