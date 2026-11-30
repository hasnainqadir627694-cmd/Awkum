/**
 * Server-Side Dynamic PWA Manifest & Branding Icon Handler
 *
 * Ensures that whenever Master Admin publishes a new PWA Icon in Branding & Visual Identity:
 * 1. GET /manifest.json dynamically serves versioned same-origin icon URLs backed by Firestore `config/branding`.
 * 2. GET /api/pwa-icons/:variant (and /pwa-192x192.png, /pwa-512x512.png, /pwa-maskable-512x512.png, /apple-touch-icon.png)
 *    serves the exact published PNG icon (or Cloudinary safe-zone padded fallback for legacy raw uploads, or local static fallback).
 * 3. POST /api/branding/logo (Master Admin authenticated) invalidates the server's in-memory branding & icon cache immediately.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Request, Response } from 'express';

export type PwaIconVariant =
  | 'any-192.png'
  | 'any-512.png'
  | 'maskable-512.png'
  | 'apple-touch-icon.png';

export interface BrandingDocumentRecord {
  logoUrl?: string;
  logoDataUrl?: string;
  pwaIconUrl?: string;
  pwaIconDataUrl?: string;
  pwaIcon192Url?: string;
  pwaIcon512Url?: string;
  pwaIconMaskable512Url?: string;
  pwaAppleTouchIconUrl?: string;
  pwaIconBackground?: string;
  pwaIconSafeScale?: number;
  version?: number;
}

export interface PwaBrandingVerifiedCaller {
  uid: string;
  email: string;
  idToken: string;
}

export interface PwaBrandingRouterDeps {
  authenticate: (req: Request) => Promise<PwaBrandingVerifiedCaller | null>;
  isMasterAdmin: (caller: PwaBrandingVerifiedCaller) => Promise<boolean>;
  readBrandingDoc: () => Promise<BrandingDocumentRecord | null>;
  staticAssetDir: string;
  remoteFetch?: typeof fetch;
  cacheTtlMs?: number;
}

const DEFAULT_STATIC_LOCAL_PATHS = new Set([
  '',
  '/favicon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
]);

const VARIANT_STATIC_FALLBACK: Record<PwaIconVariant, string> = {
  'any-192.png': 'pwa-192x192.png',
  'any-512.png': 'pwa-512x512.png',
  'maskable-512.png': 'pwa-maskable-512x512.png',
  'apple-touch-icon.png': 'apple-touch-icon.png',
};

const MAX_ICON_BYTES = 5 * 1024 * 1024; // 5MB ceiling
const MAX_CACHED_ICONS = 24;

function isCustomIconSource(raw?: string): boolean {
  const val = String(raw || '').trim();
  if (!val) return false;
  if (DEFAULT_STATIC_LOCAL_PATHS.has(val)) return false;
  return val.startsWith('https://') || val.startsWith('data:image/');
}

export function sanitizeHexForCloudinary(hex?: string, fallback = 'FFFFFF'): string {
  const cleaned = String(hex || '')
    .trim()
    .replace(/^#/, '')
    .toUpperCase();
  if (/^[0-9A-F]{6}$/.test(cleaned)) {
    return cleaned;
  }
  return fallback;
}

/**
 * If a legacy branding record only stored a raw Cloudinary `pwaIconUrl` (without pre-generated
 * safe-zone maskable/192/512 PNG variants), applies Cloudinary on-the-fly padding & PNG conversion
 * so the logo is NEVER cropped or zoomed on Android Adaptive Icons.
 */
