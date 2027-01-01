import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { accountDirectoryRouter } from '../../server/accountDirectory';

test('Directory checks all five portal roles, redacts private fields and refuses mismatched deletions', async () => {
  const app = express();
  const removed: string[] = [];
  const user = { uid: 'target', email: 'target@example.test', passwordHash: 'private' };
  const directory = {
    listUsers: async () => ({ users: [user] }),
    getUserByEmail: async () => user,
    deleteUser: async (uid: string) => { removed.push(uid); },
  };
  app.use(express.json(), accountDirectoryRouter(directory as any,
    async req => req.headers.authorization ? {
      uid: 'actor', emailVerified: true, idToken: 'fixture',
      email: req.headers.authorization === 'admin' ? 'hasnainbuilds724656@gmail.com' : 'user@example.test',
    } : null,
    async (_, uid) => uid === 'actor' ? { uid, role: 'master_admin', status: 'active' } : null));
  const server = app.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as any).port;
  try {
    for (const role of ['student','teacher','cr','gr','admin']) {
      const response = await fetch(origin + '/search-users', { headers: { authorization: role } });
      assert.equal(response.status, role === 'admin' ? 200 : 403);
      assert.ok(!(await response.text()).includes('passwordHash'));
    }
    const remove = (uid: string) => fetch(origin + '/delete-auth-user', {
      method: 'POST', headers: { authorization: 'admin', 'content-type': 'application/json' },
      body: JSON.stringify({targetEmail:user.email, targetUid:uid}),
    });
    assert.equal((await remove('wrong')).status, 409);
    assert.equal((await remove(user.uid)).status, 200);
    assert.deepEqual(removed, ['target']);
  } finally { server.close(); }
});
