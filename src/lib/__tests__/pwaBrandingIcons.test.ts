import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clampMaskableSafeScale, computeIconPlacement, detectEdgeBackgroundColor, resolveMaskableBackgroundHex } from '../pwaIconProcessor';
const ROOT = process.cwd();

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


test('All portals use the static favicon and no logo subscription or editor', () => {
  const source = (name: string) => fs.readFileSync(path.join(ROOT, name), 'utf8');
  assert.match(source('src/components/common/AwkumLogo.tsx'), /src="\/favicon.png"/);
  assert.match(source('index.html'), /rel="icon"[^>]+href="\/favicon.png"/);
  assert.doesNotMatch(source('server.ts'), /config\/branding|pwaBrandingController|api\/branding\/logo/);
  assert.doesNotMatch(source('src/components/admin/AdminLayout.tsx'), /BrandingAppearanceView|Login appearance/);
  assert.doesNotMatch(source('src/components/screens/LoginScreen.tsx'), /readLoginPhoto|loginPhoto|useBranding/);
  assert.doesNotMatch(source('src/main.tsx'), /BrandingProvider/);
});
