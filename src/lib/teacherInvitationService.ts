import { apiFetch as fetch } from './apiFetch';
import { db, auth } from './firebase';
import {
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  addDoc,
  query,
  where,
  limit,
  onSnapshot,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { createSharedSubscription } from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import { createUserWithEmailAndPassword, sendEmailVerification, signInWithEmailAndPassword } from 'firebase/auth';
import { MASTER_ADMIN_EMAIL } from './authService';
import { updateSubjectInCache } from './subjectService';
import {
  DEFAULT_INSTITUTION_NAME,
  INVITATION_CODE_ALPHABET,
  INVITATION_PASSWORD_ALPHABET,
  InvitationMetadataPreview,
  areInvitationCredentialsDistinct,
  buildAssignmentScopeKey,
  computeEffectiveInvitationStatus,
  isStandardInvitationCode,
  isStandardInvitationPassword,
  isTeacherEligibleToRedeem,
  normalizeEmail,
  normalizeInvitationCode,
  parseClassAndSection,
} from './multiSubjectTeachingPolicy';
import type { AdminUser, InvitationRedemptionRecord, SubjectInvitation } from '../data/adminData';

export type { SubjectInvitation } from '../data/adminData';

function isMasterAdminActor(adminEmail?: string): boolean {
  const cleanAdmin = (adminEmail || '').trim().toLowerCase();
  if (!cleanAdmin || cleanAdmin !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    return false;
  }
  const currentAuthEmail = auth?.currentUser?.email?.trim().toLowerCase();
  if (currentAuthEmail && currentAuthEmail !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    return false;
  }
  return true;
}

async function getOptionalAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const currentUser = auth?.currentUser;
  if (currentUser) {
    try {
      const token = await currentUser.getIdToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {
      // Proceed without token when guest verifies pre-signup
    }
  }
  return headers;
}

async function requireAuthHeaders(): Promise<{ headers: Record<string, string> } | { error: string }> {
  const currentUser = auth?.currentUser;
  if (!currentUser) {
    return { error: 'Authenticated Firebase session required for this operation.' };
  }
  try {
    const token = await currentUser.getIdToken();
    if (!token) {
      return { error: 'Unable to retrieve Firebase ID token.' };
    }
    return {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    };
  } catch (err: any) {
    return { error: err?.message || 'Failed to authenticate session token.' };
  }
}

const FALLBACK_CODE_ALPHABET = INVITATION_CODE_ALPHABET;
const FALLBACK_PASS_ALPHABET = INVITATION_PASSWORD_ALPHABET;

function secureWebRandomChars(length: number, alphabet: string): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('Cryptographic random generator is unavailable in this browser.');
  }
  const maxByte = Math.floor(256 / alphabet.length) * alphabet.length;
  let out = '';
  while (out.length < length) {
    const buf = new Uint8Array(length * 2);
    cryptoObj.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i++) {
      const byte = buf[i];
      if (byte < maxByte) {
        out += alphabet[byte % alphabet.length];
      }
    }
  }
  return out;
}

async function sha256HexWeb(input: string): Promise<string> {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (!cryptoObj?.subtle) {
    throw new Error('WebCrypto SHA-256 digest is unavailable.');
  }
  const encoded = new TextEncoder().encode(input);
  const digest = await cryptoObj.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function buildFallbackInvitationCode(_subjectCodeOrName?: string): string {
  const raw = secureWebRandomChars(8, FALLBACK_CODE_ALPHABET);
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function buildFallbackInvitationPassword(): string {
  for (let attempt = 0; attempt < 64; attempt++) {
    const raw = secureWebRandomChars(9, FALLBACK_PASS_ALPHABET);
    const candidate = `${raw.slice(0, 3)}-${raw.slice(3, 6)}-${raw.slice(6, 9)}`;
    if (isStandardInvitationPassword(candidate)) {
      return candidate;
    }
  }
  const upperChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lowerChars = 'abcdefghjkmnpqrstuvwxyz';
  const digitChars = '23456789';
  const chars = [
    secureWebRandomChars(1, upperChars),
    secureWebRandomChars(1, lowerChars),
    secureWebRandomChars(1, digitChars),
    ...secureWebRandomChars(6, FALLBACK_PASS_ALPHABET).split(''),
  ];
  const cryptoObj = globalThis.crypto;
  for (let i = chars.length - 1; i > 0; i--) {
    const randArr = new Uint32Array(1);
    cryptoObj.getRandomValues(randArr);
    const j = randArr[0] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  const raw = chars.join('');
  return `${raw.slice(0, 3)}-${raw.slice(3, 6)}-${raw.slice(6, 9)}`;
}

interface ParsedApiResponse {
  ok: boolean;
  status: number;
  isJson: boolean;
  isBackendUnavailable: boolean;
  contentType: string;
  data: Record<string, any>;
}

async function parseApiResponse(res: Response): Promise<ParsedApiResponse> {
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    rawText = '';
  }

  const trimmed = rawText.trim();
  const looksLikeHtml = contentType.includes('text/html') || trimmed.startsWith('<');
  if (trimmed && !looksLikeHtml) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return {
          ok: res.ok,
          status: res.status,
          isJson: true,
          isBackendUnavailable: false,
          contentType,
          data: parsed as Record<string, any>,
        };
      }
    } catch {
      // fall through as non-JSON response
    }
  }

  const isBackendUnavailable =
    looksLikeHtml || res.status === 404 || res.status === 405 || res.status === 502 || res.status === 503;

  return {
    ok: false,
    status: res.status,
    isJson: false,
    isBackendUnavailable,
    contentType,
    data: {},
  };
}

function sanitizeFirestoreWritePayload(obj: Record<string, any>): Record<string, any> {
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

/**
 * Validates and normalizes phone numbers to standard E.164 format (+923001234567).
 * Accepts Pakistani formats (03001234567, 0300-1234567, +92 300 1234567, 923001234567)
 * and international formats.
 */
export function normalizeWhatsAppNumber(phone: string): { valid: boolean; normalized: string; error?: string } {
  if (!phone || typeof phone !== 'string') {
    return { valid: false, normalized: '', error: 'WhatsApp phone number is required.' };
  }

  let cleaned = phone.replace(/[\s\-\(\)\.]/g, '').trim();

  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }

  if (/^03\d{9}$/.test(cleaned)) {
    cleaned = '+92' + cleaned.slice(1);
  }

  if (/^923\d{9}$/.test(cleaned)) {
    cleaned = '+' + cleaned;
  }

  if (!cleaned.startsWith('+')) {
    if (/^3\d{9}$/.test(cleaned)) {
      cleaned = '+92' + cleaned;
    } else {
      cleaned = '+' + cleaned;
    }
  }

  const e164Regex = /^\+[1-9]\d{8,14}$/;
  if (!e164Regex.test(cleaned)) {
    return {
      valid: false,
      normalized: cleaned,
      error: 'Please enter a valid WhatsApp phone number (e.g. 03001234567 or +923001234567).',
    };
  }

  return { valid: true, normalized: cleaned };
}

// In-memory session cache (never persists secrets to localStorage/Firestore; holds one-time newly created passwords for immediate UI copy only)
let invitationsCache: SubjectInvitation[] = [];
const oneTimeCreatedPasswords = new Map<string, string>();
const invitationSubscribers = new Set<(invitations: SubjectInvitation[]) => void>();

function notifySubscribers() {
  const current = [...invitationsCache];
  invitationSubscribers.forEach((cb) => {
    try {
      cb(current);
    } catch {
      // ignore subscriber render error
    }
  });
}

export function normalizeInvitationData(id: string, data: any): SubjectInvitation {
  let createdAtIso = new Date().toISOString();
  const rawCreated = data?.createdAt;
  if (typeof rawCreated === 'string') {
    const trimmed = rawCreated.trim();
    if (trimmed && !trimmed.toLowerCase().includes('invalid') && trimmed !== 'NaN') {
      const d = new Date(trimmed);
      if (!isNaN(d.getTime())) createdAtIso = d.toISOString();
    }
  } else if (typeof rawCreated?.toDate === 'function') {
    try {
      const d = rawCreated.toDate();
      if (!isNaN(d.getTime())) createdAtIso = d.toISOString();
    } catch {
      // fallback to default ISO
    }
  } else if (typeof rawCreated?.seconds === 'number') {
    createdAtIso = new Date(rawCreated.seconds * 1000).toISOString();
  } else if (typeof rawCreated?._seconds === 'number') {
    createdAtIso = new Date(rawCreated._seconds * 1000).toISOString();
  } else if (typeof rawCreated === 'number') {
    const ms = rawCreated < 10000000000 ? rawCreated * 1000 : rawCreated;
    const d = new Date(ms);
    if (!isNaN(d.getTime())) createdAtIso = d.toISOString();
  }

  const resolvedId = id || data?.id || `inv_${Date.now()}`;
  const oneTimePass = oneTimeCreatedPasswords.get(resolvedId);

  return {
    ...data,
    id: resolvedId,
    createdAt: createdAtIso,
    invitationPassword: oneTimePass || undefined,
  };
}

