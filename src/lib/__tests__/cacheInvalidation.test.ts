import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSharedSubscription, getCachedOrFetch, invalidateSharedCache,
  invalidateSharedChannels, resetAllSharedSubscriptions,
} from '../firestoreSharedCache';

test.afterEach(() => resetAllSharedSubscriptions());

test('invalidating a pending read prevents stale results from replacing the refresh', async () => {
  let finish!: (v: string) => void;
  const pending = getCachedOrFetch('roster:1', () => new Promise<string>(r => { finish = r; }));
  await Promise.resolve();
  invalidateSharedCache('roster:');
  const refresh = getCachedOrFetch('roster:1', async () => 'new');
  finish('old');
  await pending;
  assert.equal(await refresh, 'new');
  assert.equal(await getCachedOrFetch('roster:1', async () => 'miss'), 'new');
});

test('channel refresh ignores a late initial snapshot', async () => {
  let finish!: (v: string) => void;
  let reads = 0;
  const seen: string[] = [];
  const stop = createSharedSubscription<string>('roster', () => () => {}, value => seen.push(value), {
    mode: 'cached_ttl', persistSnapshot: false, gracePeriodMs: 0,
    fetchOnce: () => ++reads === 1 ? new Promise<string>(r => { finish = r; }) : Promise.resolve('new'),
  });
  await Promise.resolve();
  invalidateSharedChannels('roster');
  await new Promise<void>(resolve => setImmediate(resolve));
  finish('old');
  await new Promise<void>(resolve => setImmediate(resolve));
  stop();
  assert.deepEqual(seen, ['new']);
});
