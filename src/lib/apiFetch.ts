const aiStudioOrigin = 'https://awkumclass.ai.studio';
const firebaseHosted = typeof location !== 'undefined' &&
  ['awku-mardan.web.app', 'awku-mardan.firebaseapp.com'].includes(location.hostname);
const origin = firebaseHosted ? aiStudioOrigin : import.meta.env?.VITE_RENDER_API_ORIGIN?.trim() || '';

export function apiTarget(input: RequestInfo | URL, host = origin) {
  if (!host || typeof input !== 'string' || !input.startsWith('/api/')) return input;
  if (host !== aiStudioOrigin && !/^https:\/\/[a-z0-9-]+\.onrender\.com\/?$/.test(host)) throw new Error('Invalid API origin');
  return new URL(input, host).href;
}

export const apiFetch: typeof fetch = (input, init) => globalThis.fetch(apiTarget(input), init);
