/**
 * Authoritative Server-Side Web Push Notification Router & Dispatcher for AWKUM ClassHub
 *
 * Mounted at `/api/push` in `server.ts`.
 * Supports:
 * - GET  /api/push/vapid-public-key      (returns public VAPID key)
 * - GET  /api/push/subscription-status   (privacy-safe status of caller's saved subscriptions)
 * - POST /api/push/subscribe             (persists user's browser PushSubscription in `pushSubscriptions`)
 * - POST /api/push/unsubscribe           (removes user's PushSubscription)
 * - PUT  /api/push/preferences           (updates user's category preferences in `users` & `pushSubscriptions`)
 * - POST /api/push/test-self             (rate-limited self-only OS push delivery test)
 * - POST /api/push/dispatch              (RBAC-checked Admin/Teacher/CR push dispatch to subscribed devices)
 */

import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import * as webpushModule from 'web-push';

const webpush: typeof webpushModule = (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;
import type {
  InvitationVerifiedCaller,
  TeacherInvitationDbAdapter,
} from './teacherInvitationHandler';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import { evaluateMasterAdminAuthorization, sendSanitizedApiError } from './masterAdminAuth';
import type { PwaNotificationCategory } from '../lib/pwaNotificationService';
import {
  normalizeStudentGender,
  type BroadcastGenderTarget,
  type PwaNotificationPreferences,
} from '../data/adminData';
import {
  resolveAuthoritativeSystemEventRecipients,
  resolveSubscribedDevicesForUids,
  type ResolvedPushDevice,
} from './recipientResolver';

export type PushDbAdapter = TeacherInvitationDbAdapter & {
  deleteDoc?: (collection: string, docId: string, idToken?: string) => Promise<void>;
};
export type PushVerifiedCaller = InvitationVerifiedCaller;

export type PushSendFn = (
  subscription: ResolvedPushDevice['subscription'],
  payloadStr: string,
  options?: { TTL?: number }
) => Promise<{ statusCode?: number } | void>;

export interface PushHandlerOptions {
  authenticate: (req: Request) => Promise<PushVerifiedCaller | null>;
  db: PushDbAdapter;
  now?: () => number;
  sendNotificationFn?: PushSendFn;
  /** Optional per-user rate limit override for POST /api/push/test-self (defaults to 4 / 60s) */
  testSelfRateLimitMax?: number;
  testSelfRateLimitWindowMs?: number;
  /** Optional hook invoked after a user's push subscription or preferences change */
  onSubscriptionChanged?: (info: { uid: string; idToken: string }) => Promise<void> | void;
}

interface VapidKeyBundle {
  publicKey: string;
  privateKey: string;
  subject: string;
  ephemeral: boolean;
}

export type VapidConfigurationState =
  | {
      ok: true;
      bundle: VapidKeyBundle;
    }
  | {
      ok: false;
      code: 'VAPID_NOT_CONFIGURED' | 'VAPID_MISCONFIGURED';
      error: string;
    };

const DEFAULT_VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';

function cleanEnvValue(raw?: string): string {
  return String(raw || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
}

export function isCloudRunPushRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    cleanEnvValue(env.K_SERVICE) ||
      cleanEnvValue(env.K_REVISION) ||
      cleanEnvValue(env.CLOUD_RUN_JOB)
  );
}

export function isProductionPushRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = cleanEnvValue(env.NODE_ENV).toLowerCase();
  if (nodeEnv === 'production') return true;
  if (nodeEnv === 'development' || nodeEnv === 'test') return false;
  return isCloudRunPushRuntime(env);
}

function isPlaceholderEnvValue(val: string): boolean {
  const upper = val.toUpperCase();
  return (
    upper.startsWith('YOUR_') ||
    upper.startsWith('MY_') ||
    upper.startsWith('REPLACE_') ||
    upper.startsWith('CHANGE_ME') ||
    upper.includes('PLACEHOLDER')
  );
}

function isPlausibleVapidKey(val: string, kind: 'public' | 'private'): boolean {
  if (!val || isPlaceholderEnvValue(val)) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(val)) return false;
  if (kind === 'public') {
    if (val.length < 60 || val.length > 140) return false;
    try {
      const unpadded = val.replace(/=+$/, '');
      const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4);
      const decoded = Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      return decoded.length === 65 && decoded[0] === 0x04;
    } catch {
      return false;
    }
  }
  return val.length >= 32 && val.length <= 80;
}

/**
 * Normalizes VAPID_SUBJECT into a valid RFC 8292 `mailto:` or `https:` URL
 * required by `web-push`'s `setVapidDetails(...)`.
 * Accepts bare email addresses (e.g. `user@gmail.com` -> `mailto:user@gmail.com`),
 * bare domains (`example.com` -> `https://example.com`), or already-qualified URLs.
 */
function parseStrictVapidSubject(rawSubject?: string): string | null {
  const cleaned = cleanEnvValue(rawSubject);
  if (!cleaned || isPlaceholderEnvValue(cleaned)) return null;

  let candidate = cleaned;

  if (/^mailto:/i.test(candidate)) {
    const addr = candidate.slice(7).trim();
    if (!addr || !addr.includes('@') || /\s/.test(addr)) {
      return null;
    }
    candidate = `mailto:${addr}`;
  } else if (/^https?:\/\//i.test(candidate)) {
    // Preserve explicit http/https URL for validation below
  } else if (candidate.includes('@') && !/\s/.test(candidate)) {
    candidate = `mailto:${candidate}`;
  } else if (candidate.includes('.') && !/\s/.test(candidate)) {
    candidate = `https://${candidate}`;
  } else {
    return null;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'mailto:' || parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return candidate;
    }
  } catch {
    return null;
  }

  return null;
}

export function normalizeVapidSubject(rawSubject?: string): string {
  return parseStrictVapidSubject(rawSubject) || DEFAULT_VAPID_SUBJECT;
}

let cachedVapidState: VapidConfigurationState | null = null;
let loggedVapidErrorSignature = '';

function logVapidErrorOnce(code: string, message: string): void {
  const sig = `${code}:${message}`;
  if (loggedVapidErrorSignature === sig) return;
  loggedVapidErrorSignature = sig;
  console.error(`[Push Handler] ${code}: ${message}`);
}

export function resetVapidKeyBundleCache(): void {
  cachedVapidState = null;
  loggedVapidErrorSignature = '';
}

export function getVapidConfigurationState(env: NodeJS.ProcessEnv = process.env): VapidConfigurationState {
  if (cachedVapidState && env === process.env) {
    return cachedVapidState;
  }

  const isProd = isProductionPushRuntime(env);
  const envPub = cleanEnvValue(env.VAPID_PUBLIC_KEY);
  const envPriv = cleanEnvValue(env.VAPID_PRIVATE_KEY);
  const rawSubject = cleanEnvValue(env.VAPID_SUBJECT);
  const strictSubject = parseStrictVapidSubject(rawSubject);
  const subject = strictSubject || DEFAULT_VAPID_SUBJECT;

  const cacheIfDefaultEnv = (state: VapidConfigurationState): VapidConfigurationState => {
    if (env === process.env) cachedVapidState = state;
    return state;
  };

  if (envPub || envPriv) {
    if (!envPub || !envPriv) {
      const msg =
        'Both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured together. Ephemeral fallback is disabled.';
      logVapidErrorOnce('VAPID_MISCONFIGURED', msg);
      return cacheIfDefaultEnv({ ok: false, code: 'VAPID_MISCONFIGURED', error: msg });
    }
    if (!isPlausibleVapidKey(envPub, 'public') || !isPlausibleVapidKey(envPriv, 'private')) {
      const msg =
        'Configured VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY is malformed or uses a placeholder value.';
      logVapidErrorOnce('VAPID_MISCONFIGURED', msg);
      return cacheIfDefaultEnv({ ok: false, code: 'VAPID_MISCONFIGURED', error: msg });
    }
    if (isProd && !strictSubject) {
      const msg =
        'Production requires a valid VAPID_SUBJECT environment variable (mailto: or https: URL).';
      logVapidErrorOnce('VAPID_MISCONFIGURED', msg);
      return cacheIfDefaultEnv({ ok: false, code: 'VAPID_MISCONFIGURED', error: msg });
    }

    try {
      webpush.setVapidDetails(subject, envPub, envPriv);
      return cacheIfDefaultEnv({
        ok: true,
        bundle: {
          publicKey: envPub,
          privateKey: envPriv,
          subject,
          ephemeral: false,
        },
      });
    } catch {
      const msg =
        'Failed to initialize Web Push VAPID details from environment variables. Verify VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT.';
      logVapidErrorOnce('VAPID_MISCONFIGURED', msg);
      return cacheIfDefaultEnv({ ok: false, code: 'VAPID_MISCONFIGURED', error: msg });
    }
  }

  // Production / Cloud Run MUST NEVER generate random ephemeral VAPID keys
  if (isProd) {
    const msg =
      'Web Push VAPID environment variables (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT) are missing in production. Push notifications are disabled until persistent keys are configured.';
    logVapidErrorOnce('VAPID_NOT_CONFIGURED', msg);
    return cacheIfDefaultEnv({ ok: false, code: 'VAPID_NOT_CONFIGURED', error: msg });
  }

  // Local non-production development fallback only (when no VAPID env keys are set)
  const generated = webpush.generateVAPIDKeys();
  webpush.setVapidDetails(subject, generated.publicKey, generated.privateKey);
  return cacheIfDefaultEnv({
    ok: true,
    bundle: {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject,
      ephemeral: true,
    },
  });
}

export function getVapidKeyBundle(): VapidKeyBundle {
  const state = getVapidConfigurationState();
  if (!state.ok) {
    const err = new Error(state.error) as Error & { code?: string };
    err.code = state.code;
    throw err;
  }
  return state.bundle;
}

export function isPushVapidConfigured(): boolean {
  const state = getVapidConfigurationState();
  return state.ok && !state.bundle.ephemeral;
}

function hashEndpoint(endpoint: string): string {
  return crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 20);
}

function cleanStr(val: unknown): string {
  return String(val || '').trim();
}

function normalizePrefs(raw: any): PwaNotificationPreferences {
  return {
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    cancellations: raw?.cancellations !== undefined ? Boolean(raw.cancellations) : true,
    assignments: raw?.assignments !== undefined ? Boolean(raw.assignments) : true,
    marks: raw?.marks !== undefined ? Boolean(raw.marks) : true,
    scheduleReminders: raw?.scheduleReminders !== undefined ? Boolean(raw.scheduleReminders) : true,
    attendance: raw?.attendance !== undefined ? Boolean(raw.attendance) : true,
  };
}

function normalizeRoleList(rawRole: unknown, rawRoles: unknown): string[] {
  const list = Array.isArray(rawRoles)
    ? rawRoles.map((r) => cleanStr(r).toLowerCase()).filter(Boolean)
    : [];
  const primary = cleanStr(rawRole).toLowerCase();
  if (primary && !list.includes(primary)) list.push(primary);
  return list.length > 0 ? list : ['student'];
}

function normalizeSectionLabel(raw: unknown): string {
  return cleanStr(raw)
    .toLowerCase()
    .replace(/[·\-_\s]+/g, ' ')
    .trim();
}

export function sanitizeNotificationTargetUrl(rawUrl: unknown): string {
  const clean = cleanStr(rawUrl);
  if (!clean || clean.length > 256) return '/home';
  if (!clean.startsWith('/') || clean.startsWith('//') || clean.includes('\\') || /[\r\n\0]/.test(clean)) {
    return '/home';
  }
  return clean;
}

export interface BroadcastScopeInput {
  db: PushDbAdapter;
  caller: PushVerifiedCaller;
  userDoc: Record<string, any> | null;
  sectionId?: string | null;
  classId?: string | null;
  targetClass?: string | null;
  subjectId?: string | null;
  recipientUids?: string[];
  audienceRoles?: string[];
}

export interface BroadcastScopeResult {
  allowed: boolean;
  statusCode?: number;
  code?: string;
  error?: string;
  roleSummary?: {
    isAdmin: boolean;
    isTeacher: boolean;
    isCR: boolean;
    isGR: boolean;
  };
  effectiveSectionId: string | null;
  effectiveClassId: string | null;
  effectiveTargetClass: string | null;
}