export function buildCloudinaryIconTransformUrl(
  rawUrl: string,
  variant: PwaIconVariant,
  backgroundHex?: string
): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') {
      return null;
    }
    const marker = '/image/upload/';
    const idx = parsed.pathname.indexOf(marker);
    if (idx < 0) return null;

    const prefix = parsed.pathname.slice(0, idx + marker.length);
    const suffix = parsed.pathname.slice(idx + marker.length);
    if (!suffix) return null;

    const bg = sanitizeHexForCloudinary(backgroundHex, 'FFFFFF');
    let transform = '';
    switch (variant) {
      case 'any-192.png':
        transform = 'f_png,c_fit,w_170,h_170/c_lpad,w_192,h_192,b_transparent';
        break;
      case 'any-512.png':
        transform = 'f_png,c_fit,w_452,h_452/c_lpad,w_512,h_512,b_transparent';
        break;
      case 'maskable-512.png':
        transform = `f_png,c_fit,w_318,h_318/c_lpad,w_512,h_512,b_rgb:${bg}`;
        break;
      case 'apple-touch-icon.png':
        transform = `f_png,c_fit,w_144,h_144/c_lpad,w_180,h_180,b_rgb:${bg}`;
        break;
    }

    parsed.pathname = `${prefix}${transform}/${suffix}`;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isAllowedRemoteIconUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname === 'res.cloudinary.com';
  } catch {
    return false;
  }
}

export function decodeSafeImageDataUrl(
  dataUrl: string
): { contentType: string; buffer: Buffer } | null {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(
    String(dataUrl || '').trim()
  );
  if (!match) return null;
  const contentType = match[1];
  const base64Body = match[2].replace(/\s+/g, '');
  if (!base64Body || base64Body.length > Math.ceil((MAX_ICON_BYTES * 4) / 3) + 16) {
    return null;
  }
  const buffer = Buffer.from(base64Body, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_ICON_BYTES) {
    return null;
  }
  return { contentType, buffer };
}

export function computeBrandingIconVersionToken(doc: BrandingDocumentRecord | null): string | null {
  if (!doc) return null;
  const primarySources = [
    doc.pwaIconMaskable512Url,
    doc.pwaIcon512Url,
    doc.pwaIcon192Url,
    doc.pwaAppleTouchIconUrl,
    doc.pwaIconUrl,
    doc.pwaIconDataUrl,
    doc.logoUrl,
    doc.logoDataUrl,
  ].filter(isCustomIconSource);

  if (primarySources.length === 0) {
    return null;
  }

  const versionNum = Number.isFinite(Number(doc.version)) ? Number(doc.version) : 1;
  const digest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        v: versionNum,
        bg: doc.pwaIconBackground || '',
        scale: doc.pwaIconSafeScale || 0,
        any192: doc.pwaIcon192Url || '',
        any512: doc.pwaIcon512Url || '',
        mask512: doc.pwaIconMaskable512Url || '',
        apple: doc.pwaAppleTouchIconUrl || '',
        pwa: doc.pwaIconUrl || doc.pwaIconDataUrl || '',
        logo: doc.logoUrl || doc.logoDataUrl || '',
      })
    )
    .digest('hex')
    .slice(0, 10);

  return `${versionNum}_${digest}`;
}

export function resolveVariantSourceUrl(
  doc: BrandingDocumentRecord | null,
  variant: PwaIconVariant
): string | null {
  if (!doc) return null;

  const directMap: Record<PwaIconVariant, string | undefined> = {
    'any-192.png': doc.pwaIcon192Url,
    'any-512.png': doc.pwaIcon512Url,
    'maskable-512.png': doc.pwaIconMaskable512Url,
    'apple-touch-icon.png': doc.pwaAppleTouchIconUrl,
  };

  const direct = directMap[variant];
  if (isCustomIconSource(direct)) {
    return String(direct).trim();
  }

  // Fallback for legacy branding documents that only stored a single raw `pwaIconUrl` or `logoUrl`
  const fallbackRaw = [doc.pwaIconUrl, doc.pwaIconDataUrl, doc.logoUrl, doc.logoDataUrl].find(
    isCustomIconSource
  );
  if (!fallbackRaw) return null;

  const trimmed = String(fallbackRaw).trim();
  if (trimmed.startsWith('https://')) {
    const transformed = buildCloudinaryIconTransformUrl(trimmed, variant, doc.pwaIconBackground);
    if (transformed) return transformed;
    if (isAllowedRemoteIconUrl(trimmed)) return trimmed;
    return null;
  }
  if (trimmed.startsWith('data:image/')) {
    return trimmed;
  }
  return null;
}

