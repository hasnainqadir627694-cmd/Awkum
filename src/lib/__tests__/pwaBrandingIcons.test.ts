import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {
  clampMaskableSafeScale,
  computeIconPlacement,
  detectEdgeBackgroundColor,
  resolveMaskableBackgroundHex,
} from '../pwaIconProcessor';
import {
  BrandingDocumentRecord,
  buildCloudinaryIconTransformUrl,
  buildDynamicManifestPayload,
  computeBrandingIconVersionToken,
  injectBrandingIntoHtml,
  isAllowedRemoteIconUrl,
} from '../../server/pwaBrandingHandler';
import { createServerApp } from '../../../server';

const ROOT = process.cwd();

// Minimal valid 1x1 transparent PNG
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;
const SAMPLE_PNG_BUFFER = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

function readPngMeta(filePath: string) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf[25],
    bytes: buf.length,
  };
}

test('Static default PWA PNG icons in public/ have exact square declared dimensions and opaque maskable/Apple variants', () => {
  const any192 = readPngMeta(path.join(ROOT, 'public/pwa-192x192.png'));
  assert.equal(any192.width, 192);
  assert.equal(any192.height, 192);

  const any512 = readPngMeta(path.join(ROOT, 'public/pwa-512x512.png'));
  assert.equal(any512.width, 512);
  assert.equal(any512.height, 512);

  const maskable512 = readPngMeta(path.join(ROOT, 'public/pwa-maskable-512x512.png'));
  assert.equal(maskable512.width, 512);
  assert.equal(maskable512.height, 512);
  assert.equal(maskable512.colorType, 2, 'Maskable icon must be opaque RGB PNG (no gray/black plate artifacts on Android)');

  const apple180 = readPngMeta(path.join(ROOT, 'public/apple-touch-icon.png'));
  assert.equal(apple180.width, 180);
  assert.equal(apple180.height, 180);
  assert.equal(apple180.colorType, 2, 'Apple Touch Icon must be opaque RGB PNG (iOS renders alpha as black)');

  const favicon = readPngMeta(path.join(ROOT, 'public/favicon.png'));
  assert.equal(favicon.width, 512);
  assert.equal(favicon.height, 512);
});

test('computeIconPlacement preserves exact aspect ratio for non-square logos (1283x1226) inside Android 62% safe-zone with zero cropping', () => {
  const placement = computeIconPlacement(1283, 1226, 512, 0.62);
  assert.equal(placement.drawWidth, 317);
  assert.equal(placement.drawHeight, 303);
  assert.ok(placement.drawX >= 95, `Left margin (${placement.drawX}px) must stay well inside Android 72/108 safe zone`);
  assert.ok(placement.drawY >= 100, `Top margin (${placement.drawY}px) must protect top calligraphy inside squircle/circle mask`);
  assert.ok(placement.drawX + placement.drawWidth <= 512 - 95);
  assert.ok(placement.drawY + placement.drawHeight <= 512 - 100);

  // Verify safe scale clamping bounds
  assert.equal(clampMaskableSafeScale(20), 54);
  assert.equal(clampMaskableSafeScale(95), 72);
  assert.equal(clampMaskableSafeScale(undefined), 62);
});

