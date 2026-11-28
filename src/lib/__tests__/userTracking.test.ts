import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeUserRecord,
  mergeUsers,
  computeLocalStats,
  MASTER_ADMIN_EMAIL,
} from '../authService';
import { AdminUser } from '../../data/adminData';

test('normalizeUserRecord preserves registration, verification, and login telemetry fields', () => {
  const uid = 'AbCdEf1234567890GhIj';
  const user = normalizeUserRecord(uid, {
    id: `u-${uid}`,
    uid,
    name: 'Ayesha Khan',
    fatherName: 'Tariq Khan',
    email: 'ayesha.khan@awkum.edu.pk',
    studentId: '26SE1004',
    phone: '0300-1234567',
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: true,
    verifiedAt: '2026-11-15T10:00:00.000Z',
    registeredDate: 'Nov 15, 2026',
    registeredAt: '2026-11-15T09:50:00.000Z',
    lastLogin: 'Nov 15, 2026, 10:15 AM',
    lastLoginAt: '2026-11-15T10:15:00.000Z',
    loginCount: 3,
    lastLoginMethod: 'email',
    department: 'Software Engineering',
    assignedClass: 'BSSE 1A',
  });

  assert.equal(user.uid, uid);
  assert.equal(user.name, 'Ayesha Khan');
  assert.equal(user.fatherName, 'Tariq Khan');
  assert.equal(user.studentId, '26SE1004');
  assert.equal(user.phone, '0300-1234567');
  assert.equal(user.emailVerified, true);
  assert.equal(user.registeredDate, 'Nov 15, 2026');
  assert.equal(user.registeredAt, '2026-11-15T09:50:00.000Z');
  assert.equal(user.lastLogin, 'Nov 15, 2026, 10:15 AM');
  assert.equal(user.lastLoginAt, '2026-11-15T10:15:00.000Z');
  assert.equal(user.loginCount, 3);
  assert.equal(user.lastLoginMethod, 'email');
  assert.equal(user.assignedClass, 'BSSE 1A');
});

test('mergeUsers preserves canonical UID data, newest lastLoginAt, highest loginCount, and verified status', () => {
  const uid = 'FirebaseUidCanonical999';
  const canonicalUidRecord: AdminUser = {
    id: `u-${uid}`,
    uid,
    name: 'Bilal Ahmad',
    email: 'bilal@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: true,
    registeredDate: 'Nov 15, 2026',
    registeredAt: '2026-11-15T08:00:00.000Z',
    lastLogin: 'Nov 15, 2026, 11:30 AM',
    lastLoginAt: '2026-11-15T11:30:00.000Z',
    loginCount: 4,
    lastLoginMethod: 'email',
    assignedClass: 'BSCS 3A',
  };

  const staleSlugRecord: AdminUser = {
    id: 'u-bilal_awkum_edu_pk',
    uid,
    name: 'Bilal Ahmad',
    email: 'bilal@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: false,
    registeredDate: 'Recently Registered',
    lastLogin: 'Nov 15, 2026, 09:00 AM',
    lastLoginAt: '2026-11-15T09:00:00.000Z',
    loginCount: 1,
    lastLoginMethod: 'session',
  };

  const merged = mergeUsers([canonicalUidRecord], [staleSlugRecord]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, `u-${uid}`);
  assert.equal(merged[0].emailVerified, true);
  assert.equal(merged[0].loginCount, 4);
  assert.equal(merged[0].lastLoginAt, '2026-11-15T11:30:00.000Z');
  assert.equal(merged[0].lastLogin, 'Nov 15, 2026, 11:30 AM');
  assert.equal(merged[0].lastLoginMethod, 'email');
  assert.equal(merged[0].registeredDate, 'Nov 15, 2026');
  assert.equal(merged[0].assignedClass, 'BSCS 3A');
});

test('computeLocalStats accurately reports clean 0-state and live registered user breakdown', () => {
  const masterAdmin: AdminUser = {
    id: 'u-admin-master',
    uid: 'master_admin',
    name: 'Master Admin',
    email: MASTER_ADMIN_EMAIL,
    role: 'master_admin',
    roles: ['master_admin'],
    status: 'active',
    emailVerified: true,
    registeredDate: 'Oct 01, 2026',
  };

  const zeroState = computeLocalStats([masterAdmin]);
  assert.equal(zeroState.totalAccounts, 1);
  assert.equal(zeroState.verifiedAccounts, 1);
  assert.equal(zeroState.unverifiedAccounts, 0);
  assert.equal(zeroState.studentCount, 0);
  assert.equal(zeroState.crCount, 0);
  assert.equal(zeroState.teacherCount, 0);

  const student1: AdminUser = {
    id: 'u-s1',
    uid: 'uid_s1',
    name: 'Zainab Ali',
    email: 'zainab@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: false,
    registeredDate: 'Nov 15, 2026',
  };

  const cr1: AdminUser = {
    id: 'u-cr1',
    uid: 'uid_cr1',
    name: 'Hamza Khan',
    email: 'hamza@awkum.edu.pk',
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    status: 'active',
    emailVerified: true,
    registeredDate: 'Nov 15, 2026',
  };

  const teacher1: AdminUser = {
    id: 'u-t1',
    uid: 'uid_t1',
    name: 'Dr. Usman',
    email: 'usman@awkum.edu.pk',
    role: 'teacher',
    roles: ['teacher'],
    teacherStatus: 'active',
    status: 'active',
    emailVerified: true,
    registeredDate: 'Nov 15, 2026',
  };

  const populated = computeLocalStats([masterAdmin, student1, cr1, teacher1]);
  assert.equal(populated.totalAccounts, 4);
  assert.equal(populated.verifiedAccounts, 3);
  assert.equal(populated.unverifiedAccounts, 1);
  assert.equal(populated.studentCount, 2); // student1 + cr1 (student role preserved)
  assert.equal(populated.crCount, 1);
  assert.equal(populated.teacherCount, 1);
});

