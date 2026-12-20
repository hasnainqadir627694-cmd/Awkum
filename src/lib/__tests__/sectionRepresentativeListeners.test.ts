import test from 'node:test';
import assert from 'node:assert/strict';
import type { AdminUser } from '../../data/adminData';
import {
  createSectionRepListenerController,
  resolveSectionRepListenerEligibility,
  type SectionRepAssignmentSnapshot,
  type SectionRepListenerController,
} from '../authService';

function makeStudent(overrides: Partial<AdminUser> & { uid: string; email: string; gender: 'male' | 'female'; sectionId: string }): AdminUser {
  return {
    id: overrides.uid,
    name: overrides.uid,
    role: 'student',
    roles: ['student'],
    status: 'active',
    registeredDate: '2026-09-01',
    department: 'Software Engineering',
    isCR: false,
    crStatus: 'none',
    isGR: false,
    grStatus: 'none',
    ...overrides,
  };
}

test('52-student section (26 boys + 26 girls) + independent Section B: CR/GR assignment disables other same-gender listeners and revocation reactivates them', () => {
  type SectionListeners = Map<string, (data: SectionRepAssignmentSnapshot | null) => void>;
  const sectionBus = new Map<string, SectionListeners>([
    ['sec_a', new Map()],
    ['sec_b', new Map()],
  ]);
  const sectionState = new Map<string, SectionRepAssignmentSnapshot | null>([
    ['sec_a', { assignedCRUid: null, assignedCREmail: null, assignedGRUid: null, assignedGREmail: null }],
    ['sec_b', { assignedCRUid: null, assignedCREmail: null, assignedGRUid: null, assignedGREmail: null }],
  ]);

  const emitSection = (sectionId: string, next: SectionRepAssignmentSnapshot) => {
    sectionState.set(sectionId, next);
    const subs = sectionBus.get(sectionId);
    if (!subs) return;
    for (const cb of subs.values()) {
      cb(next);
    }
  };

  interface Harness {
    user: AdminUser;
    controller: SectionRepListenerController;
    crAttachCount: number;
    crDetachCount: number;
    grAttachCount: number;
    grDetachCount: number;
    isCrLive: () => boolean;
    isGrLive: () => boolean;
  }

  const createHarness = (initialUser: AdminUser): Harness => {
    let user = initialUser;
    let crAttachCount = 0;
    let crDetachCount = 0;
    let grAttachCount = 0;
    let grDetachCount = 0;
    let crLive = false;
    let grLive = false;

    const controller = createSectionRepListenerController({
      getUser: () => user,
      getAuthUid: () => user.uid,
      initialProfileReady: true,
      subscribeSection: (secId, onData) => {
        const subId = `${user.uid}:${Math.random()}`;
        if (!sectionBus.has(secId)) sectionBus.set(secId, new Map());
        sectionBus.get(secId)!.set(subId, onData);
        onData(sectionState.get(secId) ?? null);
        return () => {
          sectionBus.get(secId)?.delete(subId);
        };
      },
      attachCR: () => {
        assert.equal(crLive, false, `${user.uid} must not attach duplicate CR listener`);
        crAttachCount += 1;
        crLive = true;
        return () => {
          assert.equal(crLive, true, `${user.uid} must not double-detach CR listener`);
          crLive = false;
          crDetachCount += 1;
        };
      },
      attachGR: () => {
        assert.equal(grLive, false, `${user.uid} must not attach duplicate GR listener`);
        grAttachCount += 1;
        grLive = true;
        return () => {
          assert.equal(grLive, true, `${user.uid} must not double-detach GR listener`);
          grLive = false;
          grDetachCount += 1;
        };
      },
    });

    controller.syncWithUser(true);

    return {
      get user() {
        return user;
      },
      controller,
      get crAttachCount() {
        return crAttachCount;
      },
      get crDetachCount() {
        return crDetachCount;
      },
      get grAttachCount() {
        return grAttachCount;
      },
      get grDetachCount() {
        return grDetachCount;
      },
      isCrLive: () => crLive,
      isGrLive: () => grLive,
    };
  };

  // Create 26 boys + 26 girls in Section A, plus 2 boys + 2 girls in Section B
  const secABoys = Array.from({ length: 26 }, (_, i) =>
    createHarness(
      makeStudent({
        uid: `boy_a_${i + 1}`,
        email: `boya${i + 1}@awkum.edu.pk`,
        gender: 'male',
        sectionId: 'sec_a',
      })
    )
  );
  const secAGirls = Array.from({ length: 26 }, (_, i) =>
    createHarness(
      makeStudent({
        uid: `girl_a_${i + 1}`,
        email: `girla${i + 1}@awkum.edu.pk`,
        gender: 'female',
        sectionId: 'sec_a',
      })
    )
  );
  const secBBoys = Array.from({ length: 2 }, (_, i) =>
    createHarness(
      makeStudent({
        uid: `boy_b_${i + 1}`,
        email: `boyb${i + 1}@awkum.edu.pk`,
        gender: 'male',
        sectionId: 'sec_b',
      })
    )
  );
  const secBGirls = Array.from({ length: 2 }, (_, i) =>
    createHarness(
      makeStudent({
        uid: `girl_b_${i + 1}`,
        email: `girlb${i + 1}@awkum.edu.pk`,
        gender: 'female',
        sectionId: 'sec_b',
      })
    )
  );

  // Step 1: Before any CR/GR assigned, all boys listen to CR only; all girls listen to GR only
  assert.equal(secABoys.filter((b) => b.isCrLive()).length, 26);
  assert.equal(secABoys.filter((b) => b.isGrLive()).length, 0);
  assert.equal(secAGirls.filter((g) => g.isCrLive()).length, 0);
  assert.equal(secAGirls.filter((g) => g.isGrLive()).length, 26);
  assert.equal(secBBoys.filter((b) => b.isCrLive()).length, 2);
  assert.equal(secBGirls.filter((g) => g.isGrLive()).length, 2);

  // Step 2: Assign Boy #1 as CR of Section A
  emitSection('sec_a', {
    assignedCRUid: 'boy_a_1',
    assignedCREmail: 'boya1@awkum.edu.pk',
    assignedGRUid: null,
    assignedGREmail: null,
  });

  // Only Boy #1 retains CR listener; the other 25 boys stop listening immediately
  assert.equal(secABoys[0].isCrLive(), true, 'Assigned CR boy_a_1 must keep CR listener active');
  for (let i = 1; i < 26; i++) {
    assert.equal(secABoys[i].isCrLive(), false, `Unassigned boy_a_${i + 1} CR listener must stop`);
    assert.equal(secABoys[i].crDetachCount, 1);
  }
  // Girls in Section A and all students in Section B remain completely unaffected
  assert.equal(secAGirls.filter((g) => g.isGrLive()).length, 26);
  assert.equal(secAGirls.filter((g) => g.isCrLive()).length, 0);
  assert.equal(secBBoys.filter((b) => b.isCrLive()).length, 2);
  assert.equal(secBGirls.filter((g) => g.isGrLive()).length, 2);

  // Step 3: Assign Girl #1 as GR of Section A
  emitSection('sec_a', {
    assignedCRUid: 'boy_a_1',
    assignedCREmail: 'boya1@awkum.edu.pk',
    assignedGRUid: 'girl_a_1',
    assignedGREmail: 'girla1@awkum.edu.pk',
  });

  // Only Girl #1 retains GR listener; the other 25 girls stop listening immediately
  assert.equal(secAGirls[0].isGrLive(), true, 'Assigned GR girl_a_1 must keep GR listener active');
  for (let i = 1; i < 26; i++) {
    assert.equal(secAGirls[i].isGrLive(), false, `Unassigned girl_a_${i + 1} GR listener must stop`);
    assert.equal(secAGirls[i].grDetachCount, 1);
  }
  // Section B students remain unaffected
  assert.equal(secBBoys.filter((b) => b.isCrLive()).length, 2);
  assert.equal(secBGirls.filter((g) => g.isGrLive()).length, 2);

  // Step 4: Revoke CR in Section A -> All 26 boys in Section A reactivate CR listeners; girls stay paused because GR is still active
  emitSection('sec_a', {
    assignedCRUid: null,
    assignedCREmail: null,
    assignedGRUid: 'girl_a_1',
    assignedGREmail: 'girla1@awkum.edu.pk',
  });

  assert.equal(secABoys.filter((b) => b.isCrLive()).length, 26, 'All 26 boys must reactivate CR listeners after CR revocation');
  assert.equal(secABoys.filter((b) => b.isGrLive()).length, 0);
  assert.equal(secAGirls[0].isGrLive(), true);
  assert.equal(secAGirls.slice(1).filter((g) => g.isGrLive()).length, 0, 'Other 25 girls remain disabled while GR is still active');

  // Step 5: Revoke GR in Section A -> All 26 girls in Section A reactivate GR listeners
  emitSection('sec_a', {
    assignedCRUid: null,
    assignedCREmail: null,
    assignedGRUid: null,
    assignedGREmail: null,
  });

  assert.equal(secAGirls.filter((g) => g.isGrLive()).length, 26, 'All 26 girls must reactivate GR listeners after GR revocation');
  assert.equal(secAGirls.filter((g) => g.isCrLive()).length, 0);

  // Cleanup all controllers
  for (const h of [...secABoys, ...secAGirls, ...secBBoys, ...secBGirls]) {
    h.controller.dispose();
    assert.equal(h.isCrLive(), false);
    assert.equal(h.isGrLive(), false);
  }
  assert.equal(sectionBus.get('sec_a')?.size, 0);
  assert.equal(sectionBus.get('sec_b')?.size, 0);
});

