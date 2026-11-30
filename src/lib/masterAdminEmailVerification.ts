import type { AdminUser } from '../data/adminData';

export const MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS = 60;

export const MASTER_ADMIN_VERIFICATION_MESSAGES = {
  initialUnverified: 'Your email is not verified.',
  unverifiedDescription:
    'Your administrator email address is not verified. Verify your email to secure your administrator account and complete the required authentication checks.',
  sending: 'Sending verification email...',
  sentSuccess:
    'Verification email sent successfully. Please check your inbox and spam folder.',
  verifiedSuccess: 'Your administrator email has been successfully verified!',
  verifiedStatus: 'Your administrator email is verified.',
  stillUnverified:
    'Your email is not verified yet. Please open the verification link in your inbox or spam folder, then click "I\'ve Verified My Email" again.',
} as const;

export interface FirebaseVerificationUserLike {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  getIdToken: (forceRefresh?: boolean) => Promise<string>;
}

export type MasterAdminVerificationViewState = 'hidden' | 'unverified' | 'verified';

export interface SendMasterAdminVerificationResult {
  ok: boolean;
  status: 'sent' | 'already_verified' | 'cooldown_active' | 'unauthorized' | 'error';
  message: string;
  cooldownRemainingSeconds: number;
  sentAtMs?: number;
  errorCode?: string;
}

export interface RefreshMasterAdminVerificationResult {
  ok: boolean;
  emailVerified: boolean;
  tokenRefreshed: boolean;
  message: string;
  errorCode?: string;
}

function normalizeEmail(email?: string | null): string {
  return String(email || '').trim().toLowerCase();
}

/**
 * Determines whether the currently authenticated account is an authorized Master Admin
 * eligible to view the Email Verification card inside Admin Panel -> Settings & Security.
 *
 * Strictly rejects students, teachers, CRs, GRs, suspended/deleted accounts,
 * unauthenticated sessions, and mismatched Firebase Auth identities.
 */
export function isAuthorizedMasterAdminForEmailVerification(
  currentUser: Pick<AdminUser, 'uid' | 'email' | 'role' | 'roles' | 'status'> | null | undefined,
  firebaseUser: Pick<FirebaseVerificationUserLike, 'uid' | 'email' | 'emailVerified'> | null | undefined
): boolean {
  if (!currentUser || !firebaseUser) return false;

  const status = String(currentUser.status || '').toLowerCase();
  if (status === 'suspended' || status === 'deleted') {
    return false;
  }

  const primaryRole = String(currentUser.role || '').toLowerCase();
  const roles = Array.isArray(currentUser.roles)
    ? currentUser.roles.map((r) => String(r).toLowerCase())
    : [];
  const hasMasterAdminRole =
    primaryRole === 'master_admin' || roles.includes('master_admin');

  if (!hasMasterAdminRole) {
    return false;
  }

  const firebaseEmail = normalizeEmail(firebaseUser.email);
  const profileEmail = normalizeEmail(currentUser.email);
  if (!firebaseEmail || !firebaseUser.uid) {
    return false;
  }

  // Ensure the active Firebase Auth user matches the signed-in Master Admin profile
  if (profileEmail && firebaseEmail !== profileEmail) {
    return false;
  }

  const profileUid = String(currentUser.uid || '').trim();
  if (profileUid && !profileUid.startsWith('u-') && profileUid !== firebaseUser.uid) {
    return false;
  }

  return true;
}

export function resolveMasterAdminVerificationViewState(
  currentUser: Pick<AdminUser, 'uid' | 'email' | 'role' | 'roles' | 'status'> | null | undefined,
  firebaseUser: Pick<FirebaseVerificationUserLike, 'uid' | 'email' | 'emailVerified'> | null | undefined
): MasterAdminVerificationViewState {
  if (!isAuthorizedMasterAdminForEmailVerification(currentUser, firebaseUser)) {
    return 'hidden';
  }
  return firebaseUser!.emailVerified === true ? 'verified' : 'unverified';
}

export function formatVerificationCooldownMessage(remainingSeconds: number): string {
  const safeSeconds = Math.max(0, Math.ceil(remainingSeconds));
  return `Resend available in ${safeSeconds} ${safeSeconds === 1 ? 'second' : 'seconds'}`;
}

export function getRemainingVerificationCooldownSeconds(
  lastSentAtMs: number | null,
  nowMs: number,
  cooldownSeconds: number = MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS
): number {
  if (lastSentAtMs === null || !Number.isFinite(lastSentAtMs)) return 0;
  const elapsedMs = Math.max(0, nowMs - lastSentAtMs);
  const remainingMs = cooldownSeconds * 1000 - elapsedMs;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 1000);
}

