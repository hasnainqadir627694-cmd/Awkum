import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearPersistedSharedSnapshots,
  createSharedSubscription,
  resetAllSharedSubscriptions,
  setSharedCacheUserScope,
} from '../firestoreSharedCache';

function createMemoryLocalStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test('off-hours persistence & single fetchOnce: live 6AM-4PM snapshots persist cleanly and post-4PM reloads hydrate + perform 1 deduplicated fetch without opening live listeners', async () => {
  const OriginalDate = Date;
  const originalStorage = (globalThis as any).localStorage;
  const storage = createMemoryLocalStorage();
  (globalThis as any).localStorage = storage;

  class DaytimeDate extends OriginalDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super('2026-12-16T11:15:00');
      } else {
        super(...(args as [any]));
      }
    }
    getHours() {
      return 11;
    }
    getMinutes() {
      return 15;
    }
  }

  class EveningDate extends OriginalDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super('2026-12-16T17:15:00');
      } else {
        super(...(args as [any]));
      }
    }
    getHours() {
      return 17;
    }
    getMinutes() {
      return 15;
    }
  }

  try {
    resetAllSharedSubscriptions({ clearPersisted: true });
    setSharedCacheUserScope('uid-master-admin-secret');

    // 1. Academic hours (11:15 AM): real-time listener attaches and persists latest snapshot
    (globalThis as any).Date = DaytimeDate;
    let dayFactoryCalls = 0;
    let dayFetchOnceCalls = 0;
    const dayReceived: Array<Array<{ id: string; name: string }>> = [];

    const unsubDay = createSharedSubscription<Array<{ id: string; name: string }>>(
      'subjects:all',
      (emit) => {
        dayFactoryCalls += 1;
        emit([
          { id: 'subj_1', name: 'Software Engineering' },
          { id: 'subj_2', name: 'Operating Systems' },
        ]);
        return () => {};
      },
      (rows) => dayReceived.push(rows),
      {
        gracePeriodMs: 0,
        fetchOnce: async () => {
          dayFetchOnceCalls += 1;
          return [];
        },
      }
    );

    assert.equal(dayFactoryCalls, 1, 'Live listener must attach normally during 06:00-16:00');
    assert.equal(dayFetchOnceCalls, 0, 'Off-hours fetchOnce must not run during 06:00-16:00');
    assert.equal(dayReceived.at(-1)?.length, 2);
    unsubDay();

    // Verify raw UID is never written directly in localStorage keys
    const keysDump = JSON.stringify(Object.keys(storage.dump()));
    assert.equal(
      keysDump.includes('uid-master-admin-secret'),
      false,
      'Persisted shared cache keys must hash UID scope rather than writing raw UID'
    );

    // 2. Simulate full browser reload at 5:15 PM (in-memory channels wiped, localStorage retained)
    resetAllSharedSubscriptions({ clearPersisted: false });
    (globalThis as any).Date = EveningDate;

    let eveningFactoryCalls = 0;
    let eveningFetchOnceCalls = 0;
    const overviewUpdates: Array<Array<{ id: string; name: string }>> = [];
    const secondViewUpdates: Array<Array<{ id: string; name: string }>> = [];

    const unsubEvening1 = createSharedSubscription<Array<{ id: string; name: string }>>(
      'subjects:all',
      () => {
        eveningFactoryCalls += 1;
        return () => {};
      },
      (rows) => overviewUpdates.push(rows),
      {
        gracePeriodMs: 0,
        fetchOnce: async () => {
          eveningFetchOnceCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return [
            { id: 'subj_1', name: 'Software Engineering' },
            { id: 'subj_2', name: 'Operating Systems' },
            { id: 'subj_3', name: 'Database Systems' },
          ];
        },
      }
    );

    // Synchronously hydrated from localStorage before async fetch resolves
    assert.equal(eveningFactoryCalls, 0, 'Real-time listener must stay paused after 4:00 PM');
    assert.equal(overviewUpdates.length, 1, 'Persisted snapshot must hydrate synchronously on frame 0');
    assert.equal(overviewUpdates[0].length, 2);

    // Attach a second consumer before fetchOnce finishes (simulates mounting Subjects tab)
    const unsubEvening2 = createSharedSubscription<Array<{ id: string; name: string }>>(
      'subjects:all',
      () => {
        eveningFactoryCalls += 1;
        return () => {};
      },
      (rows) => secondViewUpdates.push(rows),
      {
        gracePeriodMs: 0,
        fetchOnce: async () => {
          eveningFetchOnceCalls += 1;
          return [];
        },
      }
    );

    await new Promise((r) => setTimeout(r, 40));

    assert.equal(eveningFactoryCalls, 0, 'Shared subscription must keep 0 live listeners after 4:00 PM');
    assert.equal(eveningFetchOnceCalls, 1, 'Off-hours one-time fetch must execute only ONCE across views');
    assert.equal(overviewUpdates.at(-1)?.length, 3, 'First consumer must receive updated Firestore subjects');
    assert.equal(secondViewUpdates.at(-1)?.length, 3, 'Second consumer must receive updated Firestore subjects');

    unsubEvening1();
    unsubEvening2();

    // 3. Simulate offline/failing fetchOnce at 5:15 PM after reload -> persisted 3 subjects remain intact
    resetAllSharedSubscriptions({ clearPersisted: false });
    const offlineUpdates: Array<Array<{ id: string; name: string }>> = [];
    const unsubOffline = createSharedSubscription<Array<{ id: string; name: string }>>(
      'subjects:all',
      () => {
        eveningFactoryCalls += 1;
        return () => {};
      },
      (rows) => offlineUpdates.push(rows),
      {
        gracePeriodMs: 0,
        fetchOnce: async () => {
          throw new Error('offline');
        },
      }
    );

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(eveningFactoryCalls, 0);
    assert.equal(offlineUpdates.length, 1, 'Must keep persisted 3 subjects even when offline fetch fails');
    assert.equal(offlineUpdates[0].length, 3);
    unsubOffline();

    // 4. Logout / account switch purges persisted snapshots cleanly
    setSharedCacheUserScope('uid-different-student');
    assert.equal(
      Object.keys(storage.dump()).filter((k) => k.startsWith('awkum_shared_snap_v1::')).length,
      0,
      'Switching accounts must clear persisted shared snapshots'
    );
  } finally {
    clearPersistedSharedSnapshots();
    resetAllSharedSubscriptions({ clearPersisted: true });
    setSharedCacheUserScope(null);
    (globalThis as any).Date = OriginalDate;
    if (originalStorage === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      (globalThis as any).localStorage = originalStorage;
    }
  }
});

