export type MicrophonePermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

export type MicrophoneErrorCode =
  | 'policy_blocked'
  | 'insecure_context'
  | 'permission_granted_but_blocked'
  | 'permission_denied'
  | 'not_found'
  | 'in_use'
  | 'unsupported'
  | 'unknown';

export interface MicrophoneErrorDiagnosis {
  code: MicrophoneErrorCode;
  message: string;
  canOpenStandalone: boolean;
}

export interface ClassifyMicrophoneErrorInput {
  errName?: string;
  errMessage?: string;
  isSecureContext?: boolean;
  policyAllowed?: boolean | null;
  permissionState?: MicrophonePermissionState;
  inIframe?: boolean;
}

export function formatRecordingTime(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

export function selectSupportedAudioMimeType(
  isTypeSupported?: (mimeType: string) => boolean
): string {
  if (typeof isTypeSupported !== 'function') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  for (const candidate of candidates) {
    try {
      if (isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // Continue trying next candidate
    }
  }
  return '';
}

export function detectMicrophonePolicyAllowed(): boolean | null {
  if (typeof document === 'undefined') return null;
  const docAny = document as unknown as {
    permissionsPolicy?: { allowsFeature?: (feature: string) => boolean };
    featurePolicy?: { allowsFeature?: (feature: string) => boolean };
  };
  try {
    if (typeof docAny.permissionsPolicy?.allowsFeature === 'function') {
      return docAny.permissionsPolicy.allowsFeature('microphone');
    }
    if (typeof docAny.featurePolicy?.allowsFeature === 'function') {
      return docAny.featurePolicy.allowsFeature('microphone');
    }
  } catch {
    return null;
  }
  return null;
}

export function isEmbeddedInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export async function queryMicrophonePermissionState(): Promise<MicrophonePermissionState> {
  if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
    return 'unknown';
  }
  try {
    const status = await navigator.permissions.query({
      name: 'microphone' as PermissionName,
    });
    if (status?.state === 'granted' || status?.state === 'denied' || status?.state === 'prompt') {
      return status.state;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function classifyMicrophoneError(
  input: ClassifyMicrophoneErrorInput
): MicrophoneErrorDiagnosis {
  const errName = (input.errName || '').trim();
  const errMessage = (input.errMessage || '').trim();
  const normalizedMsg = errMessage.toLowerCase();
  const inIframe = Boolean(input.inIframe);

  if (input.isSecureContext === false) {
    return {
      code: 'insecure_context',
      message:
        'Voice recording requires a secure HTTPS connection. Please open the portal over HTTPS.',
      canOpenStandalone: false,
    };
  }

  const explicitlyPolicyBlocked =
    input.policyAllowed === false ||
    normalizedMsg.includes('permissions policy') ||
    normalizedMsg.includes('feature policy') ||
    normalizedMsg.includes('disallowed by permissions') ||
    normalizedMsg.includes('not allowed in this document');

  if (explicitlyPolicyBlocked) {
    return {
      code: 'policy_blocked',
      message: inIframe
        ? 'Microphone access is blocked by the embedded preview frame policy even if site permission is enabled. Reload the preview or open the app in a dedicated tab to record voice notes.'
        : 'Microphone access is blocked by a browser Permissions-Policy header for this page.',
      canOpenStandalone: inIframe,
    };
  }

  if (
    errName === 'NotFoundError' ||
    errName === 'DevicesNotFoundError' ||
    normalizedMsg.includes('requested device not found')
  ) {
    return {
      code: 'not_found',
      message:
        'No microphone input device was found. Please connect a microphone or headset and try again.',
      canOpenStandalone: false,
    };
  }

  if (
    errName === 'NotReadableError' ||
    errName === 'TrackStartError' ||
    errName === 'AbortError'
  ) {
    return {
      code: 'in_use',
      message:
        'Your microphone hardware is busy or blocked by another application or OS audio driver. Close other recording apps and try again.',
      canOpenStandalone: false,
    };
  }

  const isPermissionError =
    errName === 'NotAllowedError' ||
    errName === 'PermissionDeniedError' ||
    errName === 'SecurityError' ||
    normalizedMsg.includes('permission denied') ||
    normalizedMsg.includes('permission dismissed') ||
    normalizedMsg.includes('notallowederror');

  if (isPermissionError) {
    if (input.permissionState === 'granted') {
      return {
        code: 'permission_granted_but_blocked',
        message: inIframe
          ? 'Browser site permission is allowed, but microphone capture was blocked by your system privacy settings or the embedded frame. Check OS microphone access for your browser, or open the app in a new tab.'
          : 'Browser site permission is allowed, but your operating system or audio privacy setting blocked microphone capture. Enable microphone access for your browser in System Settings and retry.',
        canOpenStandalone: inIframe,
      };
    }

    if (normalizedMsg.includes('dismissed')) {
      return {
        code: 'permission_denied',
        message:
          'Microphone permission prompt was dismissed. Click Tap to Record and select Allow when prompted.',
        canOpenStandalone: false,
      };
    }

    return {
      code: 'permission_denied',
      message: inIframe
        ? 'Microphone permission was blocked. Ensure microphone access is allowed in browser settings, then reload this page or open in a new tab.'
        : 'Microphone permission is blocked. Please allow microphone access in your browser site settings and reload to record voice notes.',
      canOpenStandalone: inIframe,
    };
  }

  return {
    code: 'unknown',
    message:
      errMessage || 'Unable to access your microphone hardware. Please check audio settings.',
    canOpenStandalone: false,
  };
}

export async function acquireMicrophoneStream(
  mediaDevices: Pick<MediaDevices, 'getUserMedia'>
): Promise<MediaStream> {
  try {
    return await mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err: any) {
    const errName = String(err?.name || '');
    // Fallback to plain `{ audio: true }` only for constraint/type errors so we never
    // trigger a duplicate permission prompt when the error is NotAllowedError.
    if (
      errName === 'OverconstrainedError' ||
      errName === 'ConstraintNotSatisfiedError' ||
      errName === 'TypeError'
    ) {
      return mediaDevices.getUserMedia({ audio: true });
    }
    throw err;
  }
}