/**
 * Authoritative RBAC & Section/Subject Audience Scope Guard for push & unified broadcasts.
 * - Master Admin: unrestricted.
 * - Active Teacher: restricted strictly to sections/classes of their active subject assignments.
 * - Active CR / GR: restricted strictly to their assigned section/class (and teachers of their section if targeting specific UIDs).
 * - Suspended, revoked, or plain student accounts: rejected with 403.
 */
export async function validateStaffBroadcastScope(
  input: BroadcastScopeInput
): Promise<BroadcastScopeResult> {
  const { db, caller, userDoc } = input;
  const accountStatus = cleanStr(userDoc?.status || 'active').toLowerCase();
  if (userDoc && (accountStatus === 'suspended' || accountStatus === 'deleted' || userDoc.isDeleted === true)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'ACCOUNT_SUSPENDED',
      error: 'Suspended or inactive accounts cannot broadcast notifications.',
      effectiveSectionId: null,
      effectiveClassId: null,
      effectiveTargetClass: null,
    };
  }

  const roles = normalizeRoleList(userDoc?.role, userDoc?.roles);
  const adminVerdict = await evaluateMasterAdminAuthorization({
    caller,
    getDoc: (collection, docId, token) => db.getDoc(collection, docId, token),
  });
  const isAdmin = adminVerdict.allowed;

  const teacherStatus = cleanStr(userDoc?.teacherStatus).toLowerCase();
  const isTeacher =
    Boolean(userDoc) &&
    roles.includes('teacher') &&
    teacherStatus !== 'revoked' &&
    teacherStatus !== 'suspended' &&
    teacherStatus !== 'registration_pending_verification';

  const isCR =
    Boolean(userDoc) &&
    (Boolean(userDoc?.isCR) || cleanStr(userDoc?.crStatus).toLowerCase() === 'active' || roles.includes('cr')) &&
    cleanStr(userDoc?.crStatus).toLowerCase() !== 'revoked';

  const isGR =
    Boolean(userDoc) &&
    (Boolean(userDoc?.isGR) || cleanStr(userDoc?.grStatus).toLowerCase() === 'active' || roles.includes('gr')) &&
    cleanStr(userDoc?.grStatus).toLowerCase() !== 'revoked';

  const reqSectionId = cleanStr(input.sectionId) || null;
  const reqClassId = cleanStr(input.classId) || null;
  const reqTargetClass = cleanStr(input.targetClass) || null;

  if (!isAdmin && !isTeacher && !isCR && !isGR) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_PUSH_DISPATCH',
      error: 'Only Master Admin, active Teachers, CRs, or GRs can broadcast portal notifications.',
      effectiveSectionId: reqSectionId,
      effectiveClassId: reqClassId,
      effectiveTargetClass: reqTargetClass,
    };
  }

  if (isAdmin) {
    return {
      allowed: true,
      roleSummary: { isAdmin: true, isTeacher, isCR, isGR },
      effectiveSectionId: reqSectionId,
      effectiveClassId: reqClassId,
      effectiveTargetClass: reqTargetClass,
    };
  }

  const requestedRoles = Array.isArray(input.audienceRoles)
    ? input.audienceRoles.map((r) => cleanStr(r).toLowerCase()).filter(Boolean)
    : [];
  if (requestedRoles.includes('admin') || requestedRoles.includes('master_admin')) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      error: 'Non-admin staff cannot broadcast to administrative audiences.',
      effectiveSectionId: reqSectionId,
      effectiveClassId: reqClassId,
      effectiveTargetClass: reqTargetClass,
    };
  }

  const explicitUids = Array.isArray(input.recipientUids)
    ? Array.from(new Set(input.recipientUids.map((u) => cleanStr(u)).filter(Boolean)))
    : [];

  // Active Teacher scope validation
  if (isTeacher) {
    const allowedSectionIds = new Set<string>();
    const allowedClassIds = new Set<string>();
    const allowedWholeClassIds = new Set<string>();
    const allowedClassLabels = new Set<string>();
    const allowedSubjectIds = new Set<string>();

    const callerEmail = cleanStr(caller.email || userDoc?.email).toLowerCase();
    const [assignments, subjects] = await Promise.all([
      typeof db.queryDocs === 'function'
        ? db
            .queryDocs(
              'subjectTeacherAssignments',
              [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
              caller.idToken,
              400
            )
            .catch(() => [])
        : db.listDocs('subjectTeacherAssignments', caller.idToken, 400).catch(() => []),
      typeof db.queryDocs === 'function'
        ? db
            .queryDocs(
              'subjects',
              [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
              caller.idToken,
              400
            )
            .catch(() => [])
        : db.listDocs('subjects', caller.idToken, 400).catch(() => []),
    ]);

    for (const a of assignments) {
      const d = a.data || {};
      if (cleanStr(d.status).toLowerCase() !== 'active') continue;
      const matchesTeacher =
        cleanStr(d.teacherUid) === caller.uid ||
        (callerEmail && cleanStr(d.teacherEmail).toLowerCase() === callerEmail);
      if (!matchesTeacher) continue;
      const sec = cleanStr(d.sectionId).toLowerCase();
      const cls = cleanStr(d.classId).toLowerCase();
      if (sec) allowedSectionIds.add(sec);
      if (cls) {
        allowedClassIds.add(cls);
        if (!sec) allowedWholeClassIds.add(cls);
      }
      if (cleanStr(d.assignedClass)) allowedClassLabels.add(normalizeSectionLabel(d.assignedClass));
      if (cleanStr(d.subjectId)) allowedSubjectIds.add(cleanStr(d.subjectId).toLowerCase());
    }

    for (const s of subjects) {
      const d = s.data || {};
      const status = cleanStr(d.status).toLowerCase();
      if (d.isArchived === true || status === 'archived' || status === 'unassigned') continue;
      const matchesTeacher =
        cleanStr(d.teacherUid) === caller.uid ||
        (callerEmail &&
          (cleanStr(d.teacherEmail).toLowerCase() === callerEmail ||
            cleanStr(d.assignedTeacherEmail).toLowerCase() === callerEmail));
      if (!matchesTeacher) continue;
      allowedSubjectIds.add(cleanStr(s.id).toLowerCase());
      const sec = cleanStr(d.sectionId).toLowerCase();
      const cls = cleanStr(d.classId).toLowerCase();
      if (sec) allowedSectionIds.add(sec);
      if (cls) {
        allowedClassIds.add(cls);
        if (!sec) allowedWholeClassIds.add(cls);
      }
      if (cleanStr(d.assignedClass)) allowedClassLabels.add(normalizeSectionLabel(d.assignedClass));
    }

    if (Array.isArray(userDoc?.assignedClasses)) {
      for (const cls of userDoc.assignedClasses) {
        const norm = normalizeSectionLabel(cls);
        if (norm) allowedClassLabels.add(norm);
      }
    }

    const reqSubjectId = cleanStr(input.subjectId).toLowerCase();
    if (reqSubjectId && allowedSubjectIds.size > 0 && !allowedSubjectIds.has(reqSubjectId)) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'Teachers can only broadcast notifications for subjects actively assigned to them.',
        effectiveSectionId: reqSectionId,
        effectiveClassId: reqClassId,
        effectiveTargetClass: reqTargetClass,
      };
    }

    const targetMatchesTeacherScope = (
      secId: string | null,
      clsId: string | null,
      clsLabel: string | null
    ): boolean => {
      if (secId) {
        if (allowedSectionIds.has(secId.toLowerCase())) return true;
        if (clsId && allowedWholeClassIds.has(clsId.toLowerCase())) return true;
        if (allowedSectionIds.size > 0) return false;
      }
      if (clsLabel && allowedClassLabels.has(normalizeSectionLabel(clsLabel))) return true;
      if (
        clsId &&
        (allowedWholeClassIds.has(clsId.toLowerCase()) ||
          allowedClassLabels.has(normalizeSectionLabel(clsId)) ||
          (allowedSectionIds.size === 0 && allowedClassIds.has(clsId.toLowerCase())))
      ) {
        return true;
      }
      return false;
    };

    if (!reqSectionId && !reqClassId && !reqTargetClass && explicitUids.length === 0) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'Teachers must specify an assigned section, class, or in-scope recipients when broadcasting.',
        effectiveSectionId: null,
        effectiveClassId: null,
        effectiveTargetClass: null,
      };
    }

    if (reqSectionId || reqClassId || reqTargetClass) {
      if (!targetMatchesTeacherScope(reqSectionId, reqClassId, reqTargetClass)) {
        return {
          allowed: false,
          statusCode: 403,
          code: 'FORBIDDEN_SCOPE',
          error: 'You are not assigned to teach the requested class or section.',
          effectiveSectionId: reqSectionId,
          effectiveClassId: reqClassId,
          effectiveTargetClass: reqTargetClass,
        };
      }
    }

    if (explicitUids.length > 0) {
      for (const targetUid of explicitUids) {
        if (targetUid === caller.uid) continue;
        const targetUser = await db.getDoc('users', targetUid, caller.idToken).catch(() => null);
        if (!targetUser) {
          return {
            allowed: false,
            statusCode: 403,
            code: 'FORBIDDEN_SCOPE',
            error: 'One or more target recipients are outside your assigned teaching scope.',
            effectiveSectionId: reqSectionId,
            effectiveClassId: reqClassId,
            effectiveTargetClass: reqTargetClass,
          };
        }
        const inScope = targetMatchesTeacherScope(
          cleanStr(targetUser.sectionId) || null,
          cleanStr(targetUser.classId) || null,
          cleanStr(targetUser.assignedClass) || null
        );
        if (!inScope) {
          return {
            allowed: false,
            statusCode: 403,
            code: 'FORBIDDEN_SCOPE',
            error: 'Teachers can only notify students enrolled in their assigned sections.',
            effectiveSectionId: reqSectionId,
            effectiveClassId: reqClassId,
            effectiveTargetClass: reqTargetClass,
          };
        }
      }
    }

    return {
      allowed: true,
      roleSummary: { isAdmin: false, isTeacher: true, isCR, isGR },
      effectiveSectionId: reqSectionId,
      effectiveClassId: reqClassId,
      effectiveTargetClass: reqTargetClass,
    };
  }

  // Active CR / GR scope validation: strictly bound to their assigned section/class
  const repSectionId = cleanStr(userDoc?.sectionId) || null;
  const repClassId = cleanStr(userDoc?.classId) || null;
  const repAssignedClass = cleanStr(userDoc?.assignedClass) || null;

  if (!repSectionId && !repAssignedClass) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      error: 'Representative account has no active section assignment.',
      effectiveSectionId: null,
      effectiveClassId: null,
      effectiveTargetClass: null,
    };
  }

  const matchesRepSection = (
    secId: string | null,
    clsId: string | null,
    clsLabel: string | null
  ): boolean => {
    if (secId && repSectionId) {
      return secId.toLowerCase() === repSectionId.toLowerCase();
    }
    if (clsLabel && repAssignedClass) {
      return normalizeSectionLabel(clsLabel) === normalizeSectionLabel(repAssignedClass);
    }
    if (clsId && repAssignedClass && normalizeSectionLabel(clsId) === normalizeSectionLabel(repAssignedClass)) {
      return true;
    }
    if (clsId && repClassId && !secId && !clsLabel) {
      return clsId.toLowerCase() === repClassId.toLowerCase();
    }
    return false;
  };

  if (reqSectionId || reqTargetClass || (reqClassId && !repSectionId)) {
    if (!matchesRepSection(reqSectionId, reqClassId, reqTargetClass)) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'CR and GR accounts can only broadcast notifications to their own assigned section.',
        effectiveSectionId: reqSectionId,
        effectiveClassId: reqClassId,
        effectiveTargetClass: reqTargetClass,
      };
    }
  }

  if (explicitUids.length > 0) {
    // Allow CR/GR to target classmates in their own section OR teachers actively teaching their section
    const teacherUidsForSection = new Set<string>();
    const [publicOfferings, assignments] = await Promise.all([
      db.listDocs('publicSubjectOfferings', caller.idToken, 400).catch(() => []),
      db.listDocs('subjectTeacherAssignments', caller.idToken, 400).catch(() => []),
    ]);
    for (const o of publicOfferings) {
      const d = o.data || {};
      if (cleanStr(d.status).toLowerCase() !== 'assigned' || d.isArchived === true) continue;
      if (
        matchesRepSection(
          cleanStr(d.sectionId) || null,
          cleanStr(d.classId) || null,
          cleanStr(d.assignedClass) || null
        )
      ) {
        const tUid = cleanStr(d.teacherUid);
        if (tUid) teacherUidsForSection.add(tUid);
      }
    }
    for (const a of assignments) {
      const d = a.data || {};
      if (cleanStr(d.status).toLowerCase() !== 'active') continue;
      if (
        matchesRepSection(
          cleanStr(d.sectionId) || null,
          cleanStr(d.classId) || null,
          cleanStr(d.assignedClass) || null
        )
      ) {
        const tUid = cleanStr(d.teacherUid);
        if (tUid) teacherUidsForSection.add(tUid);
      }
    }

    for (const targetUid of explicitUids) {
      if (targetUid === caller.uid || teacherUidsForSection.has(targetUid)) continue;
      const targetUser = await db.getDoc('users', targetUid, caller.idToken).catch(() => null);
      if (
        !targetUser ||
        !matchesRepSection(
          cleanStr(targetUser.sectionId) || null,
          cleanStr(targetUser.classId) || null,
          cleanStr(targetUser.assignedClass) || null
        )
      ) {
        return {
          allowed: false,
          statusCode: 403,
          code: 'FORBIDDEN_SCOPE',
          error: 'CR and GR accounts cannot target recipients outside their assigned section.',
          effectiveSectionId: repSectionId,
          effectiveClassId: repClassId,
          effectiveTargetClass: repAssignedClass,
        };
      }
    }
  }

  return {
    allowed: true,
    roleSummary: { isAdmin: false, isTeacher: false, isCR, isGR },
    effectiveSectionId: reqSectionId || repSectionId,
    effectiveClassId: reqClassId || repClassId,
    effectiveTargetClass: reqTargetClass || repAssignedClass,
  };
}

