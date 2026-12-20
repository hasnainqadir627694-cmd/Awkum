import { db } from './firebase';
import { doc, onSnapshot } from 'firebase/firestore';
import { BrandingConfig, DEFAULT_BRANDING } from '../data/adminData';
import { getCachedBranding, saveCachedBranding } from './brandingService';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';

export type BrandingChangeListener = (config: BrandingConfig) => void;

/**
 * BrandService Singleton
 * Encapsulates real-time FirestoreListeners, DOM visual asset updates (favicon, apple-touch-icon, theme-color),
 * local storage caching, custom cross-window/component event dispatching, and server disk icon sync.
 */
export class BrandService {
  private static instance: BrandService;
  private listeners: Set<BrandingChangeListener> = new Set();
  private isInitialized = false;
  private currentConfig: BrandingConfig | null = null;
  private unsubscribes: Array<() => void> = [];

  private constructor() {}

  public static getInstance(): BrandService {
    if (!BrandService.instance) {
      BrandService.instance = new BrandService();
    }
    return BrandService.instance;
  }

  /**
   * Initializes real-time listeners across all branding documents in Firestore
   * and applies immediate DOM & local storage visual token updates.
   */
  public init(): void {
    if (this.isInitialized) return;
    this.isInitialized = true;

    // Apply immediate synchronous visual DOM updates from cached config
    const config = this.getCurrentConfig();
    this.forceReRenderVisualAssets(config);

    if (!db) return;

    // Attach ONE canonical real-time listener on config/branding (publishBranding always writes here authoritatively)
    try {
      const tracker = recordListenerStart({
        collection: 'config',
        label: 'branding_canonical_doc',
        source: 'BrandService.init',
      });
      const docRef = doc(db, 'config', 'branding');
      const unsub = onSnapshot(
        docRef,
        (snapshot) => {
          tracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
          if (snapshot.exists()) {
            const data = snapshot.data();
            const updatedConfig: BrandingConfig = {
              logoUrl: data.logoUrl || data.logoDataUrl || '',
              pwaIconUrl:
                data.pwaIconUrl || data.pwaIconDataUrl || data.logoUrl || data.logoDataUrl || '',
              pwaIcon192Url: data.pwaIcon192Url || '',
              pwaIcon512Url: data.pwaIcon512Url || '',
              pwaIconMaskable512Url: data.pwaIconMaskable512Url || '',
              pwaAppleTouchIconUrl: data.pwaAppleTouchIconUrl || '',
              pwaIconBackground: data.pwaIconBackground || 'auto',
              pwaIconSafeScale:
                typeof data.pwaIconSafeScale === 'number'
                  ? data.pwaIconSafeScale
                  : DEFAULT_BRANDING.pwaIconSafeScale,
              bottomImageUrl: data.bottomImageUrl || DEFAULT_BRANDING.bottomImageUrl,
              bottomImageEnabled:
                data.bottomImageEnabled !== undefined ? data.bottomImageEnabled : true,
              bottomImageScale:
                data.bottomImageScale !== undefined ? data.bottomImageScale : 100,
              bgImageUrl: data.bgImageUrl || '',
              bgImageEnabled:
                data.bgImageEnabled !== undefined ? data.bgImageEnabled : false,
              bgImageScale:
                data.bgImageScale !== undefined ? data.bgImageScale : 100,
              lastUpdated: data.lastUpdated || 'Recently',
              updatedBy: data.updatedBy || 'Master Admin',
              version: data.version || 1,
              previousLogoUrl: data.previousLogoUrl,
              previousPwaIconUrl: data.previousPwaIconUrl,
              previousPwaIcon192Url: data.previousPwaIcon192Url,
              previousPwaIcon512Url: data.previousPwaIcon512Url,
              previousPwaIconMaskable512Url: data.previousPwaIconMaskable512Url,
              previousPwaAppleTouchIconUrl: data.previousPwaAppleTouchIconUrl,
              previousPwaIconBackground: data.previousPwaIconBackground,
              previousPwaIconSafeScale: data.previousPwaIconSafeScale,
              previousBottomImageUrl: data.previousBottomImageUrl,
              previousBottomImageEnabled: data.previousBottomImageEnabled,
              previousBottomImageScale: data.previousBottomImageScale,
              previousBgImageUrl: data.previousBgImageUrl,
              previousBgImageEnabled: data.previousBgImageEnabled,
              previousBgImageScale: data.previousBgImageScale,
            };
            this.forceReRenderVisualAssets(updatedConfig);
          }
        },
        (error) => {
          console.info('[BrandService] Snapshot notice for config/branding:', error.message);
        }
      );
      this.unsubscribes.push(() => {
        unsub();
        tracker.recordEnd();
      });
    } catch (err) {
      console.info('[BrandService] Setup notice for config/branding:', err);
    }

    // Listen for custom global window events
    if (typeof window !== 'undefined') {
      window.addEventListener('awkum:branding-updated', ((e: CustomEvent<BrandingConfig>) => {
        if (e.detail) {
          this.notifyListeners(e.detail);
        }
      }) as EventListener);
    }
  }

