/**
 * Safe PWA Update & Migration Lifecycle Manager
 *
 * Ensures installed PWAs running older cached HTML/JS bundles transition reliably
 * to newer builds without infinite reload loops, without disrupting offline usage,
 * and without wiping out unsaved form inputs mid-edit.
 */

export const PWA_RELOAD_GUARD_STORAGE_KEY = 'awkum_sw_reload_guard_v1';
export const PWA_UPDATE_READY_EVENT = 'awkum:app-update-ready';
export const PWA_UPDATE_RELOAD_COOLDOWN_MS = 60_000;
export const PWA_UPDATE_WINDOW_MS = 5 * 60_000;
export const PWA_UPDATE_MAX_RELOADS_PER_WINDOW = 2;

export interface PwaUpdateNoticeDetail {
  reason: 'controllerchange' | 'app_update_available' | 'sw_activated' | 'chunk_error';
  versionToken: string;
  deferredDueToUnsavedInput: boolean;
}

interface ReloadGuardState {
  lastVersion: string;
  lastReloadAtMs: number;
  recentReloadTimestamps: number[];
}

export function isChunkOrDynamicImportError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || '').toLowerCase();
  const name = String((error as any)?.name || '').toLowerCase();
  return (
    name.includes('chunkloaderror') ||
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('loading chunk') ||
    msg.includes('importing a module script failed') ||
    msg.includes('unable to preload css') ||
    msg.includes('error loading dynamically imported module')
  );
}

/**
 * Detects whether the user currently has active unsaved form edits in the DOM
 * so background PWA updates do not abruptly reload away typed input.
 */