export function mapFirebaseVerificationError(err: unknown): {
  message: string;
  errorCode?: string;
  shouldStartCooldown: boolean;
} {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const rawMessage =
    typeof err === 'object' && err !== null && 'message' in err
      ? String((err as { message?: unknown }).message || '').trim()
      : '';

  switch (code) {
    case 'auth/too-many-requests':
      return {
        message:
          'Too many verification email requests were sent. Please wait before requesting another email.',
        errorCode: code,
        shouldStartCooldown: true,
      };
    case 'auth/network-request-failed':
      return {
        message:
          'Network error while contacting Firebase Authentication. Check your connection and try again.',
        errorCode: code,
        shouldStartCooldown: false,
      };
    case 'auth/user-token-expired':
    case 'auth/invalid-user-token':
    case 'auth/requires-recent-login':
      return {
        message:
          'Your Firebase authentication session needs to be refreshed. Please sign out and sign in again.',
        errorCode: code,
        shouldStartCooldown: false,
      };
    case 'auth/user-disabled':
      return {
        message: 'This Firebase Authentication account has been disabled.',
        errorCode: code,
        shouldStartCooldown: false,
      };
    default:
      return {
        message:
          rawMessage && !rawMessage.toLowerCase().includes('token')
            ? rawMessage
            : 'Unable to complete email verification request right now. Please try again.',
        errorCode: code || undefined,
        shouldStartCooldown: false,
      };
  }
}

/**
 * Sends a Firebase Authentication email verification link strictly to the currently
 * authenticated Master Admin's Firebase Auth account, protected by a 60-second cooldown.
 */
export async function sendMasterAdminVerificationEmail<
  TUser extends FirebaseVerificationUserLike
>(params: {
  currentUser: Pick<AdminUser, 'uid' | 'email' | 'role' | 'roles' | 'status'> | null | undefined;
  firebaseUser: TUser | null | undefined;
  sendEmailVerificationFn: (user: TUser) => Promise<void>;
  lastSentAtMs: number | null;
  nowMs?: number;
  cooldownSeconds?: number;
}): Promise<SendMasterAdminVerificationResult> {
  const nowMs = params.nowMs ?? Date.now();
  const cooldownSeconds =
    params.cooldownSeconds ?? MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS;

  if (!isAuthorizedMasterAdminForEmailVerification(params.currentUser, params.firebaseUser)) {
    return {
      ok: false,
      status: 'unauthorized',
      message:
        'Only the currently signed-in Master Administrator can request administrator email verification.',
      cooldownRemainingSeconds: 0,
    };
  }

  const firebaseUser = params.firebaseUser!;
  if (firebaseUser.emailVerified === true) {
    return {
      ok: true,
      status: 'already_verified',
      message: MASTER_ADMIN_VERIFICATION_MESSAGES.verifiedStatus,
      cooldownRemainingSeconds: 0,
    };
  }

  const remaining = getRemainingVerificationCooldownSeconds(
    params.lastSentAtMs,
    nowMs,
    cooldownSeconds
  );
  if (remaining > 0) {
    return {
      ok: false,
      status: 'cooldown_active',
      message: formatVerificationCooldownMessage(remaining),
      cooldownRemainingSeconds: remaining,
    };
  }

  try {
    await params.sendEmailVerificationFn(firebaseUser);
    return {
      ok: true,
      status: 'sent',
      message: MASTER_ADMIN_VERIFICATION_MESSAGES.sentSuccess,
      cooldownRemainingSeconds: cooldownSeconds,
      sentAtMs: nowMs,
    };
  } catch (err) {
    const mapped = mapFirebaseVerificationError(err);
    return {
      ok: false,
      status: 'error',
      message: mapped.message,
      cooldownRemainingSeconds: mapped.shouldStartCooldown ? cooldownSeconds : 0,
      sentAtMs: mapped.shouldStartCooldown ? nowMs : undefined,
      errorCode: mapped.errorCode,
    };
  }
}

/**
 * Reloads the currently authenticated Master Admin's Firebase Auth user record,
 * checks the refreshed emailVerified flag, and force-refreshes the Firebase ID token
 * only after Firebase confirms emailVerified === true.
 */
export async function refreshMasterAdminEmailVerificationStatus<
  TUser extends FirebaseVerificationUserLike
>(params: {
  currentUser: Pick<AdminUser, 'uid' | 'email' | 'role' | 'roles' | 'status'> | null | undefined;
  firebaseUser: TUser | null | undefined;
  reloadFn: (user: TUser) => Promise<void>;
}): Promise<RefreshMasterAdminVerificationResult> {
  if (!isAuthorizedMasterAdminForEmailVerification(params.currentUser, params.firebaseUser)) {
    return {
      ok: false,
      emailVerified: false,
      tokenRefreshed: false,
      message:
        'Only the currently signed-in Master Administrator can refresh administrator email verification status.',
    };
  }

  const firebaseUser = params.firebaseUser!;
  try {
    await params.reloadFn(firebaseUser);

    if (firebaseUser.emailVerified === true) {
      await firebaseUser.getIdToken(true);
      return {
        ok: true,
        emailVerified: true,
        tokenRefreshed: true,
        message: MASTER_ADMIN_VERIFICATION_MESSAGES.verifiedSuccess,
      };
    }

    return {
      ok: true,
      emailVerified: false,
      tokenRefreshed: false,
      message: MASTER_ADMIN_VERIFICATION_MESSAGES.stillUnverified,
    };
  } catch (err) {
    const mapped = mapFirebaseVerificationError(err);
    return {
      ok: false,
      emailVerified: Boolean(firebaseUser.emailVerified),
      tokenRefreshed: false,
      message: mapped.message,
      errorCode: mapped.errorCode,
    };
  }
}
