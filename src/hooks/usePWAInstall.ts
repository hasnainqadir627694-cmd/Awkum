import { useEffect, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

declare global {
  interface Window {
    __deferredPWAInstallPrompt?: BeforeInstallPromptEvent | null;
  }
}

export type DesktopPlatform = 'windows' | 'mac' | 'linux' | 'other';

function detectDesktopInstalled(): boolean {
  if (typeof window === 'undefined') return false;
  const checkMatch = (query: string): boolean => {
    try {
      return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
    } catch {
      return false;
    }
  };
  return (
    checkMatch('(display-mode: standalone)') ||
    checkMatch('(display-mode: minimal-ui)') ||
    checkMatch('(display-mode: window-controls-overlay)') ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

function detectDesktopPlatform(userAgentLower: string): DesktopPlatform {
  const platformStr =
    typeof window !== 'undefined' ? (window.navigator.platform || '').toLowerCase() : '';
  const combined = `${userAgentLower} ${platformStr}`;
  if (/win32|win64|windows|wow64/.test(combined)) return 'windows';
  if (/macintosh|mac os x|macintel|macppc/.test(combined)) return 'mac';
  if (/linux|x11|cros/.test(combined)) return 'linux';
  return 'other';
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(
    typeof window !== 'undefined' ? window.__deferredPWAInstallPrompt || null : null
  );
  const [isInstalled, setIsInstalled] = useState<boolean>(() => detectDesktopInstalled());
  const [isIOS, setIsIOS] = useState(false);
  const [isAndroid, setIsAndroid] = useState(false);
  const [desktopPlatform, setDesktopPlatform] = useState<DesktopPlatform>('other');

  useEffect(() => {
    const syncInstalledState = () => {
      setIsInstalled(detectDesktopInstalled());
    };
    syncInstalledState();

    const userAgent = window.navigator.userAgent.toLowerCase();
    const ios = /iphone|ipad|ipod/.test(userAgent);
    const android = /android/.test(userAgent);
    setIsIOS(ios);
    setIsAndroid(android);
    setDesktopPlatform(ios || android ? 'other' : detectDesktopPlatform(userAgent));

    // Check early captured prompt
    if (window.__deferredPWAInstallPrompt) {
      setDeferredPrompt(window.__deferredPWAInstallPrompt);
    }

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      window.__deferredPWAInstallPrompt = e as BeforeInstallPromptEvent;
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handlePromptReady = () => {
      if (window.__deferredPWAInstallPrompt) {
        setDeferredPrompt(window.__deferredPWAInstallPrompt);
      }
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      window.__deferredPWAInstallPrompt = null;
      window.dispatchEvent(new CustomEvent('classhub_pwa_installed'));
    };

    const mediaQueries: MediaQueryList[] = [];
    if (typeof window.matchMedia === 'function') {
      for (const mode of ['standalone', 'minimal-ui', 'window-controls-overlay']) {
        try {
          const mq = window.matchMedia(`(display-mode: ${mode})`);
          if (typeof mq.addEventListener === 'function') {
            mq.addEventListener('change', syncInstalledState);
            mediaQueries.push(mq);
          }
        } catch {
          // ignore unsupported media queries
        }
      }
    }

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('pwa_prompt_ready', handlePromptReady);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      for (const mq of mediaQueries) {
        try {
          mq.removeEventListener('change', syncInstalledState);
        } catch {
          // ignore
        }
      }
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('pwa_prompt_ready', handlePromptReady);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const install = async () => {
    const promptEvent = deferredPrompt || window.__deferredPWAInstallPrompt;
    if (promptEvent) {
      try {
        await promptEvent.prompt();
        const { outcome } = await promptEvent.userChoice;
        if (outcome === 'accepted') {
          setIsInstalled(true);
          setDeferredPrompt(null);
          window.__deferredPWAInstallPrompt = null;
          window.dispatchEvent(new CustomEvent('classhub_pwa_installed'));
          return true;
        }
      } catch (err) {
        console.info('[PWA] Prompt installation notice:', err);
      }
      return false;
    }
    return false;
  };

  return {
    isInstallable: !!(deferredPrompt || (typeof window !== 'undefined' && window.__deferredPWAInstallPrompt)),
    isInstalled,
    isIOS,
    isAndroid,
    isDesktop: !isIOS && !isAndroid,
    desktopPlatform,
    install,
  };
}
