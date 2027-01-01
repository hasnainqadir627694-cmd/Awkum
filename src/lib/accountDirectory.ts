import { apiFetch } from './apiFetch';
import { auth } from './firebase';

export async function directoryRequest(path: string, body?: Record<string, string>) {
  const token = await auth?.currentUser?.getIdToken();
  if (!token) throw new Error('Sign in as an administrator first.');
  const response = await apiFetch('/api/admin/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.success !== true) {
    throw new Error(result?.error || 'Account service unavailable. Check the backend connection.');
  }
  return result as { users?: Array<{ uid: string; email: string; name: string; status: string }>; uid?: string };
}
