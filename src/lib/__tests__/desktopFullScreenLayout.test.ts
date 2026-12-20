import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Desktop layout uses full-screen width with md: sidebar/header and removes Phone View toggle', () => {
  const appSrc = readSrc('src/App.tsx');
  const headerSrc = readSrc('src/components/common/Header.tsx');
  const bottomNavSrc = readSrc('src/components/common/BottomNav.tsx');
  const homeSrc = readSrc('src/components/screens/HomeScreen.tsx');
  const progressSrc = readSrc('src/components/screens/ProgressScreen.tsx');
  const profileSrc = readSrc('src/components/screens/ProfileScreen.tsx');

  // 1. Phone View / device frame toggle is completely removed from Header, BottomNav, and App shell
  assert.equal(headerSrc.includes('Phone View'), false);
  assert.equal(headerSrc.includes('Full View'), false);
  assert.equal(headerSrc.includes('isDeviceFrame'), false);
  assert.equal(headerSrc.includes('onToggleDeviceFrame'), false);
  assert.equal(bottomNavSrc.includes('isDeviceFrame'), false);
  assert.equal(appSrc.includes('isDeviceFrame'), false);
  assert.equal(appSrc.includes('onToggleDeviceFrame'), false);

  // 2. Desktop layout fills the full screen without centered narrow max-w-2xl or max-w-7xl wrappers
  assert.ok(appSrc.includes('flex-1 flex flex-col min-w-0 w-full'));
  assert.equal(appSrc.includes('max-w-2xl lg:max-w-none'), false);
  assert.equal(appSrc.includes('max-w-7xl mx-auto'), false);

  // 3. Desktop sidebar, desktop header, BottomNav, and split desktop views align at md: (768px+)
  assert.ok(appSrc.includes('hidden md:block shrink-0'));
  assert.ok(headerSrc.includes('md:hidden'));
  assert.ok(headerSrc.includes('hidden md:flex'));
  assert.ok(bottomNavSrc.includes('md:hidden'));
  assert.ok(homeSrc.includes('hidden md:block'));
  assert.ok(progressSrc.includes('hidden md:block'));
  assert.ok(profileSrc.includes('hidden md:block'));
});