test('detectEdgeBackgroundColor and resolveMaskableBackgroundHex distinguish transparent vs uniform solid edge logos', () => {
  // 1. Solid Espresso (#493222 = 73, 50, 34) 4x4 opaque image
  const solidPixels = new Uint8ClampedArray(4 * 4 * 4);
  for (let i = 0; i < solidPixels.length; i += 4) {
    solidPixels[i] = 0x49;
    solidPixels[i + 1] = 0x32;
    solidPixels[i + 2] = 0x22;
    solidPixels[i + 3] = 255;
  }
  const solidAnalysis = detectEdgeBackgroundColor(solidPixels, 4, 4);
  assert.equal(solidAnalysis.hasTransparency, false);
  assert.equal(solidAnalysis.uniformEdgeHex, '#493222');
  assert.equal(resolveMaskableBackgroundHex('auto', solidAnalysis), '#493222');
  assert.equal(resolveMaskableBackgroundHex('cream', solidAnalysis), '#FFF9F1');

  // 2. Transparent corners -> defaults to crisp #FFFFFF in auto mode
  const transparentPixels = new Uint8ClampedArray(4 * 4 * 4);
  const alphaAnalysis = detectEdgeBackgroundColor(transparentPixels, 4, 4);
  assert.equal(alphaAnalysis.hasTransparency, true);
  assert.equal(alphaAnalysis.uniformEdgeHex, null);
  assert.equal(resolveMaskableBackgroundHex('auto', alphaAnalysis), '#FFFFFF');
  assert.equal(resolveMaskableBackgroundHex('espresso', alphaAnalysis), '#493222');
});

test('buildCloudinaryIconTransformUrl safely pads legacy Cloudinary uploads and blocks SSRF hosts', () => {
  const raw = 'https://res.cloudinary.com/ehc1fewm/image/upload/v1730000000/awkum_classhub/branding/pwa_icons/logo.png';
  const maskable = buildCloudinaryIconTransformUrl(raw, 'maskable-512.png', '#FFF9F1');
  assert.ok(maskable?.includes('/image/upload/f_png,c_fit,w_318,h_318/c_lpad,w_512,h_512,b_rgb:FFF9F1/v1730000000/'));

  const any192 = buildCloudinaryIconTransformUrl(raw, 'any-192.png');
  assert.ok(any192?.includes('/image/upload/f_png,c_fit,w_170,h_170/c_lpad,w_192,h_192,b_transparent/'));

  // SSRF protection: reject internal/arbitrary hosts
  assert.equal(isAllowedRemoteIconUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isAllowedRemoteIconUrl('https://evil.example.com/icon.png'), false);
  assert.equal(buildCloudinaryIconTransformUrl('https://evil.example.com/image/upload/x.png', 'maskable-512.png'), null);
  assert.equal(isAllowedRemoteIconUrl(raw), true);
});