async function createInvitationViaFirestoreFallback(payload: {
  subjectId: string;
  sectionSubjectOfferingId?: string;
  adminEmail: string;
  subjectName?: string;
  subjectCode?: string;
  creditHours?: number;
  assignedClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  institutionId?: string;
  institutionName?: string;
  expiresAt?: string | null;
  maxUses?: number;
  boundTeacherEmail?: string | null;
  revokePreviousUnused?: boolean;
}): Promise<{
  success: boolean;
  invitationId?: string;
  invitationCode?: string;
  invitationPassword?: string;
  invitation?: SubjectInvitation;
  subjectId?: string;
  subjectName?: string;
  subjectCode?: string;
  error?: string;
}> {
  if (!db || !auth?.currentUser) {
    return {
      success: false,
      error: 'Invitation API route unavailable and Firebase session is not active.',
    };
  }

  const cleanSubjId = payload.subjectId.trim();
  const parsedMaxUses =
    payload.maxUses === undefined || payload.maxUses === null ? 1 : Number(payload.maxUses);
  if (!Number.isInteger(parsedMaxUses) || parsedMaxUses < 1 || parsedMaxUses > 50) {
    return { success: false, error: 'maxUses must be a whole number between 1 and 50.' };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let cleanExpiresAt: string | null = null;
  if (payload.expiresAt) {
    const expMs = Date.parse(String(payload.expiresAt));
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { success: false, error: 'Expiration date/time must be in the future.' };
    }
    cleanExpiresAt = new Date(expMs).toISOString();
  }

  const cleanBoundEmail = payload.boundTeacherEmail
    ? normalizeEmail(String(payload.boundTeacherEmail))
    : null;
  if (cleanBoundEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanBoundEmail)) {
    return { success: false, error: 'Invalid boundTeacherEmail format.' };
  }

  try {
    const subjSnap = await getDoc(doc(db, 'subjects', cleanSubjId));
    if (!subjSnap.exists()) {
      return { success: false, error: 'Target subject not found in Firestore.' };
    }
    const subjectDoc = subjSnap.data() || {};
    if (
      subjectDoc.isArchived === true ||
      String(subjectDoc.status || '').trim().toLowerCase() === 'archived' ||
      String(subjectDoc.offeringStatus || '').trim().toLowerCase() === 'archived'
    ) {
      return { success: false, error: 'Target subject is archived.' };
    }

    const reqClassId = payload.classId ? String(payload.classId).trim() : '';
    const reqSectionId = payload.sectionId ? String(payload.sectionId).trim() : '';
    const offeringClassId = subjectDoc.classId ? String(subjectDoc.classId).trim() : '';
    const offeringSectionId = subjectDoc.sectionId ? String(subjectDoc.sectionId).trim() : '';

    if (reqClassId && offeringClassId && reqClassId !== offeringClassId) {
      return {
        success: false,
        error: 'Selected class does not match the canonical class owning this subject offering.',
      };
    }
    if (reqSectionId && offeringSectionId && reqSectionId !== offeringSectionId) {
      return {
        success: false,
        error: 'Selected section does not match the canonical section owning this subject offering.',
      };
    }

    if (payload.revokePreviousUnused) {
      const existingSnap = await getDocs(
        query(collection(db, 'subjectInvitations'), where('subjectId', '==', cleanSubjId))
      ).catch(() => null);
      if (existingSnap) {
        for (const oldDoc of existingSnap.docs) {
          const oldData = oldDoc.data() || {};
          if (
            ['available', 'active', 'reserved', 'registration_pending_verification'].includes(
              String(oldData.status || '')
            )
          ) {
            await setDoc(
              doc(db, 'subjectInvitations', oldDoc.id),
              {
                status: 'revoked',
                revokedAt: nowIso,
                revokedBy: auth.currentUser.email || payload.adminEmail,
                revocationReason: 'Superseded by newly regenerated invitation credentials',
                updatedAt: nowIso,
              },
              { merge: true }
            );
          }
        }
      }
    }

    const parsedScope = parseClassAndSection(
      payload.assignedClass || subjectDoc.assignedClass,
      payload.className || subjectDoc.className,
      payload.sectionName || subjectDoc.sectionName
    );

    const resolvedName = String(subjectDoc.name || payload.subjectName || '');
    const resolvedCode = String(subjectDoc.code || payload.subjectCode || '');

    let invitationCode = '';
    for (let attempt = 0; attempt < 25; attempt++) {
      const candidate = normalizeInvitationCode(buildFallbackInvitationCode(resolvedCode || resolvedName));
      if (!isStandardInvitationCode(candidate)) continue;
      const dupSnap = await getDocs(
        query(collection(db, 'subjectInvitations'), where('invitationCode', '==', candidate), limit(1))
      ).catch(() => null);
      if (dupSnap && !dupSnap.empty) continue;
      invitationCode = candidate;
      break;
    }
    if (!invitationCode) {
      return {
        success: false,
        error: 'Could not allocate a globally unique invitation code. Please try again.',
      };
    }

    let invitationPassword = '';
    for (let attempt = 0; attempt < 32; attempt++) {
      const candidatePass = buildFallbackInvitationPassword();
      if (
        isStandardInvitationPassword(candidatePass) &&
        areInvitationCredentialsDistinct(invitationCode, candidatePass)
      ) {
        invitationPassword = candidatePass;
        break;
      }
    }
    if (!invitationPassword) {
      return {
        success: false,
        error: 'Could not generate distinct invitation password credentials. Please try again.',
      };
    }

    const invitationCodeHash = await sha256HexWeb(normalizeInvitationCode(invitationCode));
    const passwordHash = await sha256HexWeb(invitationPassword);
    const invitationId = `inv_${cleanSubjId}_${secureWebRandomChars(8, FALLBACK_CODE_ALPHABET).toLowerCase()}`;

    // SECURITY INVARIANT: Never persist plaintext invitationPassword
    const recordToPersist = sanitizeFirestoreWritePayload({
      id: invitationId,
      subjectId: cleanSubjId,
      sectionSubjectOfferingId: cleanSubjId,
      catalogSubjectId: subjectDoc.catalogSubjectId || null,
      subjectName: resolvedName,
      subjectCode: resolvedCode,
      creditHours:
        typeof subjectDoc.creditHours === 'number'
          ? subjectDoc.creditHours
          : Number(payload.creditHours) || 3,
      assignedClass: parsedScope.displayClass,
      classId: offeringClassId || reqClassId || null,
      className: parsedScope.className,
      sectionId: offeringSectionId || reqSectionId || null,
      sectionName: parsedScope.sectionName,
      academicSession: subjectDoc.academicSession || null,
      institutionId: String(payload.institutionId || subjectDoc.institutionId || 'awkum'),
      institutionName: String(
        payload.institutionName || subjectDoc.institutionName || DEFAULT_INSTITUTION_NAME
      ),
      invitationCode,
      invitationCodeHash,
      passwordHash,
      status: 'active',
      boundTeacherEmail: cleanBoundEmail,
      maxUses: parsedMaxUses,
      usedCount: 0,
      redemptions: [],
      createdAt: nowIso,
      createdBy: auth.currentUser.email || payload.adminEmail,
      updatedAt: nowIso,
      redeemedAt: null,
      claimedAt: null,
      claimedByEmail: null,
      claimedByName: null,
      claimedByUid: null,
      claimedByWhatsApp: null,
      reservedAt: null,
      reservedExpiresAt: null,
      reservedForEmail: null,
      reservedForUid: null,
      revokedAt: null,
      revokedBy: null,
      revocationReason: null,
      expiresAt: cleanExpiresAt,
    });

    await setDoc(doc(db, 'subjectInvitations', invitationId), recordToPersist);
    await setDoc(
      doc(db, 'subjects', cleanSubjId),
      {
        invitationId,
        invitationCode,
        invitationStatus: subjectDoc.status === 'Assigned' ? 'claimed' : 'active',
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    addDoc(collection(db, 'auditLogs'), {
      action: 'SUBJECT_INVITATION_CREATED',
      actorUid: auth.currentUser?.uid || null,
      performedBy: auth.currentUser?.email || payload.adminEmail,
      details: `Generated invitation ${invitationCode} for ${resolvedName} (${parsedScope.displayClass}) · maxUses=${parsedMaxUses}`,
      category: 'security',
      status: 'success',
      timestamp: nowIso,
    }).catch(() => {});

    updateSubjectInCache({
      id: cleanSubjId,
      invitationId,
      invitationCode,
      invitationStatus: subjectDoc.status === 'Assigned' ? 'claimed' : 'active',
    });

    const inv = normalizeInvitationData(invitationId, recordToPersist);
    oneTimeCreatedPasswords.set(invitationId, invitationPassword);
    inv.invitationPassword = invitationPassword;
    invitationsCache = [inv, ...invitationsCache.filter((i) => i.id !== inv.id)];
    notifySubscribers();

    return {
      success: true,
      invitationId,
      invitationCode,
      invitationPassword,
      invitation: inv,
      subjectId: cleanSubjId,
      subjectName: resolvedName,
      subjectCode: resolvedCode,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to persist subject invitation in Firestore.',
    };
  }
}

/**
 * Generates unique teacher invitation credentials for a subject via trusted backend CSPRNG + scrypt API
 * (with WebCrypto CSPRNG + SHA-256 Firestore fallback when static hosting serves no /api backend).
 * Plaintext password is returned ONCE in this response and never stored in Firestore.
 */
export async function generateTeacherInvitation(
  payload: {
    subjectId: string;
    sectionSubjectOfferingId?: string;
    adminEmail: string;
    subjectName?: string;
    subjectCode?: string;
    creditHours?: number;
    assignedClass?: string;
    classId?: string;
    className?: string;
    sectionId?: string;
    sectionName?: string;
    institutionId?: string;
    institutionName?: string;
    expiresAt?: string | null;
    maxUses?: number;
    boundTeacherEmail?: string | null;
    revokePreviousUnused?: boolean;
  },
  deps?: {
    fetchImpl?: typeof fetch;
    idToken?: string;
    firestoreAvailable?: boolean;
  }
): Promise<{
  success: boolean;
  invitationId?: string;
  invitationCode?: string;
  invitationPassword?: string;
  invitation?: SubjectInvitation;
  subjectId?: string;
  subjectName?: string;
  subjectCode?: string;
  error?: string;
}> {
  const { subjectId, adminEmail } = payload;
  if (!isMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can generate teacher invitations.',
    };
  }
  const cleanSubjId = (subjectId || '').trim();
  if (!cleanSubjId) {
    return { success: false, error: 'Subject ID is required for invitation generation.' };
  }

  let headers: Record<string, string>;
  if (deps?.idToken) {
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${deps.idToken}`,
    };
  } else {
    const authRes = await requireAuthHeaders();
    if ('error' in authRes) {
      return { success: false, error: authRes.error };
    }
    headers = authRes.headers;
  }

  const fetchFn = deps?.fetchImpl || fetch;
  const canUseFirestoreFallback =
    deps?.firestoreAvailable !== undefined
      ? deps.firestoreAvailable
      : Boolean(db && auth?.currentUser);

  try {
    const res = await fetchFn('/api/teacher-invitations/create', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        subjectId: cleanSubjId,
        sectionSubjectOfferingId: payload.sectionSubjectOfferingId || cleanSubjId,
        assignedClass: payload.assignedClass,
        classId: payload.classId,
        className: payload.className,
        sectionId: payload.sectionId,
        sectionName: payload.sectionName,
        institutionId: payload.institutionId,
        institutionName: payload.institutionName,
        expiresAt: payload.expiresAt || null,
        maxUses: payload.maxUses ?? 1,
        boundTeacherEmail: payload.boundTeacherEmail || null,
        revokePreviousUnused: payload.revokePreviousUnused === true,
      }),
    });

    const parsed = await parseApiResponse(res);
    if (parsed.isBackendUnavailable) {
      if (canUseFirestoreFallback && db && auth?.currentUser) {
        return createInvitationViaFirestoreFallback(payload);
      }
      return {
        success: false,
        error: `Invitation API unavailable (HTTP ${parsed.status}${parsed.contentType ? `, ${parsed.contentType}` : ''}). Please ensure the API server is running.`,
      };
    }

    const data = parsed.data;
    if (!parsed.ok || !data?.success) {
      return {
        success: false,
        error:
          data?.error ||
          `Failed to generate subject invitation (HTTP ${parsed.status || 'unknown'}).`,
      };
    }

    const inv: SubjectInvitation = normalizeInvitationData(data.invitation?.id, {
      ...data.invitation,
    });
    if (data.invitationPassword && inv.id) {
      oneTimeCreatedPasswords.set(inv.id, data.invitationPassword);
      inv.invitationPassword = data.invitationPassword;
    }

    updateSubjectInCache({
      id: cleanSubjId,
      invitationId: inv.id,
      invitationCode: data.invitationCode || inv.invitationCode,
      invitationStatus: inv.status === 'claimed' ? 'claimed' : 'active',
    });

    invitationsCache = [inv, ...invitationsCache.filter((i) => i.id !== inv.id)];
    notifySubscribers();

    return {
      success: true,
      invitationId: inv.id,
      invitationCode: data.invitationCode || inv.invitationCode,
      invitationPassword: data.invitationPassword,
      invitation: inv,
      subjectId: inv.subjectId,
      subjectName: inv.subjectName,
      subjectCode: inv.subjectCode,
    };
  } catch (err: any) {
    if (canUseFirestoreFallback && db && auth?.currentUser) {
      return createInvitationViaFirestoreFallback(payload);
    }
    return {
      success: false,
      error: err?.message || 'Network error while generating subject invitation.',
    };
  }
}

export async function generateOrGetSubjectInvitation(
  subjectId: string,
  subjectName: string,
  adminEmail: string,
  options?: {
    assignedClass?: string;
    classId?: string;
    className?: string;
    sectionId?: string;
    sectionName?: string;
    expiresAt?: string | null;
    maxUses?: number;
    boundTeacherEmail?: string | null;
  }
): Promise<{
  success: boolean;
  invitationId?: string;
  invitationCode?: string;
  invitationPassword?: string;
  invitation?: SubjectInvitation;
  subjectId?: string;
  subjectName?: string;
  subjectCode?: string;
  error?: string;
}> {
  if (!isMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can generate subject invitations.',
    };
  }
  return generateTeacherInvitation({
    subjectId,
    subjectName,
    adminEmail,
    ...options,
  });
}

export async function fetchAdminInvitationsList(subjectId?: string): Promise<SubjectInvitation[]> {
  const authRes = await requireAuthHeaders();
  if ('error' in authRes) return [];
  try {
    const qs = subjectId ? `?subjectId=${encodeURIComponent(subjectId.trim())}` : '';
    const res = await fetch(`/api/teacher-invitations/list${qs}`, {
      headers: authRes.headers,
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    if (!Array.isArray(data.invitations)) return [];
    return data.invitations.map((item: any) => normalizeInvitationData(item.id, item));
  } catch {
    return [];
  }
}

export function subscribeToSubjectInvitation(
  subjectId: string,
  onUpdate: (invitation: SubjectInvitation | null) => void
): () => void {
  if (!subjectId) {
    onUpdate(null);
    return () => {};
  }

  const cleanSubjId = subjectId.trim();
  const cachedMatch = invitationsCache.find((i) => i.subjectId === cleanSubjId && i.status !== 'revoked');
  onUpdate(cachedMatch || null);

  if (!db) {
    return () => {};
  }

  try {
    const q = query(collection(db, 'subjectInvitations'), where('subjectId', '==', cleanSubjId));
    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        if (!snap.empty) {
          const docs = snap.docs.map((d) => normalizeInvitationData(d.id, d.data()));
          docs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          const activeDocs = docs.filter((d) => d.status !== 'revoked');
          const latest = activeDocs.length > 0 ? activeDocs[0] : docs[0];
          onUpdate(latest);
        } else {
          onUpdate(null);
        }
      },
      (err) => {
        console.info('[Invitation Service] Subject invitation subscription notice:', err.message);
      }
    );

    return unsubscribe;
  } catch {
    return () => {};
  }
}

export function subscribeToSubjectInvitations(
  onUpdate: (invitations: SubjectInvitation[]) => void
): () => void {
  invitationSubscribers.add(onUpdate);
  onUpdate([...invitationsCache]);

  if (!db) {
    return () => {
      invitationSubscribers.delete(onUpdate);
    };
  }

  const unsubShared = createSharedSubscription<SubjectInvitation[]>(
    'subjectInvitations:bounded150',
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'subjectInvitations',
          label: 'subject_invitations_bounded_150',
          source: 'teacherInvitationService.subscribeToSubjectInvitations',
        });
        const unsub = onSnapshot(
          query(collection(db, 'subjectInvitations'), limit(150)),
          (snap) => {
            tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
            const list: SubjectInvitation[] = [];
            snap.forEach((d) => {
              if (d.exists()) {
                list.push(normalizeInvitationData(d.id, d.data()));
              }
            });
            list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            invitationsCache = list;
            emit(list);
          },
          (err) => {
            console.info('[Invitation Service] All invitations notice:', err.message);
          }
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      } catch {
        return () => {};
      }
    },
    (list) => onUpdate([...list]),
    {
      metrics: {
        collection: 'subjectInvitations',
        label: 'subject_invitations_bounded_150',
        source: 'teacherInvitationService.subscribeToSubjectInvitations',
      },
    }
  );

  return () => {
    invitationSubscribers.delete(onUpdate);
    unsubShared();
  };
}

async function revokeInvitationViaFirestoreFallback(payload: {
  subjectId?: string;
  invitationId?: string;
  adminEmail: string;
  reason?: string;
}): Promise<{ success: boolean; error?: string }> {
  if (!db || !auth?.currentUser) {
    return { success: false, error: 'Invitation API route unavailable and Firebase session is not active.' };
  }
  const cleanInvId = payload.invitationId?.trim();
  const cleanSubjId = payload.subjectId?.trim();
  if (!cleanInvId && !cleanSubjId) {
    return { success: false, error: 'invitationId or subjectId is required.' };
  }
  const nowIso = new Date().toISOString();
  const cleanReason = (payload.reason || 'Revoked by Master Administrator').trim();

  try {
    let targetIds: Array<{ id: string; subjectId?: string }> = [];
    if (cleanInvId) {
      const snap = await getDoc(doc(db, 'subjectInvitations', cleanInvId));
      if (!snap.exists()) {
        return { success: false, error: 'Invitation not found.' };
      }
      targetIds.push({ id: cleanInvId, subjectId: snap.data()?.subjectId });
    } else if (cleanSubjId) {
      const snap = await getDocs(
        query(collection(db, 'subjectInvitations'), where('subjectId', '==', cleanSubjId))
      );
      snap.forEach((d) => {
        const st = String(d.data()?.status || '');
        if (['available', 'active', 'reserved', 'registration_pending_verification'].includes(st)) {
          targetIds.push({ id: d.id, subjectId: d.data()?.subjectId || cleanSubjId });
        }
      });
    }

    for (const t of targetIds) {
      await setDoc(
        doc(db, 'subjectInvitations', t.id),
        {
          status: 'revoked',
          revokedAt: nowIso,
          revokedBy: auth.currentUser.email || payload.adminEmail,
          revocationReason: cleanReason,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      if (t.subjectId) {
        const sSnap = await getDoc(doc(db, 'subjects', t.subjectId)).catch(() => null);
        if (sSnap?.exists() && sSnap.data()?.invitationId === t.id) {
          await setDoc(
            doc(db, 'subjects', t.subjectId),
            { invitationStatus: 'revoked', updatedAt: serverTimestamp() },
            { merge: true }
          );
        }
      }
    }

    invitationsCache = invitationsCache.map((inv) =>
      (cleanInvId && inv.id === cleanInvId) || (cleanSubjId && inv.subjectId === cleanSubjId)
        ? { ...inv, status: 'revoked', revokedAt: nowIso, revokedBy: payload.adminEmail }
        : inv
    );
    notifySubscribers();
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to revoke invitation in Firestore.' };
  }
}

export async function revokeTeacherInvitation(payload: {
  subjectId?: string;
  invitationId?: string;
  adminEmail: string;
  reason?: string;
}): Promise<{ success: boolean; error?: string }> {
  const { subjectId, invitationId, adminEmail, reason } = payload;
  if (!isMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can revoke teacher invitations.',
    };
  }

  const authRes = await requireAuthHeaders();
  if ('error' in authRes) {
    return { success: false, error: authRes.error };
  }

  try {
    const res = await fetch('/api/teacher-invitations/revoke', {
      method: 'POST',
      headers: authRes.headers,
      body: JSON.stringify({
        invitationId: invitationId?.trim(),
        subjectId: subjectId?.trim(),
        reason: reason || 'Revoked by Master Administrator',
      }),
    });
    const parsed = await parseApiResponse(res);
    if (parsed.isBackendUnavailable) {
      return revokeInvitationViaFirestoreFallback(payload);
    }
    const data = parsed.data;
    if (!parsed.ok || !data?.success) {
      return { success: false, error: data?.error || 'Failed to revoke teacher invitation.' };
    }
    invitationsCache = invitationsCache.map((inv) =>
      (invitationId && inv.id === invitationId) || (subjectId && inv.subjectId === subjectId.trim())
        ? { ...inv, status: 'revoked', revokedAt: new Date().toISOString(), revokedBy: adminEmail }
        : inv
    );
    notifySubscribers();
    return { success: true };
  } catch (err: any) {
    if (db && auth?.currentUser) {
      return revokeInvitationViaFirestoreFallback(payload);
    }
    return { success: false, error: err?.message || 'Failed to revoke invitation.' };
  }
}

export async function revokeSubjectTeacherInvitation(
  subjectId: string,
  adminEmail: string,
  reason?: string,
  invitationId?: string
): Promise<{ success: boolean; error?: string }> {
  if (!isMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can revoke subject invitations.',
    };
  }
  return revokeTeacherInvitation({ subjectId, invitationId, adminEmail, reason });
}

async function verifyInvitationViaFirestoreFallback(
  cleanCode: string,
  rawPassword: string
): Promise<{
  success: boolean;
  invitation?: SubjectInvitation;
  preview?: InvitationMetadataPreview;
  error?: string;
  code?: string;
}> {
  if (!db) {
    return {
      success: false,
      error: 'Invitation verification service is temporarily unavailable.',
      code: 'BACKEND_UNAVAILABLE',
    };
  }

  try {
    const invSnap = await getDocs(
      query(collection(db, 'subjectInvitations'), where('invitationCode', '==', cleanCode), limit(1))
    );
    if (invSnap.empty) {
      return {
        success: false,
        error: 'Invalid invitation code or password.',
        code: 'INVALID_CREDENTIALS',
      };
    }

    const foundDoc = invSnap.docs[0];
    const inv = foundDoc.data() || {};
    if (typeof inv.passwordHash !== 'string' || inv.passwordHash.length !== 64) {
      return {
        success: false,
        error: 'This invitation requires the full-stack verification server to validate.',
        code: 'BACKEND_REQUIRED_FOR_SCRYPT',
      };
    }

    const candidateHash = await sha256HexWeb(rawPassword);
    if (!constantTimeHexEqual(candidateHash, inv.passwordHash)) {
      return {
        success: false,
        error: 'Invalid invitation code or password.',
        code: 'INVALID_CREDENTIALS',
      };
    }

    const nowMs = Date.now();
    const effectiveStatus = computeEffectiveInvitationStatus(inv as Partial<SubjectInvitation>, nowMs);
    if (effectiveStatus === 'revoked') {
      return {
        success: false,
        error: 'This invitation has been revoked by the institution administrator.',
        code: 'INVITATION_REVOKED',
      };
    }
    if (effectiveStatus === 'expired') {
      return {
        success: false,
        error: 'This invitation has expired. Please request a new invitation from the Master Admin.',
        code: 'INVITATION_EXPIRED',
      };
    }
    if (effectiveStatus === 'claimed') {
      return {
        success: false,
        error: 'This invitation has already reached its maximum redemption limit.',
        code: 'INVITATION_EXHAUSTED',
      };
    }
    if (!isStandardInvitationCode(inv.invitationCode || cleanCode)) {
      return {
        success: false,
        error:
          'This unused legacy invitation uses an outdated format and must be regenerated in the standard XXXX-XXXX format by the Master Administrator.',
        code: 'LEGACY_INVITATION_REGENERATE_REQUIRED',
      };
    }

    const currentUser = auth?.currentUser;
    if (currentUser && inv.reservedForUid && inv.reservedForUid !== currentUser.uid && effectiveStatus === 'reserved') {
      return {
        success: false,
        error: 'This invitation is currently reserved by another verification session.',
        code: 'INVITATION_RESERVED',
      };
    }
    if (currentUser?.email && inv.boundTeacherEmail) {
      if (normalizeEmail(inv.boundTeacherEmail) !== normalizeEmail(currentUser.email)) {
        return {
          success: false,
          error: 'This invitation is bound to a different institutional email address.',
          code: 'INVITATION_EMAIL_MISMATCH',
        };
      }
    }

    const subjectId = String(inv.subjectId || '');
    const subjSnap = subjectId ? await getDoc(doc(db, 'subjects', subjectId)).catch(() => null) : null;
    const subjectDoc = subjSnap?.exists() ? subjSnap.data() : null;
    if (
      subjectDoc &&
      (subjectDoc.isArchived === true ||
        String(subjectDoc.status || '').trim().toLowerCase() === 'archived' ||
        String(subjectDoc.offeringStatus || '').trim().toLowerCase() === 'archived')
    ) {
      return {
        success: false,
        error: 'The target subject for this invitation has been archived.',
        code: 'SUBJECT_ARCHIVED',
      };
    }

    const parsedScope = parseClassAndSection(
      inv.assignedClass || subjectDoc?.assignedClass,
      inv.className || subjectDoc?.className,
      inv.sectionName || subjectDoc?.sectionName
    );

    let teacherIdentity: InvitationMetadataPreview['teacherIdentity'] = null;
    if (currentUser) {
      const emailSlug = currentUser.email ? normalizeEmail(currentUser.email).replace(/[@.]/g, '_') : '';
      const [uidSnap, emailSnap, myAssignmentsSnap] = await Promise.all([
        getDoc(doc(db, 'users', currentUser.uid)).catch(() => null),
        emailSlug ? getDoc(doc(db, 'users', emailSlug)).catch(() => null) : Promise.resolve(null),
        getDocs(
          query(
            collection(db, 'subjectTeacherAssignments'),
            where('teacherUid', '==', currentUser.uid),
            where('status', '==', 'active')
          )
        ).catch(() => null),
      ]);
      const profile = (uidSnap?.exists() ? uidSnap.data() : emailSnap?.exists() ? emailSnap.data() : null) as Partial<AdminUser> | null;
      const eligibility = isTeacherEligibleToRedeem(profile, currentUser.emailVerified !== false);
      if (!eligibility.eligible) {
        return {
          success: false,
          error: eligibility.reason || 'Your account is not eligible to redeem this invitation.',
          code: eligibility.code || 'TEACHER_INELIGIBLE',
        };
      }
      teacherIdentity = {
        uid: currentUser.uid,
        name: String(profile?.name || currentUser.email?.split('@')[0] || 'Faculty Member'),
        email: currentUser.email || '',
      };

      const targetScopeKey = buildAssignmentScopeKey({
        subjectId,
        classId: inv.classId || subjectDoc?.classId,
        className: parsedScope.className,
        assignedClass: parsedScope.displayClass,
        sectionId: inv.sectionId || subjectDoc?.sectionId,
        sectionName: parsedScope.sectionName,
      });

      const activeDuplicate = myAssignmentsSnap?.docs.find(
        (d) => buildAssignmentScopeKey(d.data()) === targetScopeKey
      );
      if (activeDuplicate) {
        return {
          success: false,
          error: 'You are already actively assigned to this subject and section.',
          code: 'ALREADY_ASSIGNED',
        };
      }
    }

    const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
    const usedCount = typeof inv.usedCount === 'number' && inv.usedCount >= 0 ? inv.usedCount : 0;

    const preview: InvitationMetadataPreview = {
      invitationId: foundDoc.id,
      invitationCode: String(inv.invitationCode || cleanCode),
      subjectId,
      subjectName: String(inv.subjectName || subjectDoc?.name || ''),
      subjectCode: String(inv.subjectCode || subjectDoc?.code || ''),
      creditHours: typeof inv.creditHours === 'number' ? inv.creditHours : subjectDoc?.creditHours ?? 3,
      assignedClass: parsedScope.displayClass,
      classId: String(inv.classId || subjectDoc?.classId || ''),
      className: parsedScope.className,
      sectionId: String(inv.sectionId || subjectDoc?.sectionId || ''),
      sectionName: parsedScope.sectionName,
      institutionName: String(
        inv.institutionName || subjectDoc?.institutionName || DEFAULT_INSTITUTION_NAME
      ),
      status: effectiveStatus,
      expiresAt: inv.expiresAt || null,
      maxUses,
      usedCount,
      remainingUses: Math.max(0, maxUses - usedCount),
      boundTeacherEmail: inv.boundTeacherEmail ? normalizeEmail(inv.boundTeacherEmail) : null,
      teacherIdentity,
      alreadyAssigned: false,
      existingAssignmentId: null,
    };

    return {
      success: true,
      invitation: normalizeInvitationData(foundDoc.id, inv),
      preview,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to verify invitation credentials.',
      code: 'VERIFY_FAILED',
    };
  }
}

async function redeemOrClaimInvitationViaFirestoreFallback(
  payload: {
    invitationId?: string;
    invitationCode: string;
    invitationPassword: string;
    teacherName?: string;
    whatsappNumber?: string;
  },
  mode: 'redeem' | 'claim'
): Promise<{
  success: boolean;
  assignment?: any;
  invitation?: SubjectInvitation;
  userProfile?: any;
  error?: string;
  code?: string;
}> {
  if (!db || !auth?.currentUser) {
    return { success: false, error: 'Authenticated Firebase session required.', code: 'UNAUTHENTICATED' };
  }
  const caller = auth.currentUser;
  const callerEmail = normalizeEmail(caller.email || '');
  const cleanCode = normalizeInvitationCode(payload.invitationCode);
  const rawPassword = typeof payload.invitationPassword === 'string' ? payload.invitationPassword : '';

  try {
    let foundDocId = '';
    let inv: Record<string, any> | null = null;
    if (payload.invitationId) {
      const snap = await getDoc(doc(db, 'subjectInvitations', payload.invitationId));
      if (snap.exists()) {
        foundDocId = snap.id;
        inv = snap.data();
      }
    } else if (cleanCode) {
      const qSnap = await getDocs(
        query(collection(db, 'subjectInvitations'), where('invitationCode', '==', cleanCode), limit(1))
      );
      if (!qSnap.empty) {
        foundDocId = qSnap.docs[0].id;
        inv = qSnap.docs[0].data();
      }
    }

    if (!inv || !foundDocId) {
      return { success: false, error: 'Invalid invitation code or password.', code: 'INVALID_CREDENTIALS' };
    }
    if (typeof inv.passwordHash !== 'string' || inv.passwordHash.length !== 64) {
      return {
        success: false,
        error: 'This invitation requires the full-stack verification server to redeem.',
        code: 'BACKEND_REQUIRED_FOR_SCRYPT',
      };
    }

    const candidateHash = await sha256HexWeb(rawPassword);
    if (!constantTimeHexEqual(candidateHash, inv.passwordHash)) {
      return { success: false, error: 'Invalid invitation code or password.', code: 'INVALID_CREDENTIALS' };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const effectiveStatus = computeEffectiveInvitationStatus(inv as Partial<SubjectInvitation>, nowMs);
    if (effectiveStatus === 'revoked') {
      return { success: false, error: 'This invitation has been revoked.', code: 'INVITATION_REVOKED' };
    }
    if (effectiveStatus === 'expired') {
      return { success: false, error: 'This invitation has expired.', code: 'INVITATION_EXPIRED' };
    }
    if (effectiveStatus === 'claimed') {
      return { success: false, error: 'This invitation has already been claimed.', code: 'INVITATION_EXHAUSTED' };
    }
    if (!isStandardInvitationCode(inv.invitationCode || cleanCode)) {
      return {
        success: false,
        error:
          'This unused legacy invitation uses an outdated format and must be regenerated in the standard XXXX-XXXX format by the Master Administrator.',
        code: 'LEGACY_INVITATION_REGENERATE_REQUIRED',
      };
    }
    if (inv.boundTeacherEmail && normalizeEmail(inv.boundTeacherEmail) !== callerEmail) {
      return { success: false, error: 'This invitation is bound to a different email.', code: 'INVITATION_EMAIL_MISMATCH' };
    }

    const subjectId = String(inv.subjectId || '');
    const publicSubjSnap = await getDoc(doc(db, 'publicSubjectOfferings', subjectId)).catch(() => null);
    const subjSnap =
      publicSubjSnap && publicSubjSnap.exists()
        ? publicSubjSnap
        : await getDoc(doc(db, 'subjects', subjectId)).catch(() => null);
    const subjectDoc = subjSnap && subjSnap.exists() ? subjSnap.data() : null;
    if (
      !subjectDoc ||
      subjectDoc.isArchived === true ||
      String(subjectDoc.status || '').trim().toLowerCase() === 'archived' ||
      String(subjectDoc.offeringStatus || '').trim().toLowerCase() === 'archived'
    ) {
      return { success: false, error: 'Target subject no longer exists or is archived.', code: 'SUBJECT_ARCHIVED' };
    }

    const emailSlug = callerEmail.replace(/[@.]/g, '_');
    const [uidProfileSnap, emailProfileSnap, activeStaSnap] = await Promise.all([
      getDoc(doc(db, 'users', caller.uid)).catch(() => null),
      emailSlug ? getDoc(doc(db, 'users', emailSlug)).catch(() => null) : Promise.resolve(null),
      getDocs(
        query(
          collection(db, 'subjectTeacherAssignments'),
          where('teacherUid', '==', caller.uid),
          where('status', '==', 'active')
        )
      ).catch(() => null),
    ]);

    const existingProfile = (uidProfileSnap?.exists()
      ? uidProfileSnap.data()
      : emailProfileSnap?.exists()
      ? emailProfileSnap.data()
      : null) as Partial<AdminUser> | null;

    if (mode === 'redeem') {
      const elig = isTeacherEligibleToRedeem(existingProfile, caller.emailVerified !== false);
      if (!elig.eligible) {
        return { success: false, error: elig.reason || 'Account ineligible.', code: elig.code };
      }
    } else if (existingProfile?.teacherStatus === 'revoked' || existingProfile?.status === 'suspended') {
      return { success: false, error: 'Account is suspended or revoked.', code: 'TEACHER_REVOKED' };
    }

    const parsedScope = parseClassAndSection(
      inv.assignedClass || subjectDoc.assignedClass,
      inv.className || subjectDoc.className,
      inv.sectionName || subjectDoc.sectionName
    );
    const targetScopeKey = buildAssignmentScopeKey({
      subjectId,
      classId: inv.classId || subjectDoc.classId,
      className: parsedScope.className,
      assignedClass: parsedScope.displayClass,
      sectionId: inv.sectionId || subjectDoc.sectionId,
      sectionName: parsedScope.sectionName,
    });

    const existingActiveList = activeStaSnap?.docs.map((d) => d.data()) || [];
    if (existingActiveList.some((a) => buildAssignmentScopeKey(a) === targetScopeKey)) {
      return {
        success: false,
        error: 'You already hold an active teaching assignment for this subject and section.',
        code: 'ALREADY_ASSIGNED',
      };
    }

    const teacherDisplayName = String(
      existingProfile?.name || payload.teacherName || caller.displayName || callerEmail.split('@')[0] || 'Faculty Member'
    ).trim();
    const assignmentId = `sta_${subjectId}_${caller.uid}_${secureWebRandomChars(6, FALLBACK_CODE_ALPHABET).toLowerCase()}`;
    const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
    const prevUsed = typeof inv.usedCount === 'number' && inv.usedCount >= 0 ? inv.usedCount : 0;
    const nextUsed = prevUsed + 1;
    const isExhausted = nextUsed >= maxUses;

    const effectiveWhatsApp = String(
      payload.whatsappNumber ||
        inv.teacherWhatsappNumber ||
        inv.claimedByWhatsApp ||
        existingProfile?.whatsappNumber ||
        existingProfile?.phone ||
        ''
    ).trim();

    const redemptionEntry: InvitationRedemptionRecord = {
      teacherUid: caller.uid,
      teacherEmail: callerEmail,
      teacherName: teacherDisplayName,
      teacherWhatsappNumber: effectiveWhatsApp || null,
      assignmentId,
      sectionSubjectOfferingId: subjectId,
      assignedClass: parsedScope.displayClass,
      classId: String(inv.classId || subjectDoc.classId || ''),
      sectionId: String(inv.sectionId || subjectDoc.sectionId || ''),
      redeemedAt: nowIso,
    };
    const prevRedemptions = Array.isArray(inv.redemptions) ? inv.redemptions : [];

    const newAssignment = sanitizeFirestoreWritePayload({
      id: assignmentId,
      subjectId,
      sectionSubjectOfferingId: subjectId,
      catalogSubjectId: inv.catalogSubjectId || subjectDoc.catalogSubjectId || null,
      subjectName: String(inv.subjectName || subjectDoc.name || ''),
      subjectCode: String(inv.subjectCode || subjectDoc.code || ''),
      assignedClass: parsedScope.displayClass,
      classId: String(inv.classId || subjectDoc.classId || ''),
      className: parsedScope.className,
      sectionId: String(inv.sectionId || subjectDoc.sectionId || ''),
      sectionName: parsedScope.sectionName,
      institutionId: String(inv.institutionId || subjectDoc.institutionId || 'awkum'),
      institutionName: String(
        inv.institutionName || subjectDoc.institutionName || DEFAULT_INSTITUTION_NAME
      ),
      creditHours: typeof inv.creditHours === 'number' ? inv.creditHours : subjectDoc.creditHours ?? 3,
      invitationId: foundDocId,
      invitationCode: String(inv.invitationCode || cleanCode),
      teacherUid: caller.uid,
      teacherEmail: callerEmail,
      teacherName: teacherDisplayName,
      teacherWhatsappNumber: effectiveWhatsApp || null,
      assignedBy: String(inv.createdBy || MASTER_ADMIN_EMAIL),
      status: 'active',
      assignedAt: nowIso,
      revokedAt: null,
      revokedBy: null,
      revocationReason: null,
      lastConfirmedActiveAt: nowIso,
    });

    // Order matters for firestore.rules: update invitation first, then create subjectTeacherAssignments, then update users/{uid}
    await setDoc(
      doc(db, 'subjectInvitations', foundDocId),
      {
        status: isExhausted ? 'claimed' : 'active',
        usedCount: nextUsed,
        redemptions: [...prevRedemptions, redemptionEntry],
        redeemedAt: nowIso,
        claimedAt: isExhausted ? nowIso : inv.claimedAt || null,
        claimedByUid: caller.uid,
        claimedByEmail: callerEmail,
        claimedByName: teacherDisplayName,
        ...(effectiveWhatsApp
          ? { claimedByWhatsApp: effectiveWhatsApp, teacherWhatsappNumber: effectiveWhatsApp }
          : {}),
        teacherUid: caller.uid,
        teacherEmail: callerEmail,
        teacherName: teacherDisplayName,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    await setDoc(doc(db, 'subjectTeacherAssignments', assignmentId), newAssignment);

    const isSubjectCurrentlyUnassigned =
      !subjectDoc.assignedTeacher ||
      String(subjectDoc.status || 'Unassigned').toLowerCase() === 'unassigned';

    if (isSubjectCurrentlyUnassigned) {
      const assignBatch = writeBatch(db);
      assignBatch.set(
        doc(db, 'subjects', subjectId),
        {
          assignedTeacher: teacherDisplayName,
          assignedTeacherId: caller.uid,
          assignedTeacherEmail: callerEmail,
          teacherEmail: callerEmail,
          teacherUid: caller.uid,
          ...(effectiveWhatsApp ? { teacherWhatsappNumber: effectiveWhatsApp } : {}),
          status: 'Assigned',
          teacherAssignedAt: nowIso,
          assignmentId,
          invitationId: subjectDoc.invitationId || foundDocId,
          invitationStatus: isExhausted ? 'claimed' : 'active',
          lastConfirmedActiveAt: nowIso,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      assignBatch.set(
        doc(db, 'publicSubjectOfferings', subjectId),
        {
          id: subjectId,
          name: String(subjectDoc.name || 'Subject'),
          code: String(subjectDoc.code || ''),
          creditHours: Number(subjectDoc.creditHours) || 3,
          ...(subjectDoc.assignedClass ? { assignedClass: subjectDoc.assignedClass } : {}),
          ...(subjectDoc.classId ? { classId: subjectDoc.classId } : {}),
          ...(subjectDoc.sectionId ? { sectionId: subjectDoc.sectionId } : {}),
          assignedTeacher: teacherDisplayName,
          teacherUid: caller.uid,
          status: 'Assigned',
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      await assignBatch.commit();
    }

    const mergePreservingExisting = (existing: unknown, additions: Array<string | undefined | null>): string[] => {
      const out: string[] = [];
      const seenExact = new Set<string>();
      const seenLower = new Set<string>();
      if (Array.isArray(existing)) {
        for (const entry of existing) {
          if (typeof entry !== 'string') continue;
          if (!seenExact.has(entry)) {
            seenExact.add(entry);
            seenLower.add(entry.trim().toLowerCase());
            out.push(entry);
          }
        }
      }
      for (const raw of additions) {
        const clean = String(raw || '').trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (!seenLower.has(lower)) {
          seenLower.add(lower);
          seenExact.add(clean);
          out.push(clean);
        }
      }
      return out;
    };

    const mergedSubjectIds = mergePreservingExisting(existingProfile?.assignedSubjects, [
      ...existingActiveList.map((a) => String(a.subjectId || '')),
      ...existingActiveList.map((a) => String(a.subjectName || '')),
      subjectId,
      newAssignment.subjectName,
    ]);
    const mergedClasses = mergePreservingExisting(existingProfile?.assignedClasses, [
      ...existingActiveList.map((a) => String(a.assignedClass || '')),
      parsedScope.displayClass,
    ]);

    if (!uidProfileSnap?.exists()) {
      await setDoc(doc(db, 'users', caller.uid), {
        id: `u-${caller.uid}`,
        uid: caller.uid,
        name: teacherDisplayName,
        email: callerEmail,
        role: 'teacher',
        roles: ['teacher'],
        isCR: false,
        crStatus: 'none',
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        assignedSubjects: mergedSubjectIds,
        assignedClasses: mergedClasses,
        assignedClass: parsedScope.displayClass,
        lastAssignmentId: assignmentId,
        status: 'active',
        emailVerified: caller.emailVerified === true,
        ...(effectiveWhatsApp ? { phone: effectiveWhatsApp, whatsappNumber: effectiveWhatsApp } : {}),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(
        doc(db, 'users', caller.uid),
        {
          name: teacherDisplayName,
          subjectAccessStatus: 'active',
          assignedSubjects: mergedSubjectIds,
          assignedClasses: mergedClasses,
          assignedClass: existingProfile?.assignedClass || parsedScope.displayClass,
          lastAssignmentId: assignmentId,
          lastConfirmedActiveAt: nowIso,
          ...(effectiveWhatsApp ? { phone: effectiveWhatsApp, whatsappNumber: effectiveWhatsApp } : {}),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    }

    // Keep teacherAssignments summary synchronized on 1st and subsequent redemptions
    try {
      const taRef = doc(db, 'teacherAssignments', `teacher_${emailSlug}`);
      const taSnap = await getDoc(taRef);
      if (taSnap.exists()) {
        const taData = taSnap.data();
        await setDoc(
          taRef,
          {
            uid: caller.uid,
            name: teacherDisplayName,
            assignedSubjects: mergePreservingExisting(taData.assignedSubjects, mergedSubjectIds),
            assignedClasses: mergePreservingExisting(taData.assignedClasses, mergedClasses),
            assignedClass: parsedScope.displayClass,
            subjectAccessStatus: 'active',
            lastAssignmentId: assignmentId,
            updatedAt: nowIso,
          },
          { merge: true }
        );
      } else {
        await setDoc(taRef, {
          id: `teacher_${emailSlug}`,
          uid: caller.uid,
          email: callerEmail,
          name: teacherDisplayName,
          panelType: 'subject_management',
          assignedSubjects: mergedSubjectIds,
          assignedClasses: mergedClasses,
          assignedClass: parsedScope.displayClass,
          lastAssignmentId: assignmentId,
          status: 'active',
          subjectAccessStatus: 'active',
          grantedAt: nowIso,
          grantedBy: String(inv.createdBy || MASTER_ADMIN_EMAIL),
          updatedAt: nowIso,
        });
      }
    } catch (taErr) {
      console.warn('[Teacher Invitation Service] teacherAssignments sync notice:', taErr);
    }

    updateSubjectInCache({
      id: subjectId,
      name: newAssignment.subjectName,
      code: newAssignment.subjectCode,
      assignedClass: newAssignment.assignedClass,
      assignedTeacher: teacherDisplayName,
      teacherEmail: callerEmail,
      teacherUid: caller.uid,
      status: 'Assigned',
      teacherAssignedAt: nowIso,
      assignmentId,
      invitationStatus: isExhausted ? 'claimed' : 'active',
    });

    return {
      success: true,
      assignment: newAssignment,
      invitation: normalizeInvitationData(foundDocId, { ...inv, status: isExhausted ? 'claimed' : 'active', usedCount: nextUsed }),
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to redeem subject invitation.',
      code: 'REDEEM_FAILED',
    };
  }
}

/**
 * Validates invitation credentials via trusted backend verification endpoint
 * (with WebCrypto + Firestore fallback on static hosting).
 * Never mutates password characters or searches uninvited subjects by course code.
 */
export async function validateInvitationCredentials(
  code: string,
  password: string
): Promise<{
  success: boolean;
  invitation?: SubjectInvitation;
  preview?: InvitationMetadataPreview;
  error?: string;
  code?: string;
}> {
  const cleanCode = normalizeInvitationCode(code);
  const rawPassword = typeof password === 'string' ? password : '';

  if (!cleanCode || !rawPassword) {
    return {
      success: false,
      error: 'Please enter both Subject Invitation Code and Invitation Password.',
      code: 'MISSING_CREDENTIALS',
    };
  }

  try {
    const headers = await getOptionalAuthHeaders();
    const res = await fetch('/api/teacher-invitations/verify', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        invitationCode: cleanCode,
        invitationPassword: rawPassword,
      }),
    });
    const parsed = await parseApiResponse(res);
    if (parsed.isBackendUnavailable) {
      return verifyInvitationViaFirestoreFallback(cleanCode, rawPassword);
    }
    const data = parsed.data;
    if (!parsed.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'Invalid invitation code or password.',
        code: data?.code || 'VERIFY_FAILED',
      };
    }

    const inv = data.invitation
      ? normalizeInvitationData(data.invitation.id, data.invitation)
      : undefined;

    return {
      success: true,
      invitation: inv,
      preview: data.preview as InvitationMetadataPreview | undefined,
    };
  } catch (err: any) {
    if (db) {
      return verifyInvitationViaFirestoreFallback(cleanCode, rawPassword);
    }
    return {
      success: false,
      error: err?.message || 'Unable to verify invitation credentials with server.',
      code: 'NETWORK_ERROR',
    };
  }
}

export async function verifySubjectInvitationRemote(payload: {
  invitationCode: string;
  invitationPassword: string;
}): Promise<{
  success: boolean;
  preview?: InvitationMetadataPreview;
  error?: string;
  code?: string;
}> {
  const result = await validateInvitationCredentials(
    payload.invitationCode,
    payload.invitationPassword
  );
  if (result.success && result.preview) {
    return {
      success: true,
      preview: result.preview,
    };
  }
  return {
    success: false,
    error: result.error || 'Invitation verification failed.',
    code: result.code,
  };
}

export async function redeemSubjectInvitation(payload: {
  invitationId?: string;
  invitationCode: string;
  invitationPassword: string;
}): Promise<{
  success: boolean;
  assignment?: any;
  invitation?: SubjectInvitation;
  userProfile?: any;
  error?: string;
  code?: string;
}> {
  const authRes = await requireAuthHeaders();
  if ('error' in authRes) {
    return { success: false, error: authRes.error, code: 'UNAUTHENTICATED' };
  }

  try {
    const res = await fetch('/api/teacher-invitations/redeem', {
      method: 'POST',
      headers: authRes.headers,
      body: JSON.stringify({
        invitationId: payload.invitationId,
        invitationCode: payload.invitationCode.trim().toUpperCase(),
        invitationPassword: payload.invitationPassword, // never mutate password characters
      }),
    });

    const parsed = await parseApiResponse(res);
    if (parsed.isBackendUnavailable) {
      return redeemOrClaimInvitationViaFirestoreFallback(payload, 'redeem');
    }
    const data = parsed.data;
    if (!parsed.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'Unable to redeem subject invitation.',
        code: data?.code || 'REDEEM_FAILED',
      };
    }

    if (data.assignment?.subjectId) {
      updateSubjectInCache({
        id: data.assignment.subjectId,
        name: data.assignment.subjectName,
        code: data.assignment.subjectCode,
        assignedClass: data.assignment.assignedClass,
        assignedTeacher: data.assignment.teacherName,
        teacherEmail: data.assignment.teacherEmail,
        teacherUid: data.assignment.teacherUid,
        status: 'Assigned',
        teacherAssignedAt: data.assignment.assignedAt,
        assignmentId: data.assignment.id,
        invitationStatus: data.invitation?.status === 'claimed' ? 'claimed' : 'active',
      });
    }

    return {
      success: true,
      assignment: data.assignment,
      invitation: data.invitation
        ? normalizeInvitationData(data.invitation.id, data.invitation)
        : undefined,
      userProfile: data.userProfile,
    };
  } catch (err: any) {
    if (db && auth?.currentUser) {
      return redeemOrClaimInvitationViaFirestoreFallback(payload, 'redeem');
    }
    return {
      success: false,
      error: err?.message || 'Network error while joining subject.',
      code: 'NETWORK_ERROR',
    };
  }
}

export async function registerSubjectTeacher(payload: {
  invitationId: string;
  subjectId: string;
  fullName: string;
  email: string;
  password: string;
}): Promise<{ success: boolean; user?: any; error?: string; requiresVerification?: boolean }> {
  const cleanEmail = payload.email.trim().toLowerCase();
  const cleanName = payload.fullName.trim();

  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { success: false, error: 'Please enter a valid Gmail or university email address.' };
  }

  if (!payload.password || payload.password.length < 6) {
    return { success: false, error: 'Please choose a password with at least 6 characters.' };
  }

  let firebaseUid = '';

  if (auth) {
    try {
      const cred = await createUserWithEmailAndPassword(auth, cleanEmail, payload.password);
      firebaseUid = cred.user.uid;
      await sendEmailVerification(cred.user);
    } catch (authErr: any) {
      if (authErr?.code === 'auth/email-already-in-use') {
        try {
          const cred = await signInWithEmailAndPassword(auth, cleanEmail, payload.password);
          firebaseUid = cred.user.uid;
          if (!cred.user.emailVerified) {
            await sendEmailVerification(cred.user);
          }
        } catch {
          return {
            success: false,
            error:
              'An account with this email address already exists in Firebase Authentication. Please sign in or use a different email.',
          };
        }
      } else {
        return {
          success: false,
          error: authErr?.message || 'Failed to create teacher account in Firebase Authentication.',
        };
      }
    }
  }

  const effectiveUid = firebaseUid || `uid_${cleanEmail.replace(/[@.]/g, '_')}`;

  if (auth?.currentUser) {
    const authRes = await requireAuthHeaders();
    if (!('error' in authRes)) {
      await fetch('/api/teacher-invitations/reserve', {
        method: 'POST',
        headers: authRes.headers,
        body: JSON.stringify({
          invitationId: payload.invitationId,
          teacherName: cleanName,
        }),
      }).catch(() => {});
    }
  }

  return {
    success: true,
    requiresVerification: true,
    user: {
      id: `u-teacher-${effectiveUid}`,
      uid: effectiveUid,
      name: cleanName,
      email: cleanEmail,
      role: 'teacher',
      roles: ['teacher'],
      teacherStatus: 'registration_pending_verification',
      assignedSubjects: payload.subjectId ? [payload.subjectId] : [],
      emailVerified: false,
    },
  };
}

export async function finalizeTeacherVerificationAndClaim(
  _teacherUid: string,
  _email: string,
  _subjectId: string,
  invitationId: string,
  invitationCode?: string,
  invitationPassword?: string
): Promise<{ success: boolean; error?: string }> {
  const authRes = await requireAuthHeaders();
  if ('error' in authRes) {
    return { success: false, error: authRes.error };
  }

  try {
    const res = await fetch('/api/teacher-invitations/claim', {
      method: 'POST',
      headers: authRes.headers,
      body: JSON.stringify({
        invitationId,
        invitationCode: (invitationCode || '').trim().toUpperCase(),
        invitationPassword: invitationPassword || '',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || 'Failed to finalize teacher assignment.' };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to finalize teacher assignment.' };
  }
}

export async function verifyTeacherInvitation(payload: {
  invitationCode: string;
  invitationPassword: string;
}): Promise<{
  success: boolean;
  invitationId?: string;
  invitationCode?: string;
  status?: string;
  preview?: InvitationMetadataPreview;
  subject?: {
    id: string;
    name: string;
    code: string;
    creditHours: number;
    assignedClass?: string;
  };
  error?: string;
  code?: string;
}> {
  const result = await validateInvitationCredentials(payload.invitationCode, payload.invitationPassword);
  if (result.success && (result.preview || result.invitation)) {
    const p = result.preview;
    const inv = result.invitation;
    return {
      success: true,
      invitationId: p?.invitationId || inv?.id,
      invitationCode: p?.invitationCode || inv?.invitationCode,
      status: p?.status || inv?.status,
      preview: p,
      subject: {
        id: p?.subjectId || inv?.subjectId || '',
        name: p?.subjectName || inv?.subjectName || inv?.subjectCode || '',
        code: p?.subjectCode || inv?.subjectCode || '',
        creditHours: p?.creditHours ?? inv?.creditHours ?? 3,
        assignedClass: p?.assignedClass || inv?.assignedClass,
      },
    };
  }
  return {
    success: false,
    error: result.error || 'Verification failed.',
    code: result.code,
  };
}

export async function reserveTeacherInvitation(payload: {
  invitationId?: string;
  invitationCode: string;
  invitationPassword: string;
  teacherEmail?: string;
  teacherUid?: string;
  teacherName?: string;
  whatsappNumber?: string;
}): Promise<{
  success: boolean;
  error?: string;
  code?: string;
  invitationId?: string;
  subjectId?: string;
  reservation?: any;
}> {
  const authRes = await requireAuthHeaders();
  if ('error' in authRes) {
    return { success: false, error: authRes.error, code: 'UNAUTHENTICATED' };
  }
  const normalizedWhatsApp = payload.whatsappNumber
    ? normalizeWhatsAppNumber(payload.whatsappNumber).normalized
    : '';
  try {
    const res = await fetch('/api/teacher-invitations/reserve', {
      method: 'POST',
      headers: authRes.headers,
      body: JSON.stringify({
        invitationId: payload.invitationId,
        invitationCode: payload.invitationCode.trim().toUpperCase(),
        invitationPassword: payload.invitationPassword,
        teacherName: payload.teacherName,
        whatsappNumber: normalizedWhatsApp,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'Unable to reserve teacher invitation.',
        code: data?.code,
      };
    }
    return {
      success: true,
      invitationId: data.invitationId || data.reservation?.invitationId || payload.invitationId,
      subjectId: data.subjectId || data.reservation?.subjectId,
      reservation: data.reservation || data,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to reserve teacher invitation.',
      code: 'NETWORK_ERROR',
    };
  }
}

export async function completeReservedTeacherRegistration(
  invitationId?: string
): Promise<{
  success: boolean;
  alreadyCompleted?: boolean;
  assignment?: any;
  invitation?: SubjectInvitation;
  userProfile?: any;
  error?: string;
  code?: string;
}> {
  if (!auth?.currentUser) {
    return { success: false, error: 'Authentication session required.', code: 'UNAUTHENTICATED' };
  }

  // Force token refresh so the server verifies the updated email_verified=true JWT claim.
  let freshToken = '';
  try {
    freshToken = await auth.currentUser.getIdToken(true);
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to refresh verified Firebase token.',
      code: 'TOKEN_REFRESH_FAILED',
    };
  }

  try {
    const res = await fetch('/api/teacher-invitations/complete-registration', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${freshToken}`,
      },
      body: JSON.stringify(invitationId ? { invitationId } : {}),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'Failed to finalize teacher registration.',
        code: data?.code,
      };
    }

    if (data.assignment?.subjectId) {
      updateSubjectInCache({
        id: data.assignment.subjectId,
        name: data.assignment.subjectName,
        code: data.assignment.subjectCode,
        assignedClass: data.assignment.assignedClass,
        assignedTeacher: data.assignment.teacherName,
        teacherEmail: data.assignment.teacherEmail,
        teacherUid: data.assignment.teacherUid,
        status: 'Assigned',
        teacherAssignedAt: data.assignment.assignedAt,
        assignmentId: data.assignment.id,
        invitationStatus: data.invitation?.status === 'claimed' ? 'claimed' : 'active',
      });
    }

    return {
      success: true,
      alreadyCompleted: Boolean(data.alreadyCompleted),
      assignment: data.assignment,
      invitation: data.invitation
        ? normalizeInvitationData(data.invitation.id, data.invitation)
        : undefined,
      userProfile: data.userProfile,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Network error while completing teacher registration.',
      code: 'NETWORK_ERROR',
    };
  }
}