test('Late profile hydration, section transfer, and teacher/admin promotion dynamically adapt listeners without premature startup reads', () => {
  let currentUser: AdminUser = {
    id: 'u_late',
    uid: 'u_late',
    name: 'Late Student',
    email: 'late@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registeredDate: '2026-09-01',
    department: 'SE',
  };

  let crLive = false;
  let grLive = false;
  let crStarts = 0;
  let grStarts = 0;
  let watchedHistory: string[] = [];

  const sectionPayloads: Record<string, SectionRepAssignmentSnapshot> = {
    sec_filled: { assignedCRUid: 'someone_else', assignedCREmail: 'other@awkum.edu.pk' },
    sec_open: { assignedCRUid: null, assignedCREmail: null },
  };

  const ctrl = createSectionRepListenerController({
    getUser: () => currentUser,
    getAuthUid: () => currentUser.uid,
    initialProfileReady: false,
    subscribeSection: (sectionId, onData) => {
      watchedHistory.push(sectionId);
      onData(sectionPayloads[sectionId] || null);
      return () => {};
    },
    attachCR: () => {
      crStarts += 1;
      crLive = true;
      return () => {
        crLive = false;
      };
    },
    attachGR: () => {
      grStarts += 1;
      grLive = true;
      return () => {
        grLive = false;
      };
    },
  });

  // Frame 0 before users/{uid} resolves: must NOT prematurely start CR/GR listeners
  ctrl.syncWithUser(false);
  assert.equal(crStarts, 0);
  assert.equal(grStarts, 0);

  // Profile arrives: male student in sec_filled (CR already assigned) -> must subscribe to sec_filled and NEVER start CR listener!
  currentUser = { ...currentUser, gender: 'male', sectionId: 'sec_filled' };
  ctrl.syncWithUser(true);
  assert.deepEqual(watchedHistory, ['sec_filled']);
  assert.equal(crStarts, 0, 'Must avoid even a startup CR listener read when section already has CR');
  assert.equal(crLive, false);
  assert.equal(grLive, false);

  // Student transfers to sec_open (no CR assigned) -> must switch section listener and start CR listener!
  currentUser = { ...currentUser, sectionId: 'sec_open' };
  ctrl.syncWithUser(true);
  assert.deepEqual(watchedHistory, ['sec_filled', 'sec_open']);
  assert.equal(crStarts, 1);
  assert.equal(crLive, true);
  assert.equal(grLive, false);

  // Promoted to teacher -> must detach CR and section listeners immediately
  currentUser = { ...currentUser, role: 'teacher', roles: ['teacher'], teacherStatus: 'active' };
  ctrl.syncWithUser(true);
  assert.equal(crLive, false);
  assert.equal(grLive, false);
  assert.equal(ctrl.getState().watchedSectionId, null);

  ctrl.dispose();
});