test('portal services wire off-hours fetchOnce loaders and guard against INITIAL_USERS-only overwrites', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

  const filesRequiringFetchOnce = [
    'src/lib/authService.ts',
    'src/lib/subjectService.ts',
    'src/lib/classService.ts',
    'src/lib/academicStructureService.ts',
    'src/lib/attendanceService.ts',
    'src/lib/teacherService.ts',
    'src/lib/teacherAlertService.ts',
    'src/lib/classCancellationService.ts',
    'src/lib/scheduleService.ts',
    'src/lib/academicCalendarService.ts',
    'src/components/admin/AssignmentsOverviewView.tsx',
  ];

  for (const rel of filesRequiringFetchOnce) {
    const src = read(rel);
    assert.ok(src.includes('fetchOnce:'), `${rel} must configure off-hours fetchOnce on shared subscriptions`);
  }

  const adminLayoutSrc = read('src/components/admin/AdminLayout.tsx');
  assert.ok(
    adminLayoutSrc.includes('if (live.length > INITIAL_USERS.length) return live;'),
    'AdminLayout must prefer hydrated snapshot over 1-item INITIAL_USERS stub'
  );
  assert.ok(
    adminLayoutSrc.includes('if (liveUsers.length > INITIAL_USERS.length)'),
    'AdminLayout must not overwrite userStats aggregates with an unpopulated INITIAL_USERS stub'
  );
});