export async function claimTeacherInvitation(payload: {
  invitationCode: string;
  invitationPassword: string;
  teacherUid: string;
  teacherEmail?: string;
  teacherName: string;
  whatsappNumber?: string;
  subjectId?: string;
  subjectName?: string;
  subjectCode?: string;
  assignedClass?: string;
}): Promise<{ success: boolean; error?: string; subjectId?: string; subjectName?: string; assignment?: any }> {
  const cleanCode = (payload.invitationCode || '').trim().toUpperCase();
  const rawPassword = typeof payload.invitationPassword === 'string' ? payload.invitationPassword : '';
  const cleanName = (payload.teacherName || '').trim() || 'Faculty Member';
  const normalizedWhatsApp = payload.whatsappNumber
    ? normalizeWhatsAppNumber(payload.whatsappNumber).normalized
    : '';

  if (!cleanCode || !rawPassword) {
    return { success: false, error: 'Invitation code and password are required.' };
  }

  const authRes = await requireAuthHeaders();
  if ('error' in authRes) {
    return { success: false, error: authRes.error };
  }

  try {
    const res = await fetch('/api/teacher-invitations/claim', {
      method: 'POST',
      headers: authRes.headers,
      body: JSON.stringify({
        invitationCode: cleanCode,
        invitationPassword: rawPassword,
        teacherName: cleanName,
        whatsappNumber: normalizedWhatsApp,
      }),
    });

    const parsed = await parseApiResponse(res);
    if (parsed.isBackendUnavailable) {
      const fb = await redeemOrClaimInvitationViaFirestoreFallback(
        {
          invitationCode: cleanCode,
          invitationPassword: rawPassword,
          teacherName: cleanName,
          whatsappNumber: normalizedWhatsApp,
        },
        'claim'
      );
      return {
        success: fb.success,
        error: fb.error,
        subjectId: fb.assignment?.subjectId || payload.subjectId,
        subjectName: fb.assignment?.subjectName || payload.subjectName,
        assignment: fb.assignment,
      };
    }

    const data = parsed.data;
    if (!parsed.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'Failed to claim teacher invitation.',
      };
    }

    if (data.assignment?.subjectId) {
      updateSubjectInCache({
        id: data.assignment.subjectId,
        name: data.assignment.subjectName,
        code: data.assignment.subjectCode,
        assignedClass: data.assignment.assignedClass,
        assignedTeacher: cleanName,
        teacherEmail: data.assignment.teacherEmail,
        teacherUid: data.assignment.teacherUid,
        status: 'Assigned',
        teacherAssignedAt: data.assignment.assignedAt,
        assignmentId: data.assignment.id,
        invitationStatus: data.invitation?.status === 'claimed' ? 'claimed' : 'active',
      });
    }

    return {
      success: true,
      subjectId: data.assignment?.subjectId || payload.subjectId,
      subjectName: data.assignment?.subjectName || payload.subjectName,
      assignment: data.assignment,
    };
  } catch (err: any) {
    if (db && auth?.currentUser) {
      const fb = await redeemOrClaimInvitationViaFirestoreFallback(
        {
          invitationCode: cleanCode,
          invitationPassword: rawPassword,
          teacherName: cleanName,
          whatsappNumber: normalizedWhatsApp,
        },
        'claim'
      );
      return {
        success: fb.success,
        error: fb.error,
        subjectId: fb.assignment?.subjectId || payload.subjectId,
        subjectName: fb.assignment?.subjectName || payload.subjectName,
        assignment: fb.assignment,
      };
    }
    return { success: false, error: err?.message || 'Failed to claim teacher invitation.' };
  }
}