test('resolveSectionRepListenerEligibility handles email-only section rep match, self-active rep safety, and admin exclusion', () => {
  const emailOnlyCrEligibility = resolveSectionRepListenerEligibility(
    {
      uid: 'u_boy_email_cr',
      email: 'BoyCR@awkum.edu.pk',
      gender: 'male',
      role: 'student',
      isCR: false,
      crStatus: 'none',
      isGR: false,
      grStatus: 'none',
    },
    { assignedCREmail: 'boycr@awkum.edu.pk', assignedCRUid: null }
  );
  assert.equal(emailOnlyCrEligibility.crEligible, true);
  assert.equal(emailOnlyCrEligibility.grEligible, false);

  const otherGirlWhenEmailGrAssigned = resolveSectionRepListenerEligibility(
    {
      uid: 'u_girl_2',
      email: 'girl2@awkum.edu.pk',
      gender: 'female',
      role: 'student',
      isCR: false,
      crStatus: 'none',
      isGR: false,
      grStatus: 'none',
    },
    { assignedGREmail: 'girl1@awkum.edu.pk', assignedGRUid: null }
  );
  assert.equal(otherGirlWhenEmailGrAssigned.crEligible, false);
  assert.equal(otherGirlWhenEmailGrAssigned.grEligible, false);

  const activeCrDuringRace = resolveSectionRepListenerEligibility(
    {
      uid: 'u_old_cr',
      email: 'oldcr@awkum.edu.pk',
      gender: 'male',
      role: 'cr',
      isCR: true,
      crStatus: 'active',
      isGR: false,
      grStatus: 'none',
    },
    { assignedCRUid: 'u_new_cr' }
  );
  assert.equal(activeCrDuringRace.crEligible, true, 'Active CR retains listener until local revocation settles');

  const adminEligibility = resolveSectionRepListenerEligibility(
    {
      uid: 'u_admin',
      email: 'hasnainbuilds724656@gmail.com',
      gender: 'male',
      role: 'master_admin',
    },
    null
  );
  assert.equal(adminEligibility.crEligible, false);
  assert.equal(adminEligibility.grEligible, false);
});