export const PUSH_DELIVERY_NOTE =
  'Web Push counts reflect push-service acceptance (HTTP 2xx), not confirmed OS banner display.';

const inFlightDeliveryKeys = new Set<string>();

export function hashOpaqueDeviceId(subscriptionDocId: string): string {
  return crypto.createHash('sha256').update(subscriptionDocId).digest('hex').slice(0, 16);
}

/**
 * Builds a stable, deterministic per-announcement / per-recipient / per-device idempotency key
 * suitable as a Firestore `notificationLogs` document ID.
 */
export function buildDeliveryIdempotencyKey(
  eventOrAnnouncementId: string,
  recipientUid: string,
  subscriptionDocId: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${cleanStr(eventOrAnnouncementId)}|${cleanStr(recipientUid)}|${cleanStr(subscriptionDocId)}`)
    .digest('hex')
    .slice(0, 32);
  return `nlog_${digest}`;
}

export interface PushDispatchResult {
  sent: number;
  pushAcceptedByService: number;
  removed: number;
  failed: number;
  skippedDuplicate: number;
  recipientCount: number;
  deviceAttemptedCount: number;
  remainingDeviceCount: number;
  stoppedEarly: boolean;
  deliveryNote: string;
}

/**
 * Authoritative Web Push dispatcher.
 * - NEVER trusts cached role, classId, sectionId, isCR, or isGR metadata in `pushSubscriptions`.
 * - Resolves eligible UIDs from authoritative Firestore collections when `recipientUids` is not already resolved.
 * - Loads ALL valid subscribed devices per UID via chunked 30-UID `IN` queries.
 * - Enforces persistent per-(event/announcement, recipientUid, device) idempotency in `notificationLogs`.
 * - Supports bounded concurrency, per-tick device batch limits, and wall-clock deadlines for resumable cron batches.
 * - Handles partial failures safely and cleans expired 404/410 subscriptions without failing the campaign.
 * - NEVER logs or returns subscription endpoints, `p256dh`, or `auth` keys.
 */
export async function sendPushToMatchingSubscribers(params: {
  db: PushDbAdapter;
  idToken: string;
  category: PwaNotificationCategory;
  title: string;
  body: string;
  url?: string;
  eventId?: string;
  eventType?: string;
  senderUid?: string | null;
  isAdmin?: boolean;
  audienceRoles?: string[];
  targetGender?: BroadcastGenderTarget;
  classId?: string | null;
  sectionId?: string | null;
  targetClass?: string | null;
  recipientUids?: string[];
  usersByUid?: Map<string, Record<string, any>>;
  excludeUid?: string;
  nowMs?: number;
  pushExpiresAtMs?: number;
  onSubscriptionRemoved?: (uid: string) => void;
  maxDevices?: number;
  deadlineMs?: number;
  concurrency?: number;
  sendNotificationFn?: PushSendFn;
}): Promise<PushDispatchResult> {
  const vapidState = getVapidConfigurationState();
  if (!vapidState.ok && !params.sendNotificationFn) {
    console.warn(
      `[AWKUM Push] Skipping Web Push dispatch (eventType=${cleanStr(params.eventType) || params.category}, code=${vapidState.code})`
    );
    return {
      sent: 0,
      pushAcceptedByService: 0,
      removed: 0,
      failed: 0,
      skippedDuplicate: 0,
      recipientCount: 0,
      deviceAttemptedCount: 0,
      remainingDeviceCount: 0,
      stoppedEarly: false,
      deliveryNote: PUSH_DELIVERY_NOTE,
    };
  }

  const excludeUid = cleanStr(params.excludeUid);
  let eligibleUids: string[] = [];

  if (Array.isArray(params.recipientUids)) {
    eligibleUids = Array.from(
      new Set(
        params.recipientUids
          .map((u) => cleanStr(u))
          .filter((u) => Boolean(u) && (!excludeUid || u !== excludeUid))
      )
    );
  } else {
    const resolved = await resolveAuthoritativeSystemEventRecipients({
      db: params.db,
      idToken: params.idToken,
      isAdmin: params.isAdmin,
      category: params.category,
      classId: params.classId,
      sectionId: params.sectionId,
      targetClass: params.targetClass,
      audienceRoles: params.audienceRoles,
      targetGender: params.targetGender,
      excludeUid,
    });
    eligibleUids = resolved.map((r) => r.uid);
  }

  if (eligibleUids.length === 0) {
    return {
      sent: 0,
      pushAcceptedByService: 0,
      removed: 0,
      failed: 0,
      skippedDuplicate: 0,
      recipientCount: 0,
      deviceAttemptedCount: 0,
      remainingDeviceCount: 0,
      stoppedEarly: false,
      deliveryNote: PUSH_DELIVERY_NOTE,
    };
  }

  const devices = await resolveSubscribedDevicesForUids({
    db: params.db,
    idToken: params.idToken,
    uids: eligibleUids,
    category: params.category,
    usersByUid: params.usersByUid,
  });

  if (devices.length === 0) {
    console.info(
      `[AWKUM Push] Web Push dispatch skipped: 0 active subscribed devices for ${eligibleUids.length} eligible recipient(s) (eventType=${cleanStr(params.eventType) || params.category}, category=${params.category}).`
    );
    return {
      sent: 0,
      pushAcceptedByService: 0,
      removed: 0,
      failed: 0,
      skippedDuplicate: 0,
      recipientCount: eligibleUids.length,
      deviceAttemptedCount: 0,
      remainingDeviceCount: 0,
      stoppedEarly: false,
      deliveryNote: PUSH_DELIVERY_NOTE,
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const eventId = cleanStr(params.eventId) || `evt_${nowMs}`;
  const eventType = cleanStr(params.eventType) || params.category;
  const senderUid = cleanStr(params.senderUid) || null;
  const fsCategory = mapPwaCategoryToFirestoreCategory(params.category);

  const payloadStr = JSON.stringify({
    title: params.title,
    body: params.body,
    url: sanitizeNotificationTargetUrl(params.url),
    category: params.category,
    eventId,
    icon: '/pwa-192x192.png',
    badge: '/pwa-badge-96x96.png',
  });

  const sendFn: PushSendFn =
    params.sendNotificationFn ||
    ((sub, body, opts) => webpush.sendNotification(sub as any, body, opts));

  let sent = 0;
  let removed = 0;
  let failed = 0;
  let skippedDuplicate = 0;
  let deviceAttemptedCount = 0;
  let stoppedEarly = false;
  let remainingDeviceCount = 0;

  const concurrency = Math.max(1, Math.min(20, Math.floor(params.concurrency ?? 8)));
  const maxDevices =
    typeof params.maxDevices === 'number' && Number.isFinite(params.maxDevices) && params.maxDevices > 0
      ? Math.floor(params.maxDevices)
      : Number.MAX_SAFE_INTEGER;
  const deadlineMs =
    typeof params.deadlineMs === 'number' && Number.isFinite(params.deadlineMs)
      ? params.deadlineMs
      : null;

  for (let i = 0; i < devices.length; i += concurrency) {
    if (deviceAttemptedCount >= maxDevices || (deadlineMs !== null && Date.now() >= deadlineMs)) {
      stoppedEarly = true;
      remainingDeviceCount = Math.max(0, devices.length - i);
      break;
    }

    const remainingAllowed = Math.max(1, maxDevices - deviceAttemptedCount);
    const chunk = devices.slice(i, i + Math.min(concurrency, remainingAllowed));
    const chunkEndIndex = i + chunk.length;

    await Promise.all(
      chunk.map(async (device) => {
        const idempotencyKey = buildDeliveryIdempotencyKey(
          eventId,
          device.uid,
          device.subscriptionDocId
        );

        if (inFlightDeliveryKeys.has(idempotencyKey)) {
          skippedDuplicate += 1;
          return;
        }
        inFlightDeliveryKeys.add(idempotencyKey);

        try {
          const existingLog = await params.db
            .getDoc('notificationLogs', idempotencyKey, params.idToken)
            .catch(() => null);

          if (
            existingLog &&
            (existingLog.status === 'accepted_by_push_service' ||
              existingLog.status === 'sent' ||
              existingLog.status === 'expired_subscription_removed')
          ) {
            skippedDuplicate += 1;
            return;
          }

          deviceAttemptedCount += 1;
          const prevAttempts = Number(existingLog?.attempts || 0);
          const createdAt = cleanStr(existingLog?.createdAt) || nowIso;
          const opaqueDeviceId = hashOpaqueDeviceId(device.subscriptionDocId);

          try {
            const sendRes = await sendFn(device.subscription, payloadStr, {
              // Bound offline retention so phones do not receive stale class reminders.
              TTL: params.pushExpiresAtMs == null
                ? 60 * 60 * 12
                : Math.max(0, Math.min(43200, Math.floor((params.pushExpiresAtMs - nowMs) / 1000))),
            });
            const statusCode = Number((sendRes as any)?.statusCode || 201);
            sent += 1;
            await params.db
              .setDoc(
                'notificationLogs',
                idempotencyKey,
                {
                  id: idempotencyKey,
                  idempotencyKey,
                  eventId,
                  eventType,
                  senderUid,
                  recipientUid: device.uid,
                  deviceId: opaqueDeviceId,
                  category: fsCategory,
                  channel: 'web_push',
                  status: 'accepted_by_push_service',
                  httpStatusCode: statusCode,
                  attempts: prevAttempts + 1,
                  errorCode: null,
                  createdAt,
                  updatedAt: nowIso,
                },
                params.idToken
              )
              .catch(() => {});
          } catch (err: any) {
            const statusCode = Number(err?.statusCode || 0);
            if (statusCode === 404 || statusCode === 410) {
              removed += 1;
              params.onSubscriptionRemoved?.(device.uid);
              if (params.db.deleteDoc) {
                await params.db
                  .deleteDoc('pushSubscriptions', device.subscriptionDocId, params.idToken)
                  .catch(() => {});
              } else {
                const subDoc = await params.db
                  .getDoc('pushSubscriptions', device.subscriptionDocId, params.idToken)
                  .catch(() => null);
                if (subDoc) {
                  await params.db
                    .setDoc(
                      'pushSubscriptions',
                      device.subscriptionDocId,
                      {
                        ...subDoc,
                        preferences: { ...normalizePrefs(subDoc.preferences), enabled: false },
                        expiredAt: nowIso,
                      },
                      params.idToken
                    )
                    .catch(() => {});
                }
              }
              await params.db
                .setDoc(
                  'notificationLogs',
                  idempotencyKey,
                  {
                    id: idempotencyKey,
                    idempotencyKey,
                    eventId,
                    eventType,
                    senderUid,
                    recipientUid: device.uid,
                    deviceId: opaqueDeviceId,
                    category: fsCategory,
                    channel: 'web_push',
                    status: 'expired_subscription_removed',
                    httpStatusCode: statusCode,
                    attempts: prevAttempts + 1,
                    errorCode: 'SUBSCRIPTION_EXPIRED',
                    createdAt,
                    updatedAt: nowIso,
                  },
                  params.idToken
                )
                .catch(() => {});
            } else {
              failed += 1;
              await params.db
                .setDoc(
                  'notificationLogs',
                  idempotencyKey,
                  {
                    id: idempotencyKey,
                    idempotencyKey,
                    eventId,
                    eventType,
                    senderUid,
                    recipientUid: device.uid,
                    deviceId: opaqueDeviceId,
                    category: fsCategory,
                    channel: 'web_push',
                    status: 'failed',
                    httpStatusCode: statusCode || null,
                    attempts: prevAttempts + 1,
                    errorCode: cleanStr(err?.code) || (statusCode ? `HTTP_${statusCode}` : 'PUSH_SEND_FAILED'),
                    createdAt,
                    updatedAt: nowIso,
                  },
                  params.idToken
                )
                .catch(() => {});
            }
          }
        } finally {
          inFlightDeliveryKeys.delete(idempotencyKey);
        }
      })
    );

    if (chunkEndIndex < devices.length && (deviceAttemptedCount >= maxDevices || (deadlineMs !== null && Date.now() >= deadlineMs))) {
      stoppedEarly = true;
      remainingDeviceCount = Math.max(0, devices.length - chunkEndIndex);
      break;
    }

    // Advance by actual chunk length when capped by remainingAllowed
    if (chunk.length < concurrency) {
      i = chunkEndIndex - concurrency;
    }
  }

  console.info(
    `[AWKUM Push] Dispatch summary (eventType=${eventType}, category=${params.category}, eligibleRecipients=${eligibleUids.length}, matchedDevices=${devices.length}, attempted=${deviceAttemptedCount}, acceptedByService=${sent}, failed=${failed}, expiredRemoved=${removed}, skippedDuplicate=${skippedDuplicate}).`
  );

  return {
    sent,
    pushAcceptedByService: sent,
    removed,
    failed,
    skippedDuplicate,
    recipientCount: eligibleUids.length,
    deviceAttemptedCount,
    remainingDeviceCount,
    stoppedEarly,
    deliveryNote: PUSH_DELIVERY_NOTE,
  };
}

export function mapPwaCategoryToFirestoreCategory(
  category: PwaNotificationCategory
): 'assignment' | 'material' | 'schedule' | 'attendance' | 'marks' | 'system' {
  switch (category) {
    case 'assignments':
      return 'assignment';
    case 'marks':
      return 'marks';
    case 'attendance':
      return 'attendance';
    case 'cancellations':
    case 'scheduleReminders':
    default:
      return 'schedule';
  }
}

export interface DirectNotificationRecipient {
  uid: string;
  email?: string;
  role?: string;
}

/**
 * Deterministically writes in-app `notifications` documents for each recipient UID
 * (idempotently skipping already-created docs on retries) and dispatches matching Web Push alerts.
 * Non-fatal on individual write or device failures.
 */
export async function fanOutNotificationsAndPush(params: {
  db: PushDbAdapter;
  idToken: string;
  docIdPrefix: string;
  recipients: DirectNotificationRecipient[];
  category: PwaNotificationCategory;
  eventType: string;
  title: string;
  body: string;
  url?: string;
  eventId?: string;
  senderUid?: string | null;
  nowMs?: number;
  pushExpiresAtMs?: number;
  onSubscriptionRemoved?: (uid: string) => void;
  actionTab?: string;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  usersByUid?: Map<string, Record<string, any>>;
  excludeUid?: string;
  extraFields?: Record<string, any>;
  maxDevices?: number;
  deadlineMs?: number;
  concurrency?: number;
  sendNotificationFn?: PushSendFn;
  /** Optional pre-filtered subset of eligible UIDs known to have active push subscriptions (saves pushSubscriptions queries) */
  pushRecipientUids?: string[];
}): Promise<{
  recipientCount: number;
  inAppSent: number;
  inAppSkippedDuplicate: number;
  inAppFailed: number;
  pushSent: number;
  pushAcceptedByService: number;
  pushRemoved: number;
  pushFailed: number;
  pushSkippedDuplicate: number;
  deviceAttemptedCount: number;
  remainingDeviceCount: number;
  stoppedEarly: boolean;
  deliveryNote: string;
}> {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const fsCategory = mapPwaCategoryToFirestoreCategory(params.category);
  const deduped = new Map<string, DirectNotificationRecipient>();
  for (const r of params.recipients) {
    const uid = cleanStr(r.uid);
    if (!uid || (params.excludeUid && uid === params.excludeUid)) continue;
    if (!deduped.has(uid)) {
      deduped.set(uid, { uid, email: cleanStr(r.email).toLowerCase(), role: cleanStr(r.role) || 'student' });
    }
  }

  let inAppSent = 0;
  let inAppSkippedDuplicate = 0;
  let inAppFailed = 0;
  const recipientList = Array.from(deduped.values());
  const senderUid = cleanStr(params.senderUid) || null;

  const CHUNK_SIZE = 25;
  for (let i = 0; i < recipientList.length; i += CHUNK_SIZE) {
    const chunk = recipientList.slice(i, i + CHUNK_SIZE);
    await Promise.all(
      chunk.map(async (recipient) => {
        const safeUid = recipient.uid.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safePrefix = params.docIdPrefix.replace(/[^a-zA-Z0-9_-]/g, '_');
        const docId = `${safePrefix}_${safeUid}`;
        try {
          const existing = await params.db
            .getDoc('notifications', docId, params.idToken)
            .catch(() => null);
          if (existing) {
            inAppSkippedDuplicate += 1;
            return;
          }
          await params.db.setDoc(
            'notifications',
            docId,
            {
              id: docId,
              idempotencyKey: docId,
              ...(senderUid ? { senderUid } : {}),
              recipientUid: recipient.uid,
              recipientEmail: recipient.email || '',
              recipientRole: recipient.role || 'student',
              category: fsCategory,
              eventType: params.eventType,
              sourceType: params.eventType,
              sourceId: params.eventId || safePrefix,
              title: params.title,
              message: params.body,
              subjectId: params.subjectId || null,
              subjectName: params.subjectName || null,
              subjectCode: params.subjectCode || null,
              classId: params.classId || null,
              sectionId: params.sectionId || null,
              assignedClass: params.assignedClass || null,
              actionTarget: {
                tab:
                  params.actionTab ||
                  (params.url === '/progress'
                    ? 'progress'
                    : params.url === '/assignments'
                      ? 'assignments'
                      : params.url === '/home'
                        ? 'home'
                        : 'schedule'),
                ...(params.subjectId ? { subjectId: params.subjectId } : {}),
              },
              read: false,
              readAt: null,
              timestamp: nowIso,
              createdAt: nowIso,
              updatedAt: nowIso,
              ...(params.extraFields || {}),
            },
            params.idToken
          );
          inAppSent += 1;
        } catch {
          inAppFailed += 1;
        }
      })
    );
  }

  const recipientUidSet = new Set(recipientList.map((r) => r.uid));
  const targetPushUids = Array.isArray(params.pushRecipientUids)
    ? Array.from(
        new Set(
          params.pushRecipientUids
            .map((u) => cleanStr(u))
            .filter((u) => Boolean(u) && recipientUidSet.has(u))
        )
      )
    : recipientList.map((r) => r.uid);

  const pushRes =
    targetPushUids.length === 0
      ? {
          sent: 0,
          pushAcceptedByService: 0,
          removed: 0,
          failed: 0,
          skippedDuplicate: 0,
          recipientCount: recipientList.length,
          deviceAttemptedCount: 0,
          remainingDeviceCount: 0,
          stoppedEarly: false,
          deliveryNote: PUSH_DELIVERY_NOTE,
        }
      : await sendPushToMatchingSubscribers({
          db: params.db,
          idToken: params.idToken,
          category: params.category,
          title: params.title,
          body: params.body.slice(0, 180),
          url: sanitizeNotificationTargetUrl(params.url),
          eventId: params.eventId || params.docIdPrefix,
          eventType: params.eventType,
          senderUid,
          recipientUids: targetPushUids,
          usersByUid: params.usersByUid,
          classId: params.classId || null,
          sectionId: params.sectionId || null,
          targetClass: params.assignedClass || null,
          excludeUid: params.excludeUid,
          nowMs,
          pushExpiresAtMs: params.pushExpiresAtMs,
          onSubscriptionRemoved: params.onSubscriptionRemoved,
          maxDevices: params.maxDevices,
          deadlineMs: params.deadlineMs,
          concurrency: params.concurrency,
          sendNotificationFn: params.sendNotificationFn,
        }).catch((err: any) => {
          console.warn(
            `[AWKUM Push] Fan-out Web Push dispatch error (eventType=${params.eventType}, category=${params.category}, recipients=${recipientList.length}, reason=${cleanStr(err?.code || err?.message || 'PUSH_DISPATCH_ERROR').slice(0, 80)})`
          );
          return {
            sent: 0,
            pushAcceptedByService: 0,
            removed: 0,
            failed: 0,
            skippedDuplicate: 0,
            recipientCount: recipientList.length,
            deviceAttemptedCount: 0,
            remainingDeviceCount: 0,
            stoppedEarly: false,
            deliveryNote: PUSH_DELIVERY_NOTE,
          };
        });

  return {
    recipientCount: recipientList.length,
    inAppSent,
    inAppSkippedDuplicate,
    inAppFailed,
    pushSent: pushRes.sent,
    pushAcceptedByService: pushRes.pushAcceptedByService,
    pushRemoved: pushRes.removed,
    pushFailed: pushRes.failed,
    pushSkippedDuplicate: pushRes.skippedDuplicate,
    deviceAttemptedCount: pushRes.deviceAttemptedCount,
    remainingDeviceCount: pushRes.remainingDeviceCount,
    stoppedEarly: pushRes.stoppedEarly,
    deliveryNote: PUSH_DELIVERY_NOTE,
  };
}

export function createPushNotificationRouter(options: PushHandlerOptions): Router {
  const router = express.Router();
  const { authenticate, db, sendNotificationFn } = options;
  const now = options.now || (() => Date.now());
  const selfTestRateLimitMax =
    typeof options.testSelfRateLimitMax === 'number' && options.testSelfRateLimitMax > 0
      ? Math.floor(options.testSelfRateLimitMax)
      : 4;
  const selfTestRateLimitWindowMs =
    typeof options.testSelfRateLimitWindowMs === 'number' && options.testSelfRateLimitWindowMs > 0
      ? Math.floor(options.testSelfRateLimitWindowMs)
      : 60_000;
  const selfTestTimestampsByUid = new Map<string, number[]>();

  function checkSelfTestRateLimit(uid: string, currentMs: number): { allowed: boolean; retryAfterSeconds: number } {
    const windowStart = currentMs - selfTestRateLimitWindowMs;
    const prev = (selfTestTimestampsByUid.get(uid) || []).filter((ts) => ts > windowStart);
    if (prev.length >= selfTestRateLimitMax) {
      const oldest = prev[0] ?? currentMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + selfTestRateLimitWindowMs - currentMs) / 1000));
      selfTestTimestampsByUid.set(uid, prev);
      return { allowed: false, retryAfterSeconds };
    }
    prev.push(currentMs);
    selfTestTimestampsByUid.set(uid, prev);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async function loadCallerActiveSubscriptions(
    caller: PushVerifiedCaller,
    options?: { deviceKeyHash?: string; allowDirectLookupOnEmptyQuery?: boolean }
  ): Promise<ResolvedPushDevice[]> {
    const deviceKeyHash = sanitizeOpaqueDeviceKeyHash(options?.deviceKeyHash);
    const expectedDocId = deviceKeyHash ? `${caller.uid}_${deviceKeyHash}` : '';

    let rawSubs: Array<{ id: string; data: Record<string, any> }> = [];
    let primaryQueryFailed = false;
    let primaryQueryError: unknown = null;

    if (db.queryDocs) {
      try {
        rawSubs = await db.queryDocs(
          'pushSubscriptions',
          [{ field: 'uid', op: 'EQUAL', value: caller.uid }],
          caller.idToken,
          50
        );
      } catch (queryErr) {
        if (isAdminFirestoreFailure(queryErr)) {
          throw queryErr;
        }
        primaryQueryFailed = true;
        primaryQueryError = queryErr;
      }
    } else {
      primaryQueryFailed = true;
    }

    if (primaryQueryFailed) {
      if (expectedDocId) {
        try {
          const directDoc = await db.getDoc('pushSubscriptions', expectedDocId, caller.idToken);
          rawSubs = directDoc ? [{ id: expectedDocId, data: directDoc }] : [];
        } catch (directErr) {
          if (isAdminFirestoreFailure(directErr)) {
            throw directErr;
          }
          rawSubs = (await db.listDocs('pushSubscriptions', caller.idToken, 200)).filter(
            (d) => cleanStr(d.data?.uid) === caller.uid
          );
        }
      } else {
        try {
          rawSubs = (await db.listDocs('pushSubscriptions', caller.idToken, 200)).filter(
            (d) => cleanStr(d.data?.uid) === caller.uid
          );
        } catch (listErr) {
          if (isAdminFirestoreFailure(listErr)) {
            throw listErr;
          }
          throw primaryQueryError || listErr;
        }
      }
    } else if (
      expectedDocId &&
      !rawSubs.some((r) => r?.id === expectedDocId) &&
      (options?.allowDirectLookupOnEmptyQuery || rawSubs.length > 0)
    ) {
      // Read-after-write consistency: when verifying immediately after subscribe (?afterWrite=1)
      // or when user has other active devices, check the deterministic document ID directly
      // without issuing redundant reads on passive checks that cleanly returned 0 docs.
      try {
        const directDoc = await db.getDoc('pushSubscriptions', expectedDocId, caller.idToken);
        if (directDoc) {
          rawSubs = [...rawSubs, { id: expectedDocId, data: directDoc }];
        }
      } catch (directErr) {
        if (isAdminFirestoreFailure(directErr)) {
          throw directErr;
        }
        // Non-fatal in REST fallback if primary queryDocs already succeeded
      }
    }

    const devices: ResolvedPushDevice[] = [];
    const seenEndpoints = new Set<string>();
    for (const row of rawSubs) {
      const data = row?.data;
      if (!row?.id || !data) continue;
      if (cleanStr(data.uid) !== caller.uid) continue;
      if (data.expiredAt || data.unsubscribedAt) continue;
      const endpoint = cleanStr(data.subscription?.endpoint || data.endpoint);
      const p256dh = cleanStr(data.subscription?.keys?.p256dh);
      const authKey = cleanStr(data.subscription?.keys?.auth);
      if (!endpoint.startsWith('https://') || !p256dh || !authKey) continue;
      if (seenEndpoints.has(endpoint)) continue;
      seenEndpoints.add(endpoint);
      devices.push({
        subscriptionDocId: row.id,
        uid: caller.uid,
        subscription: {
          endpoint,
          expirationTime:
            typeof data.subscription?.expirationTime === 'number' ||
            data.subscription?.expirationTime === null
              ? data.subscription.expirationTime
              : null,
          keys: { p256dh, auth: authKey },
        },
        preferences: normalizePrefs(data.preferences),
      });
    }
    return devices;
  }

  function sanitizeOpaqueDeviceKeyHash(raw: unknown): string {
    const cleaned = cleanStr(raw).toLowerCase();
    return /^[a-f0-9]{12,40}$/.test(cleaned) ? cleaned : '';
  }

  function createPushCorrelationId(): string {
    return `corr_${crypto.randomBytes(4).toString('hex')}`;
  }

  function isAdminFirestoreFailure(err: unknown): boolean {
    return Boolean(err && typeof err === 'object' && (err as any).isAdminFirestoreError === true);
  }

  function getFirestoreErrorKind(err: unknown):
    | 'permission_denied'
    | 'deadline_exceeded'
    | 'unavailable'
    | 'resource_exhausted'
    | 'unauthenticated'
    | 'other' {
    const rawCode = (err as any)?.rawErrorCode ?? (err as any)?.code;
    const fbCode = cleanStr((err as any)?.firebaseErrorCode || rawCode).toUpperCase();
    const msg = cleanStr((err as any)?.message || err).toLowerCase();
    const name = cleanStr((err as any)?.name).toLowerCase();

    if (
      rawCode === 4 ||
      fbCode === '4' ||
      fbCode === 'DEADLINE_EXCEEDED' ||
      fbCode === 'FIRESTORE_TIMEOUT' ||
      name === 'aborterror' ||
      name === 'deadlineexceedederror' ||
      msg.includes('deadline_exceeded') ||
      msg.includes('timed out')
    ) {
      return 'deadline_exceeded';
    }
    if (
      rawCode === 8 ||
      fbCode === '8' ||
      fbCode === 'RESOURCE_EXHAUSTED' ||
      fbCode === 'FIRESTORE_QUOTA_EXHAUSTED' ||
      msg.includes('resource_exhausted') ||
      msg.includes('quota exceeded')
    ) {
      return 'resource_exhausted';
    }
    if (
      rawCode === 14 ||
      fbCode === '14' ||
      fbCode === 'UNAVAILABLE' ||
      fbCode === 'FIRESTORE_UNAVAILABLE' ||
      msg.includes('14 unavailable') ||
      msg.includes('service unavailable') ||
      msg.includes('(503)')
    ) {
      return 'unavailable';
    }
    if (
      rawCode === 16 ||
      fbCode === '16' ||
      fbCode === 'UNAUTHENTICATED' ||
      msg.includes('16 unauthenticated')
    ) {
      return 'unauthenticated';
    }
    if (
      rawCode === 7 ||
      fbCode === '7' ||
      fbCode === 'PERMISSION-DENIED' ||
      fbCode === 'PERMISSION_DENIED' ||
      fbCode === 'ADMIN_FIRESTORE_PERMISSION_DENIED' ||
      msg.includes('(403)') ||
      msg.includes('permission_denied') ||
      msg.includes('missing or insufficient permissions')
    ) {
      return 'permission_denied';
    }
    return 'other';
  }

  function isPermanentOrDailyQuotaError(err: unknown): boolean {
    const fbCode = cleanStr((err as any)?.firebaseErrorCode || (err as any)?.code).toUpperCase();
    const msg = cleanStr((err as any)?.message || err).toLowerCase();
    if (fbCode === 'QUOTA_EXCEEDED_PERMANENT' || fbCode === 'SPARK_QUOTA_EXHAUSTED') {
      return true;
    }
    return (
      msg.includes('daily') ||
      msg.includes('monthly') ||
      msg.includes('billing') ||
      msg.includes('project quota') ||
      msg.includes('spark plan') ||
      msg.includes('free tier') ||
      msg.includes('plan limit') ||
      msg.includes('quota limit reached')
    );
  }

  function isExplicitTransientResourceExhausted(err: unknown): boolean {
    if (isPermanentOrDailyQuotaError(err)) return false;
    if (getFirestoreErrorKind(err) !== 'resource_exhausted') return false;
    const rawHttp = Number((err as any)?.status ?? (err as any)?.statusCode ?? (err as any)?.httpStatus ?? 0);
    const fbCode = cleanStr((err as any)?.firebaseErrorCode || (err as any)?.code).toUpperCase();
    const msg = cleanStr((err as any)?.message || err).toLowerCase();
    if (
      rawHttp === 429 ||
      fbCode === 'RATE_LIMITED' ||
      fbCode === 'TOO_MANY_REQUESTS' ||
      fbCode === 'RESOURCE_EXHAUSTED_RATE_LIMIT'
    ) {
      return true;
    }
    return (
      msg.includes('rate limit') ||
      msg.includes('rate-limit') ||
      msg.includes('ratelimit') ||
      msg.includes('too many requests') ||
      msg.includes('burst') ||
      msg.includes('per minute') ||
      msg.includes('per-minute') ||
      msg.includes('per second') ||
      msg.includes('requests per') ||
      msg.includes('write rate') ||
      msg.includes('read rate') ||
      msg.includes('concurrent') ||
      msg.includes('throttl') ||
      msg.includes('429') ||
      msg.includes('slow down')
    );
  }

  function extractRetryAfterSeconds(err: unknown): number | null {
    const direct = Number(
      (err as any)?.retryAfterSeconds ??
        (err as any)?.retryAfter ??
        (err as any)?.headers?.['retry-after'] ??
        (err as any)?.headers?.['Retry-After']
    );
    if (Number.isFinite(direct) && direct > 0) {
      return Math.min(300, Math.ceil(direct));
    }
    return null;
  }

  function isFirestoreTransientOrTimeoutError(err: unknown): boolean {
    if (isPermanentOrDailyQuotaError(err)) return false;
    const kind = getFirestoreErrorKind(err);
    if (kind === 'permission_denied' || kind === 'unauthenticated') return false;
    if (kind === 'deadline_exceeded' || kind === 'unavailable') return true;
    if (kind === 'resource_exhausted') {
      return isExplicitTransientResourceExhausted(err);
    }
    return false;
  }

  function isFirestorePermissionDeniedError(err: unknown): boolean {
    return getFirestoreErrorKind(err) === 'permission_denied';
  }

  function sanitizePushRouteErrorTag(err: unknown): string {
    const msg = cleanStr((err as any)?.message || (typeof err === 'string' ? err : '') || 'unknown');
    const statusMatch = msg.match(/\((\d{3})\)/);
    const statusTag = statusMatch ? `http_${statusMatch[1]}` : '';
    const kind = getFirestoreErrorKind(err);
    if (kind === 'permission_denied') {
      if (isAdminFirestoreFailure(err)) return 'ADMIN_PERMISSION_DENIED';
      return statusTag ? `PERMISSION_DENIED_${statusTag}` : 'PERMISSION_DENIED';
    }
    if (kind === 'deadline_exceeded') return 'DEADLINE_EXCEEDED';
    if (kind === 'unavailable') return 'UNAVAILABLE';
    if (kind === 'resource_exhausted') return 'RESOURCE_EXHAUSTED';
    if (kind === 'unauthenticated') return 'ADMIN_UNAUTHENTICATED';
    const codeTag = cleanStr((err as any)?.firebaseErrorCode || (err as any)?.code)
      .replace(/[^a-zA-Z0-9_.-]/g, '_')
      .slice(0, 40);
    return [codeTag, statusTag].filter(Boolean).join(':') || cleanStr((err as any)?.name || 'INTERNAL_ERROR').slice(0, 40);
  }

  function classifyPushRouteHttpError(
    err: unknown,
    fallback: {
      code: string;
      message: string;
      rulesDeniedMessage: string;
    }
  ): {
    status: number;
    code: string;
    error: string;
    reasonTag: string;
    retryAfterSeconds?: number;
  } {
    const kind = getFirestoreErrorKind(err);
    const isAdminErr = isAdminFirestoreFailure(err);
    const reasonTag = sanitizePushRouteErrorTag(err);
    const explicitRetryAfter = extractRetryAfterSeconds(err);
    const rawHttp = Number((err as any)?.status ?? (err as any)?.statusCode ?? (err as any)?.httpStatus ?? 0);

    if (isAdminErr) {
      if (kind === 'permission_denied' || kind === 'unauthenticated') {
        return {
          status: 503,
          code: 'ADMIN_FIRESTORE_PERMISSION_DENIED',
          error:
            'Server Firestore Admin SDK access was denied by project IAM permissions. Please retry shortly or contact the administrator.',
          reasonTag,
          retryAfterSeconds: explicitRetryAfter ?? 60,
        };
      }
      if (kind === 'deadline_exceeded') {
        return {
          status: 504,
          code: 'FIRESTORE_TIMEOUT',
          error: 'Firestore timed out while communicating with the database. Please retry.',
          reasonTag,
        };
      }
      if (kind === 'resource_exhausted') {
        return {
          status: rawHttp === 429 ? 429 : 503,
          code: 'FIRESTORE_QUOTA_EXHAUSTED',
          error: 'Firestore service quota is temporarily exhausted. Please retry shortly.',
          reasonTag,
          retryAfterSeconds: explicitRetryAfter ?? 30,
        };
      }
      return {
        status: 503,
        code: 'FIRESTORE_UNAVAILABLE',
        error: 'Firestore service is temporarily unavailable. Please retry shortly.',
        reasonTag,
        retryAfterSeconds: explicitRetryAfter ?? 15,
      };
    }

    if (kind === 'permission_denied') {
      return {
        status: 403,
        code: 'FIRESTORE_RULES_PERMISSION_DENIED',
        error: fallback.rulesDeniedMessage,
        reasonTag,
      };
    }
    if (kind === 'deadline_exceeded') {
      return {
        status: 504,
        code: 'FIRESTORE_TIMEOUT',
        error: 'Firestore timed out while communicating with the database. Please retry.',
        reasonTag,
      };
    }
    if (kind === 'unavailable') {
      return {
        status: 503,
        code: 'FIRESTORE_UNAVAILABLE',
        error: 'Firestore service is temporarily unavailable. Please retry shortly.',
        reasonTag,
        retryAfterSeconds: explicitRetryAfter ?? 15,
      };
    }
    if (kind === 'resource_exhausted') {
      return {
        status: rawHttp === 429 ? 429 : 503,
        code: 'FIRESTORE_QUOTA_EXHAUSTED',
        error: 'Firestore service quota is temporarily exhausted. Please retry shortly.',
        reasonTag,
        retryAfterSeconds: explicitRetryAfter ?? 30,
      };
    }
    return {
      status: 500,
      code: fallback.code,
      error: fallback.message,
      reasonTag,
    };
  }

  const inFlightUserDocPromises = new Map<string, Promise<Record<string, any> | null>>();
  const diagnosticCounters = {
    subscriptionRequestsTotal: 0,
    concurrentSubscriptionRequestsMax: 0,
    activeSubscriptionRequests: 0,
    adminSdkOperationsTotal: 0,
    userDocReadsTotal: 0,
    userDocReadsCoalesced: 0,
    resourceExhaustedCount: 0,
    retryAttemptsCount: 0,
    retrySuccessCount: 0,
    readLatencyMsTotal: 0,
    readLatencyCount: 0,
  };

  async function retryTransientFirestoreOperation<T>(op: () => Promise<T>, maxRetries = 2): Promise<T> {
    let attempt = 0;
    while (true) {
      const startOpMs = Date.now();
      diagnosticCounters.adminSdkOperationsTotal += 1;
      try {
        const res = await op();
        const latency = Date.now() - startOpMs;
        diagnosticCounters.readLatencyMsTotal += latency;
        diagnosticCounters.readLatencyCount += 1;
        if (attempt > 0) {
          diagnosticCounters.retrySuccessCount += 1;
        }
        return res;
      } catch (err: any) {
        const kind = getFirestoreErrorKind(err);
        if (kind === 'resource_exhausted') {
          diagnosticCounters.resourceExhaustedCount += 1;
        }
        const canRetry = isFirestoreTransientOrTimeoutError(err);
        if (canRetry && attempt < maxRetries) {
          attempt += 1;
          diagnosticCounters.retryAttemptsCount += 1;
          const retryAfterSec = extractRetryAfterSeconds(err);
          const backoffMs = retryAfterSec
            ? Math.min(2500, retryAfterSec * 1000)
            : Math.min(2500, Math.floor(150 * Math.pow(2, attempt) + Math.random() * 150));
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        throw err;
      }
    }
  }

  async function loadCallerUserDoc(caller: PushVerifiedCaller): Promise<Record<string, any> | null> {
    diagnosticCounters.userDocReadsTotal += 1;
    const cacheKey = caller.uid;
    if (inFlightUserDocPromises.has(cacheKey)) {
      diagnosticCounters.userDocReadsCoalesced += 1;
      return inFlightUserDocPromises.get(cacheKey)!;
    }

    const promise = (async (): Promise<Record<string, any> | null> => {
      try {
        const byUid = await retryTransientFirestoreOperation(() => db.getDoc('users', caller.uid, caller.idToken));
        if (byUid) return byUid;
        const cleanEmail = cleanStr(caller.email).toLowerCase();
        if (cleanEmail) {
          const emailSlug = cleanEmail.replace(/[@.]/g, '_');
          if (emailSlug) {
            const byEmail = await retryTransientFirestoreOperation(() => db.getDoc('users', emailSlug, caller.idToken));
            if (byEmail) return byEmail;
          }
        }
        return null;
      } finally {
        inFlightUserDocPromises.delete(cacheKey);
      }
    })();

    inFlightUserDocPromises.set(cacheKey, promise);
    return promise;
  }

  function mapSafePushErrorReason(err: any): string {
    const statusCode = Number(err?.statusCode || 0);
    if (statusCode === 404 || statusCode === 410) {
      return 'Push subscription expired or was unregistered by the browser push service. Re-enable notifications on this device.';
    }
    if (statusCode === 401 || statusCode === 403) {
      return 'Push service rejected VAPID authentication. Verify server VAPID configuration and resubscribe this device.';
    }
    if (statusCode === 429) {
      return 'Browser push service rate-limited the request. Please wait a moment and try again.';
    }
    if (statusCode >= 500) {
      return 'Browser push service returned a temporary server error. Please retry shortly.';
    }
    if (statusCode >= 400) {
      return `Browser push service rejected the push request (HTTP ${statusCode}).`;
    }
    return 'Unable to reach the browser push service. Please check server connectivity and try again.';
  }

  // 0. Sanitized Push Diagnostics & Quota Telemetry (Admin Only)
  router.get('/diagnostics', async (req: Request, res: Response) => {
    const correlationId = createPushCorrelationId();
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED', correlationId });
      return;
    }
    const adminVerdict = await evaluateMasterAdminAuthorization({
      caller,
      getDoc: (collection, docId, token) => db.getDoc(collection, docId, token),
    });
    if (!adminVerdict.allowed) {
      res.status(adminVerdict.statusCode).json({
        error: adminVerdict.error || 'Admin access required.',
        code: adminVerdict.code || 'FORBIDDEN_DIAGNOSTICS',
        correlationId,
      });
      return;
    }

    res.json({
      counters: {
        ...diagnosticCounters,
        avgReadLatencyMs: diagnosticCounters.readLatencyCount > 0 ? Math.round(diagnosticCounters.readLatencyMsTotal / diagnosticCounters.readLatencyCount) : 0,
        inFlightUserDocsCoalescingCount: inFlightUserDocPromises.size,
      },
      cloudRun: {
        revision: process.env.K_REVISION || null,
        service: process.env.K_SERVICE || null,
        job: process.env.CLOUD_RUN_JOB || null,
      },
      correlationId,
      timestamp: new Date().toISOString(),
    });
  });

  // 1. Public VAPID Key endpoint (safe public key for browser PushManager; never exposes private key)
  router.get('/vapid-public-key', (_req: Request, res: Response) => {
    const state = getVapidConfigurationState();
    if (!state.ok) {
      res.status(503).json({
        publicKey: '',
        configured: false,
        ephemeral: false,
        error: state.error,
        code: state.code,
      });
      return;
    }
    res.json({
      publicKey: state.bundle.publicKey,
      configured: !state.bundle.ephemeral,
      ephemeral: state.bundle.ephemeral,
    });
  });

  // 1b. Privacy-safe authenticated status check for caller's saved push subscriptions (never returns endpoints or keys)
  router.get('/subscription-status', async (req: Request, res: Response) => {
    const startedMs = Date.now();
    const correlationId = createPushCorrelationId();
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED', correlationId });
      return;
    }

    try {
      const vapidState = getVapidConfigurationState();
      const vapidConfigured = vapidState.ok && (!vapidState.bundle.ephemeral || Boolean(sendNotificationFn));
      const deviceKeyHash = sanitizeOpaqueDeviceKeyHash(req.query?.deviceKeyHash);
      const allowDirectLookupOnEmptyQuery =
        req.query?.afterWrite === '1' || req.query?.afterWrite === 'true';
      const activeDevices = await loadCallerActiveSubscriptions(caller, {
        deviceKeyHash,
        allowDirectLookupOnEmptyQuery,
      });
      const expectedDocId = deviceKeyHash ? `${caller.uid}_${deviceKeyHash}` : '';
      const currentDeviceMatched = expectedDocId
        ? activeDevices.some((d) => d.subscriptionDocId === expectedDocId)
        : false;
      const durationMs = Math.max(0, Date.now() - startedMs);

      if (process.env.NODE_ENV !== 'test') {
        console.info(
          JSON.stringify({
            component: 'push_api',
            event: 'subscription_status_ok',
            correlationId,
            durationMs,
            activeDeviceCount: activeDevices.length,
            currentDeviceMatched,
          })
        );
      }

      res.json({
        subscriptionExists: activeDevices.length > 0,
        activeDeviceCount: activeDevices.length,
        currentDeviceMatched,
        vapidConfigured,
        correlationId,
      });
    } catch (err: any) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const classified = classifyPushRouteHttpError(err, {
        code: 'SUBSCRIPTION_STATUS_ERROR',
        message: 'Failed to check push subscription status.',
        rulesDeniedMessage:
          'Firestore security rules denied push subscription access for this account. Deploy the updated firestore.rules to Firebase project awku-mardan.',
      });
      const effectiveCorrelationId = cleanStr(err?.correlationId) || correlationId;
      console.error(
        JSON.stringify({
          component: 'push_api',
          severity: 'ERROR',
          event: 'subscription_status_failed',
          correlationId: effectiveCorrelationId,
          durationMs,
          httpStatus: classified.status,
          code: classified.code,
          reason: classified.reasonTag,
        })
      );
      if (classified.retryAfterSeconds) {
        res.setHeader('Retry-After', String(classified.retryAfterSeconds));
      }
      res.status(classified.status).json({
        error: classified.error,
        code: classified.code,
        correlationId: effectiveCorrelationId,
        ...(classified.retryAfterSeconds ? { retryAfterSeconds: classified.retryAfterSeconds } : {}),
      });
    }
  });

  // 2. Subscribe authenticated user's browser PushSubscription
  router.post('/subscribe', async (req: Request, res: Response) => {
    const startedMs = Date.now();
    const correlationId = createPushCorrelationId();
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED', correlationId });
      return;
    }

    const subscription = req.body?.subscription;
    const rawEndpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint.trim() : '';
    const p256dh = cleanStr(subscription?.keys?.p256dh);
    const authKey = cleanStr(subscription?.keys?.auth);
    let parsedEndpoint: URL | null = null;
    try {
      parsedEndpoint = rawEndpoint ? new URL(rawEndpoint) : null;
    } catch {
      parsedEndpoint = null;
    }
    if (
      !subscription ||
      !parsedEndpoint ||
      parsedEndpoint.protocol !== 'https:' ||
      rawEndpoint.length > 2048 ||
      !p256dh ||
      p256dh.length > 512 ||
      !authKey ||
      authKey.length > 512
    ) {
      res.status(422).json({
        error: 'Valid HTTPS push subscription with encryption keys is required.',
        code: 'INVALID_SUBSCRIPTION',
        correlationId,
      });
      return;
    }

    try {
      const userDoc = await loadCallerUserDoc(caller);
      const userStatus = cleanStr(userDoc?.status || 'active').toLowerCase();
      if (userDoc && (userStatus === 'suspended' || userStatus === 'deleted' || userDoc.isDeleted === true)) {
        res.status(403).json({
          error: 'Suspended or inactive accounts cannot register push subscriptions.',
          code: 'ACCOUNT_SUSPENDED',
          correlationId,
        });
        return;
      }

      const normalizedEndpoint = parsedEndpoint.toString();
      const deviceKeyHash = hashEndpoint(normalizedEndpoint);
      const docId = `${caller.uid}_${deviceKeyHash}`;
      const nowIso = new Date(now()).toISOString();
      const prefs = normalizePrefs(req.body?.preferences || userDoc?.notificationPreferences);
      const roles = normalizeRoleList(userDoc?.role || 'student', userDoc?.roles).filter(
        (r) => r !== 'master_admin'
      );
      const subscribeAdminVerdict = await evaluateMasterAdminAuthorization({
        caller,
        getDoc: (collection, docId, token) => db.getDoc(collection, docId, token),
      });
      if (subscribeAdminVerdict.allowed) {
        roles.push('master_admin');
      }
      const isActiveGR =
        (Boolean(userDoc?.isGR) || cleanStr(userDoc?.grStatus).toLowerCase() === 'active' || roles.includes('gr')) &&
        cleanStr(userDoc?.grStatus).toLowerCase() !== 'revoked';
      const isActiveCR =
        (Boolean(userDoc?.isCR) || cleanStr(userDoc?.crStatus).toLowerCase() === 'active' || roles.includes('cr')) &&
        cleanStr(userDoc?.crStatus).toLowerCase() !== 'revoked';
      if (isActiveGR && !roles.includes('gr')) roles.push('gr');
      if (isActiveCR && !roles.includes('cr')) roles.push('cr');

      const sanitizedSubscription = {
        endpoint: normalizedEndpoint,
        expirationTime:
          typeof subscription.expirationTime === 'number' || subscription.expirationTime === null
            ? subscription.expirationTime
            : null,
        keys: {
          p256dh,
          auth: authKey,
        },
      };

      await db.setDoc(
        'pushSubscriptions',
        docId,
        {
          id: docId,
          uid: caller.uid,
          email: caller.email,
          endpoint: sanitizedSubscription.endpoint,
          role: cleanStr(userDoc?.role || 'student').toLowerCase(),
          roles,
          gender: cleanStr(userDoc?.gender).toLowerCase() || null,
          isCR: isActiveCR,
          isGR: isActiveGR,
          crStatus: cleanStr(userDoc?.crStatus).toLowerCase() || (isActiveCR ? 'active' : 'none'),
          grStatus: cleanStr(userDoc?.grStatus).toLowerCase() || (isActiveGR ? 'active' : 'none'),
          classId: cleanStr(userDoc?.classId) || null,
          sectionId: cleanStr(userDoc?.sectionId) || null,
          assignedClass: cleanStr(userDoc?.assignedClass) || null,
          subscription: sanitizedSubscription,
          displayMode: cleanStr(req.body?.displayMode) === 'standalone' ? 'standalone' : 'browser',
          preferences: prefs,
          updatedAt: nowIso,
          createdAt: nowIso,
        },
        caller.idToken
      );

      // Enqueue non-critical section-index maintenance AFTER subscription persistence succeeds.
      // Never block the HTTP response on background index maintenance.
      if (options.onSubscriptionChanged) {
        void Promise.resolve(
          options.onSubscriptionChanged({ uid: caller.uid, idToken: caller.idToken })
        ).catch(() => {});
      }

      const durationMs = Math.max(0, Date.now() - startedMs);
      if (process.env.NODE_ENV !== 'test') {
        console.info(
          JSON.stringify({
            component: 'push_api',
            event: 'subscribe_saved',
            correlationId,
            durationMs,
          })
        );
      }

      res.json({
        success: true,
        saved: true,
        id: docId,
        deviceKeyHash,
        preferences: prefs,
        correlationId,
      });
    } catch (err: any) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const classified = classifyPushRouteHttpError(err, {
        code: 'SUBSCRIPTION_SAVE_FAILED',
        message: 'Failed to save push subscription.',
        rulesDeniedMessage:
          'Firestore security rules denied saving push subscription for this account. Deploy the updated firestore.rules to Firebase project awku-mardan.',
      });
      const effectiveCorrelationId = cleanStr(err?.correlationId) || correlationId;
      console.error(
        JSON.stringify({
          component: 'push_api',
          severity: 'ERROR',
          event: 'subscribe_failed',
          correlationId: effectiveCorrelationId,
          durationMs,
          httpStatus: classified.status,
          code: classified.code,
          reason: classified.reasonTag,
        })
      );
      if (classified.retryAfterSeconds) {
        res.setHeader('Retry-After', String(classified.retryAfterSeconds));
      }
      res.status(classified.status).json({
        error: classified.error,
        code: classified.code,
        correlationId: effectiveCorrelationId,
        ...(classified.retryAfterSeconds ? { retryAfterSeconds: classified.retryAfterSeconds } : {}),
      });
    }
  });

  // 3. Unsubscribe browser PushSubscription
  router.post('/unsubscribe', async (req: Request, res: Response) => {
    const startedMs = Date.now();
    const correlationId = createPushCorrelationId();
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED', correlationId });
      return;
    }

    const rawEndpoint = cleanStr(req.body?.endpoint);
    if (!rawEndpoint) {
      res.status(400).json({ error: 'Endpoint is required.', code: 'INVALID_ENDPOINT', correlationId });
      return;
    }

    let endpoint = rawEndpoint;
    try {
      endpoint = new URL(rawEndpoint).toString();
    } catch {
      endpoint = rawEndpoint;
    }

    try {
      const docId = `${caller.uid}_${hashEndpoint(endpoint)}`;
      if (db.deleteDoc) {
        await db.deleteDoc('pushSubscriptions', docId, caller.idToken);
      } else {
        const existing = await db.getDoc('pushSubscriptions', docId, caller.idToken);
        if (existing) {
          await db.setDoc(
            'pushSubscriptions',
            docId,
            {
              ...existing,
              preferences: { ...normalizePrefs(existing.preferences), enabled: false },
              unsubscribedAt: new Date(now()).toISOString(),
            },
            caller.idToken
          );
        }
      }
      if (options.onSubscriptionChanged) {
        void Promise.resolve(
          options.onSubscriptionChanged({ uid: caller.uid, idToken: caller.idToken })
        ).catch(() => {});
      }

      res.json({ success: true, correlationId });
    } catch (err: any) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const classified = classifyPushRouteHttpError(err, {
        code: 'UNSUBSCRIBE_FAILED',
        message: 'Failed to remove push subscription.',
        rulesDeniedMessage:
          'Firestore security rules denied removing push subscription for this account. Deploy the updated firestore.rules to Firebase project awku-mardan.',
      });
      const effectiveCorrelationId = cleanStr(err?.correlationId) || correlationId;
      console.error(
        JSON.stringify({
          component: 'push_api',
          severity: 'ERROR',
          event: 'unsubscribe_failed',
          correlationId: effectiveCorrelationId,
          durationMs,
          httpStatus: classified.status,
          code: classified.code,
          reason: classified.reasonTag,
        })
      );
      if (classified.retryAfterSeconds) {
        res.setHeader('Retry-After', String(classified.retryAfterSeconds));
      }
      res.status(classified.status).json({
        error: classified.error,
        code: classified.code,
        correlationId: effectiveCorrelationId,
        ...(classified.retryAfterSeconds ? { retryAfterSeconds: classified.retryAfterSeconds } : {}),
      });
    }
  });

  // 4. Update user notification category preferences
  router.put('/preferences', async (req: Request, res: Response) => {
    const startedMs = Date.now();
    const correlationId = createPushCorrelationId();
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED', correlationId });
      return;
    }

    const prefs = normalizePrefs(req.body?.preferences);
    const deviceKeyHash = sanitizeOpaqueDeviceKeyHash(req.body?.deviceKeyHash);
    const expectedDocId = deviceKeyHash ? `${caller.uid}_${deviceKeyHash}` : '';
    const nowIso = new Date(now()).toISOString();

    try {
      let existingSubs: Array<{ id: string; data: Record<string, any> }> = [];
      let queryError: unknown = null;
      let listError: unknown = null;
      let queryRanCleanly = false;
      if (db.queryDocs) {
        try {
          existingSubs = await db.queryDocs(
            'pushSubscriptions',
            [{ field: 'uid', op: 'EQUAL', value: caller.uid }],
            caller.idToken,
            20
          );
          queryRanCleanly = true;
        } catch (err) {
          if (isAdminFirestoreFailure(err)) {
            throw err;
          }
          queryError = err;
        }
      }
      if (!queryRanCleanly && expectedDocId) {
        try {
          const directDoc = await db.getDoc('pushSubscriptions', expectedDocId, caller.idToken);
          if (directDoc && cleanStr(directDoc.uid) === caller.uid) {
            existingSubs = [{ id: expectedDocId, data: directDoc }];
          }
        } catch (directErr) {
          if (isAdminFirestoreFailure(directErr)) {
            throw directErr;
          }
          listError = directErr;
        }
      }
      if (!queryRanCleanly && existingSubs.length === 0 && !expectedDocId) {
        try {
          existingSubs = (await db.listDocs('pushSubscriptions', caller.idToken, 100)).filter(
            (d) => cleanStr(d.data?.uid) === caller.uid
          );
        } catch (err) {
          if (isAdminFirestoreFailure(err)) {
            throw err;
          }
          listError = err;
        }
      }
      if (queryRanCleanly && expectedDocId && !existingSubs.some((sub) => sub?.id === expectedDocId)) {
        try {
          const directDoc = await db.getDoc('pushSubscriptions', expectedDocId, caller.idToken);
          if (directDoc && cleanStr(directDoc.uid) === caller.uid) {
            existingSubs = [...existingSubs, { id: expectedDocId, data: directDoc }];
          }
        } catch (directErr) {
          if (isAdminFirestoreFailure(directErr) || isFirestorePermissionDeniedError(directErr)) {
            throw directErr;
          }
        }
      } else if (existingSubs.length === 0 && (listError || (!expectedDocId && queryError))) {
        throw listError || queryError;
      }

      const targetPrefsJson = JSON.stringify(prefs);
      const subsToUpdate = existingSubs.filter(
        (sub) => JSON.stringify(normalizePrefs(sub.data?.preferences)) !== targetPrefsJson
      );

      if (subsToUpdate.length > 0) {
        await Promise.all(
          subsToUpdate.map((sub) =>
            db.setDoc(
              'pushSubscriptions',
              sub.id,
              {
                ...sub.data,
                preferences: prefs,
                updatedAt: nowIso,
              },
              caller.idToken
            )
          )
        );

        if (options.onSubscriptionChanged) {
          void Promise.resolve(
            options.onSubscriptionChanged({ uid: caller.uid, idToken: caller.idToken })
          ).catch(() => {});
        }
      }

      res.json({ success: true, preferences: prefs, correlationId });
    } catch (err: any) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const classified = classifyPushRouteHttpError(err, {
        code: 'PREFERENCES_SYNC_FAILED',
        message: 'Failed to sync notification preferences.',
        rulesDeniedMessage:
          'Firestore security rules denied updating push notification preferences. Deploy the updated firestore.rules to Firebase project awku-mardan.',
      });
      const effectiveCorrelationId = cleanStr(err?.correlationId) || correlationId;
      console.error(
        JSON.stringify({
          component: 'push_api',
          severity: 'ERROR',
          event: 'preferences_failed',
          correlationId: effectiveCorrelationId,
          durationMs,
          httpStatus: classified.status,
          code: classified.code,
          reason: classified.reasonTag,
        })
      );
      if (classified.retryAfterSeconds) {
        res.setHeader('Retry-After', String(classified.retryAfterSeconds));
      }
      res.status(classified.status).json({
        error: classified.error,
        code: classified.code,
        correlationId: effectiveCorrelationId,
        ...(classified.retryAfterSeconds ? { retryAfterSeconds: classified.retryAfterSeconds } : {}),
      });
    }
  });

  // 4b. Safe Self-Test Push Notification (strictly caller's own UID from verified Firebase ID token)
  router.post('/test-self', async (req: Request, res: Response) => {
    const startedMs = Date.now();
    const correlationId = createPushCorrelationId();
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED', correlationId });
      return;
    }

    // Security invariant: never accept arbitrary recipient UIDs, emails, or raw push endpoints from the client
    const bodyObj = req.body && typeof req.body === 'object' ? req.body : {};
    const forbiddenTargetingKeys = [
      'targetUid',
      'uid',
      'recipientUid',
      'recipientUids',
      'targetEmail',
      'endpoint',
      'subscription',
    ];
    for (const forbiddenKey of forbiddenTargetingKeys) {
      if (bodyObj[forbiddenKey] !== undefined && bodyObj[forbiddenKey] !== null && bodyObj[forbiddenKey] !== '') {
        res.status(400).json({
          error: 'Self-test push notifications can only target your own signed-in account.',
          code: 'SELF_TEST_TARGET_FORBIDDEN',
          correlationId,
        });
        return;
      }
    }

    const currentMs = now();
    const rateCheck = checkSelfTestRateLimit(caller.uid, currentMs);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
      res.status(429).json({
        success: false,
        status: 'delivery_failed',
        error: `Too many test push requests. Please wait ${rateCheck.retryAfterSeconds}s and try again.`,
        code: 'RATE_LIMITED',
        retryAfterSeconds: rateCheck.retryAfterSeconds,
        correlationId,
      });
      return;
    }

    try {
      const userDoc = await loadCallerUserDoc(caller);
      const userStatus = cleanStr(userDoc?.status || 'active').toLowerCase();
      if (userDoc && (userStatus === 'suspended' || userStatus === 'deleted' || userDoc.isDeleted === true)) {
        res.status(403).json({
          success: false,
          status: 'delivery_failed',
          error: 'Suspended or inactive accounts cannot send test push notifications.',
          code: 'ACCOUNT_SUSPENDED',
          correlationId,
        });
        return;
      }

      const vapidState = getVapidConfigurationState();
      const vapidConfigured = vapidState.ok && (!vapidState.bundle.ephemeral || Boolean(sendNotificationFn));
      const deviceKeyHash = sanitizeOpaqueDeviceKeyHash(bodyObj.deviceKeyHash);
      const expectedDocId = deviceKeyHash ? `${caller.uid}_${deviceKeyHash}` : '';
      let activeDevices: ResolvedPushDevice[] = [];
      if (expectedDocId) {
        const directDoc = await db.getDoc('pushSubscriptions', expectedDocId, caller.idToken);
        const directEndpoint = cleanStr(directDoc?.subscription?.endpoint || directDoc?.endpoint);
        const directP256dh = cleanStr(directDoc?.subscription?.keys?.p256dh);
        const directAuth = cleanStr(directDoc?.subscription?.keys?.auth);
        if (
          directDoc &&
          cleanStr(directDoc.uid) === caller.uid &&
          !directDoc.expiredAt &&
          !directDoc.unsubscribedAt &&
          directEndpoint.startsWith('https://') &&
          directP256dh &&
          directAuth
        ) {
          activeDevices = [
            {
              subscriptionDocId: expectedDocId,
              uid: caller.uid,
              subscription: {
                endpoint: directEndpoint,
                expirationTime:
                  typeof directDoc.subscription?.expirationTime === 'number' ||
                  directDoc.subscription?.expirationTime === null
                    ? directDoc.subscription.expirationTime
                    : null,
                keys: { p256dh: directP256dh, auth: directAuth },
              },
              preferences: normalizePrefs(directDoc.preferences),
            },
          ];
        }
      }
      if (activeDevices.length === 0) {
        activeDevices = await loadCallerActiveSubscriptions(caller, {
          deviceKeyHash,
          allowDirectLookupOnEmptyQuery: true,
        });
      }

      if (activeDevices.length === 0) {
        res.json({
          success: false,
          status: 'no_subscription',
          targetScope: 'all_user_devices',
          subscriptionExists: false,
          matchedDeviceCount: 0,
          vapidConfigured,
          pushAttempted: false,
          pushAcceptedByService: 0,
          pushFailed: 0,
          pushRemoved: 0,
          failureReason: 'No active push subscription is saved on the server for your account.',
          deliveryNote: PUSH_DELIVERY_NOTE,
        });
        return;
      }

      if (!vapidState.ok && !sendNotificationFn) {
        res.status(503).json({
          success: false,
          status: 'delivery_failed',
          targetScope: 'all_user_devices',
          subscriptionExists: true,
          matchedDeviceCount: activeDevices.length,
          vapidConfigured: false,
          pushAttempted: false,
          pushAcceptedByService: 0,
          pushFailed: 0,
          pushRemoved: 0,
          failureReason: 'Server Web Push VAPID keys are not configured.',
          deliveryNote: PUSH_DELIVERY_NOTE,
          correlationId,
        });
        return;
      }

      const matchedCurrentDevice = expectedDocId
        ? activeDevices.filter((d) => d.subscriptionDocId === expectedDocId)
        : [];
      const targetDevices = matchedCurrentDevice.length > 0 ? matchedCurrentDevice : activeDevices;
      const targetScope: 'current_device' | 'all_user_devices' =
        matchedCurrentDevice.length > 0 ? 'current_device' : 'all_user_devices';

      const eventId = `push_test_${currentMs}_${crypto.randomBytes(3).toString('hex')}`;
      const payloadStr = JSON.stringify({
        title: 'AWKUM ClassHub — Push Test',
        body: 'Your phone is successfully receiving operating-system push notifications.',
        url: '/',
        category: 'scheduleReminders',
        eventType: 'push_self_test',
        eventId,
        icon: '/pwa-192x192.png',
        badge: '/pwa-badge-96x96.png',
        tag: eventId,
      });

      const sendFn: PushSendFn =
        sendNotificationFn ||
        ((sub, body, opts) => webpush.sendNotification(sub as any, body, opts));

      const nowIso = new Date(currentMs).toISOString();
      let pushAcceptedByService = 0;
      let pushFailed = 0;
      let pushRemoved = 0;
      let firstFailureReason: string | null = null;

      await Promise.all(
        targetDevices.map(async (device) => {
          try {
            await sendFn(device.subscription, payloadStr, { TTL: 60 * 5 });
            pushAcceptedByService += 1;
          } catch (err: any) {
            const statusCode = Number(err?.statusCode || 0);
            if (!firstFailureReason) {
              firstFailureReason = mapSafePushErrorReason(err);
            }
            if (statusCode === 404 || statusCode === 410) {
              pushRemoved += 1;
              if (db.deleteDoc) {
                await db.deleteDoc('pushSubscriptions', device.subscriptionDocId, caller.idToken).catch(() => {});
              } else {
                const subDoc = await db.getDoc('pushSubscriptions', device.subscriptionDocId, caller.idToken).catch(() => null);
                if (subDoc) {
                  await db
                    .setDoc(
                      'pushSubscriptions',
                      device.subscriptionDocId,
                      {
                        ...subDoc,
                        preferences: { ...normalizePrefs(subDoc.preferences), enabled: false },
                        expiredAt: nowIso,
                      },
                      caller.idToken
                    )
                    .catch(() => {});
                }
              }
            } else {
              pushFailed += 1;
            }
          }
        })
      );

      const status: 'accepted_by_push_service' | 'no_subscription' | 'delivery_failed' =
        pushAcceptedByService > 0
          ? 'accepted_by_push_service'
          : pushRemoved > 0 && pushFailed === 0
            ? 'no_subscription'
            : 'delivery_failed';

      console.info(
        `[AWKUM Push] Self-test completed (targetScope=${targetScope}, matchedDevices=${targetDevices.length}, acceptedByService=${pushAcceptedByService}, failed=${pushFailed}, expiredRemoved=${pushRemoved}, status=${status}).`
      );

      res.json({
        success: pushAcceptedByService > 0,
        status,
        targetScope,
        subscriptionExists: !(pushRemoved > 0 && pushAcceptedByService === 0 && pushRemoved === activeDevices.length),
        matchedDeviceCount: targetDevices.length,
        vapidConfigured,
        pushAttempted: true,
        pushAcceptedByService,
        pushFailed,
        pushRemoved,
        failureReason: pushAcceptedByService > 0 ? null : firstFailureReason,
        deliveryNote: PUSH_DELIVERY_NOTE,
      });
    } catch (err: any) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const classified = classifyPushRouteHttpError(err, {
        code: 'SELF_TEST_PUSH_ERROR',
        message: 'Temporary server error while testing push delivery.',
        rulesDeniedMessage:
          'Firestore security rules denied reading push subscription for this account. Deploy the updated firestore.rules to Firebase project awku-mardan.',
      });
      const effectiveCorrelationId = cleanStr(err?.correlationId) || correlationId;
      console.error(
        JSON.stringify({
          component: 'push_api',
          severity: 'ERROR',
          event: 'test_self_failed',
          correlationId: effectiveCorrelationId,
          durationMs,
          httpStatus: classified.status,
          code: classified.code,
          reason: classified.reasonTag,
        })
      );
      if (classified.retryAfterSeconds) {
        res.setHeader('Retry-After', String(classified.retryAfterSeconds));
      }
      res.status(classified.status).json({
        success: false,
        status: 'delivery_failed',
        subscriptionExists: false,
        vapidConfigured: getVapidConfigurationState().ok,
        pushAttempted: false,
        pushAcceptedByService: 0,
        pushFailed: 0,
        pushRemoved: 0,
        code: classified.code,
        failureReason: classified.error,
        deliveryNote: PUSH_DELIVERY_NOTE,
        correlationId: effectiveCorrelationId,
        ...(classified.retryAfterSeconds ? { retryAfterSeconds: classified.retryAfterSeconds } : {}),
      });
    }
  });

  // 5. RBAC-validated push broadcast dispatch (Admin / Teacher / CR / GR only)
  router.post('/dispatch', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const category = cleanStr(req.body?.category) as PwaNotificationCategory;
      if (
        ![
          'cancellations',
          'assignments',
          'marks',
          'scheduleReminders',
          'attendance',
        ].includes(category)
      ) {
        res.status(400).json({ error: 'Invalid notification category.', code: 'INVALID_CATEGORY' });
        return;
      }

      const title = cleanStr(req.body?.title).slice(0, 120);
      const body = cleanStr(req.body?.body).slice(0, 260);
      if (!title || !body) {
        res.status(400).json({ error: 'Notification title and body are required.', code: 'INVALID_PAYLOAD' });
        return;
      }

      const rawUrl = cleanStr(req.body?.url);
      if (rawUrl && sanitizeNotificationTargetUrl(rawUrl) !== rawUrl) {
        res.status(400).json({
          error: 'Notification target URL must be a relative in-app path starting with "/".',
          code: 'INVALID_NOTIFICATION_URL',
        });
        return;
      }

      const vapidState = getVapidConfigurationState();
      if (!vapidState.ok && !sendNotificationFn) {
        res.status(503).json({
          error: vapidState.error,
          code: vapidState.code,
        });
        return;
      }

      const rawTargetGender = cleanStr(req.body?.targetGender).toLowerCase();
      const targetGender: BroadcastGenderTarget =
        rawTargetGender === 'male' || rawTargetGender === 'female' ? rawTargetGender : 'all';

      const userDoc = await loadCallerUserDoc(caller);
      const rawAudienceRoles = Array.isArray(req.body?.audienceRoles) ? req.body.audienceRoles : undefined;
      const rawRecipientUids = Array.isArray(req.body?.recipientUids) ? req.body.recipientUids : undefined;

      const eventId = cleanStr(req.body?.eventId) || `evt_${now()}`;

      // Academic system events (assignments, cancellations, marks, attendance, scheduleReminders)
      const scopeVerdict = await validateStaffBroadcastScope({
        db,
        caller,
        userDoc,
        sectionId: req.body?.sectionId || null,
        classId: req.body?.classId || null,
        targetClass: req.body?.targetClass || null,
        subjectId: req.body?.subjectId || null,
        recipientUids: rawRecipientUids,
        audienceRoles: rawAudienceRoles,
      });

      if (!scopeVerdict.allowed) {
        res.status(scopeVerdict.statusCode || 403).json({
          error: scopeVerdict.error || 'Forbidden push dispatch scope.',
          code: scopeVerdict.code || 'FORBIDDEN_PUSH_DISPATCH',
        });
        return;
      }

      const resolvedRecipients = await resolveAuthoritativeSystemEventRecipients({
        db,
        caller,
        idToken: caller.idToken,
        isAdmin: Boolean(scopeVerdict.roleSummary?.isAdmin),
        category,
        classId: scopeVerdict.effectiveClassId,
        sectionId: scopeVerdict.effectiveSectionId,
        targetClass: scopeVerdict.effectiveTargetClass,
        audienceRoles: rawAudienceRoles,
        targetGender,
        explicitRecipientUids: rawRecipientUids,
        excludeUid: caller.uid,
      });

      const result = await sendPushToMatchingSubscribers({
        db,
        idToken: caller.idToken,
        category,
        title,
        body,
        url: sanitizeNotificationTargetUrl(rawUrl || '/home'),
        eventId,
        eventType: cleanStr(req.body?.eventType) || category,
        senderUid: caller.uid,
        recipientUids: resolvedRecipients.map((r) => r.uid),
        classId: scopeVerdict.effectiveClassId,
        sectionId: scopeVerdict.effectiveSectionId,
        targetClass: scopeVerdict.effectiveTargetClass,
        excludeUid: caller.uid,
        nowMs: now(),
        sendNotificationFn,
      });

      res.json({ success: true, ...result });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'push.dispatch',
        fallbackStatus: 500,
        fallbackCode: 'PUSH_DISPATCH_FAILED',
        fallbackMessage: 'Push dispatch failed.',
      });
    }
  });

  return router;
}
