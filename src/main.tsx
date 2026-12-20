import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { BrandingProvider } from './context/BrandingContext';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { setRootServiceWorkerRegistrar } from './lib/pwaNotificationService';
import { attachPwaUpdateLifecycle } from './lib/pwaUpdateManager';
import { requestPersistentOfflineStorage } from './lib/offlineCacheService';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <BrandingProvider>
      <App />
    </BrandingProvider>
  </ErrorBoundary>
);

// Register single root-scoped Service Worker for offline caching & Web Push notifications
const isAiStudioDevPreview =
  typeof window !== 'undefined' && /^ais-dev-/i.test(window.location.hostname);

if ('serviceWorker' in navigator && isAiStudioDevPreview) {
  // Unregister any previously cached dev-host SW that can break Cloud Run auth-bridge redirects (ERR_FAILED)
  navigator.serviceWorker
    .getRegistrations()
    .then((regs) => Promise.all(regs.map((r) => r.unregister())))
    .catch(() => {});
  if ('caches' in window) {
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('awkum-classhub-cache-'))
            .map((k) => caches.delete(k))
        )
      )
      .catch(() => {});
  }
} else if ('serviceWorker' in navigator) {
  let activeRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
  const registerRootSw = (): Promise<ServiceWorkerRegistration | null> => {
    if (!activeRegistrationPromise) {
      activeRegistrationPromise = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
          activeRegistrationPromise = null;
          console.info('ServiceWorker registration notice:', err);
          return null;
        });
    }
    return activeRegistrationPromise;
  };

  setRootServiceWorkerRegistrar(registerRootSw);
  attachPwaUpdateLifecycle({ registerRootSw });

  const triggerFullAppPrecache = (reg?: ServiceWorkerRegistration | null) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const targetWorker = navigator.serviceWorker.controller || reg?.active || null;
    if (targetWorker && typeof targetWorker.postMessage === 'function') {
      try {
        targetWorker.postMessage({ type: 'PRECACHE_FULL_APP' });
      } catch {
        // Non-fatal
      }
    }
  };

  const startRegistrationAndPrecache = async () => {
    void requestPersistentOfflineStorage();
    const reg = await registerRootSw();
    try {
      const readyReg = (await navigator.serviceWorker.ready) || reg;
      triggerFullAppPrecache(readyReg);
    } catch {
      triggerFullAppPrecache(reg);
    }
  };

  if (document.readyState === 'complete') {
    void startRegistrationAndPrecache();
  } else {
    window.addEventListener(
      'load',
      () => {
        void startRegistrationAndPrecache();
      },
      { once: true }
    );
  }

  const handleInstallWarmup = () => {
    void requestPersistentOfflineStorage();
    void startRegistrationAndPrecache();
  };
  window.addEventListener('appinstalled', handleInstallWarmup);
  window.addEventListener('classhub_pwa_installed', handleInstallWarmup);
}
