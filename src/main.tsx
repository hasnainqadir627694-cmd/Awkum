import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { BrandingProvider } from './context/BrandingContext';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { setRootServiceWorkerRegistrar } from './lib/pwaNotificationService';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <BrandingProvider>
      <App />
    </BrandingProvider>
  </ErrorBoundary>
);

// Register single root-scoped Service Worker for offline caching & Web Push notifications
if ('serviceWorker' in navigator) {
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

  if (document.readyState === 'complete') {
    void registerRootSw();
  } else {
    window.addEventListener(
      'load',
      () => {
        void registerRootSw();
      },
      { once: true }
    );
  }
}
