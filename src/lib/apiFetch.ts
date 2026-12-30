const origin = import.meta.env?.VITE_RENDER_API_ORIGIN?.trim() || '';

export function apiTarget(input: RequestInfo | URL, host = origin) {
  if (!host || typeof input !== 'string' || !input.startsWith('/api/')) return input;
  if (!/^https:\/\/[a-z0-9-]+\.onrender\.com\/?$/.test(host)) throw new Error('Invalid Render API origin');
  return new URL(input, host).href;
}

export const apiFetch: typeof fetch = (input, init) => globalThis.fetch(apiTarget(input), init);