  public getCurrentConfig(): BrandingConfig {
    if (!this.currentConfig) {
      this.currentConfig = getCachedBranding();
    }
    return this.currentConfig;
  }

  /**
   * Subscribes a React component or service to branding updates.
   * Immediately fires subscriber with current cached branding configuration.
   */
  public subscribe(listener: BrandingChangeListener): () => void {
    this.listeners.add(listener);
    // Fire subscriber with initial cached state
    try {
      listener(this.getCurrentConfig());
    } catch (e) {
      console.error('[BrandService] Initial subscriber notification error:', e);
    }

    return () => {
      this.listeners.delete(listener);
    };
  }

  private lastAppliedManifestKey = '';

  /**
   * Forces re-rendering of all visual assets across DOM, PWA meta tags,
   * local cache, global custom event dispatch, and real-time manifest refresh.
   */
  public forceReRenderVisualAssets(config: BrandingConfig): void {
    this.currentConfig = config;

    // 1. Persist to local storage cache for 0ms initial load time
    saveCachedBranding(config);

    if (typeof window === 'undefined') return;

    const logoUrl = config.logoUrl || '';
    const pwaIconUrl = config.pwaIconUrl || logoUrl;
    const hasCustomPwaIcon = Boolean(
      config.pwaIconMaskable512Url ||
        config.pwaIcon512Url ||
        config.pwaIcon192Url ||
        config.pwaAppleTouchIconUrl ||
        (pwaIconUrl && !pwaIconUrl.startsWith('/pwa-') && pwaIconUrl !== '/favicon.png')
    );
    const versionKey = String(config.version || 1);
    const manifestIdentityKey = `${versionKey}:${config.pwaIconMaskable512Url || ''}:${pwaIconUrl}`;
    const manifestHref = `/manifest.json?v=${encodeURIComponent(versionKey)}`;
    const logoWithBuster = logoUrl
      ? logoUrl.startsWith('data:')
        ? logoUrl
        : `${logoUrl}${logoUrl.includes('?') ? '&' : '?'}v=${versionKey}`
      : '';
    // Always point iOS apple-touch-icon to a same-origin PNG route so Safari never rejects data/cross-origin icons
    const appleTouchHref = hasCustomPwaIcon
      ? `/api/pwa-icons/apple-touch-icon.png?v=${encodeURIComponent(versionKey)}`
      : `/apple-touch-icon.png?v=${encodeURIComponent(versionKey)}`;

    // 2. Imperatively update Favicon, Apple Touch Icon, Shortcut Icons, and Dynamic Web App Manifest
    if (logoWithBuster) {
      this.updateLinkTag("link[rel~='icon']", 'icon', logoWithBuster);
      this.updateLinkTag("link[rel='shortcut icon']", 'shortcut icon', logoWithBuster);
      this.updateMetaTag("meta[property='og:image']", 'og:image', logoWithBuster);
      this.updateMetaTag("meta[name='twitter:image']", 'twitter:image', logoWithBuster);
    }
    this.updateLinkTag("link[rel~='apple-touch-icon']", 'apple-touch-icon', appleTouchHref);

    // Replace <link rel="manifest"> node whenever the icon version changes so Chromium immediately re-fetches it
    const manifestChanged = this.lastAppliedManifestKey !== manifestIdentityKey;
    if (manifestChanged) {
      this.lastAppliedManifestKey = manifestIdentityKey;
      this.replaceManifestLinkTag(manifestHref);
    }

    // 3. Update PWA status bar & theme color meta tags
    this.updateMetaTag("meta[name='theme-color']", 'theme-color', '#493222');
    this.updateMetaTag("meta[name='apple-mobile-web-app-status-bar-style']", 'apple-mobile-web-app-status-bar-style', 'black-translucent');
    this.updateMetaTag("meta[name='msapplication-TileColor']", 'msapplication-TileColor', '#493222');

    // 4. Update splash screen image if present in DOM
    const splashImg = document.querySelector<HTMLImageElement>('#pwa-splash-logo');
    if (splashImg && pwaIconUrl) {
      splashImg.src = pwaIconUrl;
    }

    // 5. Dispatch global window custom events for cross-module synchronization
    try {
      window.dispatchEvent(
        new CustomEvent<BrandingConfig>('awkum:branding-updated', {
          detail: config,
        })
      );
      window.dispatchEvent(
        new CustomEvent('website_logo_updated', {
          detail: { logoUrl, pwaIconUrl },
        })
      );
    } catch (e) {}

    // 6. When icon version changes, purge SW branding cache & warm the fresh manifest immediately
    if (manifestChanged) {
      try {
        if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
          navigator.serviceWorker.controller.postMessage({
            type: 'INVALIDATE_PWA_BRANDING_CACHE',
            version: versionKey,
          });
        }
      } catch {
        // Non-fatal in restricted iframe environments
      }
      try {
        fetch(manifestHref, { cache: 'no-store' }).catch(() => {});
      } catch {
        // Non-fatal
      }
    }