test('Dynamic /manifest.json, /api/pwa-icons/*, and authenticated POST /api/branding/logo reflect uploaded icons immediately', async () => {
  let activeBrandingDoc: BrandingDocumentRecord | null = null;
  let remoteFetchCalls = 0;

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    verifyCallerOverride: async (req) => {
      const authHeader = String(req.headers.authorization || '');
      if (authHeader === 'Bearer master-admin-token') {
        return { uid: 'admin-uid-1', email: 'hasnainbuilds724656@gmail.com', idToken: 'master-admin-token' };
      }
      if (authHeader === 'Bearer student-token') {
        return { uid: 'student-uid-1', email: 'student@awkum.edu.pk', idToken: 'student-token' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'student-uid-1') {
        return { uid, email: 'student@awkum.edu.pk', role: 'student', roles: ['student'] };
      }
      return { uid, email: 'hasnainbuilds724656@gmail.com', role: 'master_admin', roles: ['master_admin'] };
    },
    brandingDocReaderOverride: async () => activeBrandingDoc,
    brandingIconFetchOverride: (async () => {
      remoteFetchCalls += 1;
      return new Response(SAMPLE_PNG_BUFFER, {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }) as typeof fetch,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Default state (no custom branding uploaded yet) serves static fallback icons
    const defaultManifestRes = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(defaultManifestRes.status, 200);
    assert.ok(defaultManifestRes.headers.get('content-type')?.includes('application/manifest+json'));
    assert.ok(defaultManifestRes.headers.get('cache-control')?.includes('no-store'));
    const defaultManifest = await defaultManifestRes.json();
    assert.equal(defaultManifest.icons[0].src, '/pwa-192x192.png');
    assert.equal(defaultManifest.icons[2].src, '/pwa-maskable-512x512.png');
    assert.equal(defaultManifest.icons[2].purpose, 'maskable');

    // 2. Unauthorized / non-admin cannot refresh branding manifest cache
    const unauthRefresh = await fetch(`${baseUrl}/api/branding/logo`, { method: 'POST' });
    assert.equal(unauthRefresh.status, 401);

    const studentRefresh = await fetch(`${baseUrl}/api/branding/logo`, {
      method: 'POST',
      headers: { Authorization: 'Bearer student-token' },
    });
    assert.equal(studentRefresh.status, 403);

    // 3. Master Admin publishes a new custom PWA icon pack (Cloudinary + data URL mix) and refreshes cache
    activeBrandingDoc = {
      version: 7,
      logoUrl: 'https://res.cloudinary.com/ehc1fewm/image/upload/v7/logo.png',
      pwaIconUrl: 'https://res.cloudinary.com/ehc1fewm/image/upload/v7/pwa-raw.png',
      pwaIcon192Url: 'https://res.cloudinary.com/ehc1fewm/image/upload/v7/pwa-any-192.png',
      pwaIcon512Url: 'https://res.cloudinary.com/ehc1fewm/image/upload/v7/pwa-any-512.png',
      pwaIconMaskable512Url: SAMPLE_PNG_DATA_URL,
      pwaAppleTouchIconUrl: SAMPLE_PNG_DATA_URL,
      pwaIconBackground: 'white',
      pwaIconSafeScale: 62,
    };

    const adminRefresh = await fetch(`${baseUrl}/api/branding/logo`, {
      method: 'POST',
      headers: { Authorization: 'Bearer master-admin-token' },
    });
    assert.equal(adminRefresh.status, 200);
    const refreshJson = await adminRefresh.json();
    assert.equal(refreshJson.ok, true);
    assert.ok(String(refreshJson.manifestVersion).startsWith('7_'));

    // 4. GET /manifest.json immediately points to versioned same-origin /api/pwa-icons/* URLs
    const updatedManifestRes = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(updatedManifestRes.status, 200);
    const updatedManifest = await updatedManifestRes.json();
    const expectedToken = computeBrandingIconVersionToken(activeBrandingDoc);
    assert.equal(updatedManifest.icons[0].src, `/api/pwa-icons/any-192.png?v=${expectedToken}`);
    assert.equal(updatedManifest.icons[1].src, `/api/pwa-icons/any-512.png?v=${expectedToken}`);
    assert.equal(updatedManifest.icons[2].src, `/api/pwa-icons/maskable-512.png?v=${expectedToken}`);
    assert.equal(updatedManifest.icons[2].purpose, 'maskable');
    assert.equal(updatedManifest.icons[3].src, '/pwa-badge-96x96.png');

    // 5. Icon endpoints serve the exact published PNG bytes (Cloudinary + Data URL)
    const maskableRes = await fetch(`${baseUrl}${updatedManifest.icons[2].src}`);
    assert.equal(maskableRes.status, 200);
    assert.equal(maskableRes.headers.get('content-type'), 'image/png');
    assert.equal(maskableRes.headers.get('x-awkum-pwa-icon-source'), 'branding-live');
    assert.deepEqual(Buffer.from(await maskableRes.arrayBuffer()), SAMPLE_PNG_BUFFER);

    const any192Res = await fetch(`${baseUrl}${updatedManifest.icons[0].src}`);
    assert.equal(any192Res.status, 200);
    assert.equal(any192Res.headers.get('content-type'), 'image/png');
    assert.equal(remoteFetchCalls, 1);

    // Canonical /apple-touch-icon.png, /favicon.png, and /pwa-maskable-512x512.png also serve live published icons
    const appleRes = await fetch(`${baseUrl}/apple-touch-icon.png`);
    assert.equal(appleRes.status, 200);
    assert.equal(appleRes.headers.get('x-awkum-pwa-icon-source'), 'branding-live');

    const faviconRes = await fetch(`${baseUrl}/favicon.png`);
    assert.equal(faviconRes.status, 200);
    assert.equal(faviconRes.headers.get('x-awkum-pwa-icon-source'), 'branding-live');

    // 6. Real-time query-param cache bypass: changing config/branding and requesting /manifest.json?v=6
    // immediately fetches the newly published icon even before server TTL expires
    activeBrandingDoc = {
      version: 6,
      pwaIconUrl: SAMPLE_PNG_DATA_URL,
      pwaIcon192Url: SAMPLE_PNG_DATA_URL,
      pwaIcon512Url: SAMPLE_PNG_DATA_URL,
      pwaIconMaskable512Url: SAMPLE_PNG_DATA_URL,
      pwaAppleTouchIconUrl: SAMPLE_PNG_DATA_URL,
      pwaIconBackground: '#FFF9F1',
      pwaIconSafeScale: 64,
    };
    const realtimeManifestRes = await fetch(`${baseUrl}/manifest.json?v=6`);
    assert.equal(realtimeManifestRes.status, 200);
    const realtimeManifest = await realtimeManifestRes.json();
    const expectedTokenV6 = computeBrandingIconVersionToken(activeBrandingDoc);
    assert.equal(realtimeManifest.icons[2].src, `/api/pwa-icons/maskable-512.png?v=${expectedTokenV6}`);
    assert.equal(realtimeManifestRes.headers.get('x-awkum-manifest-version'), expectedTokenV6);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('injectBrandingIntoHtml injects live versioned manifest & icons into index.html for instant byte-1 PWA install', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const doc: BrandingDocumentRecord = {
    version: 9,
    pwaIconUrl: SAMPLE_PNG_DATA_URL,
    pwaIcon192Url: SAMPLE_PNG_DATA_URL,
    pwaIcon512Url: SAMPLE_PNG_DATA_URL,
    pwaIconMaskable512Url: SAMPLE_PNG_DATA_URL,
    pwaAppleTouchIconUrl: SAMPLE_PNG_DATA_URL,
  };
  const token = computeBrandingIconVersionToken(doc);
  assert.ok(token);

  const injected = injectBrandingIntoHtml(indexHtml, doc);
  assert.ok(injected.includes(`/manifest.json?v=${encodeURIComponent(token!)}`));
  assert.ok(injected.includes(`/api/pwa-icons/apple-touch-icon.png?v=${encodeURIComponent(token!)}`));
  assert.ok(injected.includes(`/api/pwa-icons/any-192.png?v=${encodeURIComponent(token!)}`));

  // Without custom branding, HTML remains unchanged
  assert.equal(injectBrandingIntoHtml(indexHtml, null), indexHtml);
});

test('Service Worker and Branding clients preserve pwaIcon fields and never serve stale manifest cache-first', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.ok(swSrc.includes('isDynamicPwaBrandingRequest'));
  assert.ok(swSrc.includes('INVALIDATE_PWA_BRANDING_CACHE'));
  assert.ok(swSrc.includes("cache: 'no-store'"));

  const brandServiceSrc = fs.readFileSync(path.join(ROOT, 'src/lib/BrandService.ts'), 'utf8');
  assert.ok(brandServiceSrc.includes('pwaIconMaskable512Url'));
  assert.ok(brandServiceSrc.includes("link[rel='manifest']"));
  assert.ok(brandServiceSrc.includes('replaceManifestLinkTag'));
  assert.ok(brandServiceSrc.includes('INVALIDATE_PWA_BRANDING_CACHE'));

  const brandingServiceSrc = fs.readFileSync(path.join(ROOT, 'src/lib/brandingService.ts'), 'utf8');
  assert.ok(brandingServiceSrc.includes('pwaIconMaskable512Url'));
  assert.ok(brandingServiceSrc.includes('pwaAppleTouchIconUrl'));
  assert.ok(brandingServiceSrc.includes('await setDoc(docRefConfig, payload, { merge: true })'));

  // Sanity check buildDynamicManifestPayload directly
  const manifest = buildDynamicManifestPayload(null);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.icons.length, 4);
});
