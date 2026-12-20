import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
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
} from '../lib/multiSubjectTeachingPolicy';
import {
  requireMasterAdminRequest,
  sendSanitizedApiError,
} from './masterAdminAuth';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import type {
  AdminUser,
  InvitationRedemptionRecord,
  SubjectConfig,
  SubjectInvitation,
  SubjectTeacherAssignment,
} from '../data/adminData';

export interface InvitationVerifiedCaller {
  uid: string;
  email: string;
  emailVerified?: boolean;
  authTime?: number;
  signInProvider?: string;
  idToken: string;
}

export interface FirestoreFieldFilter {
  field: string;
  op?:
    | 'EQUAL'
    | 'NOT_EQUAL'
    | 'IN'
    | 'GREATER_THAN'
    | 'GREATER_THAN_OR_EQUAL'
    | 'LESS_THAN'
    | 'LESS_THAN_OR_EQUAL';
  value: any;
}

export interface FirestoreQueryOptions {
  orderBy?: {
    field: string;
    direction?: 'asc' | 'desc';
  };
}

export interface TeacherInvitationTxContext {
  getDoc: (collection: string, docId: string) => Promise<Record<string, any> | null>;
  setDoc: (collection: string, docId: string, data: Record<string, any>) => Promise<void>;
  patchDoc?: (collection: string, docId: string, data: Record<string, any>) => Promise<void>;
  listDocs: (collection: string, maxDocs?: number) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  queryDocs?: (
    collection: string,
    filters: FirestoreFieldFilter[],
    maxDocs?: number,
    queryOptions?: FirestoreQueryOptions
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  addDoc: (collection: string, data: Record<string, any>) => Promise<string>;
  findInvitationByCode: (
    normalizedCode: string
  ) => Promise<{ id: string; data: Record<string, any> } | null>;
}

export interface TeacherInvitationDbAdapter {
  getDoc: (
    collection: string,
    docId: string,
    idToken: string
  ) => Promise<Record<string, any> | null>;
  setDoc: (
    collection: string,
    docId: string,
    data: Record<string, any>,
    idToken: string
  ) => Promise<void>;
  patchDoc?: (
    collection: string,
    docId: string,
    data: Record<string, any>,
    idToken: string
  ) => Promise<void>;
  listDocs: (
    collection: string,
    idToken: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  queryDocs?: (
    collection: string,
    filters: FirestoreFieldFilter[],
    idToken: string,
    maxDocs?: number,
    queryOptions?: FirestoreQueryOptions
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  addDoc: (collection: string, data: Record<string, any>, idToken: string) => Promise<string>;
  findInvitationByCode: (
    normalizedCode: string,
    idToken: string
  ) => Promise<{ id: string; data: Record<string, any> } | null>;
  runTransaction: <T>(
    idToken: string,
    fn: (tx: TeacherInvitationTxContext) => Promise<T>
  ) => Promise<T>;
}

export interface TeacherInvitationRouterDeps {
  authenticate: (req: Request) => Promise<InvitationVerifiedCaller | null>;
  db: TeacherInvitationDbAdapter;
  now?: () => number;
  rateLimitMaxAttempts?: number;
  rateLimitWindowMs?: number;
  generateInvitationCode?: (subjectCodeOrName?: string) => string;
  generateInvitationPassword?: () => string;
  onTeacherAssignmentChanged?: (event: {
    action: 'redeemed' | 'revoked' | 'reactivated';
    teacherUid: string | null;
    teacherEmail: string | null;
    assignedClass?: string | null;
    sectionId?: string | null;
    idToken: string;
  }) => Promise<void> | void;
}

const CODE_ALPHABET = INVITATION_CODE_ALPHABET; // 32 ambiguity-free uppercase chars -> zero modulo bias
const PASS_ALPHABET = INVITATION_PASSWORD_ALPHABET; // 55 ambiguity-free mixed-case alphanumeric chars

function secureRandomChars(length: number, alphabet: string): string {
  let out = '';
  const maxByte = Math.floor(256 / alphabet.length) * alphabet.length;
  while (out.length < length) {
    const buf = crypto.randomBytes(length * 2);
    for (let i = 0; i < buf.length && out.length < length; i++) {
      const byte = buf[i];
      if (byte < maxByte) {
        out += alphabet[byte % alphabet.length];
      }
    }
  }
  return out;
}

export function generateSecureInvitationCode(_subjectCodeOrName?: string): string {
  const raw = secureRandomChars(8, CODE_ALPHABET);
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export function generateSecureInvitationPassword(_length = 9): string {
  for (let attempt = 0; attempt < 64; attempt++) {
    const raw = secureRandomChars(9, PASS_ALPHABET);
    const candidate = `${raw.slice(0, 3)}-${raw.slice(3, 6)}-${raw.slice(6, 9)}`;
    if (isStandardInvitationPassword(candidate)) {
      return candidate;
    }
  }
  const upperChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lowerChars = 'abcdefghjkmnpqrstuvwxyz';
  const digitChars = '23456789';
  const chars = [
    secureRandomChars(1, upperChars),
    secureRandomChars(1, lowerChars),
    secureRandomChars(1, digitChars),
    ...secureRandomChars(6, PASS_ALPHABET).split(''),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  const raw = chars.join('');
  return `${raw.slice(0, 3)}-${raw.slice(3, 6)}-${raw.slice(6, 9)}`;
}

export function generateDistinctInvitationCredentials(
  subjectCodeOrName?: string,
  codeGen: (subjectCodeOrName?: string) => string = generateSecureInvitationCode,
  passGen: () => string = generateSecureInvitationPassword
): { invitationCode: string; invitationPassword: string } {
  const invitationCode = normalizeInvitationCode(codeGen(subjectCodeOrName));
  for (let attempt = 0; attempt < 32; attempt++) {
    const invitationPassword = passGen();
    if (
      isStandardInvitationPassword(invitationPassword) &&
      areInvitationCredentialsDistinct(invitationCode, invitationPassword)
    ) {
      return { invitationCode, invitationPassword };
    }
  }
  throw new Error('Failed to generate distinct invitation credentials.');
}

export function hashInvitationCode(code: string): string {
  const normalized = normalizeInvitationCode(code);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function hashInvitationPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function timingSafeHexEqual(hexA: string, hexB: string): boolean {
  if (!hexA || !hexB || hexA.length !== hexB.length) return false;
  try {
    const a = Buffer.from(hexA, 'hex');
    const b = Buffer.from(hexB, 'hex');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function verifyInvitationPassword(
  candidatePassword: string,
  storedScryptHash?: string | null,
  legacySha256Hash?: string | null
): boolean {
  if (typeof candidatePassword !== 'string' || candidatePassword.length === 0) {
    return false;
  }

  if (typeof storedScryptHash === 'string' && storedScryptHash.startsWith('scrypt$')) {
    const parts = storedScryptHash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) return false;
    try {
      const derivedHex = crypto.scryptSync(candidatePassword, salt, 64).toString('hex');
      return timingSafeHexEqual(derivedHex, expectedHex);
    } catch {
      return false;
    }
  }

  if (typeof legacySha256Hash === 'string' && legacySha256Hash.length === 64) {
    const candidateSha = crypto.createHash('sha256').update(candidatePassword, 'utf8').digest('hex');
    return timingSafeHexEqual(candidateSha, legacySha256Hash);
  }

  return false;
}

export function sanitizeInvitationRecord(
  id: string,
  raw: Record<string, any>,
  nowMs: number,
  options: { includeCode?: boolean } = {}
): SubjectInvitation {
  const parsed = parseClassAndSection(raw.assignedClass, raw.className, raw.sectionName);
  const maxUses = typeof raw.maxUses === 'number' && raw.maxUses > 0 ? raw.maxUses : 1;
  const usedCount =
    typeof raw.usedCount === 'number' && raw.usedCount >= 0
      ? raw.usedCount
      : raw.status === 'claimed'
      ? maxUses
      : 0;
  const effectiveStatus = computeEffectiveInvitationStatus(
    { ...raw, maxUses, usedCount } as Partial<SubjectInvitation>,
    nowMs
  );

  return {
    id: raw.id || id,
    subjectId: String(raw.subjectId || ''),
    sectionSubjectOfferingId: String(raw.sectionSubjectOfferingId || raw.subjectId || ''),
    catalogSubjectId: raw.catalogSubjectId || null,
    subjectName: String(raw.subjectName || ''),
    subjectCode: String(raw.subjectCode || ''),
    assignedClass: parsed.displayClass,
    classId: raw.classId || null,
    className: parsed.className,
    sectionId: raw.sectionId || null,
    sectionName: parsed.sectionName,
    academicSession: raw.academicSession || null,
    institutionId: String(raw.institutionId || 'awkum'),
    institutionName: String(raw.institutionName || DEFAULT_INSTITUTION_NAME),
    creditHours: typeof raw.creditHours === 'number' ? raw.creditHours : 3,
    invitationCode: options.includeCode === false ? '' : String(raw.invitationCode || ''),
    status: effectiveStatus,
    boundTeacherEmail: raw.boundTeacherEmail ? normalizeEmail(raw.boundTeacherEmail) : null,
    maxUses,
    usedCount,
    remainingUses: Math.max(0, maxUses - usedCount),
    redemptions: Array.isArray(raw.redemptions) ? raw.redemptions : [],
    teacherUid: raw.teacherUid || undefined,
    teacherName: raw.teacherName || undefined,
    teacherEmail: raw.teacherEmail || undefined,
    teacherWhatsappNumber: raw.teacherWhatsappNumber || raw.claimedByWhatsApp || null,
    createdAt: String(raw.createdAt || ''),
    createdBy: String(raw.createdBy || ''),
    updatedAt: raw.updatedAt || null,
    redeemedAt: raw.redeemedAt || raw.claimedAt || null,
    claimedAt: raw.claimedAt || null,
    claimedByEmail: raw.claimedByEmail || null,
    claimedByName: raw.claimedByName || null,
    claimedByUid: raw.claimedByUid || null,
    claimedByWhatsApp: raw.claimedByWhatsApp || null,
    reservedAt: raw.reservedAt || null,
    reservedExpiresAt: raw.reservedExpiresAt || null,
    reservedForEmail: raw.reservedForEmail || null,
    reservedForUid: raw.reservedForUid || null,
    revokedAt: raw.revokedAt || null,
    revokedBy: raw.revokedBy || null,
    revocationReason: raw.revocationReason || null,
    expiresAt: raw.expiresAt || null,
  };
}

/**
 * Public non-PII invitation summary strictly for `GET /api/teacher-invitations/by-subject`.
 * Never discloses invitation codes, passwords, teacher/claimant emails, WhatsApp numbers,
 * names, UIDs, creator/revoker metadata, or redemption details.
 */
export function sanitizePublicInvitationSummary(
  id: string,
  raw: Record<string, any>,
  nowMs: number
): Record<string, any> {
  const parsed = parseClassAndSection(raw.assignedClass, raw.className, raw.sectionName);
  const maxUses = typeof raw.maxUses === 'number' && raw.maxUses > 0 ? raw.maxUses : 1;
  const usedCount =
    typeof raw.usedCount === 'number' && raw.usedCount >= 0
      ? raw.usedCount
      : raw.status === 'claimed'
      ? maxUses
      : 0;
  const effectiveStatus = computeEffectiveInvitationStatus(
    { ...raw, maxUses, usedCount } as Partial<SubjectInvitation>,
    nowMs
  );
  const remainingUses = Math.max(0, maxUses - usedCount);

  return {
    id: raw.id || id,
    subjectId: String(raw.subjectId || ''),
    sectionSubjectOfferingId: String(raw.sectionSubjectOfferingId || raw.subjectId || ''),
    catalogSubjectId: raw.catalogSubjectId || null,
    subjectName: String(raw.subjectName || ''),
    subjectCode: String(raw.subjectCode || ''),
    assignedClass: parsed.displayClass,
    classId: raw.classId || null,
    className: parsed.className,
    sectionId: raw.sectionId || null,
    sectionName: parsed.sectionName,
    academicSession: raw.academicSession || null,
    institutionId: String(raw.institutionId || 'awkum'),
    institutionName: String(raw.institutionName || DEFAULT_INSTITUTION_NAME),
    creditHours: typeof raw.creditHours === 'number' ? raw.creditHours : 3,
    status: effectiveStatus,
    active: effectiveStatus === 'available' || effectiveStatus === 'reserved',
    isReusable: maxUses > 1,
    maxUses,
    usedCount,
    remainingUses,
    isFull: remainingUses <= 0,
    expiresAt: raw.expiresAt || null,
    createdAt: String(raw.createdAt || ''),
    updatedAt: raw.updatedAt || null,
  };
}

async function resolveMasterAdmin(
  req: Request,
  res: Response,
  deps: TeacherInvitationRouterDeps
): Promise<InvitationVerifiedCaller | null> {
  return requireMasterAdminRequest({
    req,
    res,
    authenticate: deps.authenticate,
    getDoc: deps.db.getDoc,
    options: {
      forbiddenMessage: 'Forbidden: Only the authorized Master Administrator can perform this action.',
    },
  });
}

function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function toEmailSlug(email: string): string {
  return normalizeEmail(email).replace(/[@.]/g, '_');
}

function normalizeSubjectList(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.map((v) => String(v || '').trim()).filter(Boolean)));
}

export function createTeacherInvitationRouter(deps: TeacherInvitationRouterDeps) {
  const router = express.Router();
  const getNowMs = deps.now || (() => Date.now());
  const maxAttempts = deps.rateLimitMaxAttempts ?? 12;
  const windowMs = deps.rateLimitWindowMs ?? 5 * 60 * 1000;
  const attemptsMap = new Map<string, number[]>();

  function checkRateLimit(req: Request, codeKey: string, res: Response): boolean {
    const key = `${getClientIp(req)}::${normalizeInvitationCode(codeKey) || 'anon'}`;
    const now = getNowMs();
    const history = (attemptsMap.get(key) || []).filter((ts) => now - ts < windowMs);
    if (history.length >= maxAttempts) {
      res.status(429).json({
        error: 'Too many invitation verification attempts. Please wait a few minutes and try again.',
        code: 'RATE_LIMITED',
      });
      return false;
    }
    history.push(now);
    attemptsMap.set(key, history);
    if (attemptsMap.size > 5000) {
      for (const [k, list] of attemptsMap.entries()) {
        if (list.every((ts) => now - ts >= windowMs)) attemptsMap.delete(k);
      }
    }
    return true;
  }

  // 1. POST /api/teacher-invitations/create (Master Admin only)
  router.post('/create', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const {
      subjectId,
      sectionSubjectOfferingId,
      classId,
      className,
      sectionId,
      sectionName,
      assignedClass,
      institutionId,
      institutionName,
      expiresAt,
      maxUses,
      boundTeacherEmail,
      revokePreviousUnused,
    } = req.body || {};

    const cleanOfferingId = String(sectionSubjectOfferingId || '').trim();
    const cleanSubjectId = String(subjectId || cleanOfferingId || '').trim();
    if (!cleanSubjectId) {
      res.status(400).json({ error: 'Valid subjectId or sectionSubjectOfferingId is required.', code: 'INVALID_SUBJECT_ID' });
      return;
    }
    if (cleanOfferingId && subjectId && cleanOfferingId !== String(subjectId).trim()) {
      res.status(400).json({
        error: 'sectionSubjectOfferingId does not match subjectId.',
        code: 'INVALID_OFFERING_ID',
      });
      return;
    }

    const parsedMaxUses = maxUses === undefined || maxUses === null ? 1 : Number(maxUses);
    if (!Number.isInteger(parsedMaxUses) || parsedMaxUses < 1 || parsedMaxUses > 50) {
      res.status(400).json({
        error: 'maxUses must be a whole number between 1 and 50.',
        code: 'INVALID_MAX_USES',
      });
      return;
    }

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();

    let cleanExpiresAt: string | null = null;
    if (expiresAt) {
      const expMs = Date.parse(String(expiresAt));
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        res.status(400).json({
          error: 'Expiration date/time must be in the future.',
          code: 'INVALID_EXPIRES_AT',
        });
        return;
      }
      cleanExpiresAt = new Date(expMs).toISOString();
    }

    const cleanBoundEmail = boundTeacherEmail ? normalizeEmail(String(boundTeacherEmail)) : null;
    if (cleanBoundEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanBoundEmail)) {
      res.status(400).json({ error: 'Invalid boundTeacherEmail format.', code: 'INVALID_EMAIL' });
      return;
    }

    try {
      let subjectDoc = await deps.db.getDoc('subjects', cleanSubjectId, admin.idToken);
      if (!subjectDoc) {
        // Retry once briefly in case client setDoc just committed before REST read
        await new Promise((resolve) => setTimeout(resolve, 200));
        subjectDoc = await deps.db.getDoc('subjects', cleanSubjectId, admin.idToken);
      }

      if (
        !subjectDoc ||
        subjectDoc.isArchived === true ||
        subjectDoc.status === 'Archived' ||
        subjectDoc.offeringStatus === 'archived' ||
        subjectDoc.offeringStatus === 'inactive'
      ) {
        res.status(404).json({
          error: 'Target subject offering not found, inactive, or archived.',
          code: 'SUBJECT_NOT_FOUND',
        });
        return;
      }

      const reqClassId = classId ? String(classId).trim() : '';
      const reqSectionId = sectionId ? String(sectionId).trim() : '';
      const offeringClassId = subjectDoc.classId ? String(subjectDoc.classId).trim() : '';
      const offeringSectionId = subjectDoc.sectionId ? String(subjectDoc.sectionId).trim() : '';

      // Offering ownership validation: never allow cross-class or cross-section spoofing
      if (reqClassId && offeringClassId && reqClassId !== offeringClassId) {
        res.status(409).json({
          error: 'Selected class does not match the canonical class owning this section subject offering.',
          code: 'OFFERING_SCOPE_MISMATCH',
        });
        return;
      }
      if (reqSectionId && offeringSectionId && reqSectionId !== offeringSectionId) {
        res.status(409).json({
          error: 'Selected section does not match the canonical section owning this section subject offering.',
          code: 'OFFERING_SCOPE_MISMATCH',
        });
        return;
      }

      const resolvedClassId = offeringClassId || reqClassId || null;
      const resolvedSectionId = offeringSectionId || reqSectionId || null;

      let resolvedClassName = className ? String(className).trim() : String(subjectDoc.className || '').trim();
      let resolvedSectionName = sectionName ? String(sectionName).trim() : String(subjectDoc.sectionName || '').trim();

      if (resolvedClassId) {
        const clsDoc = await deps.db.getDoc('academicClasses', resolvedClassId, admin.idToken).catch(() => null);
        if (clsDoc && (clsDoc.status === 'Archived' || clsDoc.status === 'Inactive')) {
          res.status(409).json({
            error: 'Cannot create teacher invitation for an inactive or archived class.',
            code: 'PARENT_CLASS_INACTIVE',
          });
          return;
        }
        if (clsDoc?.name && !resolvedClassName) {
          resolvedClassName = String(clsDoc.name).trim();
        }
      }
      if (resolvedSectionId) {
        const secDoc = await deps.db.getDoc('sections', resolvedSectionId, admin.idToken).catch(() => null);
        if (secDoc && (secDoc.status === 'Archived' || secDoc.status === 'Inactive')) {
          res.status(409).json({
            error: 'Cannot create teacher invitation for an inactive or archived section.',
            code: 'PARENT_SECTION_INACTIVE',
          });
          return;
        }
        if (secDoc?.classId && resolvedClassId && String(secDoc.classId).trim() !== resolvedClassId) {
          res.status(409).json({
            error: 'Selected section does not belong to the selected academic class.',
            code: 'OFFERING_SCOPE_MISMATCH',
          });
          return;
        }
        if (secDoc?.name && !resolvedSectionName) {
          resolvedSectionName = String(secDoc.name).trim();
        }
      }

      const parsedScope = parseClassAndSection(
        assignedClass || subjectDoc.assignedClass,
        resolvedClassName || subjectDoc.className,
        resolvedSectionName || subjectDoc.sectionName
      );

      // Load existing invitations once to enforce global code uniqueness across all sections/history
      // and support optional atomic superseding of previous unused invitations for this exact offering.
      const existingInvs = await deps.db.listDocs('subjectInvitations', admin.idToken, 1000).catch(() => []);
      const existingNormalizedCodes = new Set<string>();
      const existingCodeHashes = new Set<string>();
      for (const invDoc of existingInvs) {
        const existingCode = normalizeInvitationCode(invDoc.data?.invitationCode);
        if (existingCode) {
          existingNormalizedCodes.add(existingCode);
          existingCodeHashes.add(hashInvitationCode(existingCode));
        }
        if (invDoc.data?.invitationCodeHash) {
          existingCodeHashes.add(String(invDoc.data.invitationCodeHash));
        }
      }

      // Optional atomic superseding of previous unused invitations for this exact offering
      // (NEVER touches claimed invitations or existing active subjectTeacherAssignments)
      let revokedPreviousCount = 0;
      if (revokePreviousUnused === true) {
        const unusedForOffering = existingInvs.filter(
          (d) =>
            (d.data.sectionSubjectOfferingId === cleanSubjectId || d.data.subjectId === cleanSubjectId) &&
            ['available', 'active', 'reserved', 'registration_pending_verification'].includes(
              String(d.data.status || '')
            )
        );
        for (const oldInv of unusedForOffering) {
          await deps.db.setDoc(
            'subjectInvitations',
            oldInv.id,
            {
              ...oldInv.data,
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: admin.email,
              revocationReason: 'Superseded by newly regenerated invitation credentials',
              updatedAt: nowIso,
            },
            admin.idToken
          );
          revokedPreviousCount++;
        }
      }

      const codeGenerator = deps.generateInvitationCode || generateSecureInvitationCode;
      const passGenerator = deps.generateInvitationPassword || generateSecureInvitationPassword;

      let invitationCode = '';
      for (let attempt = 0; attempt < 25; attempt++) {
        const candidate = normalizeInvitationCode(codeGenerator(subjectDoc.code || subjectDoc.name));
        if (!isStandardInvitationCode(candidate)) {
          continue;
        }
        const candidateHash = hashInvitationCode(candidate);
        if (existingNormalizedCodes.has(candidate) || existingCodeHashes.has(candidateHash)) {
          continue;
        }
        const existingByQuery = await deps.db
          .findInvitationByCode(candidate, admin.idToken)
          .catch(() => null);
        if (existingByQuery) {
          existingNormalizedCodes.add(candidate);
          existingCodeHashes.add(candidateHash);
          continue;
        }
        invitationCode = candidate;
        break;
      }

      if (!invitationCode) {
        res.status(500).json({
          error: 'Could not allocate a globally unique invitation code. Please try again.',
          code: 'INVITATION_CODE_GENERATION_FAILED',
        });
        return;
      }

      let invitationPassword = '';
      for (let attempt = 0; attempt < 32; attempt++) {
        const candidatePass = passGenerator();
        if (
          isStandardInvitationPassword(candidatePass) &&
          areInvitationCredentialsDistinct(invitationCode, candidatePass)
        ) {
          invitationPassword = candidatePass;
          break;
        }
      }

      if (!invitationPassword) {
        res.status(500).json({
          error: 'Could not generate distinct invitation password credentials. Please try again.',
          code: 'INVITATION_PASSWORD_GENERATION_FAILED',
        });
        return;
      }

      const invitationId = `inv_${cleanSubjectId}_${crypto.randomBytes(6).toString('hex')}`;

      const recordToPersist: Record<string, any> = {
        id: invitationId,
        subjectId: cleanSubjectId,
        sectionSubjectOfferingId: cleanSubjectId,
        catalogSubjectId: subjectDoc.catalogSubjectId || null,
        subjectName: String(subjectDoc.name || ''),
        subjectCode: String(subjectDoc.code || ''),
        creditHours: typeof subjectDoc.creditHours === 'number' ? subjectDoc.creditHours : 3,
        assignedClass: parsedScope.displayClass,
        classId: resolvedClassId,
        className: parsedScope.className,
        sectionId: resolvedSectionId,
        sectionName: parsedScope.sectionName,
        academicSession: subjectDoc.academicSession || null,
        institutionId: String(institutionId || subjectDoc.institutionId || 'awkum'),
        institutionName: String(institutionName || subjectDoc.institutionName || DEFAULT_INSTITUTION_NAME),
        invitationCode,
        invitationCodeHash: hashInvitationCode(invitationCode),
        invitationPasswordHash: hashInvitationPassword(invitationPassword),
        // SECURITY INVARIANT: Never persist plaintext invitationPassword
        status: 'active',
        boundTeacherEmail: cleanBoundEmail,
        maxUses: parsedMaxUses,
        usedCount: 0,
        redemptions: [],
        createdAt: nowIso,
        createdBy: admin.email,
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
      };

      const sanitizedSubjectDoc: Record<string, any> = {};
      for (const [k, v] of Object.entries(subjectDoc)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && '_methodName' in v) {
          continue;
        }
        sanitizedSubjectDoc[k] = v;
      }

      await deps.db.setDoc('subjectInvitations', invitationId, recordToPersist, admin.idToken);
      await deps.db.setDoc(
        'subjects',
        cleanSubjectId,
        {
          ...sanitizedSubjectDoc,
          invitationId,
          invitationCode,
          invitationStatus: subjectDoc.status === 'Assigned' ? 'claimed' : 'active',
          updatedAt: nowIso,
        },
        admin.idToken
      );
      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'SUBJECT_INVITATION_CREATED',
            performedBy: admin.email,
            details: `Generated invitation ${invitationCode} for ${subjectDoc.name} (${parsedScope.displayClass}, offering=${cleanSubjectId}) · maxUses=${parsedMaxUses}${revokedPreviousCount > 0 ? ` · superseded=${revokedPreviousCount}` : ''}`,
            category: 'security',
            status: 'success',
            timestamp: nowIso,
          },
          admin.idToken
        )
        .catch(() => {});

      res.status(201).json({
        success: true,
        invitation: sanitizeInvitationRecord(invitationId, recordToPersist, nowMs, { includeCode: true }),
        invitationCode,
        invitationPassword,
        revokedPreviousCount,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_invitations.create',
        fallbackCode: 'INVITATION_CREATE_FAILED',
        fallbackMessage: 'Failed to create subject invitation.',
      });
    }
  });

  // 2. GET /api/teacher-invitations/list (Master Admin only)
  router.get('/list', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const filterSubjectId = req.query.subjectId ? String(req.query.subjectId).trim() : '';
    const nowMs = getNowMs();
    try {
      const docs = await deps.db.listDocs('subjectInvitations', admin.idToken, 500);
      const filtered = docs
        .filter((d) => !filterSubjectId || d.data.subjectId === filterSubjectId)
        .map((d) => sanitizeInvitationRecord(d.id, d.data, nowMs, { includeCode: true }))
        .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
      res.json({ success: true, invitations: filtered });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_invitations.list',
        fallbackCode: 'INVITATION_LIST_FAILED',
        fallbackMessage: 'Failed to load invitations.',
      });
    }
  });

  // 3. GET /api/teacher-invitations/by-subject (Strict non-PII public workflow summary)
  router.get('/by-subject', async (req: Request, res: Response) => {
    const subjectId = req.query.subjectId ? String(req.query.subjectId).trim() : '';
    if (!subjectId) {
      res.status(400).json({ error: 'subjectId query parameter is required.' });
      return;
    }

    const caller = await deps.authenticate(req).catch(() => null);
    const idToken = caller?.idToken || '';
    const nowMs = getNowMs();

    try {
      const docs = await deps.db.listDocs('subjectInvitations', idToken, 300);
      const matching = docs
        .filter((d) => d.data.subjectId === subjectId)
        .map((d) => sanitizePublicInvitationSummary(d.id, d.data, nowMs))
        .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

      const latest = matching[0] || null;
      res.json({
        success: true,
        invitation: latest,
        invitations: matching,
      });
    } catch {
      res.json({ success: true, invitation: null, invitations: [] });
    }
  });

  // 4. POST /api/teacher-invitations/revoke (Master Admin only)
  router.post('/revoke', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { invitationId, subjectId, reason } = req.body || {};
    const cleanInvId = String(invitationId || '').trim();
    const cleanSubjId = String(subjectId || '').trim();

    if (!cleanInvId && !cleanSubjId) {
      res.status(400).json({ error: 'invitationId or subjectId is required.' });
      return;
    }

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();
    const cleanReason = String(reason || 'Revoked by Master Admin').trim();

    try {
      let targets: Array<{ id: string; data: Record<string, any> }> = [];
      if (cleanInvId) {
        const doc = await deps.db.getDoc('subjectInvitations', cleanInvId, admin.idToken);
        if (!doc) {
          res.status(404).json({ error: 'Invitation not found.', code: 'INVITATION_NOT_FOUND' });
          return;
        }
        const currentEffective = computeEffectiveInvitationStatus(doc as Partial<SubjectInvitation>, nowMs);
        if (currentEffective === 'claimed') {
          res.status(409).json({
            error:
              'This invitation has already been fully redeemed. Revoking an invitation cannot revoke an already-assigned teacher; use Revoke Teacher Assignment instead.',
            code: 'INVITATION_ALREADY_CLAIMED',
          });
          return;
        }
        targets = [{ id: cleanInvId, data: doc }];
      } else {
        const all = await deps.db.listDocs('subjectInvitations', admin.idToken, 500);
        targets = all.filter(
          (d) =>
            (d.data.sectionSubjectOfferingId === cleanSubjId || d.data.subjectId === cleanSubjId) &&
            ['available', 'active', 'reserved', 'registration_pending_verification'].includes(
              String(d.data.status || '')
            )
        );
      }

      for (const target of targets) {
        await deps.db.setDoc(
          'subjectInvitations',
          target.id,
          {
            ...target.data,
            status: 'revoked',
            revokedAt: nowIso,
            revokedBy: admin.email,
            revocationReason: cleanReason,
            updatedAt: nowIso,
          },
          admin.idToken
        );

        const targetSubjId = String(target.data.subjectId || cleanSubjId || '');
        if (targetSubjId) {
          const subj = await deps.db.getDoc('subjects', targetSubjId, admin.idToken).catch(() => null);
          if (subj && subj.invitationId === target.id) {
            await deps.db.setDoc(
              'subjects',
              targetSubjId,
              {
                ...subj,
                invitationStatus: 'revoked',
                updatedAt: nowIso,
              },
              admin.idToken
            );
          }
        }
      }

      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'SUBJECT_INVITATION_REVOKED',
            performedBy: admin.email,
            details: `Revoked ${targets.length} invitation(s) (${cleanInvId || cleanSubjId}): ${cleanReason}`,
            category: 'security',
            status: 'warning',
            timestamp: nowIso,
          },
          admin.idToken
        )
        .catch(() => {});

      res.json({ success: true, revokedCount: targets.length });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_invitations.revoke',
        fallbackCode: 'INVITATION_REVOKE_FAILED',
        fallbackMessage: 'Failed to revoke invitation.',
      });
    }
  });

  // 5. POST /api/teacher-invitations/verify (Rate-limited; supports pre-auth signup & authenticated Join Another Subject)
  router.post('/verify', async (req: Request, res: Response) => {
    const { invitationCode, invitationPassword } = req.body || {};
    const normalizedCode = normalizeInvitationCode(invitationCode);
    const rawPassword = typeof invitationPassword === 'string' ? invitationPassword : '';

    if (!normalizedCode || !rawPassword) {
      res.status(400).json({
        error: 'Both invitation code and invitation password are required.',
        code: 'MISSING_CREDENTIALS',
      });
      return;
    }

    if (!checkRateLimit(req, normalizedCode, res)) return;

    const caller = await deps.authenticate(req).catch(() => null);
    const nowMs = getNowMs();

    try {
      const found = await deps.db.findInvitationByCode(normalizedCode, caller?.idToken || '');
      if (!found) {
        res.status(401).json({
          error: 'Invalid invitation code or password.',
          code: 'INVALID_CREDENTIALS',
        });
        return;
      }

      const inv = found.data;
      const passwordMatches = verifyInvitationPassword(
        rawPassword,
        inv.invitationPasswordHash,
        inv.passwordHash
      );

      if (!passwordMatches) {
        res.status(401).json({
          error: 'Invalid invitation code or password.',
          code: 'INVALID_CREDENTIALS',
        });
        return;
      }

      const effectiveStatus = computeEffectiveInvitationStatus(inv as Partial<SubjectInvitation>, nowMs);
      if (effectiveStatus === 'revoked') {
        res.status(403).json({
          error: 'This invitation has been revoked by the institution administrator.',
          code: 'INVITATION_REVOKED',
        });
        return;
      }
      if (effectiveStatus === 'expired') {
        res.status(410).json({
          error: 'This invitation has expired. Please request a new invitation from the Master Admin.',
          code: 'INVITATION_EXPIRED',
        });
        return;
      }
      if (effectiveStatus === 'claimed') {
        res.status(409).json({
          error: 'This invitation has already reached its maximum redemption limit.',
          code: 'INVITATION_EXHAUSTED',
        });
        return;
      }
      if (!isStandardInvitationCode(inv.invitationCode || normalizedCode)) {
        res.status(409).json({
          error:
            'This unused legacy invitation uses an outdated format and must be regenerated in the standard XXXX-XXXX format by the Master Administrator.',
          code: 'LEGACY_INVITATION_REGENERATE_REQUIRED',
        });
        return;
      }

      if (caller && inv.reservedForUid && inv.reservedForUid !== caller.uid && effectiveStatus === 'reserved') {
        res.status(409).json({
          error: 'This invitation is currently reserved by another verification session.',
          code: 'INVITATION_RESERVED',
        });
        return;
      }

      if (caller && inv.boundTeacherEmail) {
        if (normalizeEmail(inv.boundTeacherEmail) !== normalizeEmail(caller.email)) {
          res.status(403).json({
            error: 'This invitation is bound to a different institutional email address.',
            code: 'INVITATION_EMAIL_MISMATCH',
          });
          return;
        }
      }

      const subjectId = String(inv.subjectId || '');
      const subjectDoc = subjectId
        ? (await deps.db.getDoc('publicSubjectOfferings', subjectId, caller?.idToken || '').catch(() => null)) ||
          (await deps.db.getDoc('subjects', subjectId, caller?.idToken || '').catch(() => null))
        : null;

      if (
        subjectDoc &&
        (subjectDoc.isArchived === true ||
          subjectDoc.status === 'Archived' ||
          subjectDoc.offeringStatus === 'archived' ||
          subjectDoc.offeringStatus === 'inactive')
      ) {
        res.status(409).json({
          error: 'The target subject offering for this invitation is inactive or archived.',
          code: 'SUBJECT_ARCHIVED',
        });
        return;
      }

      if (
        subjectDoc &&
        ((inv.classId && subjectDoc.classId && String(inv.classId).trim() !== String(subjectDoc.classId).trim()) ||
          (inv.sectionId && subjectDoc.sectionId && String(inv.sectionId).trim() !== String(subjectDoc.sectionId).trim()))
      ) {
        res.status(409).json({
          error: 'Invitation scope does not match the canonical class and section of the target offering.',
          code: 'OFFERING_SCOPE_MISMATCH',
        });
        return;
      }

      const verifyClassId = String(inv.classId || subjectDoc?.classId || '').trim();
      const verifySectionId = String(inv.sectionId || subjectDoc?.sectionId || '').trim();
      if (verifyClassId) {
        const clsDoc = await deps.db.getDoc('academicClasses', verifyClassId, caller?.idToken || '').catch(() => null);
        if (clsDoc && (clsDoc.status === 'Archived' || clsDoc.status === 'Inactive')) {
          res.status(409).json({
            error: 'The parent academic class for this invitation is inactive or archived.',
            code: 'PARENT_CLASS_INACTIVE',
          });
          return;
        }
      }
      if (verifySectionId) {
        const secDoc =
          (await deps.db.getDoc('publicSections', verifySectionId, caller?.idToken || '').catch(() => null)) ||
          (await deps.db.getDoc('sections', verifySectionId, caller?.idToken || '').catch(() => null));
        if (secDoc && (secDoc.status === 'Archived' || secDoc.status === 'Inactive')) {
          res.status(409).json({
            error: 'The parent section for this invitation is inactive or archived.',
            code: 'PARENT_SECTION_INACTIVE',
          });
          return;
        }
        if (secDoc?.classId && verifyClassId && String(secDoc.classId).trim() !== verifyClassId) {
          res.status(409).json({
            error: 'Invitation section does not belong to the specified academic class.',
            code: 'OFFERING_SCOPE_MISMATCH',
          });
          return;
        }
      }

      const parsedScope = parseClassAndSection(
        inv.assignedClass || subjectDoc?.assignedClass,
        inv.className || subjectDoc?.className,
        inv.sectionName || subjectDoc?.sectionName
      );

      let alreadyAssigned = false;
      let existingAssignmentId: string | null = null;
      let teacherIdentity: InvitationMetadataPreview['teacherIdentity'] = null;

      if (caller) {
        const emailSlug = toEmailSlug(caller.email);
        const [uidProfile, emailProfile, allAssignments] = await Promise.all([
          deps.db.getDoc('users', caller.uid, caller.idToken).catch(() => null),
          deps.db.getDoc('users', emailSlug, caller.idToken).catch(() => null),
          typeof deps.db.queryDocs === 'function'
            ? deps.db
                .queryDocs(
                  'subjectTeacherAssignments',
                  [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
                  caller.idToken,
                  400
                )
                .catch(() => [])
            : deps.db.listDocs('subjectTeacherAssignments', caller.idToken, 400).catch(() => []),
        ]);
        const profile = (uidProfile || emailProfile) as Partial<AdminUser> | null;
        const eligibility = isTeacherEligibleToRedeem(profile, caller.emailVerified !== false);
        if (!eligibility.eligible) {
          res.status(403).json({
            error: eligibility.reason || 'Your account is not eligible to redeem this invitation.',
            code: eligibility.code || 'TEACHER_INELIGIBLE',
          });
          return;
        }

        teacherIdentity = {
          uid: caller.uid,
          name: String(profile?.name || caller.email.split('@')[0] || 'Faculty Member'),
          email: caller.email,
        };

        const targetScopeKey = buildAssignmentScopeKey({
          subjectId,
          classId: inv.classId || subjectDoc?.classId,
          className: parsedScope.className,
          assignedClass: parsedScope.displayClass,
          sectionId: inv.sectionId || subjectDoc?.sectionId,
          sectionName: parsedScope.sectionName,
        });

        const activeDuplicate = allAssignments.find(
          (item) =>
            item.data.teacherUid === caller.uid &&
            item.data.status === 'active' &&
            buildAssignmentScopeKey(item.data) === targetScopeKey
        );

        if (activeDuplicate) {
          alreadyAssigned = true;
          existingAssignmentId = activeDuplicate.id;
          res.status(409).json({
            error: 'You are already actively assigned to this subject and section.',
            code: 'ALREADY_ASSIGNED',
            existingAssignmentId,
          });
          return;
        }
      }

      const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
      const usedCount = typeof inv.usedCount === 'number' && inv.usedCount >= 0 ? inv.usedCount : 0;

      const preview: InvitationMetadataPreview = {
        invitationId: found.id,
        invitationCode: String(inv.invitationCode || normalizedCode),
        subjectId,
        sectionSubjectOfferingId: String(inv.sectionSubjectOfferingId || subjectId),
        catalogSubjectId: inv.catalogSubjectId || subjectDoc?.catalogSubjectId || null,
        subjectName: String(inv.subjectName || subjectDoc?.name || ''),
        subjectCode: String(inv.subjectCode || subjectDoc?.code || ''),
        creditHours: typeof inv.creditHours === 'number' ? inv.creditHours : subjectDoc?.creditHours ?? 3,
        assignedClass: parsedScope.displayClass,
        classId: String(inv.classId || subjectDoc?.classId || ''),
        className: parsedScope.className,
        sectionId: String(inv.sectionId || subjectDoc?.sectionId || ''),
        sectionName: parsedScope.sectionName,
        academicSession: inv.academicSession || subjectDoc?.academicSession || null,
        institutionName: String(inv.institutionName || subjectDoc?.institutionName || DEFAULT_INSTITUTION_NAME),
        status: effectiveStatus,
        expiresAt: inv.expiresAt || null,
        maxUses,
        usedCount,
        remainingUses: Math.max(0, maxUses - usedCount),
        boundTeacherEmail: inv.boundTeacherEmail ? normalizeEmail(inv.boundTeacherEmail) : null,
        teacherIdentity,
        alreadyAssigned,
        existingAssignmentId,
      };

      res.json({
        success: true,
        preview,
        subject: {
          id: preview.subjectId,
          name: preview.subjectName,
          code: preview.subjectCode,
          assignedClass: preview.assignedClass,
          className: preview.className,
          sectionName: preview.sectionName,
          creditHours: preview.creditHours,
          status: subjectDoc?.status || 'Unassigned',
        } as Partial<SubjectConfig>,
        invitation: sanitizeInvitationRecord(found.id, inv, nowMs, { includeCode: true }),
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_invitations.verify',
        fallbackCode: 'VERIFY_FAILED',
        fallbackMessage: 'Unable to verify invitation credentials.',
      });
    }
  });

  const RESERVATION_TTL_MS = 30 * 60 * 1000; // 30 minutes

  function isReservationActivelyHeldByOther(
    inv: Record<string, any>,
    callerUid: string,
    nowMs: number
  ): boolean {
    const reservedUid = String(inv.reservedForUid || '').trim();
    if (!reservedUid || reservedUid === callerUid) return false;
    const status = String(inv.status || '').toLowerCase();
    if (status !== 'reserved' && status !== 'registration_pending_verification') return false;
    if (inv.reservedExpiresAt) {
      const expMs = Date.parse(String(inv.reservedExpiresAt));
      if (!Number.isNaN(expMs) && expMs <= nowMs) {
        return false; // Expired reservation may be reclaimed safely
      }
    }
    return true;
  }

  // 6. POST /api/teacher-invitations/reserve (Authenticated caller only — transactional, password-verified)
  // Atomically verifies invitation credentials, enforces single-use concurrency/TTL lock, and writes a
  // non-privileged pending-teacher provisioning profile so the user can NEVER be auto-provisioned as a Student
  // while completing email verification.
  router.post('/reserve', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    const { invitationId, invitationCode, invitationPassword, teacherName, whatsappNumber } =
      req.body || {};
    const normalizedCode = normalizeInvitationCode(invitationCode);
    const rawPassword = typeof invitationPassword === 'string' ? invitationPassword : '';

    if ((!normalizedCode && !invitationId) || !rawPassword) {
      res.status(400).json({
        error: 'Invitation code and password are required to reserve a teacher invitation.',
        code: 'MISSING_CREDENTIALS',
      });
      return;
    }

    if (!checkRateLimit(req, normalizedCode || String(invitationId), res)) return;

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();
    const reservedExpiresAt = new Date(nowMs + RESERVATION_TTL_MS).toISOString();
    const emailSlug = toEmailSlug(caller.email);

    try {
      const outcome = await deps.db.runTransaction(caller.idToken, async (tx) => {
        // 1. ALL READS FIRST
        const [uidProfile, emailProfile, target, allSubjectAssignments] = await Promise.all([
          tx.getDoc('users', caller.uid),
          tx.getDoc('users', emailSlug),
          invitationId
            ? tx.getDoc('subjectInvitations', String(invitationId)).then((data) =>
                data ? { id: String(invitationId), data } : null
              )
            : tx.findInvitationByCode(normalizedCode),
          tx.listDocs('subjectTeacherAssignments', 600),
        ]);

        const existingProfile = (uidProfile || emailProfile) as Partial<AdminUser> | null;
        if (existingProfile?.status === 'suspended') {
          throw {
            status: 403,
            code: 'ACCOUNT_SUSPENDED',
            message: 'Your account is suspended. Contact the Master Administrator.',
          };
        }
        if (existingProfile?.teacherStatus === 'revoked') {
          throw {
            status: 403,
            code: 'TEACHER_REVOKED',
            message:
              'Your Teacher access has been revoked by the Master Administrator and cannot reserve invitations.',
          };
        }
        if (
          existingProfile &&
          (existingProfile.role === 'student' ||
            existingProfile.role === 'cr' ||
            existingProfile.isCR === true)
        ) {
          throw {
            status: 403,
            code: 'FORBIDDEN_NON_TEACHER',
            message:
              'Existing student or CR accounts cannot convert to Teacher via invitation registration. Please register with a dedicated faculty email or contact the Master Administrator.',
          };
        }

        if (!target) {
          throw {
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid invitation code or password.',
          };
        }

        const inv = target.data;
        if (
          !verifyInvitationPassword(rawPassword, inv.invitationPasswordHash, inv.passwordHash)
        ) {
          throw {
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid invitation code or password.',
          };
        }

        const status = computeEffectiveInvitationStatus(inv as Partial<SubjectInvitation>, nowMs);
        if (status === 'revoked') {
          throw {
            status: 403,
            code: 'INVITATION_REVOKED',
            message: 'This invitation has been revoked by the Master Administrator.',
          };
        }
        if (status === 'expired') {
          throw {
            status: 410,
            code: 'INVITATION_EXPIRED',
            message: 'This invitation has expired.',
          };
        }
        if (status === 'claimed') {
          throw {
            status: 409,
            code: 'INVITATION_EXHAUSTED',
            message: 'This invitation has already been fully redeemed.',
          };
        }
        if (!isStandardInvitationCode(inv.invitationCode || normalizedCode)) {
          throw {
            status: 409,
            code: 'LEGACY_INVITATION_REGENERATE_REQUIRED',
            message:
              'This unused legacy invitation uses an outdated format and must be regenerated in the standard XXXX-XXXX format by the Master Administrator.',
          };
        }
        if (isReservationActivelyHeldByOther(inv, caller.uid, nowMs)) {
          throw {
            status: 409,
            code: 'INVITATION_RESERVED',
            message: 'This invitation is currently reserved by another faculty registration in progress.',
          };
        }

        if (
          inv.boundTeacherEmail &&
          normalizeEmail(inv.boundTeacherEmail) !== normalizeEmail(caller.email)
        ) {
          throw {
            status: 403,
            code: 'INVITATION_EMAIL_MISMATCH',
            message: 'This invitation is restricted to a different faculty email address.',
          };
        }

        const subjectId = String(inv.subjectId || '');
        if (!subjectId) {
          throw {
            status: 400,
            code: 'INVALID_INVITATION_SUBJECT',
            message: 'Invitation does not reference a valid subject.',
          };
        }

        const subjectDoc = await tx.getDoc('subjects', subjectId);
        if (
          !subjectDoc ||
          subjectDoc.isArchived === true ||
          subjectDoc.status === 'Archived' ||
          subjectDoc.offeringStatus === 'archived' ||
          subjectDoc.offeringStatus === 'inactive'
        ) {
          throw {
            status: 409,
            code: 'SUBJECT_ARCHIVED',
            message: 'Target subject offering no longer exists, is inactive, or has been archived.',
          };
        }

        if (
          (inv.classId && subjectDoc.classId && String(inv.classId).trim() !== String(subjectDoc.classId).trim()) ||
          (inv.sectionId && subjectDoc.sectionId && String(inv.sectionId).trim() !== String(subjectDoc.sectionId).trim())
        ) {
          throw {
            status: 409,
            code: 'OFFERING_SCOPE_MISMATCH',
            message: 'Invitation scope does not match the canonical class and section of the target subject offering.',
          };
        }

        const boundClassId = String(inv.classId || subjectDoc.classId || '').trim();
        const boundSectionId = String(inv.sectionId || subjectDoc.sectionId || '').trim();
        if (boundClassId) {
          const parentClassDoc = await tx.getDoc('academicClasses', boundClassId);
          if (parentClassDoc && (parentClassDoc.status === 'Archived' || parentClassDoc.status === 'Inactive')) {
            throw {
              status: 409,
              code: 'PARENT_CLASS_INACTIVE',
              message: 'Cannot reserve invitation because the parent academic class is inactive or archived.',
            };
          }
        }
        if (boundSectionId) {
          const parentSectionDoc = await tx.getDoc('sections', boundSectionId);
          if (parentSectionDoc && (parentSectionDoc.status === 'Archived' || parentSectionDoc.status === 'Inactive')) {
            throw {
              status: 409,
              code: 'PARENT_SECTION_INACTIVE',
              message: 'Cannot reserve invitation because the parent section is inactive or archived.',
            };
          }
          if (parentSectionDoc?.classId && boundClassId && String(parentSectionDoc.classId).trim() !== boundClassId) {
            throw {
              status: 409,
              code: 'OFFERING_SCOPE_MISMATCH',
              message: 'Target section does not belong to the bound academic class.',
            };
          }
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

        const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
        if (maxUses === 1) {
          const conflictingOtherTeacher = allSubjectAssignments.find(
            (a) =>
              a.data.status === 'active' &&
              a.data.teacherUid !== caller.uid &&
              buildAssignmentScopeKey(a.data) === targetScopeKey
          );
          if (conflictingOtherTeacher) {
            throw {
              status: 409,
              code: 'SCOPE_ALREADY_FILLED',
              message: 'Another faculty member already holds an active assignment for this subject section.',
            };
          }
        }

        const cleanTeacherName = String(
          teacherName || existingProfile?.name || caller.email.split('@')[0] || 'Faculty Instructor'
        ).trim();
        const cleanWhatsApp = whatsappNumber ? String(whatsappNumber).trim() : '';

        // 2. WRITES: Reserve invitation & persist non-privileged pending-teacher provisioning profile
        const reservationPatch: Record<string, any> = {
          status: 'reserved',
          reservedAt: nowIso,
          reservedExpiresAt,
          reservedForUid: caller.uid,
          reservedForEmail: caller.email,
          teacherUid: caller.uid,
          teacherEmail: caller.email,
          teacherName: cleanTeacherName,
          ...(cleanWhatsApp ? { teacherWhatsappNumber: cleanWhatsApp } : {}),
          updatedAt: nowIso,
        };
        const updatedInvitation: Record<string, any> = {
          ...inv,
          ...reservationPatch,
        };
        delete updatedInvitation.invitationPassword;

        if (tx.patchDoc) {
          await tx.patchDoc('subjectInvitations', target.id, reservationPatch);
        } else {
          await tx.setDoc('subjectInvitations', target.id, updatedInvitation);
        }

        // Only write a non-privileged pending-teacher provisioning record if the user is not already an active teacher
        const isAlreadyActiveTeacher =
          Boolean(uidProfile) &&
          String(uidProfile?.role || '').toLowerCase() === 'teacher' &&
          String(uidProfile?.teacherStatus || '').toLowerCase() === 'active';

        if (!isAlreadyActiveTeacher) {
          const pendingUserDoc: Record<string, any> = {
            ...(uidProfile || {}),
            id: caller.uid,
            uid: caller.uid,
            name: cleanTeacherName,
            email: caller.email,
            role: 'teacher',
            roles: ['teacher'],
            isCR: false,
            crStatus: 'none',
            status: 'active',
            teacherStatus: 'registration_pending_verification',
            subjectAccessStatus: 'none',
            pendingInvitationId: target.id,
            pendingSubjectId: subjectId,
            assignedSubjects: [],
            assignedClasses: [],
            assignedClass: parsedScope.displayClass,
            department:
              existingProfile?.department || 'Department of Computer Science & Software Engineering',
            registeredDate: existingProfile?.registeredDate || nowIso,
            registeredAt: existingProfile?.registeredAt || nowIso,
            emailVerified: caller.emailVerified === true,
            isFirebaseUser: true,
            ...(cleanWhatsApp ? { phone: cleanWhatsApp, whatsappNumber: cleanWhatsApp } : {}),
            updatedAt: nowIso,
          };
          await tx.setDoc('users', caller.uid, pendingUserDoc);
        }

        await tx.addDoc('auditLogs', {
          action: 'TEACHER_INVITATION_RESERVED',
          performedBy: caller.email,
          details: `Reserved invitation ${target.id} for ${inv.subjectName || subjectDoc.name} (${parsedScope.displayClass}, offering=${subjectId}) pending email verification`,
          category: 'role',
          status: 'success',
          timestamp: nowIso,
        });

        return {
          invitationId: target.id,
          reservedExpiresAt,
          subjectId,
          sectionSubjectOfferingId: subjectId,
          subjectName: String(inv.subjectName || subjectDoc.name || ''),
          subjectCode: String(inv.subjectCode || subjectDoc.code || ''),
          className: parsedScope.className,
          sectionName: parsedScope.sectionName,
          assignedClass: parsedScope.displayClass,
          academicSession: String(inv.academicSession || subjectDoc.academicSession || ''),
          invitation: sanitizeInvitationRecord(target.id, updatedInvitation, nowMs, {
            includeCode: true,
          }),
        };
      });

      res.json({ success: true, ...outcome });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_invitations.reserve',
        fallbackCode: 'RESERVE_FAILED',
        fallbackMessage: 'Failed to reserve invitation.',
        includeSuccessFalse: true,
      });
    }
  });

  // Shared transactional redemption handler for /redeem (existing teacher), /claim (immediate claim),
  // and /complete-registration (post-email-verification completion of a verified reservation).
  async function handleTransactionalRedeem(
    req: Request,
    res: Response,
    mode: 'redeem' | 'claim' | 'complete_reserved'
  ): Promise<void> {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    const {
      invitationCode,
      invitationPassword,
      invitationId,
      teacherName: requestedName,
      whatsappNumber,
    } = req.body || {};

    const normalizedCode = normalizeInvitationCode(invitationCode);
    const rawPassword = typeof invitationPassword === 'string' ? invitationPassword : '';

    if (mode !== 'complete_reserved') {
      if ((!normalizedCode && !invitationId) || !rawPassword) {
        res.status(400).json({
          error: 'Invitation code and password are required to complete redemption.',
          code: 'MISSING_CREDENTIALS',
        });
        return;
      }
      if (!checkRateLimit(req, normalizedCode || String(invitationId), res)) return;
    }

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();
    const emailSlug = toEmailSlug(caller.email);

    try {
      const outcome = await deps.db.runTransaction(caller.idToken, async (tx) => {
        // 1. ALL READS FIRST (Firestore transaction requirement)
        const [uidProfile, emailProfile, directInvTarget, allSubjectAssignments, allInvitationsForLookup] =
          await Promise.all([
            tx.getDoc('users', caller.uid),
            tx.getDoc('users', emailSlug),
            invitationId
              ? tx.getDoc('subjectInvitations', String(invitationId)).then((data) =>
                  data ? { id: String(invitationId), data } : null
                )
              : normalizedCode
              ? tx.findInvitationByCode(normalizedCode)
              : Promise.resolve(null),
            tx.listDocs('subjectTeacherAssignments', 600),
            mode === 'complete_reserved' ? tx.listDocs('subjectInvitations', 600) : Promise.resolve([]),
          ]);

        const existingProfile = (uidProfile || emailProfile) as Partial<AdminUser> | null;

        // Resolve reservation target in complete_reserved mode
        let invTarget = directInvTarget;
        if (mode === 'complete_reserved' && !invTarget) {
          const pendingInvId = String(existingProfile?.pendingInvitationId || '').trim();
          if (pendingInvId) {
            const byPending = allInvitationsForLookup.find((d) => d.id === pendingInvId);
            if (byPending) {
              invTarget = byPending;
            }
          }
          if (!invTarget) {
            const reservedMatch = allInvitationsForLookup.find((d) => {
              const st = String(d.data.status || '').toLowerCase();
              const isPendingState = st === 'reserved' || st === 'registration_pending_verification';
              return (
                isPendingState &&
                (d.data.reservedForUid === caller.uid || d.data.teacherUid === caller.uid)
              );
            });
            if (reservedMatch) {
              invTarget = reservedMatch;
            }
          }
        }

        if (mode === 'redeem') {
          const eligibility = isTeacherEligibleToRedeem(
            existingProfile,
            caller.emailVerified !== false
          );
          if (!eligibility.eligible) {
            throw {
              status: 403,
              code: eligibility.code || 'TEACHER_INELIGIBLE',
              message: eligibility.reason || 'Teacher account is not eligible to join subjects.',
            };
          }
        } else {
          if (caller.emailVerified === false) {
            throw {
              status: 403,
              code: 'EMAIL_NOT_VERIFIED',
              message: 'Please verify your email address before activating your teacher account.',
            };
          }
          if (existingProfile?.status === 'suspended') {
            throw {
              status: 403,
              code: 'ACCOUNT_SUSPENDED',
              message: 'Your account is suspended. Contact the Master Administrator.',
            };
          }
          if (existingProfile?.teacherStatus === 'revoked') {
            throw {
              status: 403,
              code: 'TEACHER_REVOKED',
              message:
                'Your Teacher access has been revoked by the Master Administrator and cannot claim invitations.',
            };
          }
          if (
            existingProfile &&
            (existingProfile.role === 'student' ||
              existingProfile.role === 'cr' ||
              existingProfile.isCR === true)
          ) {
            throw {
              status: 403,
              code: 'FORBIDDEN_NON_TEACHER',
              message:
                'Existing student or CR accounts cannot convert to Teacher via invitation claiming.',
            };
          }
        }

        // Idempotent completion check when complete_reserved is retried after already succeeding
        if (mode === 'complete_reserved' && !invTarget) {
          const existingActive = allSubjectAssignments.find(
            (a) => a.data.teacherUid === caller.uid && a.data.status === 'active'
          );
          if (existingActive && existingProfile?.teacherStatus === 'active') {
            return {
              alreadyCompleted: true,
              assignment: existingActive.data as SubjectTeacherAssignment,
              userProfile: existingProfile,
            };
          }
          throw {
            status: 404,
            code: 'NO_PENDING_INVITATION',
            message:
              'No pending teacher invitation reservation was found for this account. Please verify your invitation credentials again.',
          };
        }

        if (!invTarget) {
          throw {
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid invitation code or password.',
          };
        }

        const inv = invTarget.data;
        if (mode === 'complete_reserved') {
          // Verify caller owns the reservation created during password-verified /reserve
          if (inv.reservedForUid !== caller.uid && inv.claimedByUid !== caller.uid) {
            throw {
              status: 403,
              code: 'RESERVATION_OWNERSHIP_MISMATCH',
              message: 'This teacher invitation reservation belongs to a different account.',
            };
          }
          // If already claimed by this exact caller and active assignment exists, return idempotently
          const existingActiveForInv = allSubjectAssignments.find(
            (a) =>
              a.data.teacherUid === caller.uid &&
              a.data.status === 'active' &&
              (a.data.invitationId === invTarget.id || a.data.subjectId === inv.subjectId)
          );
          if (existingActiveForInv && existingProfile?.teacherStatus === 'active') {
            return {
              alreadyCompleted: true,
              assignment: existingActiveForInv.data as SubjectTeacherAssignment,
              invitation: sanitizeInvitationRecord(invTarget.id, inv, nowMs, {
                includeCode: true,
              }),
              userProfile: existingProfile,
            };
          }
        } else {
          if (
            !verifyInvitationPassword(rawPassword, inv.invitationPasswordHash, inv.passwordHash)
          ) {
            throw {
              status: 401,
              code: 'INVALID_CREDENTIALS',
              message: 'Invalid invitation code or password.',
            };
          }
        }

        const effectiveStatus = computeEffectiveInvitationStatus(
          inv as Partial<SubjectInvitation>,
          nowMs
        );
        if (effectiveStatus === 'revoked') {
          throw {
            status: 403,
            code: 'INVITATION_REVOKED',
            message: 'This invitation has been revoked by the Master Administrator.',
          };
        }
        if (effectiveStatus === 'expired') {
          throw {
            status: 410,
            code: 'INVITATION_EXPIRED',
            message: 'This invitation has expired.',
          };
        }
        if (effectiveStatus === 'claimed') {
          throw {
            status: 409,
            code: 'INVITATION_EXHAUSTED',
            message: 'This invitation has already been fully redeemed.',
          };
        }
        if (!isStandardInvitationCode(inv.invitationCode || normalizedCode)) {
          throw {
            status: 409,
            code: 'LEGACY_INVITATION_REGENERATE_REQUIRED',
            message:
              'This unused legacy invitation uses an outdated format and must be regenerated in the standard XXXX-XXXX format by the Master Administrator.',
          };
        }
        if (isReservationActivelyHeldByOther(inv, caller.uid, nowMs)) {
          throw {
            status: 409,
            code: 'INVITATION_RESERVED',
            message: 'This invitation is currently reserved by another account.',
          };
        }

        if (
          inv.boundTeacherEmail &&
          normalizeEmail(inv.boundTeacherEmail) !== normalizeEmail(caller.email)
        ) {
          throw {
            status: 403,
            code: 'INVITATION_EMAIL_MISMATCH',
            message: 'This invitation is restricted to a different faculty email address.',
          };
        }

        const subjectId = String(inv.subjectId || '');
        if (!subjectId) {
          throw {
            status: 400,
            code: 'INVALID_INVITATION_SUBJECT',
            message: 'Invitation does not reference a valid subject.',
          };
        }

        const [subjectDoc, existingTeacherAssignmentDoc, existingTeacherProfile] = await Promise.all([
          tx.getDoc('subjects', subjectId),
          tx.getDoc('teacherAssignments', `teacher_${emailSlug}`),
          tx.getDoc('teacherProfiles', caller.uid),
        ]);

        if (
          !subjectDoc ||
          subjectDoc.isArchived === true ||
          subjectDoc.status === 'Archived' ||
          subjectDoc.offeringStatus === 'archived' ||
          subjectDoc.offeringStatus === 'inactive'
        ) {
          throw {
            status: 409,
            code: 'SUBJECT_ARCHIVED',
            message: 'Target subject offering no longer exists, is inactive, or has been archived.',
          };
        }

        if (
          (inv.classId && subjectDoc.classId && String(inv.classId).trim() !== String(subjectDoc.classId).trim()) ||
          (inv.sectionId && subjectDoc.sectionId && String(inv.sectionId).trim() !== String(subjectDoc.sectionId).trim())
        ) {
          throw {
            status: 409,
            code: 'OFFERING_SCOPE_MISMATCH',
            message: 'Invitation scope does not match the canonical class and section of the target subject offering.',
          };
        }

        const boundClassId = String(inv.classId || subjectDoc.classId || '').trim();
        const boundSectionId = String(inv.sectionId || subjectDoc.sectionId || '').trim();
        if (boundClassId) {
          const parentClassDoc = await tx.getDoc('academicClasses', boundClassId);
          if (parentClassDoc && (parentClassDoc.status === 'Archived' || parentClassDoc.status === 'Inactive')) {
            throw {
              status: 409,
              code: 'PARENT_CLASS_INACTIVE',
              message: 'Cannot redeem invitation because the parent academic class is inactive or archived.',
            };
          }
        }
        if (boundSectionId) {
          const parentSectionDoc = await tx.getDoc('sections', boundSectionId);
          if (parentSectionDoc && (parentSectionDoc.status === 'Archived' || parentSectionDoc.status === 'Inactive')) {
            throw {
              status: 409,
              code: 'PARENT_SECTION_INACTIVE',
              message: 'Cannot redeem invitation because the parent section is inactive or archived.',
            };
          }
          if (parentSectionDoc?.classId && boundClassId && String(parentSectionDoc.classId).trim() !== boundClassId) {
            throw {
              status: 409,
              code: 'OFFERING_SCOPE_MISMATCH',
              message: 'Target section does not belong to the bound academic class.',
            };
          }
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

        const duplicateForSelf = allSubjectAssignments.find(
          (a) =>
            a.data.teacherUid === caller.uid &&
            a.data.status === 'active' &&
            buildAssignmentScopeKey(a.data) === targetScopeKey
        );

        if (duplicateForSelf) {
          throw {
            status: 409,
            code: 'ALREADY_ASSIGNED',
            message: 'You already hold an active teaching assignment for this subject and section.',
          };
        }

        const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
        if (maxUses === 1) {
          const conflictingOtherTeacher = allSubjectAssignments.find(
            (a) =>
              a.data.status === 'active' &&
              a.data.teacherUid !== caller.uid &&
              buildAssignmentScopeKey(a.data) === targetScopeKey
          );
          if (conflictingOtherTeacher) {
            throw {
              status: 409,
              code: 'SCOPE_ALREADY_FILLED',
              message: 'Another faculty member already holds an active assignment for this subject section.',
            };
          }
        }

        // 2. PREPARE UPDATES & WRITES
        const teacherDisplayName = String(
          existingProfile?.name ||
            requestedName ||
            inv.teacherName ||
            caller.email.split('@')[0] ||
            'Faculty Instructor'
        ).trim();
        const effectiveWhatsApp = String(
          whatsappNumber ||
            inv.teacherWhatsappNumber ||
            inv.claimedByWhatsApp ||
            existingProfile?.whatsappNumber ||
            existingProfile?.phone ||
            ''
        ).trim();

        const assignmentId = `sta_${subjectId}_${caller.uid}_${crypto.randomBytes(4).toString('hex')}`;
        const prevUsed = typeof inv.usedCount === 'number' && inv.usedCount >= 0 ? inv.usedCount : 0;
        const nextUsed = prevUsed + 1;
        const isExhausted = nextUsed >= maxUses;

        const redemptionEntry: InvitationRedemptionRecord = {
          teacherUid: caller.uid,
          teacherEmail: caller.email,
          teacherName: teacherDisplayName,
          teacherWhatsappNumber: effectiveWhatsApp || null,
          assignmentId,
          sectionSubjectOfferingId: subjectId,
          assignedClass: parsedScope.displayClass,
          classId: String(inv.classId || subjectDoc.classId || ''),
          sectionId: String(inv.sectionId || subjectDoc.sectionId || ''),
          redeemedAt: nowIso,
        };

        const prevRedemptions: InvitationRedemptionRecord[] = Array.isArray(inv.redemptions)
          ? inv.redemptions
          : [];

        const invitationPatch: Record<string, any> = {
          usedCount: nextUsed,
          redemptions: [...prevRedemptions, redemptionEntry],
          status: isExhausted ? 'claimed' : 'active',
          claimedAt: isExhausted ? nowIso : inv.claimedAt || null,
          redeemedAt: nowIso,
          reservedExpiresAt: null,
          claimedByUid: caller.uid,
          claimedByEmail: caller.email,
          claimedByName: teacherDisplayName,
          ...(effectiveWhatsApp
            ? { claimedByWhatsApp: effectiveWhatsApp, teacherWhatsappNumber: effectiveWhatsApp }
            : {}),
          teacherUid: caller.uid,
          teacherEmail: caller.email,
          teacherName: teacherDisplayName,
          updatedAt: nowIso,
        };
        const updatedInvitation: Record<string, any> = {
          ...inv,
          ...invitationPatch,
        };
        delete updatedInvitation.invitationPassword;

        const newAssignment: SubjectTeacherAssignment = {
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
          academicSession: String(inv.academicSession || subjectDoc.academicSession || ''),
          institutionId: String(inv.institutionId || subjectDoc.institutionId || 'awkum'),
          institutionName: String(
            inv.institutionName || subjectDoc.institutionName || DEFAULT_INSTITUTION_NAME
          ),
          creditHours:
            typeof inv.creditHours === 'number' ? inv.creditHours : subjectDoc.creditHours ?? 3,
          invitationId: invTarget.id,
          invitationCode: String(inv.invitationCode || normalizedCode),
          teacherUid: caller.uid,
          teacherEmail: caller.email,
          teacherName: teacherDisplayName,
          teacherWhatsappNumber: effectiveWhatsApp || null,
          status: 'active',
          assignedBy: String(inv.createdBy || 'Master Admin'),
          assignedAt: nowIso,
          revokedBy: null,
          revokedAt: null,
          revocationReason: null,
          lastConfirmedActiveAt: nowIso,
        };

        // Helper that preserves every existing verbatim entry so Firestore rules hasAll(...) always succeeds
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

        // Compute merged subject & class lists across existing active assignments + new one
        const activeCallerAssignments = allSubjectAssignments
          .filter((a) => a.data.teacherUid === caller.uid && a.data.status === 'active')
          .map((a) => a.data);

        const mergedSubjectNames = mergePreservingExisting(existingProfile?.assignedSubjects, [
          ...activeCallerAssignments.map((a) => a.subjectName),
          ...activeCallerAssignments.map((a) => a.subjectId),
          newAssignment.subjectName,
          newAssignment.subjectId,
        ]);

        const mergedClasses = mergePreservingExisting(existingProfile?.assignedClasses, [
          ...activeCallerAssignments.map((a) => a.assignedClass),
          newAssignment.assignedClass,
        ]);

        const mergedSectionIds = mergePreservingExisting(existingProfile?.assignedSectionIds, [
          ...activeCallerAssignments.map((a) => a.sectionId),
          newAssignment.sectionId,
        ]);

        // Update invitation FIRST so security rules referencing updated invitation pass cleanly
        if (tx.patchDoc) {
          await tx.patchDoc('subjectInvitations', invTarget.id, invitationPatch);
        } else {
          await tx.setDoc('subjectInvitations', invTarget.id, updatedInvitation);
        }
        await tx.setDoc('subjectTeacherAssignments', assignmentId, newAssignment);

        const rawCandidateProfileImage =
          (existingTeacherProfile && 'profileImage' in existingTeacherProfile
            ? existingTeacherProfile.profileImage
            : existingProfile?.profileImage) ?? null;
        const safeProfileImage =
          rawCandidateProfileImage &&
          typeof rawCandidateProfileImage === 'object' &&
          typeof rawCandidateProfileImage.publicId === 'string' &&
          rawCandidateProfileImage.publicId.startsWith(
            `awkum_classhub/profile_images/${caller.uid}/avatar_`
          )
            ? rawCandidateProfileImage
            : null;

        const isAlreadyActiveTeacherUser =
          Boolean(uidProfile) &&
          String(uidProfile?.role || '').toLowerCase() === 'teacher' &&
          String(uidProfile?.teacherStatus || '').toLowerCase() === 'active';

        const isPendingTeacherActivation =
          Boolean(uidProfile) &&
          String(uidProfile?.role || '').toLowerCase() === 'teacher' &&
          String(uidProfile?.teacherStatus || '').toLowerCase() ===
            'registration_pending_verification';

        const activeTeacherPatch: Record<string, any> = {
          name: teacherDisplayName,
          subjectAccessStatus: 'active',
          assignedSubjects: mergedSubjectNames,
          assignedClasses: mergedClasses,
          assignedSectionIds: mergedSectionIds,
          assignedClass: uidProfile?.assignedClass || parsedScope.displayClass,
          lastAssignmentId: assignmentId,
          lastConfirmedActiveAt: nowIso,
          emailVerified: caller.emailVerified === true || uidProfile?.emailVerified === true,
          lastLoginAt: nowIso,
          updatedAt: nowIso,
          ...(effectiveWhatsApp ? { phone: effectiveWhatsApp, whatsappNumber: effectiveWhatsApp } : {}),
        };

        const userUpdatePayload: Record<string, any> = isAlreadyActiveTeacherUser
          ? {
              ...uidProfile,
              id: uidProfile?.id || caller.uid,
              uid: caller.uid,
              email: uidProfile?.email || caller.email,
              ...activeTeacherPatch,
            }
          : isPendingTeacherActivation
          ? {
              ...uidProfile,
              id: uidProfile?.id || caller.uid,
              uid: caller.uid,
              name: teacherDisplayName,
              email: caller.email,
              role: 'teacher',
              roles: ['teacher'],
              isCR: false,
              crStatus: 'none',
              status: 'active',
              teacherStatus: 'active',
              subjectAccessStatus: 'active',
              pendingInvitationId: null,
              pendingSubjectId: null,
              assignedSubjects: mergedSubjectNames,
              assignedClasses: mergedClasses,
              assignedSectionIds: mergedSectionIds,
              assignedClass: uidProfile?.assignedClass || parsedScope.displayClass,
              lastAssignmentId: assignmentId,
              lastConfirmedActiveAt: nowIso,
              teacherAssignedAt: uidProfile?.teacherAssignedAt || nowIso,
              teacherAssignedBy:
                uidProfile?.teacherAssignedBy || String(inv.createdBy || 'Master Admin'),
              emailVerified: true,
              verifiedAt: nowIso,
              lastLoginAt: nowIso,
              updatedAt: nowIso,
              ...(safeProfileImage ? { profileImage: safeProfileImage } : {}),
            }
          : {
              ...(existingProfile || {}),
              id: caller.uid,
              uid: caller.uid,
              name: teacherDisplayName,
              email: caller.email,
              role: 'teacher',
              roles: ['teacher'],
              isCR: false,
              crStatus: 'none',
              status: 'active',
              teacherStatus: 'active',
              subjectAccessStatus: 'active',
              pendingInvitationId: null,
              pendingSubjectId: null,
              assignedSubjects: mergedSubjectNames,
              assignedClasses: mergedClasses,
              assignedSectionIds: mergedSectionIds,
              assignedClass: existingProfile?.assignedClass || parsedScope.displayClass,
              lastAssignmentId: assignmentId,
              lastConfirmedActiveAt: nowIso,
              teacherAssignedAt: existingProfile?.teacherAssignedAt || nowIso,
              teacherAssignedBy:
                existingProfile?.teacherAssignedBy || String(inv.createdBy || 'Master Admin'),
              registeredDate: existingProfile?.registeredDate || nowIso,
              emailVerified:
                caller.emailVerified === true || existingProfile?.emailVerified === true,
              lastLoginAt: nowIso,
              updatedAt: nowIso,
              ...(safeProfileImage ? { profileImage: safeProfileImage } : {}),
            };
        if (effectiveWhatsApp) {
          userUpdatePayload.phone = effectiveWhatsApp;
          userUpdatePayload.whatsappNumber = effectiveWhatsApp;
        }

        if (isAlreadyActiveTeacherUser && tx.patchDoc) {
          await tx.patchDoc('users', caller.uid, activeTeacherPatch);
        } else {
          await tx.setDoc('users', caller.uid, userUpdatePayload);
        }

        await tx.setDoc('teacherProfiles', caller.uid, {
          uid: caller.uid,
          name: teacherDisplayName,
          department: String(
            existingTeacherProfile?.department ||
              existingProfile?.department ||
              'Department of Computer Science & Software Engineering'
          ),
          teacherStatus: 'active',
          profileImage: safeProfileImage,
          updatedAt: nowIso,
        });
        if (emailProfile && emailSlug !== caller.uid) {
          const emailProfilePatch = {
            assignedSubjects: mergedSubjectNames,
            assignedClasses: mergedClasses,
            assignedSectionIds: mergedSectionIds,
            lastAssignmentId: assignmentId,
            lastConfirmedActiveAt: nowIso,
            subjectAccessStatus: 'active',
            lastLoginAt: nowIso,
            updatedAt: nowIso,
          };
          const emailWrite = tx.patchDoc
            ? tx.patchDoc('users', emailSlug, emailProfilePatch)
            : tx.setDoc('users', emailSlug, {
                ...emailProfile,
                id: emailSlug,
                ...emailProfilePatch,
              });
          await emailWrite.catch(() => {});
        }

        const isSubjectCurrentlyUnassigned =
          !subjectDoc.assignedTeacher ||
          String(subjectDoc.status || 'Unassigned').toLowerCase() === 'unassigned';

        if (isSubjectCurrentlyUnassigned) {
          const subjectPatch: Record<string, any> = {
            assignedTeacher: teacherDisplayName,
            assignedTeacherId: caller.uid,
            assignedTeacherEmail: caller.email,
            teacherEmail: caller.email,
            teacherUid: caller.uid,
            ...(effectiveWhatsApp ? { teacherWhatsappNumber: effectiveWhatsApp } : {}),
            status: 'Assigned',
            teacherAssignedAt: nowIso,
            assignmentId,
            invitationId: subjectDoc.invitationId || invTarget.id,
            invitationStatus: isExhausted ? 'claimed' : 'active',
            lastConfirmedActiveAt: nowIso,
            updatedAt: nowIso,
          };
          if (tx.patchDoc) {
            await tx.patchDoc('subjects', subjectId, subjectPatch);
          } else {
            const sanitizedSubjectDoc: Record<string, any> = {};
            for (const [k, v] of Object.entries(subjectDoc)) {
              if (v && typeof v === 'object' && !Array.isArray(v) && '_methodName' in v) {
                continue;
              }
              sanitizedSubjectDoc[k] = v;
            }
            await tx.setDoc('subjects', subjectId, {
              ...sanitizedSubjectDoc,
              ...subjectPatch,
            });
          }
          await tx.setDoc('publicSubjectOfferings', subjectId, {
            id: subjectId,
            ...(subjectDoc.catalogSubjectId ? { catalogSubjectId: subjectDoc.catalogSubjectId } : {}),
            name: String(subjectDoc.name || 'Subject'),
            code: String(subjectDoc.code || ''),
            creditHours: Number(subjectDoc.creditHours) || 3,
            ...(subjectDoc.description ? { description: subjectDoc.description } : {}),
            ...(subjectDoc.assignedClass ? { assignedClass: subjectDoc.assignedClass } : {}),
            ...(subjectDoc.classId ? { classId: subjectDoc.classId } : {}),
            ...(subjectDoc.className ? { className: subjectDoc.className } : {}),
            ...(subjectDoc.sectionId ? { sectionId: subjectDoc.sectionId } : {}),
            ...(subjectDoc.sectionName ? { sectionName: subjectDoc.sectionName } : {}),
            ...(subjectDoc.academicSession ? { academicSession: subjectDoc.academicSession } : {}),
            institutionId: subjectDoc.institutionId || 'awkum',
            institutionName: subjectDoc.institutionName || DEFAULT_INSTITUTION_NAME,
            assignedTeacher: teacherDisplayName,
            teacherUid: caller.uid,
            status: 'Assigned',
            offeringStatus: subjectDoc.offeringStatus || 'active',
            isActive: subjectDoc.isActive !== false,
            isArchived: subjectDoc.isArchived === true,
            updatedAt: nowIso,
          });
        }

        const mergedTeacherAssignmentSubjects = mergePreservingExisting(
          existingTeacherAssignmentDoc?.assignedSubjects,
          mergedSubjectNames
        );
        const mergedTeacherAssignmentClasses = mergePreservingExisting(
          existingTeacherAssignmentDoc?.assignedClasses,
          mergedClasses
        );
        const mergedTeacherAssignmentSectionIds = mergePreservingExisting(
          existingTeacherAssignmentDoc?.assignedSectionIds,
          mergedSectionIds
        );

        if (existingTeacherAssignmentDoc) {
          const teacherAssignmentPatch: Record<string, any> = {
            uid: caller.uid,
            name: teacherDisplayName,
            assignedSubjects: mergedTeacherAssignmentSubjects,
            assignedClasses: mergedTeacherAssignmentClasses,
            assignedSectionIds: mergedTeacherAssignmentSectionIds,
            assignedClass: parsedScope.displayClass,
            lastAssignmentId: assignmentId,
            subjectAccessStatus: 'active',
            updatedAt: nowIso,
          };
          if (tx.patchDoc) {
            await tx.patchDoc('teacherAssignments', `teacher_${emailSlug}`, teacherAssignmentPatch);
          } else {
            await tx.setDoc('teacherAssignments', `teacher_${emailSlug}`, {
              ...existingTeacherAssignmentDoc,
              email: existingTeacherAssignmentDoc.email || caller.email,
              status: 'active',
              ...teacherAssignmentPatch,
            });
          }
        } else {
          await tx.setDoc('teacherAssignments', `teacher_${emailSlug}`, {
            id: `teacher_${emailSlug}`,
            uid: caller.uid,
            email: caller.email,
            name: teacherDisplayName,
            panelType: 'subject_management',
            assignedSubjects: mergedTeacherAssignmentSubjects,
            assignedClasses: mergedTeacherAssignmentClasses,
            assignedSectionIds: mergedTeacherAssignmentSectionIds,
            assignedClass: parsedScope.displayClass,
            lastAssignmentId: assignmentId,
            status: 'active',
            subjectAccessStatus: 'active',
            grantedAt: nowIso,
            grantedBy: String(inv.createdBy || 'Master Admin'),
            updatedAt: nowIso,
          });
        }

        await tx.addDoc('invitationRedemptions', {
          invitationId: invTarget.id,
          invitationCode: newAssignment.invitationCode,
          assignmentId,
          subjectId,
          sectionSubjectOfferingId: subjectId,
          subjectName: newAssignment.subjectName,
          assignedClass: newAssignment.assignedClass,
          classId: newAssignment.classId || '',
          sectionId: newAssignment.sectionId || '',
          institutionId: newAssignment.institutionId || 'awkum',
          teacherUid: caller.uid,
          teacherEmail: caller.email,
          teacherName: teacherDisplayName,
          teacherWhatsappNumber: effectiveWhatsApp || null,
          redeemedAt: nowIso,
        });

        await tx.addDoc('auditLogs', {
          action:
            mode === 'redeem'
              ? 'TEACHER_SUBJECT_JOINED'
              : mode === 'complete_reserved'
              ? 'TEACHER_REGISTRATION_ACTIVATED'
              : 'TEACHER_INVITATION_CLAIMED',
          performedBy: caller.email,
          details: `Teacher ${teacherDisplayName} (${caller.uid}) atomically bound to ${newAssignment.subjectName} (${newAssignment.assignedClass}) via ${invTarget.id}`,
          category: 'role',
          status: 'success',
          timestamp: nowIso,
        });

        return {
          assignment: newAssignment,
          invitation: sanitizeInvitationRecord(invTarget.id, updatedInvitation, nowMs, {
            includeCode: true,
          }),
          userProfile: userUpdatePayload,
        };
      });

      if (deps.onTeacherAssignmentChanged) {
        await Promise.resolve(
          deps.onTeacherAssignmentChanged({
            action: 'redeemed',
            teacherUid: caller.uid,
            teacherEmail: caller.email,
            assignedClass: outcome.assignment?.assignedClass || null,
            sectionId: outcome.assignment?.sectionId || null,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        ...outcome,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_invitations.redeem',
        fallbackCode: 'REDEEM_FAILED',
        fallbackMessage: 'Failed to complete subject invitation redemption.',
        includeSuccessFalse: true,
      });
    }
  }

  router.post('/redeem', (req: Request, res: Response) => {
    void handleTransactionalRedeem(req, res, 'redeem');
  });

  router.post('/claim', (req: Request, res: Response) => {
    void handleTransactionalRedeem(req, res, 'claim');
  });

  router.post('/complete-registration', (req: Request, res: Response) => {
    void handleTransactionalRedeem(req, res, 'complete_reserved');
  });

  return router;
}

export function createTeacherPortalRouter(deps: TeacherInvitationRouterDeps) {
  const router = express.Router();

  // GET /api/teacher/assignments (Strictly authenticated caller.uid from verified token)
  router.get('/assignments', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const emailSlug = toEmailSlug(caller.email);
      const [uidProfile, emailProfile, allAssignments, allSubjects] = await Promise.all([
        deps.db.getDoc('users', caller.uid, caller.idToken).catch(() => null),
        deps.db.getDoc('users', emailSlug, caller.idToken).catch(() => null),
        typeof deps.db.queryDocs === 'function'
          ? deps.db
              .queryDocs(
                'subjectTeacherAssignments',
                [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
                caller.idToken,
                500
              )
              .catch(() => [])
          : deps.db.listDocs('subjectTeacherAssignments', caller.idToken, 500),
        typeof deps.db.queryDocs === 'function'
          ? deps.db
              .queryDocs(
                'subjects',
                [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
                caller.idToken,
                300
              )
              .catch(() => [])
          : deps.db.listDocs('subjects', caller.idToken, 300),
      ]);

      const profile = (uidProfile || emailProfile) as Partial<AdminUser> | null;
      if (profile?.status === 'suspended' || profile?.teacherStatus === 'revoked') {
        res.status(403).json({
          error: 'Your Teacher access is revoked or suspended.',
          code: 'TEACHER_REVOKED',
        });
        return;
      }

      const subjectById = new Map<string, SubjectConfig>();
      for (const s of allSubjects) {
        if (
          s.data.isArchived === true ||
          String(s.data.status || '').trim().toLowerCase() === 'archived' ||
          String(s.data.offeringStatus || '').trim().toLowerCase() === 'archived'
        ) {
          continue;
        }
        subjectById.set(s.id, { ...s.data, id: s.id } as SubjectConfig);
      }

      const activeAssignments: SubjectTeacherAssignment[] = allAssignments
        .filter((a) => {
          const isOwner =
            a.data.teacherUid === caller.uid ||
            normalizeEmail(a.data.teacherEmail) === normalizeEmail(caller.email);
          const isActive = a.data.status === 'active';
          const catalog = subjectById.get(String(a.data.subjectId || ''));
          return isOwner && isActive && Boolean(catalog);
        })
        .map((a) => {
          const catalog = subjectById.get(String(a.data.subjectId || ''));
          const parsed = parseClassAndSection(
            a.data.assignedClass || catalog?.assignedClass,
            a.data.className || catalog?.className,
            a.data.sectionName || catalog?.sectionName
          );
          return {
            ...(a.data as SubjectTeacherAssignment),
            id: a.id,
            subjectName: String(a.data.subjectName || catalog?.name || ''),
            subjectCode: String(a.data.subjectCode || catalog?.code || ''),
            assignedClass: parsed.displayClass,
            className: parsed.className,
            sectionName: parsed.sectionName,
            creditHours:
              typeof a.data.creditHours === 'number'
                ? a.data.creditHours
                : catalog?.creditHours ?? 3,
          };
        })
        .sort((a, b) => (a.subjectName || '').localeCompare(b.subjectName || ''));

      // Non-blocking backfill of assignedSectionIds for existing teachers predating section-scoped rules
      if (uidProfile && activeAssignments.length > 0 && deps.db.patchDoc) {
        const expectedSectionIds = normalizeSubjectList(activeAssignments.map((a) => a.sectionId));
        const currentSectionIds = Array.isArray((uidProfile as any).assignedSectionIds)
          ? ((uidProfile as any).assignedSectionIds as string[])
          : [];
        const missingAnySection = expectedSectionIds.some((sid) => !currentSectionIds.includes(sid));
        if (missingAnySection) {
          const expectedClasses = normalizeSubjectList(activeAssignments.map((a) => a.assignedClass));
          const expectedSubjects = normalizeSubjectList([
            ...activeAssignments.map((a) => a.subjectName),
            ...activeAssignments.map((a) => a.subjectId),
          ]);
          deps.db
            .patchDoc(
              'users',
              caller.uid,
              {
                assignedSectionIds: normalizeSubjectList([...currentSectionIds, ...expectedSectionIds]),
                assignedClasses: expectedClasses,
                assignedSubjects: expectedSubjects,
              },
              caller.idToken
            )
            .catch(() => {});
        }
      }

      res.json({
        success: true,
        assignments: activeAssignments,
        teacherStatus: profile?.teacherStatus || 'active',
        subjectAccessStatus:
          activeAssignments.length > 0
            ? 'active'
            : profile?.subjectAccessStatus || 'none',
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'teacher_portal.my_assignments',
        fallbackCode: 'FETCH_ASSIGNMENTS_FAILED',
        fallbackMessage: 'Failed to fetch teaching assignments.',
      });
    }
  });

  // GET /api/teacher/resolve-by-subject (Non-sensitive faculty display metadata)
  router.get('/resolve-by-subject', async (req: Request, res: Response) => {
    const subjectId = req.query.subjectId ? String(req.query.subjectId).trim() : '';
    const subjectName = req.query.subjectName ? String(req.query.subjectName).trim().toLowerCase() : '';
    if (!subjectId && !subjectName) {
      res.status(400).json({ error: 'subjectId or subjectName is required.' });
      return;
    }

    const caller = await deps.authenticate(req).catch(() => null);
    const idToken = caller?.idToken || '';

    try {
      const publicOfferings = await deps.db
        .listDocs('publicSubjectOfferings', idToken, 300)
        .catch(() => []);
      const isCallerAdminOrMatchingTeacher = (targetUid?: string | null, targetEmail?: string | null): boolean => {
        if (!caller) return false;
        if (caller.emailVerified && isMasterAdminEmailPolicy(caller.email)) return true;
        if (targetUid && caller.uid === targetUid) return true;
        if (targetEmail && caller.emailVerified && normalizeEmail(caller.email) === normalizeEmail(targetEmail)) {
          return true;
        }
        return false;
      };

      const matchedPublicOffering = publicOfferings.find(
        (s) =>
          s.data.status === 'Assigned' &&
          !s.data.isArchived &&
          String(s.data.offeringStatus || '').trim().toLowerCase() !== 'archived' &&
          ((subjectId && s.id === subjectId) ||
            (subjectName && String(s.data.name || '').toLowerCase() === subjectName))
      );

      if (matchedPublicOffering) {
        const allowPrivate = isCallerAdminOrMatchingTeacher(matchedPublicOffering.data.teacherUid, null);
        res.json({
          success: true,
          teacher: {
            uid: matchedPublicOffering.data.teacherUid || null,
            name: matchedPublicOffering.data.assignedTeacher || null,
            ...(allowPrivate && caller?.email ? { email: caller.email } : {}),
            assignedClass: matchedPublicOffering.data.assignedClass || null,
          },
        });
        return;
      }

      const [assignments, subjects] = await Promise.all([
        deps.db.listDocs('subjectTeacherAssignments', idToken, 400).catch(() => []),
        deps.db.listDocs('subjects', idToken, 300).catch(() => []),
      ]);

      const activeSta = assignments.find(
        (a) =>
          a.data.status === 'active' &&
          ((subjectId && a.data.subjectId === subjectId) ||
            (subjectName && String(a.data.subjectName || '').toLowerCase() === subjectName))
      );

      if (activeSta) {
        const allowPrivate = isCallerAdminOrMatchingTeacher(activeSta.data.teacherUid, activeSta.data.teacherEmail);
        res.json({
          success: true,
          teacher: {
            uid: activeSta.data.teacherUid,
            name: activeSta.data.teacherName,
            ...(allowPrivate ? { email: activeSta.data.teacherEmail } : {}),
            assignedClass: activeSta.data.assignedClass || null,
          },
        });
        return;
      }

      const subj = subjects.find(
        (s) =>
          s.data.status === 'Assigned' &&
          !s.data.isArchived &&
          String(s.data.offeringStatus || '').trim().toLowerCase() !== 'archived' &&
          ((subjectId && s.id === subjectId) ||
            (subjectName && String(s.data.name || '').toLowerCase() === subjectName))
      );

      const subjAllowPrivate = subj
        ? isCallerAdminOrMatchingTeacher(subj.data.teacherUid, subj.data.teacherEmail || subj.data.assignedTeacherEmail)
        : false;

      res.json({
        success: true,
        teacher: subj
          ? {
              uid: subj.data.teacherUid || null,
              name: subj.data.assignedTeacher || null,
              ...(subjAllowPrivate ? { email: subj.data.teacherEmail || subj.data.assignedTeacherEmail || null } : {}),
              assignedClass: subj.data.assignedClass || null,
            }
          : null,
      });
    } catch {
      res.json({ success: true, teacher: null });
    }
  });

  return router;
}

export function createAdminSubjectAssignmentRouter(deps: TeacherInvitationRouterDeps) {
  const router = express.Router();
  const getNowMs = deps.now || (() => Date.now());

  // POST /api/admin/revoke-subject-assignment (Master Admin only)
  router.post('/revoke-subject-assignment', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { assignmentId, subjectId: reqSubjectId, teacherUid: reqTeacherUid, reason } = req.body || {};
    const cleanAssignmentId = String(assignmentId || '').trim();
    const fallbackSubjectId = String(reqSubjectId || '').trim();
    const fallbackTeacherUid = String(reqTeacherUid || '').trim();
    if (!cleanAssignmentId && !fallbackSubjectId) {
      res.status(400).json({
        error: 'assignmentId or subjectId is required.',
        code: 'MISSING_ASSIGNMENT_ID',
      });
      return;
    }

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();
    const cleanReason = String(reason || 'Subject assignment revoked by Master Admin').trim();

    try {
      const result = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const allAssignments = await tx.listDocs('subjectTeacherAssignments', 600);
        let resolvedAssignmentId = cleanAssignmentId;
        let targetDoc = cleanAssignmentId
          ? await tx.getDoc('subjectTeacherAssignments', cleanAssignmentId)
          : null;

        if (!targetDoc && fallbackSubjectId) {
          const matchedEntry = allAssignments.find(
            (a) =>
              a.data.subjectId === fallbackSubjectId &&
              a.data.status === 'active' &&
              (!fallbackTeacherUid || a.data.teacherUid === fallbackTeacherUid)
          );
          if (matchedEntry) {
            resolvedAssignmentId = matchedEntry.id;
            targetDoc = matchedEntry.data;
          }
        }

        if (!targetDoc || !resolvedAssignmentId) {
          throw {
            status: 404,
            code: 'ASSIGNMENT_NOT_FOUND',
            message: 'Target subject assignment not found.',
          };
        }

        const teacherUid = String(targetDoc.teacherUid || '');
        const teacherEmail = normalizeEmail(targetDoc.teacherEmail);
        const subjectId = String(targetDoc.subjectId || '');
        const emailSlug = teacherEmail ? toEmailSlug(teacherEmail) : '';

        const [uidProfile, emailProfile, subjectDoc, teacherPanelDoc] = await Promise.all([
          teacherUid ? tx.getDoc('users', teacherUid) : Promise.resolve(null),
          emailSlug ? tx.getDoc('users', emailSlug) : Promise.resolve(null),
          subjectId ? tx.getDoc('subjects', subjectId) : Promise.resolve(null),
          emailSlug ? tx.getDoc('teacherAssignments', `teacher_${emailSlug}`) : Promise.resolve(null),
        ]);

        const remainingForTeacher = allAssignments
          .filter(
            (a) =>
              a.id !== resolvedAssignmentId &&
              a.data.status === 'active' &&
              ((teacherUid && a.data.teacherUid === teacherUid) ||
                (teacherEmail && normalizeEmail(a.data.teacherEmail) === teacherEmail))
          )
          .map((a) => ({ ...a.data, id: a.id } as SubjectTeacherAssignment))
          .sort((a, b) => (a.subjectName || '').localeCompare(b.subjectName || ''));

        const profile = (uidProfile || emailProfile) as Partial<AdminUser> | null;
        const preservedGlobalTeacherStatus: AdminUser['teacherStatus'] =
          profile?.teacherStatus === 'revoked' ? 'revoked' : 'active';
        const allSubjectsRevoked = remainingForTeacher.length === 0;
        const nextSubjectAccessStatus: 'active' | 'revoked' = allSubjectsRevoked
          ? 'revoked'
          : 'active';

        // Idempotent handling: repeated or concurrent requests for an already revoked assignment
        // must safely succeed without duplicating history or audit entries.
        if (targetDoc.status === 'revoked') {
          return {
            revokedAssignmentId: resolvedAssignmentId,
            alreadyRevoked: true,
            remainingCount: remainingForTeacher.length,
            remainingAssignments: remainingForTeacher,
            teacherStatus: preservedGlobalTeacherStatus,
            subjectAccessStatus: nextSubjectAccessStatus,
            _notifyTeacherUid: teacherUid || null,
            _notifyTeacherEmail: teacherEmail || null,
            _notifyAssignedClass: String(targetDoc.assignedClass || '') || null,
            _notifySectionId: String(targetDoc.sectionId || '') || null,
          };
        }

        // Preserve historical revoked record cleanly (never delete historical assignment or academic work)
        await tx.setDoc('subjectTeacherAssignments', resolvedAssignmentId, {
          ...targetDoc,
          id: resolvedAssignmentId,
          status: 'revoked',
          revokedBy: admin.email,
          revokedByUid: admin.uid,
          revokedAt: nowIso,
          revocationReason: cleanReason,
          updatedAt: nowIso,
        });

        const remainingForSubject = allAssignments.filter(
          (a) =>
            a.id !== resolvedAssignmentId &&
            a.data.status === 'active' &&
            a.data.subjectId === subjectId
        );

        const remainingSubjectNames = normalizeSubjectList([
          ...remainingForTeacher.map((a) => a.subjectName),
          ...remainingForTeacher.map((a) => a.subjectId),
        ]);
        const remainingClasses = normalizeSubjectList(
          remainingForTeacher.map((a) => a.assignedClass)
        );
        const remainingSectionIds = normalizeSubjectList(
          remainingForTeacher.map((a) => a.sectionId)
        );

        if (profile) {
          // CRITICAL ARCHITECTURAL RULE:
          // Individual subject revocation removes ONLY the specific subject assignment and
          // MUST NOT revoke the Teacher Role itself (preserve teacherStatus === 'active' unless
          // Master Admin explicitly executed a global Teacher role revocation).
          const updatedProfile: Record<string, any> = {
            ...profile,
            role: 'teacher',
            roles: ['teacher'],
            isCR: false,
            crStatus: 'none',
            assignedSubjects: remainingSubjectNames,
            assignedClasses: remainingClasses,
            assignedSectionIds: remainingSectionIds,
            teacherStatus: preservedGlobalTeacherStatus,
            subjectAccessStatus: nextSubjectAccessStatus,
            ...(allSubjectsRevoked
              ? {
                  lastSubjectRevokedAt: nowIso,
                  lastSubjectRevokedBy: admin.email,
                  lastSubjectRevocationReason: cleanReason,
                  lastRevokedSubjectName: String(targetDoc.subjectName || subjectId),
                }
              : {
                  lastConfirmedActiveAt: nowIso,
                }),
          };

          if (teacherUid) {
            await tx.setDoc('users', teacherUid, { ...updatedProfile, id: teacherUid, uid: teacherUid });
            await tx.setDoc('teacherProfiles', teacherUid, {
              uid: teacherUid,
              name: String(updatedProfile.name || targetDoc.teacherName || 'Faculty Instructor'),
              department: String(
                updatedProfile.department || 'Department of Computer Science & Software Engineering'
              ),
              teacherStatus: preservedGlobalTeacherStatus,
              subjectAccessStatus: nextSubjectAccessStatus,
              profileImage: updatedProfile.profileImage ?? null,
              updatedAt: nowIso,
            });
          }
          if (emailSlug && emailSlug !== teacherUid) {
            await tx.setDoc('users', emailSlug, { ...updatedProfile, id: emailSlug });
          }
        }

        if (teacherPanelDoc && emailSlug) {
          await tx.setDoc('teacherAssignments', `teacher_${emailSlug}`, {
            ...teacherPanelDoc,
            assignedSubjects: remainingSubjectNames,
            assignedClasses: remainingClasses,
            assignedSectionIds: remainingSectionIds,
            status: preservedGlobalTeacherStatus === 'revoked' ? 'revoked' : 'active',
            subjectAccessStatus: nextSubjectAccessStatus,
            ...(allSubjectsRevoked
              ? {
                  lastSubjectRevokedAt: nowIso,
                  lastSubjectRevokedBy: admin.email,
                  lastSubjectRevocationReason: cleanReason,
                }
              : {}),
            updatedAt: nowIso,
          });
        }

        if (subjectDoc) {
          if (remainingForSubject.length > 0) {
            const nextPrimary = remainingForSubject[0].data;
            await tx.setDoc('subjects', subjectId, {
              ...subjectDoc,
              assignedTeacher: nextPrimary.teacherName || null,
              teacherEmail: nextPrimary.teacherEmail || null,
              teacherUid: nextPrimary.teacherUid || null,
              teacherWhatsappNumber: nextPrimary.teacherWhatsappNumber || null,
              assignmentId: remainingForSubject[0].id,
              status: 'Assigned',
              updatedAt: nowIso,
            });
            await tx.setDoc('publicSubjectOfferings', subjectId, {
              id: subjectId,
              name: String(subjectDoc.name || 'Subject'),
              code: String(subjectDoc.code || ''),
              creditHours: Number(subjectDoc.creditHours) || 3,
              ...(subjectDoc.assignedClass ? { assignedClass: subjectDoc.assignedClass } : {}),
              ...(subjectDoc.classId ? { classId: subjectDoc.classId } : {}),
              ...(subjectDoc.sectionId ? { sectionId: subjectDoc.sectionId } : {}),
              assignedTeacher: nextPrimary.teacherName || null,
              teacherUid: nextPrimary.teacherUid || null,
              status: 'Assigned',
              offeringStatus: subjectDoc.offeringStatus || 'active',
              isActive: subjectDoc.isActive !== false,
              isArchived: subjectDoc.isArchived === true,
              updatedAt: nowIso,
            });
          } else {
            await tx.setDoc('subjects', subjectId, {
              ...subjectDoc,
              assignedTeacher: null,
              assignedTeacherEmail: null,
              teacherEmail: null,
              teacherUid: null,
              teacherWhatsappNumber: null,
              assignmentId: null,
              status: 'Unassigned',
              updatedAt: nowIso,
            });
            await tx.setDoc('publicSubjectOfferings', subjectId, {
              id: subjectId,
              name: String(subjectDoc.name || 'Subject'),
              code: String(subjectDoc.code || ''),
              creditHours: Number(subjectDoc.creditHours) || 3,
              ...(subjectDoc.assignedClass ? { assignedClass: subjectDoc.assignedClass } : {}),
              ...(subjectDoc.classId ? { classId: subjectDoc.classId } : {}),
              ...(subjectDoc.sectionId ? { sectionId: subjectDoc.sectionId } : {}),
              assignedTeacher: null,
              teacherUid: null,
              status: 'Unassigned',
              offeringStatus: subjectDoc.offeringStatus || 'active',
              isActive: subjectDoc.isActive !== false,
              isArchived: subjectDoc.isArchived === true,
              updatedAt: nowIso,
            });
          }
        }

        await tx.addDoc('subjectRevocationHistory', {
          assignmentId: resolvedAssignmentId,
          subjectId,
          subjectName: targetDoc.subjectName || '',
          assignedClass: targetDoc.assignedClass || '',
          teacherUid,
          teacherEmail,
          teacherName: targetDoc.teacherName || '',
          revokedBy: admin.email,
          revokedByUid: admin.uid,
          revokedAt: nowIso,
          reason: cleanReason,
          remainingCount: remainingForTeacher.length,
          operationType: 'single_subject_assignment_revocation',
        });

        await tx.addDoc('auditLogs', {
          action: 'TEACHER_SUBJECT_ASSIGNMENT_REVOKED',
          performedBy: admin.email,
          details: `Revoked assignment ${resolvedAssignmentId} (${targetDoc.subjectName} · ${targetDoc.assignedClass || 'All'}) for ${teacherEmail}. Remaining active assignments: ${remainingForTeacher.length}`,
          category: 'role',
          status: 'warning',
          timestamp: nowIso,
        });

        return {
          revokedAssignmentId: resolvedAssignmentId,
          alreadyRevoked: false,
          remainingCount: remainingForTeacher.length,
          remainingAssignments: remainingForTeacher,
          teacherStatus: preservedGlobalTeacherStatus,
          subjectAccessStatus: nextSubjectAccessStatus,
          _notifyTeacherUid: teacherUid || null,
          _notifyTeacherEmail: teacherEmail || null,
          _notifyAssignedClass: String(targetDoc.assignedClass || '') || null,
          _notifySectionId: String(targetDoc.sectionId || '') || null,
        };
      });

      const {
        _notifyTeacherUid,
        _notifyTeacherEmail,
        _notifyAssignedClass,
        _notifySectionId,
        ...publicResult
      } = result;

      if (deps.onTeacherAssignmentChanged) {
        await Promise.resolve(
          deps.onTeacherAssignmentChanged({
            action: 'revoked',
            teacherUid: _notifyTeacherUid,
            teacherEmail: _notifyTeacherEmail,
            assignedClass: _notifyAssignedClass,
            sectionId: _notifySectionId,
            idToken: admin.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, ...publicResult });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'admin.revoke_subject_assignment',
        fallbackCode: 'REVOKE_ASSIGNMENT_FAILED',
        fallbackMessage: 'Failed to revoke subject assignment.',
        includeSuccessFalse: true,
      });
    }
  });

  // POST /api/admin/reactivate-subject-assignment (Master Admin only)
  // Atomically checks whether any active teacher already manages the target subject (409 conflict
  // block requiring manual revocation first), then restores ONLY the selected revoked subject
  // assignment and re-enables Teacher Portal access with direct subject focus metadata.
  router.post('/reactivate-subject-assignment', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const {
      assignmentId,
      subjectId: reqSubjectId,
      teacherUid: reqTeacherUid,
      teacherEmail: reqTeacherEmail,
      teacherName: reqTeacherName,
      reason,
    } = req.body || {};

    const cleanAssignmentId = String(assignmentId || '').trim();
    const cleanSubjectId = String(reqSubjectId || '').trim();
    const cleanReqTeacherUid = String(reqTeacherUid || '').trim();
    const cleanReqTeacherEmail = normalizeEmail(reqTeacherEmail);
    const cleanReqTeacherName = String(reqTeacherName || '').trim();

    if (!cleanAssignmentId && (!cleanSubjectId || (!cleanReqTeacherUid && !cleanReqTeacherEmail))) {
      res.status(400).json({
        success: false,
        error: 'Either assignmentId or subjectId with teacher identity (teacherUid or teacherEmail) is required.',
        code: 'MISSING_REACTIVATION_TARGET',
      });
      return;
    }

    const nowMs = getNowMs();
    const nowIso = new Date(nowMs).toISOString();
    const cleanReason = String(reason || 'Subject assignment reactivated by Master Admin').trim().slice(0, 300);

    try {
      const result = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const allAssignments = await tx.listDocs('subjectTeacherAssignments', 600);

        let resolvedAssignmentId = cleanAssignmentId;
        let targetDoc = cleanAssignmentId
          ? await tx.getDoc('subjectTeacherAssignments', cleanAssignmentId)
          : null;

        if (!targetDoc && cleanAssignmentId) {
          const fromList = allAssignments.find((a) => a.id === cleanAssignmentId);
          if (fromList) {
            targetDoc = fromList.data;
          }
        }

        // If assignmentId was not supplied (or was from legacy history), look up the newest revoked
        // subjectTeacherAssignments record matching (subjectId, teacherUid/teacherEmail).
        if (!targetDoc && cleanSubjectId) {
          const matchingRevoked = allAssignments
            .filter((a) => {
              if (a.data.subjectId !== cleanSubjectId || a.data.status !== 'revoked') return false;
              const matchUid = Boolean(cleanReqTeacherUid && a.data.teacherUid === cleanReqTeacherUid);
              const matchEmail = Boolean(
                cleanReqTeacherEmail && normalizeEmail(a.data.teacherEmail) === cleanReqTeacherEmail
              );
              return matchUid || matchEmail;
            })
            .sort((a, b) => Date.parse(String(b.data.revokedAt || '')) - Date.parse(String(a.data.revokedAt || '')));

          if (matchingRevoked.length > 0) {
            resolvedAssignmentId = matchingRevoked[0].id;
            targetDoc = matchingRevoked[0].data;
          }
        }

        const subjectId = String(targetDoc?.subjectId || cleanSubjectId).trim();
        if (!subjectId) {
          throw {
            status: 404,
            code: 'SUBJECT_NOT_FOUND',
            message: 'Target subject could not be resolved.',
          };
        }

        const subjectDoc = await tx.getDoc('subjects', subjectId);
        if (!subjectDoc || subjectDoc.isArchived === true || subjectDoc.offeringStatus === 'archived') {
          throw {
            status: 404,
            code: 'SUBJECT_NOT_FOUND',
            message: 'Target subject does not exist or has been archived.',
          };
        }

        const resolvedSubjectName = String(subjectDoc.name || targetDoc?.subjectName || subjectId).trim();
        const resolvedSubjectCode = String(subjectDoc.code || targetDoc?.subjectCode || '').trim();
        const parsedScope = parseClassAndSection(
          targetDoc?.assignedClass || subjectDoc.assignedClass,
          targetDoc?.className || subjectDoc.className,
          targetDoc?.sectionName || subjectDoc.sectionName
        );

        // 1. STRICT ACTIVE-TEACHER CONFLICT GUARD
        // Check both authoritative active `subjectTeacherAssignments` and denormalized `subjects` fields.
        const activeAssignmentsForSubject = allAssignments.filter(
          (a) => a.data.subjectId === subjectId && a.data.status === 'active'
        );

        if (activeAssignmentsForSubject.length > 0) {
          const activeEntry = activeAssignmentsForSubject[0];
          const activeName = String(
            activeEntry.data.teacherName || activeEntry.data.teacherEmail || 'Active Instructor'
          ).trim();
          const activeEmail = normalizeEmail(activeEntry.data.teacherEmail);
          throw {
            status: 409,
            code: 'ACTIVE_TEACHER_EXISTS',
            message: `Cannot reactivate teacher because ${activeName}${
              activeEmail ? ` (${activeEmail})` : ''
            } is currently active for ${resolvedSubjectName}. Please revoke the active teacher first.`,
            activeTeacher: {
              uid: String(activeEntry.data.teacherUid || ''),
              name: activeName,
              email: activeEmail,
              assignmentId: activeEntry.id,
            },
          };
        }

        const denormalizedActiveName = String(subjectDoc.assignedTeacher || '').trim();
        const denormalizedActiveUid = String(subjectDoc.teacherUid || subjectDoc.assignedTeacherId || '').trim();
        const denormalizedActiveEmail = normalizeEmail(
          subjectDoc.teacherEmail || subjectDoc.assignedTeacherEmail
        );
        if (
          subjectDoc.status === 'Assigned' &&
          (denormalizedActiveName || denormalizedActiveUid || denormalizedActiveEmail)
        ) {
          const activeName = denormalizedActiveName || denormalizedActiveEmail || 'Active Instructor';
          throw {
            status: 409,
            code: 'ACTIVE_TEACHER_EXISTS',
            message: `Cannot reactivate teacher because ${activeName}${
              denormalizedActiveEmail ? ` (${denormalizedActiveEmail})` : ''
            } is currently active for ${resolvedSubjectName}. Please revoke the active teacher first.`,
            activeTeacher: {
              uid: denormalizedActiveUid,
              name: activeName,
              email: denormalizedActiveEmail,
              assignmentId: subjectDoc.assignmentId || null,
            },
          };
        }

        // 2. Resolve & verify target revoked teacher identity (supports legacy history fallback safely)
        let teacherUid = String(targetDoc?.teacherUid || cleanReqTeacherUid).trim();
        let teacherEmail = normalizeEmail(targetDoc?.teacherEmail || cleanReqTeacherEmail);
        let teacherName = String(targetDoc?.teacherName || cleanReqTeacherName).trim();

        if (!targetDoc) {
          // Verify teacher actually existed in subjectRevocationHistory for this subject
          const historyDocs = await tx.listDocs('subjectRevocationHistory', 600).catch(() => []);
          const matchedHistory = historyDocs.find(
            (h) =>
              h.data.subjectId === subjectId &&
              ((teacherUid && h.data.teacherUid === teacherUid) ||
                (teacherEmail && normalizeEmail(h.data.teacherEmail) === teacherEmail))
          );
          if (!matchedHistory) {
            throw {
              status: 404,
              code: 'REVOKED_ASSIGNMENT_NOT_FOUND',
              message: 'No revoked teacher assignment or revocation history record found for this subject.',
            };
          }
          teacherUid = teacherUid || String(matchedHistory.data.teacherUid || '').trim();
          teacherEmail = teacherEmail || normalizeEmail(matchedHistory.data.teacherEmail);
          teacherName = teacherName || String(matchedHistory.data.teacherName || '').trim();
        } else if (targetDoc.status !== 'revoked') {
          throw {
            status: 409,
            code: 'ASSIGNMENT_NOT_REVOKED',
            message: 'Target subject assignment is not in a revoked state.',
          };
        }

        const initialEmailSlug = teacherEmail ? toEmailSlug(teacherEmail) : '';
        const [uidProfile, emailProfile, allTeacherPanelDocs] = await Promise.all([
          teacherUid ? tx.getDoc('users', teacherUid) : Promise.resolve(null),
          initialEmailSlug ? tx.getDoc('users', initialEmailSlug) : Promise.resolve(null),
          tx.listDocs('teacherAssignments', 300).catch(() => []),
        ]);

        const profile = (uidProfile || emailProfile) as Partial<AdminUser> | null;
        if (!profile && !teacherUid && !teacherEmail) {
          throw {
            status: 404,
            code: 'TEACHER_ACCOUNT_NOT_FOUND',
            message: 'Target teacher account could not be verified.',
          };
        }
        if (profile && (profile.status === 'suspended' || (profile as any).status === 'deleted' || (profile as any).deleted === true)) {
          throw {
            status: 409,
            code: 'TEACHER_ACCOUNT_UNAVAILABLE',
            message: 'Cannot reactivate a suspended or deleted teacher account.',
          };
        }

        const resolvedTeacherUid = String(profile?.uid || teacherUid || '').trim();
        const resolvedTeacherEmail = normalizeEmail(profile?.email || teacherEmail);
        const resolvedTeacherName = String(
          profile?.name || teacherName || resolvedTeacherEmail || 'Faculty Instructor'
        ).trim();
        const emailSlug = resolvedTeacherEmail ? toEmailSlug(resolvedTeacherEmail) : '';

        if (!resolvedTeacherUid && !resolvedTeacherEmail) {
          throw {
            status: 400,
            code: 'INVALID_TEACHER_IDENTITY',
            message: 'Cannot reactivate assignment without a valid teacher UID or email.',
          };
        }

        if (!resolvedAssignmentId) {
          const safeAnchor = (resolvedTeacherUid || emailSlug).replace(/[^a-zA-Z0-9_-]/g, '_');
          resolvedAssignmentId = `sta_${subjectId}_${safeAnchor}_${nowMs}`;
        }

        // 3. Restore ONLY the selected subjectTeacherAssignments document to 'active'
        const restoredAssignment: Record<string, any> = {
          ...(targetDoc || {}),
          id: resolvedAssignmentId,
          subjectId,
          catalogSubjectId: targetDoc?.catalogSubjectId ?? subjectDoc.catalogSubjectId ?? null,
          subjectName: resolvedSubjectName,
          subjectCode: resolvedSubjectCode,
          creditHours: Number(targetDoc?.creditHours ?? subjectDoc.creditHours ?? 3),
          assignedClass: parsedScope.displayClass,
          classId: targetDoc?.classId || subjectDoc.classId || '',
          className: parsedScope.className,
          sectionId: targetDoc?.sectionId || subjectDoc.sectionId || '',
          sectionName: parsedScope.sectionName,
          academicSession: targetDoc?.academicSession || subjectDoc.academicSession || '',
          institutionId: targetDoc?.institutionId || subjectDoc.institutionId || 'awkum_mardan',
          institutionName: targetDoc?.institutionName || subjectDoc.institutionName || DEFAULT_INSTITUTION_NAME,
          teacherUid: resolvedTeacherUid,
          teacherEmail: resolvedTeacherEmail,
          teacherName: resolvedTeacherName,
          status: 'active',
          assignedBy: targetDoc?.assignedBy || admin.email,
          assignedAt: targetDoc?.assignedAt || nowIso,
          revokedBy: null,
          revokedByUid: null,
          revokedAt: null,
          revocationReason: null,
          reactivatedBy: admin.email,
          reactivatedByUid: admin.uid,
          reactivatedAt: nowIso,
          reactivationReason: cleanReason,
          lastConfirmedActiveAt: nowIso,
          updatedAt: nowIso,
        };

        await tx.setDoc('subjectTeacherAssignments', resolvedAssignmentId, restoredAssignment);

        // 4. Recompute ONLY active assignments for this teacher (all other revoked assignments stay revoked!)
        const otherActiveForTeacher = allAssignments
          .filter(
            (a) =>
              a.id !== resolvedAssignmentId &&
              a.data.status === 'active' &&
              ((resolvedTeacherUid && a.data.teacherUid === resolvedTeacherUid) ||
                (resolvedTeacherEmail && normalizeEmail(a.data.teacherEmail) === resolvedTeacherEmail))
          )
          .map((a) => ({ ...a.data, id: a.id } as SubjectTeacherAssignment));

        const activeAssignmentsForTeacher: SubjectTeacherAssignment[] = [
          ...otherActiveForTeacher,
          restoredAssignment as SubjectTeacherAssignment,
        ].sort((a, b) => (a.subjectName || '').localeCompare(b.subjectName || ''));

        const activeSubjectNames = normalizeSubjectList([
          ...activeAssignmentsForTeacher.map((a) => a.subjectName),
          ...activeAssignmentsForTeacher.map((a) => a.subjectId),
        ]);
        const activeClasses = normalizeSubjectList(
          activeAssignmentsForTeacher.map((a) => a.assignedClass)
        );
        const activeSectionIds = normalizeSubjectList(
          activeAssignmentsForTeacher.map((a) => a.sectionId)
        );

        // 5. Re-link canonical subjects/{subjectId} document and sanitized publicSubjectOfferings/{subjectId}
        await tx.setDoc('subjects', subjectId, {
          ...subjectDoc,
          assignedTeacher: resolvedTeacherName,
          assignedTeacherId: resolvedTeacherUid || null,
          assignedTeacherEmail: resolvedTeacherEmail || null,
          teacherEmail: resolvedTeacherEmail || null,
          teacherUid: resolvedTeacherUid || null,
          assignmentId: resolvedAssignmentId,
          status: 'Assigned',
          teacherAssignedAt: nowIso,
          lastConfirmedActiveAt: nowIso,
          updatedAt: nowIso,
        });
        await tx.setDoc('publicSubjectOfferings', subjectId, {
          id: subjectId,
          name: String(subjectDoc.name || 'Subject'),
          code: String(subjectDoc.code || ''),
          creditHours: Number(subjectDoc.creditHours) || 3,
          ...(subjectDoc.assignedClass ? { assignedClass: subjectDoc.assignedClass } : {}),
          ...(subjectDoc.classId ? { classId: subjectDoc.classId } : {}),
          ...(subjectDoc.sectionId ? { sectionId: subjectDoc.sectionId } : {}),
          assignedTeacher: resolvedTeacherName,
          teacherUid: resolvedTeacherUid || null,
          status: 'Assigned',
          offeringStatus: subjectDoc.offeringStatus || 'active',
          isActive: subjectDoc.isActive !== false,
          isArchived: subjectDoc.isArchived === true,
          updatedAt: nowIso,
        });

        // 6. Restore canonical users/{uid} (and email slug mirror if present) + teacherProfiles/{uid}
        const restoredProfile: Record<string, any> = {
          ...(profile || {}),
          uid: resolvedTeacherUid || profile?.uid || '',
          name: resolvedTeacherName,
          email: resolvedTeacherEmail,
          role: 'teacher',
          roles: ['teacher'],
          isCR: false,
          crStatus: 'none',
          status: 'active',
          teacherStatus: 'active',
          subjectAccessStatus: 'active',
          teacherRevokedAt: null,
          teacherRevokedBy: null,
          teacherRevocationReason: null,
          teacherRevocationSubject: null,
          assignedSubjects: activeSubjectNames,
          assignedClasses: activeClasses,
          assignedSectionIds: activeSectionIds,
          lastReactivatedAssignmentId: resolvedAssignmentId,
          lastReactivatedSubjectId: subjectId,
          lastReactivatedSubjectName: resolvedSubjectName,
          lastReactivatedAt: nowIso,
          lastConfirmedActiveAt: nowIso,
          updatedAt: nowIso,
        };

        if (resolvedTeacherUid) {
          await tx.setDoc('users', resolvedTeacherUid, {
            ...restoredProfile,
            id: resolvedTeacherUid,
            uid: resolvedTeacherUid,
          });
          await tx.setDoc('teacherProfiles', resolvedTeacherUid, {
            uid: resolvedTeacherUid,
            name: resolvedTeacherName,
            department: String(
              profile?.department || 'Department of Computer Science & Software Engineering'
            ),
            teacherStatus: 'active',
            subjectAccessStatus: 'active',
            profileImage: profile?.profileImage ?? null,
            updatedAt: nowIso,
          });
        }

        if (emailSlug && emailSlug !== resolvedTeacherUid && (emailProfile || !resolvedTeacherUid)) {
          await tx.setDoc('users', emailSlug, {
            ...restoredProfile,
            id: emailSlug,
          });
        }

        // 7. Restore teacherAssignments panel authorization document(s) so live & cold logins unlock Teacher Portal
        const matchedPanelDocIds = new Set<string>();
        if (emailSlug) {
          matchedPanelDocIds.add(`teacher_${emailSlug}`);
        }
        for (const tp of allTeacherPanelDocs) {
          const tpEmail = normalizeEmail(tp.data.email);
          const tpUid = String(tp.data.uid || '').trim();
          if (
            (resolvedTeacherEmail && tpEmail === resolvedTeacherEmail) ||
            (resolvedTeacherUid && tpUid === resolvedTeacherUid)
          ) {
            matchedPanelDocIds.add(tp.id);
          }
        }
        for (const panelDocId of matchedPanelDocIds) {
          const existingPanelDoc = allTeacherPanelDocs.find((d) => d.id === panelDocId)?.data || {};
          await tx.setDoc('teacherAssignments', panelDocId, {
            ...existingPanelDoc,
            uid: resolvedTeacherUid || existingPanelDoc.uid || '',
            email: resolvedTeacherEmail || existingPanelDoc.email || '',
            name: resolvedTeacherName,
            status: 'active',
            subjectAccessStatus: 'active',
            revokedAt: null,
            revokedBy: null,
            revocationReason: null,
            assignedSubjects: activeSubjectNames,
            assignedClasses: activeClasses,
            assignedSectionIds: activeSectionIds,
            lastAssignmentId: resolvedAssignmentId,
            reactivatedAt: nowIso,
            reactivatedBy: admin.email,
            updatedAt: nowIso,
          });
        }

        // 8. Append immutable audit trail (preserving subjectRevocationHistory untouched)
        await tx.addDoc('auditLogs', {
          action: 'TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED',
          performedBy: admin.email,
          details: `Reactivated ${resolvedTeacherName} (${resolvedTeacherEmail}) for ${resolvedSubjectName} (${parsedScope.displayClass}). Active assignments: ${activeAssignmentsForTeacher.length}. Reason: ${cleanReason}`,
          category: 'role',
          status: 'success',
          timestamp: nowIso,
        });

        await tx.addDoc('roleAuditLogs', {
          action: 'TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED',
          performedBy: admin.email,
          performedByUid: admin.uid,
          targetUid: resolvedTeacherUid,
          targetEmail: resolvedTeacherEmail,
          targetName: resolvedTeacherName,
          assignmentId: resolvedAssignmentId,
          subjectId,
          subjectName: resolvedSubjectName,
          subjectCode: resolvedSubjectCode,
          assignedClass: parsedScope.displayClass,
          reason: cleanReason,
          activeCount: activeAssignmentsForTeacher.length,
          timestamp: nowIso,
        });

        return {
          reactivatedAssignment: restoredAssignment as SubjectTeacherAssignment,
          activeCount: activeAssignmentsForTeacher.length,
          activeAssignments: activeAssignmentsForTeacher,
          teacherStatus: 'active' as const,
          subjectAccessStatus: 'active' as const,
        };
      });

      if (deps.onTeacherAssignmentChanged) {
        await Promise.resolve(
          deps.onTeacherAssignmentChanged({
            action: 'reactivated',
            teacherUid: result.reactivatedAssignment?.teacherUid || null,
            teacherEmail: result.reactivatedAssignment?.teacherEmail || null,
            assignedClass: result.reactivatedAssignment?.assignedClass || null,
            sectionId: result.reactivatedAssignment?.sectionId || null,
            idToken: admin.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, ...result });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'admin.reactivate_subject_assignment',
        fallbackCode: 'REACTIVATE_ASSIGNMENT_FAILED',
        fallbackMessage: 'Failed to reactivate subject assignment.',
        includeSuccessFalse: true,
        extraBody: err?.activeTeacher ? { activeTeacher: err.activeTeacher } : undefined,
      });
    }
  });

  return router;
}
