import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  acquireMicrophoneStream,
  classifyMicrophoneError,
  formatRecordingTime,
  selectSupportedAudioMimeType,
} from '../voiceRecorderUtils';

test('metadata.json declares microphone in requestFramePermissions for iframe recording', () => {
  const metadataPath = path.resolve(process.cwd(), 'metadata.json');
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  assert.ok(
    Array.isArray(metadata.requestFramePermissions),
    'requestFramePermissions must be an array'
  );
  assert.ok(
    metadata.requestFramePermissions.includes('microphone'),
    'metadata.json must request microphone frame permission so embedded iframe previews allow getUserMedia'
  );
});

test('classifyMicrophoneError detects embedded Permissions-Policy block even if browser permission is granted', () => {
  const diag = classifyMicrophoneError({
    errName: 'NotAllowedError',
    errMessage: 'Permission denied',
    isSecureContext: true,
    policyAllowed: false,
    permissionState: 'granted',
    inIframe: true,
  });

  assert.equal(diag.code, 'policy_blocked');
  assert.equal(diag.canOpenStandalone, true);
  assert.match(diag.message, /frame policy/i);
});

test('classifyMicrophoneError does not blame browser site settings when permissionState is already granted', () => {
  const diag = classifyMicrophoneError({
    errName: 'NotAllowedError',
    errMessage: 'Permission denied by system',
    isSecureContext: true,
    policyAllowed: true,
    permissionState: 'granted',
    inIframe: true,
  });

  assert.equal(diag.code, 'permission_granted_but_blocked');
  assert.equal(diag.canOpenStandalone, true);
  assert.match(diag.message, /site permission is allowed/i);
  assert.doesNotMatch(diag.message, /allow microphone access in your browser settings/i);
});

test('classifyMicrophoneError handles denied permission, missing device, busy device, and insecure context', () => {
  const denied = classifyMicrophoneError({
    errName: 'NotAllowedError',
    errMessage: 'Permission denied',
    isSecureContext: true,
    policyAllowed: true,
    permissionState: 'denied',
    inIframe: false,
  });
  assert.equal(denied.code, 'permission_denied');
  assert.equal(denied.canOpenStandalone, false);

  const notFound = classifyMicrophoneError({
    errName: 'NotFoundError',
    errMessage: 'Requested device not found',
    isSecureContext: true,
  });
  assert.equal(notFound.code, 'not_found');

  const inUse = classifyMicrophoneError({
    errName: 'NotReadableError',
    errMessage: 'Could not start audio source',
    isSecureContext: true,
  });
  assert.equal(inUse.code, 'in_use');

  const insecure = classifyMicrophoneError({
    errName: 'SecurityError',
    isSecureContext: false,
  });
  assert.equal(insecure.code, 'insecure_context');
});

test('acquireMicrophoneStream falls back to { audio: true } on OverconstrainedError but does not retry on NotAllowedError', async () => {
  const calls: Array<MediaStreamConstraints> = [];
  const fakeStream = { getTracks: () => [] } as unknown as MediaStream;

  const recovered = await acquireMicrophoneStream({
    getUserMedia: async (constraints) => {
      calls.push(constraints || {});
      if (calls.length === 1) {
        const err = new Error('Constraint not satisfied');
        err.name = 'OverconstrainedError';
        throw err;
      }
      return fakeStream;
    },
  });

  assert.equal(recovered, fakeStream);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { audio: true });

  let deniedCalls = 0;
  await assert.rejects(
    () =>
      acquireMicrophoneStream({
        getUserMedia: async () => {
          deniedCalls += 1;
          const err = new Error('Permission denied');
          err.name = 'NotAllowedError';
          throw err;
        },
      }),
    /Permission denied/
  );
  assert.equal(deniedCalls, 1);
});

test('VoiceRecorder isolates Tap to Record button pointer events from hold container and avoids duplicate requests', () => {
  const recorderSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/teacher/VoiceRecorder.tsx'),
    'utf8'
  );
  assert.match(recorderSrc, /isRequestingMicRef/);
  assert.match(recorderSrc, /onPointerDown=\{\(e\) => e\.stopPropagation\(\)\}/);
  assert.doesNotMatch(recorderSrc, /window\.open\s*\(/);
  assert.equal(formatRecordingTime(65), '1:05');
  assert.equal(
    selectSupportedAudioMimeType((mime) => mime === 'audio/mp4'),
    'audio/mp4'
  );
});
