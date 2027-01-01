import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMasterAdminAuthorization } from '../../server/masterAdminAuth';

const caller = { uid: 'admin-a', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'fixture' };
const record = { uid: caller.uid, role: 'master_admin', status: 'active' };

for (const [label, doc] of Object.entries({
  missing: null,
  incomplete: { role: 'master_admin' },
  revoked: { ...record, status: 'revoked' },
  mismatched: { ...record, uid: 'admin-b' },
})) {
  test('Admin access fails closed when the record is ' + label, async () => {
    const result = await evaluateMasterAdminAuthorization({
      caller,
      getDoc: async name => name === 'admins' ? doc : record,
    });
    assert.equal(result.allowed, false);
  });
}

test('Strict admin checks require a verified token and an authoritative record', async () => {
  for (const emailVerified of [undefined, false, true]) {
    const result = await evaluateMasterAdminAuthorization({
      caller: { ...caller, emailVerified },
      getDoc: async () => record,
    });
    assert.equal(result.allowed, emailVerified === true);
  }
});

test('Admin record read failures deny access even with a matching profile', async () => {
  const result = await evaluateMasterAdminAuthorization({
    caller,
    getDoc: async name => {
      if (name === 'admins') throw new Error('Unavailable');
      return record;
    },
  });
  assert.equal(result.allowed, false);
});