export function buildDynamicManifestPayload(doc: BrandingDocumentRecord | null) {
  const versionToken = computeBrandingIconVersionToken(doc);
  const query = versionToken ? `?v=${encodeURIComponent(versionToken)}` : '';

  const icons = versionToken
    ? [
        {
          src: `/api/pwa-icons/any-192.png${query}`,
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: `/api/pwa-icons/any-512.png${query}`,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: `/api/pwa-icons/maskable-512.png${query}`,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
        {
          src: '/pwa-badge-96x96.png',
          sizes: '96x96',
          type: 'image/png',
          purpose: 'monochrome',
        },
      ]
    : [
        {
          src: '/pwa-192x192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: '/pwa-512x512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: '/pwa-maskable-512x512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
        {
          src: '/pwa-badge-96x96.png',
          sizes: '96x96',
          type: 'image/png',
          purpose: 'monochrome',
        },
      ];

  return {
    id: '/',
    name: 'AWKUM ClassHub',
    short_name: 'ClassHub',
    description:
      'Abdul Wali Khan University Mardan (AWKUM) campus portal for schedules, announcements, documents, assignments, and attendance.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    launch_handler: {
      client_mode: 'focus-existing',
    },
    prefer_related_applications: false,
    orientation: 'portrait',
    background_color: '#F8F0E5',
    theme_color: '#493222',
    categories: ['education', 'productivity'],
    icons,
  };
}

/**
 * Injects the active branding version token into index.html <head> PWA tags so byte #1 of every
 * student page load (before JS mounts) points Android Chrome & iOS Safari directly to the newly
 * published manifest and same-origin PNG icons without hitting stale browser icon caches.
 */
export function injectBrandingIntoHtml(
  html: string,
  doc: BrandingDocumentRecord | null
): string {
  const versionToken = computeBrandingIconVersionToken(doc);
  if (!versionToken || typeof html !== 'string' || !html) {
    return html;
  }

  const encoded = encodeURIComponent(versionToken);
  return html
    .replace(
      /<link\s+rel=["']manifest["']\s+href=["']\/manifest\.json(?:\?[^"']*)?["']\s*\/?>/i,
      `<link rel="manifest" href="/manifest.json?v=${encoded}" />`
    )
    .replace(
      /<link\s+rel=["']apple-touch-icon["']\s+href=["']\/(?:apple-touch-icon\.png|api\/pwa-icons\/apple-touch-icon\.png)(?:\?[^"']*)?["']\s*\/?>/i,
      `<link rel="apple-touch-icon" href="/api/pwa-icons/apple-touch-icon.png?v=${encoded}" />`
    )
    .replace(
      /<link\s+rel=["']icon["']\s+type=["']image\/png["']\s+href=["']\/(?:favicon\.png|api\/pwa-icons\/any-192\.png)(?:\?[^"']*)?["']\s*\/?>/i,
      `<link rel="icon" type="image/png" href="/api/pwa-icons/any-192.png?v=${encoded}" />`
    )
    .replace(
      /<link\s+rel=["']shortcut icon["']\s+href=["']\/(?:favicon\.png|api\/pwa-icons\/any-192\.png)(?:\?[^"']*)?["']\s*\/?>/i,
      `<link rel="shortcut icon" href="/api/pwa-icons/any-192.png?v=${encoded}" />`
    );
}

export function createPwaBrandingController(deps: PwaBrandingRouterDeps) {
  const fetchFn = deps.remoteFetch || fetch;
  // Tight 5-second default TTL for REST fallback; real-time Firestore onSnapshot pushes updates in <200ms
  const cacheTtlMs = Math.max(1000, deps.cacheTtlMs ?? 5_000);

  let cachedDoc: BrandingDocumentRecord | null = null;
  let cachedDocExpiresAt = 0;

  const iconBufferCache = new Map<string, { contentType: string; buffer: Buffer }>();

  function invalidateCache() {
    cachedDoc = null;
    cachedDocExpiresAt = 0;
    iconBufferCache.clear();
  }

  /**
   * Pushes a real-time Firestore `config/branding` document update directly into this server
   * instance's cache so every Cloud Run replica reflects newly published PWA icons immediately.
   */
  function updateFromRealtimeDoc(doc: BrandingDocumentRecord | null) {
    const prevToken = computeBrandingIconVersionToken(cachedDoc);
    const nextToken = computeBrandingIconVersionToken(doc);
    cachedDoc = doc;
    cachedDocExpiresAt = Date.now() + cacheTtlMs;
    if (prevToken !== nextToken) {
      iconBufferCache.clear();
    }
  }

  async function getBrandingDocFresh(forceRefresh = false): Promise<BrandingDocumentRecord | null> {
    const now = Date.now();
    if (!forceRefresh && cachedDocExpiresAt > now) {
      return cachedDoc;
    }
    try {
      const doc = await deps.readBrandingDoc();
      const prevToken = computeBrandingIconVersionToken(cachedDoc);
      const nextToken = computeBrandingIconVersionToken(doc);
      cachedDoc = doc;
      cachedDocExpiresAt = now + cacheTtlMs;
      if (prevToken !== nextToken) {
        iconBufferCache.clear();
      }
      return doc;
    } catch {
      return cachedDoc;
    }
  }

  function rememberIconBuffer(key: string, entry: { contentType: string; buffer: Buffer }) {
    if (iconBufferCache.size >= MAX_CACHED_ICONS) {
      const oldestKey = iconBufferCache.keys().next().value;
      if (oldestKey) iconBufferCache.delete(oldestKey);
    }
    iconBufferCache.set(key, entry);
  }

  async function fetchIconBuffer(
    sourceUrl: string
  ): Promise<{ contentType: string; buffer: Buffer } | null> {
    const cached = iconBufferCache.get(sourceUrl);
    if (cached) return cached;

    if (sourceUrl.startsWith('data:image/')) {
      const decoded = decodeSafeImageDataUrl(sourceUrl);
      if (decoded) {
        rememberIconBuffer(sourceUrl, decoded);
      }
      return decoded;
    }

    if (!isAllowedRemoteIconUrl(sourceUrl)) {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetchFn(sourceUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'image/png,image/webp,image/jpeg,*/*' },
      });
      if (!res.ok) return null;

      const contentTypeHeader = String(res.headers.get('content-type') || '').toLowerCase();
      const contentType = contentTypeHeader.startsWith('image/')
        ? contentTypeHeader.split(';')[0].trim()
        : 'image/png';

      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.length === 0 || buffer.length > MAX_ICON_BYTES) {
        return null;
      }

      const entry = { contentType, buffer };
      rememberIconBuffer(sourceUrl, entry);
      return entry;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function sendStaticFallback(res: Response, variant: PwaIconVariant) {
    const fallbackFile = path.resolve(deps.staticAssetDir, VARIANT_STATIC_FALLBACK[variant]);
    if (fs.existsSync(fallbackFile)) {
      res.setHeader('Content-Type', 'image/png');
      // Never sticky-cache a static fallback so a newly published icon always takes effect immediately
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('X-AWKUM-PWA-Icon-Source', 'static-fallback');
      res.sendFile(fallbackFile);
      return;
    }
    res.status(404).json({ error: 'PWA icon asset not found.' });
  }

  async function handleIconRequest(req: Request, res: Response, variant: PwaIconVariant) {
    const requestedVersion = typeof req.query.v === 'string' ? req.query.v.trim() : '';
    const currentToken = computeBrandingIconVersionToken(cachedDoc);
    const shouldForceRefresh =
      Boolean(requestedVersion) &&
      requestedVersion !== currentToken &&
      requestedVersion !== String(cachedDoc?.version || '');

    const doc = await getBrandingDocFresh(shouldForceRefresh);
    const activeToken = computeBrandingIconVersionToken(doc);
    const sourceUrl = resolveVariantSourceUrl(doc, variant);

    if (sourceUrl) {
      const resolved = await fetchIconBuffer(sourceUrl);
      if (resolved) {
        const isExactImmutableVersion = Boolean(requestedVersion && activeToken && requestedVersion === activeToken);
        res.setHeader('Content-Type', resolved.contentType);
        res.setHeader(
          'Cache-Control',
          isExactImmutableVersion
            ? 'public, max-age=31536000, immutable'
            : 'no-cache, no-store, must-revalidate'
        );
        res.setHeader('X-AWKUM-PWA-Icon-Source', 'branding-live');
        if (activeToken) {
          res.setHeader('X-AWKUM-PWA-Icon-Version', activeToken);
        }
        res.status(200).send(resolved.buffer);
        return;
      }
    }

    sendStaticFallback(res, variant);
  }

  const router = express.Router();

  // Dynamic Web App Manifest — forces fresh Firestore read when ?v= differs from cached version
  router.get('/manifest.json', async (req: Request, res: Response) => {
    const requestedVersion = typeof req.query.v === 'string' ? req.query.v.trim() : '';
    const currentToken = computeBrandingIconVersionToken(cachedDoc);
    const currentVersionStr = cachedDoc?.version !== undefined ? String(cachedDoc.version) : '';
    const forceRefresh =
      req.query.fresh === '1' ||
      (Boolean(requestedVersion) &&
        requestedVersion !== currentToken &&
        requestedVersion !== currentVersionStr);

    const doc = await getBrandingDocFresh(forceRefresh);
    const manifest = buildDynamicManifestPayload(doc);
    const activeToken = computeBrandingIconVersionToken(doc) || 'default';
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-AWKUM-Manifest-Version', activeToken);
    res.status(200).send(JSON.stringify(manifest, null, 2));
  });

  // Dedicated versioned PWA icon routes
  router.get('/api/pwa-icons/:variant', async (req: Request, res: Response) => {
    const variant = String(req.params.variant || '').trim() as PwaIconVariant;
    if (!(variant in VARIANT_STATIC_FALLBACK)) {
      res.status(404).json({ error: 'Unknown PWA icon variant.' });
      return;
    }
    await handleIconRequest(req, res, variant);
  });

  // Dynamic overrides for canonical root icon paths (so push notifications, iOS apple-touch-icon,
  // browser tabs, and legacy manifest URLs always receive the latest published branding icon)
  router.get('/pwa-192x192.png', async (req: Request, res: Response) => {
    await handleIconRequest(req, res, 'any-192.png');
  });
  router.get('/pwa-512x512.png', async (req: Request, res: Response) => {
    await handleIconRequest(req, res, 'any-512.png');
  });
  router.get('/pwa-maskable-512x512.png', async (req: Request, res: Response) => {
    await handleIconRequest(req, res, 'maskable-512.png');
  });
  router.get('/apple-touch-icon.png', async (req: Request, res: Response) => {
    await handleIconRequest(req, res, 'apple-touch-icon.png');
  });
  router.get('/favicon.png', async (req: Request, res: Response) => {
    await handleIconRequest(req, res, 'any-192.png');
  });

  // Authenticated Master Admin branding cache refresh & live icon verification endpoint
  router.post('/api/branding/logo', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const allowed = await deps.isMasterAdmin(caller);
    if (!allowed) {
      res.status(403).json({ error: 'Only Master Admin can refresh PWA branding icons.' });
      return;
    }

    invalidateCache();
    const freshDoc = await getBrandingDocFresh(true);
    const manifestVersion = computeBrandingIconVersionToken(freshDoc);

    // Pre-warm and verify that the published PWA icon variants are live & downloadable right now
    let verified = false;
    let iconSource: 'branding-live' | 'static-fallback' = 'static-fallback';
    if (manifestVersion) {
      const any192Src = resolveVariantSourceUrl(freshDoc, 'any-192.png');
      const maskable512Src = resolveVariantSourceUrl(freshDoc, 'maskable-512.png');
      const [buf192, bufMaskable] = await Promise.all([
        any192Src ? fetchIconBuffer(any192Src) : Promise.resolve(null),
        maskable512Src ? fetchIconBuffer(maskable512Src) : Promise.resolve(null),
      ]);
      if (buf192 && bufMaskable) {
        verified = true;
        iconSource = 'branding-live';
      }
    }

    res.status(200).json({
      ok: true,
      manifestVersion: manifestVersion || 'default',
      manifestUrl: manifestVersion
        ? `/manifest.json?v=${encodeURIComponent(manifestVersion)}`
        : '/manifest.json',
      verified,
      iconSource,
    });
  });

  return {
    router,
    invalidateCache,
    updateFromRealtimeDoc,
    getBrandingDocFresh,
  };
}
