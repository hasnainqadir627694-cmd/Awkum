import { Router, type Request } from 'express';
import type { Auth } from 'firebase-admin/auth';
import { evaluateMasterAdminAuthorization, type MasterAdminVerifiedCaller } from './masterAdminAuth';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';

type Directory = Pick<Auth, 'getUser' | 'getUserByEmail' | 'listUsers' | 'deleteUser'>;

export function accountDirectoryRouter(
  auth: Directory,
  authenticate: (req: Request) => Promise<MasterAdminVerifiedCaller | null>,
  getDoc: Parameters<typeof evaluateMasterAdminAuthorization>[0]['getDoc']
) {
  const router = Router();
  for (const action of ['search-users', 'reconcile-auth', 'delete-auth-user']) {
    const method = action === 'search-users' ? 'get' : 'post';
    router[method]('/' + action, async (req, res) => {
      try {
        const caller = await authenticate(req);
        const verdict = await evaluateMasterAdminAuthorization({ caller, getDoc });
        if (!caller || !verdict.allowed) {
          res.status(verdict.statusCode || 403).json({ error: 'Active master admin required.' });
          return;
        }
        if (action === 'delete-auth-user') {
          const email = String(req.body?.targetEmail || '').trim().toLowerCase();
          const uid = String(req.body?.targetUid || '').trim();
          if (!email.includes('@') || isMasterAdminEmailPolicy(email) || uid === caller.uid) {
            res.status(400).json({ error: 'Invalid or protected account.' });
            return;
          }
          // Resolve the current identity before deleting. Never trust a stale UID alone.
          const target = await auth.getUserByEmail(email);
          if (target.uid === caller.uid || (uid && uid !== 'uid_' + email.replace(/[@.]/g, '_') && target.uid !== uid) ||
              target.customClaims?.admin || target.customClaims?.master_admin ||
              await getDoc('admins', target.uid, caller.idToken)) {
            res.status(409).json({ error: 'Account is protected or its identity changed.' });
            return;
          }
          await auth.deleteUser(target.uid);
          res.json({ success: true, uid: target.uid });
          return;
        }
        const q = String(req.query.q || '').toLowerCase().trim();
        const users = [];
        let pageToken: string | undefined;
        do {
          const page = await auth.listUsers(1000, pageToken);
          for (const user of page.users) {
            if (!user.email || (q && ![user.email, user.displayName, user.uid].some(v => v?.toLowerCase().includes(q)))) continue;
            users.push({ uid: user.uid, email: user.email, name: user.displayName || '',
              emailVerified: user.emailVerified, status: user.disabled ? 'suspended' : 'active' });
          }
          pageToken = page.pageToken;
        } while (pageToken);
        res.json({ success: true, users });
      } catch (error: any) {
        const missing = error?.code === 'auth/user-not-found';
        res.status(missing ? 404 : 503).json({ error: missing
          ? 'Account missing in Firebase Auth. Verify the profile before cleanup.'
          : 'Could not verify the Firebase account directory. Please retry.' });
      }
    });
  }
  return router;
}