export function hasActiveUnsavedFormInput(doc?: Pick<Document, 'querySelector' | 'querySelectorAll' | 'activeElement'> | null): boolean {
  if (!doc) return false;
  try {
    if (typeof doc.querySelector === 'function') {
      if (doc.querySelector('[data-unsaved-changes="true"]')) {
        return true;
      }
    }

    const active = doc.activeElement as HTMLElement | null;
    if (active && typeof active.tagName === 'string') {
      const tag = active.tagName.toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'SELECT' || (active as any).isContentEditable) {
        return true;
      }
      if (tag === 'INPUT') {
        const inputType = String((active as HTMLInputElement).type || 'text').toLowerCase();
        if (!['button', 'submit', 'reset', 'checkbox', 'radio', 'file'].includes(inputType)) {
          return true;
        }
      }
    }

    if (typeof doc.querySelectorAll === 'function') {
      const forms = doc.querySelectorAll('form');
      for (let i = 0; i < forms.length; i++) {
        const form = forms[i] as any;
        const fields = typeof form.querySelectorAll === 'function' ? form.querySelectorAll('input, textarea') : [];
        for (let j = 0; j < fields.length; j++) {
          const el = fields[j] as HTMLInputElement | HTMLTextAreaElement;
          const type = String((el as HTMLInputElement).type || 'text').toLowerCase();
          if (['hidden', 'submit', 'button', 'reset', 'checkbox', 'radio'].includes(type)) {
            continue;
          }
          if (typeof el.value === 'string' && el.value.trim().length > 0 && el.dataset?.searchFilter !== 'true') {
            return true;
          }
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function readGuardState(storage: Pick<Storage, 'getItem'> | null | undefined, nowMs: number): ReloadGuardState {
  if (!storage) {
    return { lastVersion: '', lastReloadAtMs: 0, recentReloadTimestamps: [] };
  }
  try {
    const raw = storage.getItem(PWA_RELOAD_GUARD_STORAGE_KEY);
    if (!raw) return { lastVersion: '', lastReloadAtMs: 0, recentReloadTimestamps: [] };
    const parsed = JSON.parse(raw);
    const recent = Array.isArray(parsed?.recentReloadTimestamps)
      ? parsed.recentReloadTimestamps
          .map((t: unknown) => Number(t))
          .filter((t: number) => Number.isFinite(t) && nowMs - t < PWA_UPDATE_WINDOW_MS)
      : [];
    return {
      lastVersion: typeof parsed?.lastVersion === 'string' ? parsed.lastVersion : '',
      lastReloadAtMs: Number.isFinite(Number(parsed?.lastReloadAtMs)) ? Number(parsed.lastReloadAtMs) : 0,
      recentReloadTimestamps: recent,
    };
  } catch {
    return { lastVersion: '', lastReloadAtMs: 0, recentReloadTimestamps: [] };
  }
}

export function canPerformGuardedUpdateReload(params: {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  versionToken: string;
  nowMs?: number;
  isOnline?: boolean;
}): boolean {
  const { storage, versionToken } = params;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();
  const isOnline = params.isOnline !== false;
  if (!isOnline) return false;

  const cleanVersion = String(versionToken || 'latest').trim() || 'latest';
  const state = readGuardState(storage, nowMs);

  if (state.lastReloadAtMs > 0 && nowMs - state.lastReloadAtMs < PWA_UPDATE_RELOAD_COOLDOWN_MS) {
    return false;
  }
  if (state.lastVersion === cleanVersion && state.recentReloadTimestamps.length >= 1) {
    return false;
  }
  if (state.recentReloadTimestamps.length >= PWA_UPDATE_MAX_RELOADS_PER_WINDOW) {
    return false;
  }
  return true;
}

export function recordGuardedUpdateReload(params: {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  versionToken: string;
  nowMs?: number;
}): void {
  const { storage, versionToken } = params;
  if (!storage) return;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();
  const cleanVersion = String(versionToken || 'latest').trim() || 'latest';
  const state = readGuardState(storage, nowMs);
  const next: ReloadGuardState = {
    lastVersion: cleanVersion,
    lastReloadAtMs: nowMs,
    recentReloadTimestamps: [...state.recentReloadTimestamps, nowMs].slice(-PWA_UPDATE_MAX_RELOADS_PER_WINDOW),
  };
  try {
    storage.setItem(PWA_RELOAD_GUARD_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Non-fatal in private browsing / restricted storage
  }
}

export function triggerSafeAppReload(params: {
  versionToken: string;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  reloadFn?: () => void;
  nowMs?: number;
  isOnline?: boolean;
  force?: boolean;
}): boolean {
  const storage =
    params.storage !== undefined
      ? params.storage
      : typeof sessionStorage !== 'undefined'
        ? sessionStorage
        : null;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();
  const isOnline =
    params.isOnline !== undefined
      ? params.isOnline
      : typeof navigator !== 'undefined'
        ? navigator.onLine !== false
        : true;

  if (!params.force) {
    if (!canPerformGuardedUpdateReload({ storage, versionToken: params.versionToken, nowMs, isOnline })) {
      return false;
    }
  } else if (!isOnline) {
    return false;
  }

  recordGuardedUpdateReload({ storage, versionToken: params.versionToken, nowMs });
  const doReload =
    params.reloadFn ||
    (() => {
      if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
        window.location.reload();
      }
    });
  doReload();
  return true;
}

export async function recoverFromChunkLoadError(options?: {
  versionToken?: string;
  reloadFn?: () => void;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration('/').catch(() => undefined);
      if (reg && typeof reg.update === 'function') {
        await reg.update().catch(() => {});
      }
      if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CHECK_FOR_APP_UPDATE' });
      }
    }
  } catch {
    // Best-effort SW refresh before guarded reload
  }

  return triggerSafeAppReload({
    versionToken: options?.versionToken || 'chunk-recovery',
    storage: options?.storage,
    reloadFn: options?.reloadFn,
  });
}

export interface AttachPwaUpdateLifecycleOptions {
  swContainer?: ServiceWorkerContainer;
  registerRootSw: () => Promise<ServiceWorkerRegistration | null>;
  win?: Pick<Window, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'> & {
    location?: { reload: () => void };
  };
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener' | 'querySelector' | 'querySelectorAll' | 'activeElement'>;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => number;
  isOnlineFn?: () => boolean;
  updateThrottleMs?: number;
}

export function attachPwaUpdateLifecycle(opts: AttachPwaUpdateLifecycleOptions): () => void {
  const swContainer =
    opts.swContainer ||
    (typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : undefined);
  const win = opts.win || (typeof window !== 'undefined' ? window : undefined);
  const doc = opts.doc || (typeof document !== 'undefined' ? document : undefined);
  const storage =
    opts.storage !== undefined
      ? opts.storage
      : typeof sessionStorage !== 'undefined'
        ? sessionStorage
        : null;
  const now = opts.now || (() => Date.now());
  const isOnlineFn =
    opts.isOnlineFn || (() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true));
  const updateThrottleMs = opts.updateThrottleMs ?? 5 * 60_000;

  if (!swContainer || !win) return () => {};

  const hadControllerAtBoot = Boolean(swContainer.controller);
  let lastUpdateCheckAtMs = 0;

  const notifyForUpdate = (
    reason: PwaUpdateNoticeDetail['reason'],
    versionToken: string
  ) => {
    if (!isOnlineFn()) return;
    // Never interrupt an active PWA launch or browsing session with an unexpected page reload;
    // surface the quiet non-blocking AppUpdateBanner instead (chunk errors still auto-recover).
    if (typeof win.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      const unsaved = hasActiveUnsavedFormInput(doc);
      win.dispatchEvent(
        new CustomEvent<PwaUpdateNoticeDetail>(PWA_UPDATE_READY_EVENT, {
          detail: {
            reason,
            versionToken,
            deferredDueToUnsavedInput: unsaved,
          },
        })
      );
    }
  };

  const onControllerChange = () => {
    // Only notify when an existing controller was replaced by a newer SW activation
    if (!hadControllerAtBoot) return;
    notifyForUpdate('controllerchange', 'sw-controller-v10');
  };

  const onSwMessage = (event: MessageEvent) => {
    const data = event?.data;
    if (!data || typeof data.type !== 'string') return;
    if (data.type === 'APP_UPDATE_AVAILABLE') {
      const token = String(data.signature || data.cacheName || 'app-shell-update');
      notifyForUpdate('app_update_available', token);
    } else if (data.type === 'SW_ACTIVATED_NEW_VERSION' && hadControllerAtBoot) {
      const token = String(data.cacheName || data.schemaVersion || 'sw-activated');
      notifyForUpdate('sw_activated', token);
    }
  };

  const checkForSwUpdate = () => {
    if (!isOnlineFn()) return;
    const t = now();
    if (t - lastUpdateCheckAtMs < updateThrottleMs) return;
    lastUpdateCheckAtMs = t;
    void opts
      .registerRootSw()
      .then((reg) => reg?.update?.().catch(() => {}))
      .catch(() => {});
  };

  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'visible') {
      checkForSwUpdate();
    }
  };

  if (typeof swContainer.addEventListener === 'function') {
    swContainer.addEventListener('controllerchange', onControllerChange);
    swContainer.addEventListener('message', onSwMessage);
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    if (typeof swContainer.removeEventListener === 'function') {
      swContainer.removeEventListener('controllerchange', onControllerChange);
      swContainer.removeEventListener('message', onSwMessage);
    }
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}
