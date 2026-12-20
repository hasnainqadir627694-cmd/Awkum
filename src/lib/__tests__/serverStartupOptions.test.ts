import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveServerListenOptions } from '../../../server';

test('resolveServerListenOptions prefers explicit --port and --host CLI flags over container PORT=8080', () => {
  const opts = resolveServerListenOptions(
    ['--port', '3000', '--host', '0.0.0.0'],
    { PORT: '8080', NODE_ENV: 'development' } as NodeJS.ProcessEnv
  );
  assert.deepEqual(opts, { port: 3000, host: '0.0.0.0' });
});

test('resolveServerListenOptions supports equals-style --port=3099 --host=127.0.0.1 flags', () => {
  const opts = resolveServerListenOptions(
    ['--port=3099', '--host=127.0.0.1'],
    { PORT: '8080' } as NodeJS.ProcessEnv
  );
  assert.deepEqual(opts, { port: 3099, host: '127.0.0.1' });
});

test('resolveServerListenOptions falls back to env.PORT (Cloud Run production) and default 3000', () => {
  assert.deepEqual(
    resolveServerListenOptions([], { PORT: '8080' } as NodeJS.ProcessEnv),
    { port: 8080, host: '0.0.0.0' }
  );
  assert.deepEqual(
    resolveServerListenOptions([], {} as NodeJS.ProcessEnv),
    { port: 3000, host: '0.0.0.0' }
  );
});

test('resolveServerListenOptions ignores invalid CLI ports and falls back safely', () => {
  assert.deepEqual(
    resolveServerListenOptions(['--port', 'abc', '--port', '99999'], { PORT: '8080' } as NodeJS.ProcessEnv),
    { port: 8080, host: '0.0.0.0' }
  );
});
