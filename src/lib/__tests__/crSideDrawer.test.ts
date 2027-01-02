import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CR_PRIMARY_TABS,
  CR_DRAWER_OPERATIONS_TABS,
  CR_DRAWER_REPORTS_TABS,
  CR_DRAWER_ACCOUNT_TABS,
} from '../../components/cr/CRSideDrawer';

const ROOT = process.cwd();

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Mobile navigation covers all ten CRTabType views cleanly with zero duplicates and omits Coordination Hub', () => {
  const combined = [
    ...CR_PRIMARY_TABS,
    ...CR_DRAWER_OPERATIONS_TABS,
    ...CR_DRAWER_REPORTS_TABS,
    ...CR_DRAWER_ACCOUNT_TABS,
  ];
  const unique = new Set(combined);

  assert.equal(unique.size, combined.length, 'Drawer tabs must not contain duplicates');
  assert.deepEqual(
    [...unique].sort(),
    [
      'about-developer',
      'attendance',
      'dashboard',
      'history',
      'monthly',
      'notify',
      'profile',
      'schedule',
      'students',
      'weekly',
    ]
  );

  // Confirm weekly/monthly reports live in Reports & Communication and Coordination Hub is removed
  assert.ok(CR_DRAWER_REPORTS_TABS.includes('weekly'));
  assert.ok(CR_DRAWER_REPORTS_TABS.includes('monthly'));
  assert.equal((CR_DRAWER_REPORTS_TABS as readonly string[]).includes('coordination'), false);
});

test('CRSideDrawer implements Student-style rich profile drawer, accessibility, and dual-experience switcher', () => {
  const drawerSrc = readSource('src/components/cr/CRSideDrawer.tsx');

  // Dialog semantics & Escape key dismissal
  assert.match(drawerSrc, /id="cr-navigation-drawer"/);
  assert.match(drawerSrc, /role="dialog"/);
  assert.match(drawerSrc, /aria-modal="true"/);
  assert.match(drawerSrc, /aria-label=\{`\$\{repShort\} Portal Navigation`\}/);
  assert.match(drawerSrc, /if \(event\.key === 'Escape'\)/);
  assert.match(drawerSrc, /document\.body\.style\.overflow = 'hidden'/);
  assert.match(drawerSrc, /useReducedMotion\(\)/);

  // Rich CR/GR profile header + AWKUM ClassHub design.md tokens
  assert.match(drawerSrc, /bg-\[#FFF9F1\]/);
  assert.match(drawerSrc, /bg-\[#F8F0E5\]\/70/);
  assert.match(drawerSrc, /border-\[#E6D8C7\]/);
  assert.match(drawerSrc, /Active \{repShort\}/);
  assert.match(drawerSrc, /Abdul Wali Khan University Mardan/);
  assert.match(drawerSrc, /Garden Campus · \{repShort\} Workspace/);

  // Required user-selected shortcuts & complete Coordination Hub removal
  assert.match(drawerSrc, /Weekly Attendance Report/);
  assert.match(drawerSrc, /Monthly Attendance Report/);
  assert.equal(drawerSrc.includes('Coordination Hub'), false);
  assert.equal(readSource('src/components/cr/CRDashboardView.tsx').includes('Coordination Hub'), false);
  assert.match(drawerSrc, /Switch to Student Portal/);
  assert.match(drawerSrc, /onReturnToStudentPortal\(\)/);

  // Strict no-fake-data compliance
  assert.equal(drawerSrc.includes('Math.random'), false);
  assert.match(drawerSrc, /rosterCount > 0/);
  assert.match(drawerSrc, /sessionsCount > 0/);

  // Confirmed omitted controls remain out of the CR drawer
  assert.equal(drawerSrc.includes('PWAInstallModal'), false);
  assert.equal(drawerSrc.includes('onLogout'), false);
});

test('CRLayout integrates More, keeps Student Portal in the drawer, and wires live CR data', () => {
  const layoutSrc = readSource('src/components/cr/CRLayout.tsx');

  assert.match(layoutSrc, /grid-cols-5/);
  assert.match(layoutSrc, /aria-expanded=\{more \? isDrawerOpen : undefined\}/);
  assert.match(layoutSrc, /aria-controls=\{more \? "cr-navigation-drawer"/);
  const mobile = layoutSrc.slice(layoutSrc.indexOf('Bottom Sticky Mobile'), layoutSrc.indexOf('<CRSideDrawer'));
  assert.deepEqual(Array.from(mobile.matchAll(/\['([a-z]+)', '/g), m => m[1]), [...CR_PRIMARY_TABS, 'more']);
  const drawer = readSource('src/components/cr/CRSideDrawer.tsx');
  for (const id of CR_PRIMARY_TABS) assert.ok(!drawer.includes(`id: '${id}'`));
  for (const id of [...CR_DRAWER_OPERATIONS_TABS, ...CR_DRAWER_REPORTS_TABS, ...CR_DRAWER_ACCOUNT_TABS])
    assert.ok(drawer.includes(`id: '${id}'`));
  assert.match(mobile, /setIsDrawerOpen\(true\)/);

  // Main work area reserves bottom clearance for fixed mobile nav
  assert.match(layoutSrc, /<main className="p-4 pb-24 [^"]*flex-1[^"]*">/);

  // CRSideDrawer receives live Firestore-backed state from CRLayout
  assert.match(layoutSrc, /<CRSideDrawer[\s\S]*?isOpen=\{isDrawerOpen\}/);
  assert.match(layoutSrc, /rosterCount=\{roster\.length\}/);
  assert.match(layoutSrc, /sessionsCount=\{allSessions\.length\}/);
  assert.match(layoutSrc, /isTodayAttendanceFinalized=\{isTrackFinalized\(todaySession\)\}/);
  assert.match(layoutSrc, /onReturnToStudentPortal=\{onReturnToStudentPortal\}/);
});