    // 7. Notify all active React listeners
    this.notifyListeners(config);
  }

  private replaceManifestLinkTag(href: string): void {
    if (typeof document === 'undefined') return;
    const existing = document.querySelector<HTMLLinkElement>("link[rel='manifest']");
    if (existing && existing.getAttribute('href') === href) {
      return;
    }
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
    const fresh = document.createElement('link');
    fresh.rel = 'manifest';
    fresh.href = href;
    document.head.appendChild(fresh);
  }

  private updateLinkTag(selector: string, rel: string, href: string): void {
    if (typeof document === 'undefined') return;
    let link = document.querySelector<HTMLLinkElement>(selector);
    if (!link) {
      link = document.createElement('link');
      link.rel = rel;
      document.head.appendChild(link);
    }
    if (link.getAttribute('href') !== href) {
      link.href = href;
    }
  }

  private updateMetaTag(selector: string, name: string, content: string): void {
    if (typeof document === 'undefined') return;
    let meta = document.querySelector<HTMLMetaElement>(selector);
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = name;
      document.head.appendChild(meta);
    }
    meta.content = content;
  }

  private notifyListeners(config: BrandingConfig): void {
    this.listeners.forEach((listener) => {
      try {
        listener(config);
      } catch (err) {
        console.error('[BrandService] Listener notification error:', err);
      }
    });
  }

  public destroy(): void {
    this.unsubscribes.forEach((unsub) => unsub());
    this.unsubscribes = [];
    this.listeners.clear();
    this.isInitialized = false;
  }
}

export const brandService = BrandService.getInstance();