test('source code uses canonical auditLogs collection (never non-existent audit_logs)', () => {
  const srcRoot = path.resolve(process.cwd(), 'src');
  const walk = (dir: string): string[] => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue;
        files.push(...walk(fullPath));
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        files.push(fullPath);
      }
    }
    return files;
  };

  const sourceFiles = walk(srcRoot);
  for (const file of sourceFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      content.includes("'audit_logs'") || content.includes('"audit_logs"'),
      false,
      `Found disallowed 'audit_logs' collection reference in ${file}`
    );
  }
});

test('normalizeUserRecord + mergeUsers collapse legacy email-slug stub and canonical UID doc without duplicate keys (u-hasnainyt724657_gmail_com)', () => {
  const uid = 'HasnainFirebaseUid9876543';

  // Legacy stub doc created without email/uid fields (e.g., partial status/CR write)
  const stubRecord = normalizeUserRecord('hasnainyt724657_gmail_com', {
    crAcknowledged: true,
    status: 'active',
  });

  // Canonical UID doc that previously persisted a legacy email-slug id
  const canonicalDocRecord = normalizeUserRecord(uid, {
    id: 'u-hasnainyt724657_gmail_com',
    uid,
    name: 'Hasnain Ahmad',
    email: 'hasnainyt724657@gmail.com',
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: true,
    registeredDate: 'Nov 18, 2026',
  });

  assert.equal(stubRecord.email, 'hasnainyt724657@gmail.com');
  assert.equal(canonicalDocRecord.id, `u-${uid}`);

  const mergedForward = mergeUsers([], [stubRecord, canonicalDocRecord]);
  assert.equal(mergedForward.length, 1);
  assert.equal(mergedForward[0].id, `u-${uid}`);
  assert.equal(mergedForward[0].email, 'hasnainyt724657@gmail.com');
  assert.equal(mergedForward[0].uid, uid);

  const mergedReverse = mergeUsers([], [canonicalDocRecord, stubRecord]);
  assert.equal(mergedReverse.length, 1);
  assert.equal(mergedReverse[0].id, `u-${uid}`);
  assert.equal(mergedReverse[0].email, 'hasnainyt724657@gmail.com');
});

test('mergeUsers never emits duplicate React keys even when re-keyed by UID or when stale records share u-hasnainyt724657_gmail_com', () => {
  // Scenario A: Synthetic fallback email record + real account sharing the same slug id
  const syntheticStub: AdminUser = {
    id: 'u-hasnainyt724657_gmail_com',
    name: 'Hasnainyt Gmail Com',
    email: 'hasnainyt724657_gmail_com@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registeredDate: 'Recently Registered',
  };
  const realAccountWithSlugId: AdminUser = {
    id: 'u-hasnainyt724657_gmail_com',
    uid: 'FirebaseUidHasnain001',
    name: 'Hasnain',
    email: 'hasnainyt724657@gmail.com',
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: true,
    registeredDate: 'Nov 19, 2026',
  };

  const mergedA = mergeUsers([syntheticStub], [realAccountWithSlugId]);
  assert.equal(mergedA.length, 1);
  assert.equal(mergedA[0].email, 'hasnainyt724657@gmail.com');
  assert.equal(mergedA[0].id, 'u-FirebaseUidHasnain001');

  // Scenario B: Same UID with missing/different email must delete superseded map key (no dual rows)
  const uidNoEmail: AdminUser = {
    id: 'u-hasnainyt724657_gmail_com',
    uid: 'FirebaseUidReKey002',
    name: 'Hasnain',
    email: '',
    role: 'student',
    status: 'active',
    registeredDate: 'Recently Registered',
  };
  const uidWithEmail: AdminUser = {
    id: 'u-hasnainyt724657_gmail_com',
    uid: 'FirebaseUidReKey002',
    name: 'Hasnain',
    email: 'hasnainyt724657@gmail.com',
    role: 'student',
    status: 'active',
    registeredDate: 'Nov 20, 2026',
  };

  const mergedB = mergeUsers([uidNoEmail], [uidWithEmail]);
  assert.equal(mergedB.length, 1);
  assert.equal(new Set(mergedB.map((u) => u.id)).size, mergedB.length);

  // Scenario C: Two genuinely distinct accounts with corrupted identical `id` must receive unique ids
  const distinct1: AdminUser = {
    id: 'u-hasnainyt724657_gmail_com',
    uid: 'DistinctUid111111111',
    name: 'User One',
    email: 'hasnainyt724657@gmail.com',
    role: 'student',
    status: 'active',
    registeredDate: 'Nov 20, 2026',
  };
  const distinct2: AdminUser = {
    id: 'u-hasnainyt724657_gmail_com',
    uid: 'DistinctUid222222222',
    name: 'User Two',
    email: 'another.student@gmail.com',
    role: 'student',
    status: 'active',
    registeredDate: 'Nov 20, 2026',
  };

  const mergedC = mergeUsers([distinct1], [distinct2]);
  assert.equal(mergedC.length, 2);
  assert.equal(new Set(mergedC.map((u) => u.id)).size, 2);
});