export async function resolveTeacherForSubject(params: {
  subjectId?: string;
  subjectCode?: string;
  subjectName?: string;
  assignedClass?: string;
}): Promise<{
  teacherName: string;
  teacherEmail?: string;
  teacherUid?: string;
  whatsappNumber?: string;
} | null> {
  const cleanSubjId = (params.subjectId || '').trim();
  const cleanCode = (params.subjectCode || '').trim().toUpperCase();
  const cleanName = (params.subjectName || '').trim();

  try {
    const res = await fetch(
      `/api/teacher/resolve-by-subject?subjectId=${encodeURIComponent(cleanSubjId)}&subjectCode=${encodeURIComponent(cleanCode)}&subjectName=${encodeURIComponent(cleanName)}`
    );
    if (res.ok) {
      const data = await res.json();
      if (data && data.teacher) {
        return data.teacher;
      }
    }
  } catch {
    // Fallback to direct Firestore query when signed in
  }

  if (!db) return null;

  try {
    if (cleanSubjId) {
      const pubSnap = await getDoc(doc(db, 'publicSubjectOfferings', cleanSubjId)).catch(() => null);
      if (pubSnap?.exists()) {
        const sData = pubSnap.data();
        if (sData.assignedTeacher) {
          return {
            teacherName: sData.assignedTeacher,
            teacherUid: sData.teacherUid || '',
          };
        }
      }
    }

    if (cleanCode) {
      const codeQ = query(collection(db, 'publicSubjectOfferings'), where('code', '==', cleanCode), limit(1));
      const codeSnap = await getDocs(codeQ);
      if (!codeSnap.empty) {
        const sData = codeSnap.docs[0].data();
        if (sData.assignedTeacher) {
          return {
            teacherName: sData.assignedTeacher,
            teacherUid: sData.teacherUid || '',
          };
        }
      }
    }
  } catch (err) {
    console.warn('[Attendance Service] Notice resolving teacher for subject:', err);
  }

  return null;
}

