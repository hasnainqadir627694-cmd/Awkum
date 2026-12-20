import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PWA_NOTIFICATION_PREFS,
  isCategoryEnabledForPwa,
} from '../pwaNotificationService';

test('PWA notification category filtering honors master toggle and per-event toggles', () => {
  assert.equal(isCategoryEnabledForPwa(DEFAULT_PWA_NOTIFICATION_PREFS, 'cancellations'), false);

  const enabled = {
    ...DEFAULT_PWA_NOTIFICATION_PREFS,
    enabled: true,
    assignments: false,
  };
  assert.equal(isCategoryEnabledForPwa(enabled, 'scheduleReminders'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'cancellations'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'marks'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'attendance'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'assignments'), false);
});

test('PWA install & notification controls are mounted ONLY in Profile Settings and OS push-only rules hold across portals', () => {
  const root = process.cwd();
  const approvedFiles = [
    'src/components/screens/ProfileScreen.tsx',
    'src/components/teacher/TeacherProfileView.tsx',
    'src/components/cr/CRProfileView.tsx',
  ];
  const forbiddenFiles = [
    'src/components/common/SideDrawer.tsx',
    'src/components/cr/CRSideDrawer.tsx',
    'src/components/screens/LoginScreen.tsx',
    'src/components/common/Header.tsx',
  ];

  for (const rel of approvedFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(
      src.includes('PwaNotificationSetupCard'),
      `Expected ${rel} to mount PwaNotificationSetupCard`
    );
  }

  for (const rel of forbiddenFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(
      src.includes('PwaNotificationSetupCard'),
      false,
      `${rel} must NOT mount PwaNotificationSetupCard`
    );
    assert.equal(
      src.includes('PWAInstallModal'),
      false,
      `${rel} must NOT mount standalone PWAInstallModal`
    );
  }

  // Dead in-app notification UI files must remain deleted
  assert.equal(
    fs.existsSync(path.join(root, 'src/components/screens/NotificationsScreen.tsx')),
    false,
    'NotificationsScreen.tsx must remain deleted'
  );
  assert.equal(
    fs.existsSync(path.join(root, 'src/components/teacher/TeacherNotificationBellPopover.tsx')),
    false,
    'TeacherNotificationBellPopover.tsx must remain deleted'
  );

  // Student, Teacher, CR, and Admin chrome must not render notification bells, inbox links, or floating alert toasts
  const noBellChecks: Array<{ file: string; forbiddenTokens: string[] }> = [
    {
      file: 'src/components/common/Header.tsx',
      forbiddenTokens: ['unreadCount', 'onOpenNotifications', 'Notifications & Alerts'],
    },
    {
      file: 'src/components/common/SideDrawer.tsx',
      forbiddenTokens: ['unreadCount', 'onOpenNotifications', 'Notifications & Alerts'],
    },
    {
      file: 'src/components/common/StudentDesktopSidebar.tsx',
      forbiddenTokens: ['unreadCount', 'showNotifications', 'onOpenNotifications', 'Notifications & Alerts'],
    },
    {
      file: 'src/components/teacher/TeacherLayout.tsx',
      forbiddenTokens: ['TeacherNotificationBellPopover', 'activeArrivalAlert', 'playTeacherArrivalAlarmAndVibration', 'dispatchClientAppNotification'],
    },
    {
      file: 'src/components/admin/AdminLayout.tsx',
      forbiddenTokens: ['Bell'],
    },
    {
      file: 'src/App.tsx',
      forbiddenTokens: ['NotificationsScreen', 'showNotifications', 'liveAlertToast', 'dispatchClientAppNotification'],
    },
    {
      file: 'src/components/cr/CRLayout.tsx',
      forbiddenTokens: ['dispatchClientAppNotification'],
    },
  ];

  for (const check of noBellChecks) {
    const src = fs.readFileSync(path.join(root, check.file), 'utf8');
    for (const token of check.forbiddenTokens) {
      assert.equal(
        src.includes(token),
        false,
        `${check.file} must NOT include removed in-app notification token "${token}"`
      );
    }
  }

  // One-tap permission banner & silent push subscription self-healing must be wired across Student, Teacher, and CR portals
  for (const rel of [
    'src/App.tsx',
    'src/components/teacher/TeacherLayout.tsx',
    'src/components/cr/CRLayout.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('PushPermissionBanner'), `Expected ${rel} to mount PushPermissionBanner`);
    assert.ok(src.includes('syncExistingPushSubscription'), `Expected ${rel} to call syncExistingPushSubscription`);
  }

  // Service worker must normalize stale /notifications click URLs to /home and renotify
  const swSrc = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
  assert.ok(swSrc.includes("normalizeNotificationTargetUrl"), 'Service worker should normalize notification click URLs');
  assert.ok(swSrc.includes("renotify: true"), 'Service worker should set renotify: true for OS push alerts');
});

test('VAPID_SUBJECT normalizes bare emails to mailto: URLs and configures web-push without throwing', async () => {
  const {
    normalizeVapidSubject,
    getVapidKeyBundle,
    resetVapidKeyBundleCache,
  } = await import('../../server/pushNotificationHandler');

  assert.equal(
    normalizeVapidSubject('hasnainbuilds724656@gmail.com'),
    'mailto:hasnainbuilds724656@gmail.com'
  );
  assert.equal(
    normalizeVapidSubject('  "hasnainbuilds724656@gmail.com"  '),
    'mailto:hasnainbuilds724656@gmail.com'
  );
  assert.equal(
    normalizeVapidSubject('MAILTO:admin@awkum.edu.pk'),
    'mailto:admin@awkum.edu.pk'
  );
  assert.equal(
    normalizeVapidSubject('https://classhub.awkum.edu.pk'),
    'https://classhub.awkum.edu.pk'
  );
  assert.equal(
    normalizeVapidSubject(''),
    'mailto:classhub-notifications@awkum.edu.pk'
  );
  assert.equal(
    normalizeVapidSubject('not a valid subject'),
    'mailto:classhub-notifications@awkum.edu.pk'
  );

  const prevSubject = process.env.VAPID_SUBJECT;
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  try {
    process.env.VAPID_SUBJECT = 'hasnainbuilds724656@gmail.com';
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    resetVapidKeyBundleCache();

    const bundle = getVapidKeyBundle();
    assert.equal(bundle.subject, 'mailto:hasnainbuilds724656@gmail.com');
    assert.ok(bundle.publicKey.length > 20);
    assert.ok(bundle.privateKey.length > 20);
  } finally {
    if (prevSubject === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSubject;
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    resetVapidKeyBundleCache();
  }
});