export async function getSubjectInvitation(subjectId: string): Promise<SubjectInvitation | null> {
  if (!subjectId) return null;
  const cleanSubj = subjectId.trim();

  const cached = invitationsCache.find((i) => i.subjectId === cleanSubj && i.status !== 'revoked');
  if (cached && cached.invitationPassword) return cached;

  try {
    const headers = await getOptionalAuthHeaders();
    const res = await fetch(
      `/api/teacher-invitations/by-subject?subjectId=${encodeURIComponent(cleanSubj)}`,
      { headers }
    );
    if (res.ok) {
      const data = await res.json();
      if (data.invitation) {
        const inv = normalizeInvitationData(data.invitation.id, data.invitation);
        const existingIdx = invitationsCache.findIndex((i) => i.id === inv.id);
        if (existingIdx >= 0) {
          invitationsCache[existingIdx] = { ...invitationsCache[existingIdx], ...inv };
        } else {
          invitationsCache.unshift(inv);
        }
        return inv;
      }
    }
  } catch {
    // Fallback to Firestore client SDK
  }

  if (db) {
    try {
      const q = query(collection(db, 'subjectInvitations'), where('subjectId', '==', cleanSubj));
      const snap = await getDocs(q);
      if (!snap.empty) {
        const docs = snap.docs.map((d) => normalizeInvitationData(d.id, d.data()));
        docs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        const activeDocs = docs.filter((d) => d.status !== 'revoked');
        return activeDocs.length > 0 ? activeDocs[0] : docs[0];
      }
    } catch {
      // ignore
    }
  }

  return cached || null;
}
