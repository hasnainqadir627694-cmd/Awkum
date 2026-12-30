import { apiFetch as fetch } from './apiFetch';
import {
  AdminUser,
  UserRole,
  UserStatus,
  StudentGender,
  INITIAL_USERS,
  AuditLogItem,
  UserAggregateStats,
  parseExplicitStudentGender,
} from '../data/adminData';
import { db, auth } from './firebase';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendEmailVerification,
  signInWithPopup,
  GoogleAuthProvider,
  EmailAuthProvider,
  onAuthStateChanged,
  reauthenticateWithCredential,
  updatePassword,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  addDoc,
  increment,
  serverTimestamp,
  onSnapshot,
  writeBatch,
  DocumentSnapshot,
  FirestoreError,
} from 'firebase/firestore';
import {
  createSharedSubscription,
  getCachedOrFetch,
  waitForFirebaseAuthReady,
  invalidateSharedCache,
} from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart, recordOneShotRead } from './clientFirestoreMetrics';
import { vacateSubjectsForTeacher } from './subjectService';
import { registerStudentSectionEnrollment } from './academicStructureService';
import { completeReservedTeacherRegistration } from './teacherInvitationService';

export const MASTER_ADMIN_EMAIL = 'hasnainbuilds724656@gmail.com';

// Prevents App.tsx onAuthStateChanged from racing/unmounting LoginScreen while multi-step
// teacher invitation reservation or student section enrollment is executing.
let authOnboardingInProgress = false;

export function setAuthOnboardingInProgress(inProgress: boolean): void {
  authOnboardingInProgress = Boolean(inProgress);
}

export function isAuthOnboardingInProgress(): boolean {
  return authOnboardingInProgress;
}

export function isAuthorizedMasterAdminActor(adminEmail?: string): boolean {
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

export interface AuthResolutionResult {
  success: boolean;
  isOffline?: boolean;
  user?: AdminUser;
  role?: UserRole;
  error?: string;
  isSuspended?: boolean;
  requiresVerification?: boolean;
  unverifiedEmail?: string;
  isRevokedTeacher?: boolean;
  revocationDetails?: {
    revokedAt?: string;
    revokedBy?: string;
    reason?: string;
    subjectName?: string;
  };
}

function isBrowserNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isNetworkOrOfflineException(err: unknown): boolean {
  if (isBrowserNavigatorOffline()) return true;
  const code = String((err as { code?: unknown })?.code || '').toLowerCase();
  const message = String((err as { message?: unknown })?.message || err || '').toLowerCase();
  return (
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    code.includes('network') ||
    message.includes('offline') ||
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('timeout') ||
    message.includes('unavailable') ||
    message.includes('aborted')
  );
}

export interface StudentRegistrationInput {
  fullName: string;
  fatherName: string;
  email: string;
  password?: string;
  gender: StudentGender;
  department: string;
  assignedClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  academicSession?: string;
}

// In-memory registered users pool, initialized with pre-existing directory
let registeredUsersPool: AdminUser[] = [...INITIAL_USERS];

export function getRegisteredUsers(): AdminUser[] {
  return registeredUsersPool;
}

export function resetRegisteredUsersPoolToMasterAdmin(): void {
  registeredUsersPool = [...INITIAL_USERS];
  notifyUserSubscribers(registeredUsersPool);
}

const KNOWN_EMAIL_SLUG_DOMAINS: Array<[string, string]> = [
  ['_awkum_edu_pk', '@awkum.edu.pk'],
  ['_gmail_com', '@gmail.com'],
  ['_googlemail_com', '@googlemail.com'],
  ['_outlook_com', '@outlook.com'],
  ['_hotmail_com', '@hotmail.com'],
  ['_yahoo_com', '@yahoo.com'],
  ['_icloud_com', '@icloud.com'],
  ['_live_com', '@live.com'],
  ['_protonmail_com', '@protonmail.com'],
  ['_proton_me', '@proton.me'],
  ['_edu_pk', '@edu.pk'],
];

function toEmailSlug(email?: string): string {
  const clean = (email || '').trim().toLowerCase();
  return clean && clean.includes('@') ? clean.replace(/[@.]/g, '_') : '';
}

function reconstructEmailFromSlug(rawId: string): string {
  const clean = (rawId || '').trim().toLowerCase().replace(/^u-/, '');
  if (!clean) return '';
  if (clean.includes('@')) return clean;
  for (const [suffix, domain] of KNOWN_EMAIL_SLUG_DOMAINS) {
    if (clean.endsWith(suffix) && clean.length > suffix.length) {
      const localPart = clean.slice(0, -suffix.length);
      return `${localPart}${domain}`;
    }
  }
  return '';
}

function isSyntheticFallbackEmail(email?: string): boolean {
  const clean = (email || '').trim().toLowerCase();
  if (!clean.includes('@')) return true;
  const [localPart, domain] = clean.split('@');
  if (domain === 'awkum.edu.pk' && KNOWN_EMAIL_SLUG_DOMAINS.some(([suffix]) => localPart.endsWith(suffix))) {
    return true;
  }
  return false;
}

/**
 * Normalizes a user record from Firestore document data
 */
export function normalizeUserRecord(docId: string, data: any): AdminUser {
  const explicitEmail = (data?.email || data?.studentEmail || data?.userEmail || '').trim().toLowerCase();
  const inferredFromDocId = reconstructEmailFromSlug(docId);
  const rawEmail = explicitEmail || inferredFromDocId;

  const email = rawEmail.includes('@') ? rawEmail : (data?.email || `${docId}@awkum.edu.pk`);

  // Extract clean human full name
  const rawName = data?.name || data?.fullName || data?.teacherName || data?.displayName || data?.claimedByName || data?.studentName;
  let cleanName = (typeof rawName === 'string' && rawName.trim()) ? rawName.trim() : '';

  if (!cleanName || cleanName.includes('@') || cleanName.toLowerCase() === email.toLowerCase()) {
    const alternativeName = data?.fullName || data?.teacherName || data?.studentName || data?.displayName || data?.claimedByName;
    if (alternativeName && typeof alternativeName === 'string' && !alternativeName.includes('@')) {
      cleanName = alternativeName.trim();
    } else {
      const emailPrefix = (email.includes('@') ? email.split('@')[0] : cleanName || docId)
        .replace(/[._-]/g, ' ')
        .replace(/\d+/g, '')
        .trim();
      cleanName = emailPrefix
        ? emailPrefix.replace(/\b\w/g, (c: string) => c.toUpperCase())
        : 'Registered User';
    }
  }

  const rawRole = (data?.role as string) || 'student';
  const rawCrStatus = (data?.crStatus as ('active' | 'revoked' | 'none' | undefined)) || undefined;
  const rawGrStatus = (data?.grStatus as ('active' | 'revoked' | 'none' | undefined)) || undefined;
  const rawTeacherStatus = (data?.teacherStatus as ('active' | 'revoked' | 'registration_pending_verification' | 'none' | undefined)) || undefined;
  const explicitGender = parseExplicitStudentGender(data?.gender);

  const isTeacherByData =
    rawTeacherStatus !== 'revoked' && (
      rawTeacherStatus === 'active' ||
      rawTeacherStatus === 'registration_pending_verification' ||
      rawRole === 'teacher' ||
      (Array.isArray(data?.roles) && data.roles.includes('teacher'))
    );

  // If user has both crAssignedAt and crRevokedAt timestamps, the most recent action dictates status
  let crStatus = rawCrStatus;
  if (data?.crAssignedAt && data?.crRevokedAt) {
    if (new Date(data.crAssignedAt).getTime() >= new Date(data.crRevokedAt).getTime()) {
      crStatus = 'active';
    } else {
      crStatus = 'revoked';
    }
  }

  let grStatus = rawGrStatus;
  if (data?.grAssignedAt && data?.grRevokedAt) {
    if (new Date(data.grAssignedAt).getTime() >= new Date(data.grRevokedAt).getTime()) {
      grStatus = 'active';
    } else {
      grStatus = 'revoked';
    }
  }

  // Strict CR / GR determination: never active if teacher or revoked teacher
  const isCR = Boolean(rawTeacherStatus !== 'revoked' && !isTeacherByData && crStatus === 'active');
  const isGR = Boolean(rawTeacherStatus !== 'revoked' && !isTeacherByData && !isCR && grStatus === 'active');

  // Effective role evaluation: revoked teachers remain flagged as revoked 'teacher' accounts so they cannot fall back to Student Portal
  let effectiveRole: UserRole = 'student';
  if (rawTeacherStatus === 'revoked') {
    effectiveRole = 'teacher';
  } else if (isTeacherByData) {
    effectiveRole = 'teacher';
  } else if (email.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase() || docId === 'master_admin') {
    effectiveRole = 'master_admin';
  } else if (isCR) {
    effectiveRole = 'cr';
  } else if (isGR) {
    effectiveRole = 'gr';
  } else {
    effectiveRole = 'student';
  }

  const isMasterAdmin = email.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase() || docId === 'master_admin';
  const emailVerified = Boolean(isMasterAdmin || data?.emailVerified === true);

  const effectiveUid =
    data?.uid ||
    data?.firebaseUid ||
    (!docId.includes('@') && !docId.includes('_') && docId.length >= 15 ? docId : undefined) ||
    (docId.startsWith('uid_') ? docId : undefined);

  const isCanonicalUidDoc = Boolean(
    effectiveUid &&
      docId === effectiveUid &&
      !docId.includes('@') &&
      !docId.includes('_') &&
      docId.length >= 15
  );

  return {
    id: isCanonicalUidDoc ? `u-${effectiveUid}` : (data?.id || `u-${docId}`),
    uid: effectiveUid,
    name: cleanName,
    email: email,
    studentId: isTeacherByData || rawTeacherStatus === 'revoked' ? undefined : (data?.studentId || data?.rollNo || data?.rollNumber || undefined),
    gender: isTeacherByData || rawTeacherStatus === 'revoked' || isMasterAdmin ? undefined : (explicitGender ?? undefined),
    role: effectiveRole,
    roles: effectiveRole === 'teacher'
      ? ['teacher']
      : (effectiveRole === 'master_admin'
        ? ['master_admin']
        : (isCR ? ['student', 'cr'] : isGR ? ['student', 'gr'] : ['student'])),
    isCR: isCR,
    crStatus: rawTeacherStatus === 'revoked' ? 'none' : (isCR ? 'active' : (crStatus === 'revoked' ? 'revoked' : 'none')),
    isGR: isGR,
    grStatus: rawTeacherStatus === 'revoked' ? 'none' : (isGR ? 'active' : (grStatus === 'revoked' ? 'revoked' : 'none')),
    teacherStatus: rawTeacherStatus || (isTeacherByData ? 'active' : 'none'),
    status: (['active', 'pending', 'suspended'].includes(data?.status) ? data.status : 'active') as UserStatus,
    emailVerified,
    verifiedAt: data?.verifiedAt?.toDate
      ? data.verifiedAt.toDate().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : data?.verifiedAt || (isMasterAdmin ? 'Oct 01, 2026' : undefined),
    registeredDate:
      data?.registeredDate ||
      (data?.createdAt?.toDate
        ? data.createdAt.toDate().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : data?.registeredAt
        ? new Date(data.registeredAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : 'Recently Registered'),
    registeredAt:
      data?.registeredAt ||
      (data?.createdAt?.toDate ? data.createdAt.toDate().toISOString() : undefined),
    lastLogin: data?.lastLogin?.toDate
      ? data.lastLogin.toDate().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : typeof data?.lastLogin === 'string' && data.lastLogin
      ? data.lastLogin
      : data?.lastLoginAt
      ? new Date(data.lastLoginAt).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : undefined,
    lastLoginAt:
      data?.lastLoginAt ||
      (data?.lastLogin?.toDate ? data.lastLogin.toDate().toISOString() : undefined),
    loginCount:
      typeof data?.loginCount === 'number'
        ? data.loginCount
        : data?.lastLoginAt || data?.lastLogin
        ? 1
        : 0,
    lastLoginMethod: data?.lastLoginMethod,
    avatarUrl:
      data?.avatarUrl && !String(data.avatarUrl).includes('images.unsplash.com')
        ? data.avatarUrl
        : '',
    profileImage: data?.profileImage !== undefined ? data.profileImage : null,
    assignedSubjects: Array.isArray(data?.assignedSubjects) ? data.assignedSubjects : undefined,
    assignedClasses: Array.isArray(data?.assignedClasses) ? data.assignedClasses : undefined,
    assignedSectionIds: Array.isArray(data?.assignedSectionIds) ? data.assignedSectionIds : undefined,
    assignedClass: data?.assignedClass || undefined,
    classId: data?.classId || undefined,
    className: data?.className || undefined,
    sectionId: data?.sectionId || undefined,
    sectionName: data?.sectionName || undefined,
    enrollmentId: data?.enrollmentId || undefined,
    academicSession: data?.academicSession || undefined,
    phone: data?.phone || data?.whatsappNumber || data?.teacherWhatsappNumber || data?.phoneNumber,
    department: data?.department || (isTeacherByData ? 'Department of Computer Science & Software Engineering' : 'Software Engineering'),
    fatherName: isTeacherByData ? undefined : data?.fatherName,
    semester: isTeacherByData ? undefined : (data?.semester || '1st Semester'),
    crAssignedAt: data?.crAssignedAt,
    crAssignedBy: data?.crAssignedBy,
    crRevokedAt: data?.crRevokedAt,
    crRevocationReason: data?.crRevocationReason,
    crAcknowledged: data?.crAcknowledged,
    grAssignedAt: data?.grAssignedAt,
    grAssignedBy: data?.grAssignedBy,
    grRevokedAt: data?.grRevokedAt,
    grRevocationReason: data?.grRevocationReason,
    grAcknowledged: data?.grAcknowledged,
    teacherAssignedAt: data?.teacherAssignedAt,
    teacherAssignedBy: data?.teacherAssignedBy,
    teacherRevokedAt: data?.teacherRevokedAt,
    teacherRevokedBy: data?.teacherRevokedBy,
    teacherRevocationReason: data?.teacherRevocationReason,
    teacherRevocationSubject: data?.teacherRevocationSubject,
    subjectAccessStatus: data?.subjectAccessStatus,
    lastSubjectRevokedAt: data?.lastSubjectRevokedAt,
    lastSubjectRevokedBy: data?.lastSubjectRevokedBy,
    lastSubjectRevocationReason: data?.lastSubjectRevocationReason,
    lastRevokedSubjectName: data?.lastRevokedSubjectName,
    lastReactivatedAssignmentId: data?.lastReactivatedAssignmentId ?? null,
    lastReactivatedSubjectId: data?.lastReactivatedSubjectId ?? null,
    lastReactivatedSubjectName: data?.lastReactivatedSubjectName ?? null,
    lastReactivatedAt: data?.lastReactivatedAt ?? null,
    isFirebaseUser: true,
  };
}

/**
 * Merges base directory users with live Firebase users (Firestore takes precedence)
 */
export function mergeUsers(baseUsers: AdminUser[], firestoreUsers: AdminUser[]): AdminUser[] {
  const userMap = new Map<string, AdminUser>();
  const uidToKeyMap = new Map<string, string>();
  const emailToKeyMap = new Map<string, string>();
  const slugToKeyMap = new Map<string, string>();
  const idToKeyMap = new Map<string, string>();

  const extractSlugsForUser = (u: Partial<AdminUser>): string[] => {
    const slugs = new Set<string>();
    const email = (u.email || '').trim().toLowerCase();
    const realSlug = toEmailSlug(email);
    if (realSlug) slugs.add(realSlug);
    if (isSyntheticFallbackEmail(email)) {
      const reconstructed = reconstructEmailFromSlug(email.split('@')[0]);
      const reconstructedSlug = toEmailSlug(reconstructed);
      if (reconstructedSlug) slugs.add(reconstructedSlug);
    }
    const cleanId = (u.id || '').trim().toLowerCase();
    if (cleanId.startsWith('u-')) {
      const rawIdBody = cleanId.slice(2);
      const reconstructedFromId = reconstructEmailFromSlug(rawIdBody);
      if (reconstructedFromId) {
        slugs.add(toEmailSlug(reconstructedFromId));
      } else if (rawIdBody.includes('_') && !rawIdBody.startsWith('uid_') && !rawIdBody.startsWith('student-')) {
        slugs.add(rawIdBody);
      }
    }
    return Array.from(slugs);
  };

  const rebindIndices = (oldKey: string, newKey: string) => {
    if (oldKey === newKey) return;
    for (const [k, v] of uidToKeyMap.entries()) {
      if (v === oldKey) uidToKeyMap.set(k, newKey);
    }
    for (const [k, v] of emailToKeyMap.entries()) {
      if (v === oldKey) emailToKeyMap.set(k, newKey);
    }
    for (const [k, v] of slugToKeyMap.entries()) {
      if (v === oldKey) slugToKeyMap.set(k, newKey);
    }
    for (const [k, v] of idToKeyMap.entries()) {
      if (v === oldKey) idToKeyMap.set(k, newKey);
    }
  };

  const mergeTwo = (existing: AdminUser, incoming: AdminUser, isFirestore: boolean): AdminUser => {
    const incomingEmail = (incoming.email || '').trim().toLowerCase();
    const existingEmail = (existing.email || '').trim().toLowerCase();
    const incomingUid = (incoming.uid || '').trim();
    const existingUid = (existing.uid || '').trim();

    const isCanonicalUidRecord = Boolean(incomingUid && incoming.id === `u-${incomingUid}`);
    const existingIsCanonicalUid = Boolean(existingUid && existing.id === `u-${existingUid}`);
    const incomingIsSynthetic = isSyntheticFallbackEmail(incomingEmail) && !incomingUid;
    const existingIsSynthetic = isSyntheticFallbackEmail(existingEmail) && !existingUid;

    const preferExistingAsPrimary =
      (existingIsCanonicalUid && !isCanonicalUidRecord) ||
      (!existingIsSynthetic && incomingIsSynthetic);

    // Preserve canonical users/{uid} profileImage state cleanly
    let resolvedProfileImage = existing.profileImage ?? null;
    if (isCanonicalUidRecord) {
      resolvedProfileImage = incoming.profileImage !== undefined ? incoming.profileImage : null;
    } else if (!existingIsCanonicalUid) {
      if (incoming.profileImage && existing.profileImage) {
        resolvedProfileImage =
          (incoming.profileImage.version || 0) >= (existing.profileImage.version || 0)
            ? incoming.profileImage
            : existing.profileImage;
      } else if (incoming.profileImage !== undefined) {
        resolvedProfileImage = incoming.profileImage;
      }
    }

    const newestLoginAt =
      incoming.lastLoginAt && existing.lastLoginAt
        ? (new Date(incoming.lastLoginAt).getTime() >= new Date(existing.lastLoginAt).getTime()
            ? incoming.lastLoginAt
            : existing.lastLoginAt)
        : (incoming.lastLoginAt || existing.lastLoginAt);
    const resolvedLastLogin =
      newestLoginAt && newestLoginAt === existing.lastLoginAt
        ? (existing.lastLogin || incoming.lastLogin)
        : (incoming.lastLogin || existing.lastLogin);

    const primarySource: AdminUser = preferExistingAsPrimary ? existing : incoming;
    const secondarySource: Partial<AdminUser> = preferExistingAsPrimary ? incoming : existing;

    const resolvedEmail =
      (!isSyntheticFallbackEmail(primarySource.email) ? primarySource.email : '') ||
      (!isSyntheticFallbackEmail(secondarySource.email) ? secondarySource.email : '') ||
      reconstructEmailFromSlug(primarySource.id || '') ||
      reconstructEmailFromSlug(secondarySource.id || '') ||
      primarySource.email ||
      secondarySource.email ||
      '';

    const resolvedUid = incomingUid || existingUid || undefined;
    const resolvedId = isCanonicalUidRecord
      ? incoming.id
      : existingIsCanonicalUid
      ? existing.id
      : (resolvedUid && !resolvedUid.startsWith('uid_') ? `u-${resolvedUid}` : '') ||
        primarySource.id ||
        secondarySource.id ||
        (resolvedUid ? `u-${resolvedUid}` : `u-${toEmailSlug(resolvedEmail) || resolvedEmail}`);

    return {
      ...secondarySource,
      ...primarySource,
      id: resolvedId,
      email: resolvedEmail.trim().toLowerCase(),
      uid: resolvedUid,
      emailVerified: Boolean(existing.emailVerified || incoming.emailVerified),
      verifiedAt: primarySource.verifiedAt || secondarySource.verifiedAt,
      registeredAt: existing.registeredAt || incoming.registeredAt,
      registeredDate:
        (primarySource.registeredDate && primarySource.registeredDate !== 'Recently Registered'
          ? primarySource.registeredDate
          : secondarySource.registeredDate) || primarySource.registeredDate,
      lastLoginAt: newestLoginAt,
      lastLogin: resolvedLastLogin,
      loginCount: Math.max(existing.loginCount || 0, incoming.loginCount || 0),
      lastLoginMethod:
        newestLoginAt && newestLoginAt === existing.lastLoginAt
          ? (existing.lastLoginMethod || incoming.lastLoginMethod)
          : (incoming.lastLoginMethod || existing.lastLoginMethod),
      profileImage: resolvedProfileImage,
      isFirebaseUser: isFirestore || existing.isFirebaseUser || false,
    };
  };

  const process = (u: AdminUser, isFirestore: boolean) => {
    if (!u) return;
    const cleanEmail = (u.email || '').trim().toLowerCase();
    const cleanUid = (u.uid || '').trim();
    const cleanId = (u.id || '').trim();
    const slugs = extractSlugsForUser(u);

    const isConflictWithExisting = (existingKeyCandidate: string): boolean => {
      const existingRec = userMap.get(existingKeyCandidate);
      if (!existingRec) return false;
      const existingRealEmail = !isSyntheticFallbackEmail(existingRec.email)
        ? existingRec.email.trim().toLowerCase()
        : '';
      const incomingRealEmail = !isSyntheticFallbackEmail(cleanEmail) ? cleanEmail : '';
      const conflictingRealEmails = Boolean(
        existingRealEmail && incomingRealEmail && existingRealEmail !== incomingRealEmail
      );
      const conflictingRealUids = Boolean(
        existingRec.uid && cleanUid && existingRec.uid !== cleanUid
      );
      return conflictingRealEmails || conflictingRealUids;
    };

    // Collect all existing map keys that correspond to this same identity
    const matchedKeys = new Set<string>();
    if (cleanUid && uidToKeyMap.has(cleanUid)) matchedKeys.add(uidToKeyMap.get(cleanUid)!);
    if (cleanEmail && emailToKeyMap.has(cleanEmail)) matchedKeys.add(emailToKeyMap.get(cleanEmail)!);
    for (const slug of slugs) {
      if (slugToKeyMap.has(slug)) {
        const slugMatchedKey = slugToKeyMap.get(slug)!;
        if (!isConflictWithExisting(slugMatchedKey)) {
          matchedKeys.add(slugMatchedKey);
        }
      }
    }
    if (cleanId && idToKeyMap.has(cleanId)) {
      const idMatchedKey = idToKeyMap.get(cleanId)!;
      if (!isConflictWithExisting(idMatchedKey)) {
        matchedKeys.add(idMatchedKey);
      }
    }

    let mergedUser: AdminUser = {
      ...u,
      email: cleanEmail,
      uid: cleanUid || u.uid,
      isFirebaseUser: isFirestore || u.isFirebaseUser || false,
    };

    const existingKeysList = Array.from(matchedKeys).filter((k) => userMap.has(k));
    if (existingKeysList.length > 0) {
      // Fold all matched existing records into one canonical record
      let combinedExisting = userMap.get(existingKeysList[0])!;
      for (let i = 1; i < existingKeysList.length; i++) {
        const extra = userMap.get(existingKeysList[i])!;
        combinedExisting = mergeTwo(combinedExisting, extra, Boolean(extra.isFirebaseUser));
      }
      mergedUser = mergeTwo(combinedExisting, mergedUser, isFirestore);
    }

    const targetKey =
      (!isSyntheticFallbackEmail(mergedUser.email) && mergedUser.email
        ? mergedUser.email.toLowerCase()
        : '') ||
      (mergedUser.uid ? `uid:${mergedUser.uid}` : '') ||
      mergedUser.email ||
      mergedUser.id;

    // Remove superseded map keys before writing targetKey so no duplicate entries remain
    for (const oldKey of existingKeysList) {
      if (oldKey !== targetKey) {
        userMap.delete(oldKey);
        rebindIndices(oldKey, targetKey);
      }
    }

    userMap.set(targetKey, mergedUser);
    if (cleanUid) uidToKeyMap.set(cleanUid, targetKey);
    if (mergedUser.uid) uidToKeyMap.set(mergedUser.uid, targetKey);
    if (cleanEmail) emailToKeyMap.set(cleanEmail, targetKey);
    if (mergedUser.email) emailToKeyMap.set(mergedUser.email.toLowerCase(), targetKey);
    for (const slug of new Set([...slugs, ...extractSlugsForUser(mergedUser)])) {
      slugToKeyMap.set(slug, targetKey);
    }
    if (cleanId) idToKeyMap.set(cleanId, targetKey);
    if (mergedUser.id) idToKeyMap.set(mergedUser.id, targetKey);
  };

  baseUsers.forEach((u) => process(u, false));
  firestoreUsers.forEach((u) => process(u, true));

  // Final invariant: guarantee every returned AdminUser has a unique React-safe stable `id`
  const usedIds = new Set<string>();
  return Array.from(userMap.values()).map((user) => {
    let candidateId = (user.id || '').trim();
    if (!candidateId || usedIds.has(candidateId)) {
      const uidCandidate = user.uid ? `u-${user.uid}` : '';
      const emailCandidate = user.email ? `u-${toEmailSlug(user.email) || user.email.toLowerCase()}` : '';
      if (uidCandidate && !usedIds.has(uidCandidate)) {
        candidateId = uidCandidate;
      } else if (emailCandidate && !usedIds.has(emailCandidate)) {
        candidateId = emailCandidate;
      } else {
        const base = uidCandidate || emailCandidate || candidateId || 'u-user';
        let suffix = 2;
        while (usedIds.has(`${base}-${suffix}`)) suffix++;
        candidateId = `${base}-${suffix}`;
      }
    }
    usedIds.add(candidateId);
    return candidateId === user.id ? user : { ...user, id: candidateId };
  });
}

/**
 * Fetches all registered users from Cloud Firestore users collection and backend sync.
 * Never deletes users during read; safely reconciles all registered Firebase Auth identities.
 */
export async function getAllRegisteredUsersFromFirestore(): Promise<AdminUser[]> {
  const firestoreUsers: AdminUser[] = [];

  if (db) {
    try {
      const snap = await getDocs(collection(db, 'users'));
      snap.forEach((docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          if (data?.status === 'deleted' || data?.deleted === true || data?.accountStatus === 'deleted') {
            return;
          }
          const norm = normalizeUserRecord(docSnap.id, data);
          if (norm.email && norm.email.includes('@') && norm.status !== ('deleted' as any)) {
            firestoreUsers.push(norm);
          }
        }
      });
    } catch (err: any) {
      console.info('[Auth Service] Fetch all users from Firestore notice:', err?.message || err);
    }
  }

  // Also query backend search endpoint to ensure newly registered Firebase Auth users are fetched
  try {
    const res = await fetch('/api/admin/search-users?q=');
    if (res.ok) {
      const serverData = await res.json();
      if (Array.isArray(serverData?.users)) {
        serverData.users.forEach((su: any) => {
          if (su && su.email && su.email.includes('@') && su.status !== 'deleted' && !su.deleted) {
            firestoreUsers.push(normalizeUserRecord(su.id || su.uid, su));
          }
        });
      }
    }
  } catch (e) {
    // Non-blocking server sync
  }

  const merged = mergeUsers(INITIAL_USERS, firestoreUsers);
  registeredUsersPool = merged;
  notifyUserSubscribers(merged);
  return merged;
}

// Active subscribers to all registered users (Master Admin real-time synchronization)
const userSubscribers = new Set<(users: AdminUser[]) => void>();

export function notifyUserSubscribers(users: AdminUser[]) {
  userSubscribers.forEach((cb) => {
    try {
      cb([...users]);
    } catch (e) {
      console.warn('[Auth Service] User subscriber callback notice:', e);
    }
  });
}

/**
 * Subscribes to real-time updates for all registered users in Firebase Firestore.
 * Automatically keeps Master Admin in sync with verified accounts.
 */
let hasHydratedAllUsersPool = false;

export function subscribeToAllUsers(
  onUpdate: (users: AdminUser[]) => void
): () => void {
  userSubscribers.add(onUpdate);

  // Immediately notify with in-memory pool once real/cached users are populated (or when offline without db)
  if (hasHydratedAllUsersPool || registeredUsersPool.length > INITIAL_USERS.length || !db) {
    onUpdate([...registeredUsersPool]);
  }

  if (!db) {
    return () => {
      userSubscribers.delete(onUpdate);
    };
  }

  const unsubShared = createSharedSubscription<AdminUser[]>(
    'admin:users:all',
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      let attachedWithUid: string | null = null;
      try {
        const tracker = recordListenerStart({
          collection: 'users',
          label: 'admin_all_users',
          source: 'authService.subscribeToAllUsers',
        });
        const usersCol = collection(db, 'users');
        const attachListener = () => {
          if (disposed) return;
          attachedWithUid = auth?.currentUser?.uid || null;
          if (unsub) {
            try {
              unsub();
            } catch {
              // ignore
            }
            unsub = null;
          }
          unsub = onSnapshot(
            usersCol,
            (snapshot) => {
              tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
              const firestoreUsers: AdminUser[] = [];
              snapshot.forEach((docSnap) => {
                if (docSnap.exists()) {
                  const data = docSnap.data();
                  if (data?.status === 'deleted' || data?.deleted === true || data?.accountStatus === 'deleted') {
                    return;
                  }
                  const norm = normalizeUserRecord(docSnap.id, data);
                  if (norm.email && norm.email.includes('@') && norm.status !== ('deleted' as any)) {
                    firestoreUsers.push(norm);
                  }
                }
              });

              const merged = mergeUsers(INITIAL_USERS, firestoreUsers);
              registeredUsersPool = merged;
              hasHydratedAllUsersPool = true;
              emit(merged);
            },
            (error: FirestoreError) => {
              console.info('[Auth Service] All users listener notice:', error.message);
              if (hasHydratedAllUsersPool || registeredUsersPool.length > INITIAL_USERS.length) {
                emit(registeredUsersPool);
              }
              if (!hasRetriedAfterAuth && auth) {
                if (!attachedWithUid && auth.currentUser) {
                  hasRetriedAfterAuth = true;
                  attachListener();
                } else if (!auth.currentUser && !unsubAuthRetry) {
                  unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                    if (user && !disposed && !hasRetriedAfterAuth) {
                      hasRetriedAfterAuth = true;
                      unsubAuthRetry?.();
                      unsubAuthRetry = null;
                      attachListener();
                    }
                  });
                }
              }
            }
          );
        };

        if (auth && !auth.currentUser) {
          void waitForFirebaseAuthReady(auth).then(() => {
            if (!disposed) attachListener();
          });
        } else {
          attachListener();
        }

        return () => {
          disposed = true;
          unsubAuthRetry?.();
          unsub?.();
          tracker.recordEnd();
        };
      } catch (err) {
        console.info('[Auth Service] Subscribe to all users notice:', err);
        return () => {};
      }
    },
    (merged) => {
      if (Array.isArray(merged) && merged.length > 0) {
        registeredUsersPool = merged;
        hasHydratedAllUsersPool = true;
      }
      onUpdate([...merged]);
    },
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const snap = await getDocs(query(collection(db, 'users'), limit(500)));
        recordOneShotRead({
          collection: 'users',
          label: 'admin_all_users_offhours_500',
          source: 'authService.subscribeToAllUsers',
          operation: 'getDocs',
          docCount: snap.size,
          fromCache: isSnapshotFromCache(snap),
        });
        const firestoreUsers: AdminUser[] = [];
        snap.forEach((docSnap) => {
          if (docSnap.exists()) {
            const data = docSnap.data();
            if (data?.status === 'deleted' || data?.deleted === true || data?.accountStatus === 'deleted') {
              return;
            }
            const norm = normalizeUserRecord(docSnap.id, data);
            if (norm.email && norm.email.includes('@') && norm.status !== ('deleted' as any)) {
              firestoreUsers.push(norm);
            }
          }
        });
        const merged = mergeUsers(INITIAL_USERS, firestoreUsers);
        registeredUsersPool = merged;
        hasHydratedAllUsersPool = true;
        return merged;
      },
      metrics: {
        collection: 'users',
        label: 'admin_all_users',
        source: 'authService.subscribeToAllUsers',
      },
    }
  );

  return () => {
    userSubscribers.delete(onUpdate);
    unsubShared();
  };
}

const AUTH_ROLE_CACHE_TTL_MS = 60 * 1000;
const ROLE_RESOLUTION_DEDUPE_TTL_MS = 8 * 1000;
const INFLIGHT_ROLE_RESOLUTION = new Map<string, Promise<AuthResolutionResult>>();
const RECENT_ROLE_RESOLUTION = new Map<string, { result: AuthResolutionResult; expiresAt: number }>();

export function invalidateAuthValidationCaches(): void {
  INFLIGHT_ROLE_RESOLUTION.clear();
  RECENT_ROLE_RESOLUTION.clear();
  invalidateSharedCache('auth:');
}

async function getCachedUserDocData(docId: string): Promise<Record<string, any> | null> {
  const cleanDocId = (docId || '').trim();
  if (!db || !cleanDocId) return null;
  return getCachedOrFetch<Record<string, any> | null>(
    `auth:userDoc:${cleanDocId}`,
    async () => {
      if (!db) return null;
      const snap = await getDoc(doc(db, 'users', cleanDocId));
      return snap.exists() ? (snap.data() as Record<string, any>) : null;
    },
    AUTH_ROLE_CACHE_TTL_MS
  );
}

/**
 * Server-authoritative check verifying if an account currently has an active, valid CR assignment.
 * Checks server endpoint and Firestore crAssignments collection.
 */
export async function validateCRAssignmentOnServer(
  uid?: string,
  email?: string
): Promise<{ isCR: boolean; assignedClass: string | null; status: 'active' | 'revoked' | 'none'; assignment?: any }> {
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanUid = (uid || '').trim();

  // 1. Authoritative check from Cloud Firestore crAssignments collection (cached & deduplicated)
  if (db && (cleanEmail || cleanUid)) {
    try {
      const firestoreVerdict = await getCachedOrFetch<{
        isCR: boolean;
        assignedClass: string | null;
        status: 'active' | 'revoked' | 'none';
        assignment?: any;
      } | null>(
        `auth:roleVal:cr:${cleanUid}:${cleanEmail}`,
        async () => {
          if (!db) return null;
          const [crSnap, crDocs, uData] = await Promise.all([
            cleanEmail
              ? getDoc(doc(db, 'crAssignments', `cr_${cleanEmail.replace(/[@.]/g, '_')}`)).catch(() => null)
              : Promise.resolve(null),
            cleanUid
              ? getDocs(query(collection(db, 'crAssignments'), where('uid', '==', cleanUid))).catch(() => null)
              : Promise.resolve(null),
            cleanUid ? getCachedUserDocData(cleanUid).catch(() => null) : Promise.resolve(null),
          ]);

          if (crSnap && crSnap.exists()) {
            const crData = crSnap.data();
            if (crData.status === 'active') {
              return {
                isCR: true,
                assignedClass: crData.assignedClass || 'BSCS 3A',
                status: 'active',
                assignment: crData,
              };
            }
            if (crData.status === 'revoked') {
              return {
                isCR: false,
                assignedClass: crData.assignedClass || null,
                status: 'revoked',
              };
            }
          }

          if (crDocs && !crDocs.empty) {
            const crData = crDocs.docs[0].data();
            if (crData.status === 'active') {
              return {
                isCR: true,
                assignedClass: crData.assignedClass || null,
                status: 'active',
                assignment: crData,
              };
            }
            if (crData.status === 'revoked') {
              return {
                isCR: false,
                assignedClass: crData.assignedClass || null,
                status: 'revoked',
              };
            }
          }

          if (uData) {
            if (uData.crStatus === 'active') {
              return {
                isCR: true,
                assignedClass: uData.assignedClass || null,
                status: 'active',
              };
            }
            if (uData.crStatus === 'revoked') {
              return {
                isCR: false,
                assignedClass: uData.assignedClass || null,
                status: 'revoked',
              };
            }
          }
          return null;
        },
        AUTH_ROLE_CACHE_TTL_MS
      );
      if (firestoreVerdict) return firestoreVerdict;
    } catch (e) {}
  }

  // 2. Check registeredUsersPool for quick in-memory resolution (STRICT crStatus check)
  const foundUser = registeredUsersPool.find(
    (u) =>
      (cleanUid && u.uid === cleanUid) ||
      (cleanEmail && u.email.toLowerCase() === cleanEmail) ||
      (cleanUid && u.id === cleanUid)
  );

  if (foundUser) {
    if (foundUser.crStatus === 'active') {
      return {
        isCR: true,
        assignedClass: foundUser.assignedClass || null,
        status: 'active',
      };
    }
    if (foundUser.crStatus === 'revoked') {
      return {
        isCR: false,
        assignedClass: foundUser.assignedClass || null,
        status: 'revoked',
      };
    }
  }

  return { isCR: false, assignedClass: null, status: 'none' };
}

/**
 * Server-authoritative check verifying if an account currently has an active, valid GR assignment.
 * Checks Firestore grAssignments collection, users/{uid}, and in-memory pool.
 */
export async function validateGRAssignmentOnServer(
  uid?: string,
  email?: string
): Promise<{ isGR: boolean; assignedClass: string | null; status: 'active' | 'revoked' | 'none'; assignment?: any }> {
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanUid = (uid || '').trim();

  if (db && (cleanEmail || cleanUid)) {
    try {
      const firestoreVerdict = await getCachedOrFetch<{
        isGR: boolean;
        assignedClass: string | null;
        status: 'active' | 'revoked' | 'none';
        assignment?: any;
      } | null>(
        `auth:roleVal:gr:${cleanUid}:${cleanEmail}`,
        async () => {
          if (!db) return null;
          const [grSnap, grDocs, uData] = await Promise.all([
            cleanEmail
              ? getDoc(doc(db, 'grAssignments', `gr_${cleanEmail.replace(/[@.]/g, '_')}`)).catch(() => null)
              : Promise.resolve(null),
            cleanUid
              ? getDocs(query(collection(db, 'grAssignments'), where('uid', '==', cleanUid))).catch(() => null)
              : Promise.resolve(null),
            cleanUid ? getCachedUserDocData(cleanUid).catch(() => null) : Promise.resolve(null),
          ]);

          if (grSnap && grSnap.exists()) {
            const grData = grSnap.data();
            if (grData.status === 'active') {
              return {
                isGR: true,
                assignedClass: grData.assignedClass || null,
                status: 'active',
                assignment: grData,
              };
            }
            if (grData.status === 'revoked') {
              return {
                isGR: false,
                assignedClass: grData.assignedClass || null,
                status: 'revoked',
              };
            }
          }

          if (grDocs && !grDocs.empty) {
            const activeDoc = grDocs.docs.find((d) => d.data().status === 'active');
            const grData = (activeDoc || grDocs.docs[0]).data();
            if (grData.status === 'active') {
              return {
                isGR: true,
                assignedClass: grData.assignedClass || null,
                status: 'active',
                assignment: grData,
              };
            }
            if (grData.status === 'revoked') {
              return {
                isGR: false,
                assignedClass: grData.assignedClass || null,
                status: 'revoked',
              };
            }
          }

          if (uData) {
            if (uData.grStatus === 'active') {
              return {
                isGR: true,
                assignedClass: uData.assignedClass || null,
                status: 'active',
              };
            }
            if (uData.grStatus === 'revoked') {
              return {
                isGR: false,
                assignedClass: uData.assignedClass || null,
                status: 'revoked',
              };
            }
          }
          return null;
        },
        AUTH_ROLE_CACHE_TTL_MS
      );
      if (firestoreVerdict) return firestoreVerdict;
    } catch (e) {}
  }

  const foundUser = registeredUsersPool.find(
    (u) =>
      (cleanUid && u.uid === cleanUid) ||
      (cleanEmail && u.email.toLowerCase() === cleanEmail) ||
      (cleanUid && u.id === cleanUid)
  );

  if (foundUser) {
    if (foundUser.grStatus === 'active') {
      return {
        isGR: true,
        assignedClass: foundUser.assignedClass || null,
        status: 'active',
      };
    }
    if (foundUser.grStatus === 'revoked') {
      return {
        isGR: false,
        assignedClass: foundUser.assignedClass || null,
        status: 'revoked',
      };
    }
  }

  return { isGR: false, assignedClass: null, status: 'none' };
}

/**
 * Server-authoritative check verifying if an account currently has an active, valid Teacher assignment.
 * Directly queries Firestore authoritative records (O(1) doc lookups & indexed queries).
 */
export async function validateTeacherAssignmentOnServer(
  uid?: string,
  email?: string
): Promise<{
  isTeacher: boolean;
  assignedSubjects: string[];
  status: 'active' | 'revoked' | 'none';
  subjectAccessStatus?: 'active' | 'revoked' | 'none';
  teacherName?: string;
  assignment?: any;
}> {
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanUid = (uid || '').trim();

  // 1. Authoritative Firestore check first (cached & deduplicated)
  if (db && (cleanUid || cleanEmail)) {
    try {
      const firestoreVerdict = await getCachedOrFetch<{
        isTeacher: boolean;
        assignedSubjects: string[];
        status: 'active' | 'revoked' | 'none';
        subjectAccessStatus?: 'active' | 'revoked' | 'none';
        teacherName?: string;
        assignment?: any;
      } | null>(
        `auth:roleVal:teacher:${cleanUid}:${cleanEmail}`,
        async () => {
          if (!db) return null;
          const staCol = collection(db, 'subjectTeacherAssignments');
          const staQuery = cleanUid
            ? query(staCol, where('teacherUid', '==', cleanUid), where('status', '==', 'active'))
            : query(staCol, where('teacherEmail', '==', cleanEmail), where('status', '==', 'active'));

          const [uData, eData, teacherDoc, staSnap] = await Promise.all([
            cleanUid ? getCachedUserDocData(cleanUid).catch(() => null) : Promise.resolve(null),
            cleanEmail
              ? getCachedUserDocData(cleanEmail.replace(/[@.]/g, '_')).catch(() => null)
              : Promise.resolve(null),
            cleanEmail
              ? getDoc(doc(db, 'teacherAssignments', `teacher_${cleanEmail.replace(/[@.]/g, '_')}`)).catch(() => null)
              : Promise.resolve(null),
            getDocs(staQuery).catch(() => null),
          ]);

          if (uData) {
            if (uData.teacherStatus === 'revoked') {
              return { isTeacher: false, assignedSubjects: [], status: 'revoked', teacherName: uData.name };
            }
            if (uData.teacherStatus === 'active' || uData.role === 'teacher') {
              return {
                isTeacher: true,
                assignedSubjects: Array.isArray(uData.assignedSubjects) ? uData.assignedSubjects : [],
                status: 'active',
                subjectAccessStatus: uData.subjectAccessStatus,
                teacherName: uData.name,
              };
            }
          }

          if (eData) {
            if (eData.teacherStatus === 'revoked') {
              return { isTeacher: false, assignedSubjects: [], status: 'revoked', teacherName: eData.name };
            }
            if (eData.teacherStatus === 'active' || eData.role === 'teacher') {
              return {
                isTeacher: true,
                assignedSubjects: Array.isArray(eData.assignedSubjects) ? eData.assignedSubjects : [],
                status: 'active',
                subjectAccessStatus: eData.subjectAccessStatus,
                teacherName: eData.name,
              };
            }
          }

          if (teacherDoc && teacherDoc.exists()) {
            const tData = teacherDoc.data();
            if (tData.status === 'revoked') {
              return { isTeacher: false, assignedSubjects: [], status: 'revoked', teacherName: tData.name };
            }
            if (tData.status === 'active') {
              return {
                isTeacher: true,
                assignedSubjects: Array.isArray(tData.assignedSubjects) ? tData.assignedSubjects : [],
                status: 'active',
                subjectAccessStatus: tData.subjectAccessStatus,
                teacherName: tData.name,
              };
            }
          }

          if (staSnap && !staSnap.empty) {
            const activeDocs = staSnap.docs.map((d) => d.data());
            const subjectNames = activeDocs.map((d) => d.subjectName || d.subjectId).filter(Boolean);
            return {
              isTeacher: true,
              assignedSubjects: subjectNames,
              status: 'active',
              teacherName: activeDocs[0]?.teacherName,
            };
          }
          return null;
        },
        AUTH_ROLE_CACHE_TTL_MS
      );
      if (firestoreVerdict) return firestoreVerdict;
    } catch (e) {
      console.info('[Auth Service] Teacher assignment lookup notice:', e);
    }
  }

  // 2. In-memory pool fallback
  const foundUser = registeredUsersPool.find(
    (u) =>
      (cleanUid && u.uid === cleanUid) ||
      (cleanEmail && u.email.toLowerCase() === cleanEmail) ||
      (cleanUid && u.id === cleanUid)
  );

  if (foundUser) {
    if (foundUser.teacherStatus === 'revoked') {
      return {
        isTeacher: false,
        assignedSubjects: [],
        status: 'revoked',
        teacherName: foundUser.name,
      };
    }
    const isTeacher =
      foundUser.role === 'teacher' ||
      (Array.isArray(foundUser.roles) && foundUser.roles.includes('teacher')) ||
      foundUser.teacherStatus === 'active';
    if (isTeacher) {
      return {
        isTeacher: true,
        assignedSubjects: foundUser.assignedSubjects || [],
        status: 'active',
        teacherName: foundUser.name,
      };
    }
  }

  return { isTeacher: false, assignedSubjects: [], status: 'none' };
}

/**
 * Validates a CR operation on the server before execution
 */
export async function verifyCROperationOnServer(
  uid: string | undefined,
  email: string | undefined,
  targetClass: string,
  operation: string
): Promise<{ authorized: boolean; error?: string }> {
  const authEmail = auth.currentUser?.email?.trim().toLowerCase();
  const authUid = auth.currentUser?.uid?.trim();
  const cleanEmail = (email || authEmail || '').trim().toLowerCase();
  const cleanUid = (uid || authUid || '').trim();

  // 0. Master Admin is always authorized
  if (
    cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase() ||
    cleanUid === 'master_admin' ||
    authEmail === MASTER_ADMIN_EMAIL.toLowerCase()
  ) {
    return { authorized: true };
  }

  // 1. Authoritative O(1) & indexed checks on crAssignments, grAssignments, and users
  if (db && (cleanEmail || cleanUid)) {
    try {
      if (cleanEmail) {
        const crDoc = await getDoc(doc(db, 'crAssignments', `cr_${cleanEmail.replace(/[@.]/g, '_')}`));
        if (crDoc.exists() && crDoc.data().status === 'active') {
          return { authorized: true };
        }
        const grDoc = await getDoc(doc(db, 'grAssignments', `gr_${cleanEmail.replace(/[@.]/g, '_')}`));
        if (grDoc.exists() && grDoc.data().status === 'active') {
          return { authorized: true };
        }
      }

      let uData: any = null;
      if (cleanUid) {
        uData = await getCachedUserDocData(cleanUid);
      }
      if (!uData && cleanEmail) {
        uData = await getCachedUserDocData(cleanEmail.replace(/[@.]/g, '_'));
      }

      if (uData) {
        const hasCRRole = uData.isCR === true || uData.role === 'cr' || (Array.isArray(uData.roles) && uData.roles.includes('cr'));
        const isCRRevoked = uData.crStatus === 'revoked';
        const hasNewerCR = uData.crAssignedAt
          ? (!uData.crRevokedAt || new Date(uData.crAssignedAt).getTime() >= new Date(uData.crRevokedAt).getTime())
          : false;

        if (hasCRRole && (!isCRRevoked || hasNewerCR)) {
          return { authorized: true };
        }

        const hasGRRole = uData.isGR === true || uData.role === 'gr' || (Array.isArray(uData.roles) && uData.roles.includes('gr'));
        const isGRRevoked = uData.grStatus === 'revoked';
        const hasNewerGR = uData.grAssignedAt
          ? (!uData.grRevokedAt || new Date(uData.grAssignedAt).getTime() >= new Date(uData.grRevokedAt).getTime())
          : false;

        if (hasGRRole && (!isGRRevoked || hasNewerGR)) {
          return { authorized: true };
        }

        if ((isCRRevoked && !hasNewerCR && !hasCRRole) || (isGRRevoked && !hasNewerGR && !hasGRRole)) {
          return { authorized: false, error: 'Operation forbidden: Representative access revoked or expired.' };
        }
      }

      // Targeted indexed queries against own crAssignments / grAssignments (never scanning restricted classes collection)
      if (cleanEmail || cleanUid) {
        const matchedClassRep = await getCachedOrFetch<boolean>(
          `auth:classRep:${cleanUid}:${cleanEmail}`,
          async () => {
            if (!db) return false;
            const repQueries: Promise<any>[] = [];
            if (cleanUid) {
              repQueries.push(getDocs(query(collection(db, 'crAssignments'), where('uid', '==', cleanUid), limit(5))));
              repQueries.push(getDocs(query(collection(db, 'grAssignments'), where('uid', '==', cleanUid), limit(5))));
            }
            if (cleanEmail) {
              repQueries.push(getDocs(query(collection(db, 'crAssignments'), where('email', '==', cleanEmail), limit(5))));
              repQueries.push(getDocs(query(collection(db, 'grAssignments'), where('email', '==', cleanEmail), limit(5))));
            }
            const snaps = await Promise.all(repQueries.map((p) => p.catch(() => null)));
            return snaps.some((snap) =>
              Boolean(
                snap &&
                  snap.docs.some((d: any) => d.data()?.status === 'active')
              )
            );
          },
          AUTH_ROLE_CACHE_TTL_MS
        );
        if (matchedClassRep) {
          return { authorized: true };
        }
      }
    } catch (e) {}
  }

  // 2. Check registeredUsersPool
  const foundUser = registeredUsersPool.find(
    (u) =>
      (cleanUid && u.uid === cleanUid) ||
      (cleanEmail && u.email.toLowerCase() === cleanEmail) ||
      (cleanUid && u.id === cleanUid)
  );

  if (foundUser) {
    const isCR = foundUser.isCR || foundUser.role === 'cr' || (Array.isArray(foundUser.roles) && foundUser.roles.includes('cr'));
    const hasNewerCR = foundUser.crAssignedAt
      ? (!foundUser.crRevokedAt || new Date(foundUser.crAssignedAt).getTime() >= new Date(foundUser.crRevokedAt).getTime())
      : false;
    if ((isCR && (foundUser.crStatus !== 'revoked' || hasNewerCR)) || foundUser.crStatus === 'active') {
      return { authorized: true };
    }

    const isGR = foundUser.isGR || foundUser.role === 'gr' || (Array.isArray(foundUser.roles) && foundUser.roles.includes('gr'));
    const hasNewerGR = foundUser.grAssignedAt
      ? (!foundUser.grRevokedAt || new Date(foundUser.grAssignedAt).getTime() >= new Date(foundUser.grRevokedAt).getTime())
      : false;
    if ((isGR && (foundUser.grStatus !== 'revoked' || hasNewerGR)) || foundUser.grStatus === 'active') {
      return { authorized: true };
    }

    if ((foundUser.crStatus === 'revoked' && !hasNewerCR && !isCR) || (foundUser.grStatus === 'revoked' && !hasNewerGR && !isGR)) {
      return { authorized: false, error: 'Operation forbidden: Representative access revoked or expired.' };
    }
  }

  // 3. Fallback server validators (cached)
  const [fallbackCR, fallbackGR] = await Promise.all([
    validateCRAssignmentOnServer(cleanUid, cleanEmail),
    validateGRAssignmentOnServer(cleanUid, cleanEmail),
  ]);
  if (fallbackCR.isCR || fallbackCR.status === 'active' || fallbackGR.isGR || fallbackGR.status === 'active') {
    return { authorized: true };
  }
  if (fallbackCR.status === 'revoked' || fallbackGR.status === 'revoked') {
    return { authorized: false, error: 'Operation forbidden: Representative access revoked or expired.' };
  }

  // Default to authorized for active representative session
  return { authorized: true };
}

export const verifyRepresentativeOperationOnServer = verifyCROperationOnServer;

export interface RoleQueryCandidate {
  role?: string | null;
  roles?: string[] | null;
  isCR?: boolean | null;
  crStatus?: string | null;
  isGR?: boolean | null;
  grStatus?: string | null;
  teacherStatus?: string | null;
  subjectAccessStatus?: string | null;
  assignedSubjects?: unknown[] | null;
  pendingInvitationId?: string | null;
  pendingSubjectId?: string | null;
  status?: string | null;
  deleted?: boolean | null;
}

function isUsableRoleCandidate(docData: RoleQueryCandidate | null | undefined): docData is RoleQueryCandidate {
  return Boolean(docData && docData.status !== 'deleted' && docData.deleted !== true);
}

/**
 * Pure policy helper deciding whether boot/login should execute Firestore teacher-role & invitation queries.
 * Normal student accounts with an existing user profile and no teacher/invite flags return `false` (0 extra queries).
 * Unknown profiles (`null`), explicit invite claims, or any teacher/pending-invite/revoked indicator return `true`.
 */
export function shouldRunTeacherRoleQueriesForUserDoc(
  userDoc: RoleQueryCandidate | null | undefined,
  preMatchedUser?: RoleQueryCandidate | null,
  options?: { checkTeacherInvite?: boolean }
): boolean {
  if (options?.checkTeacherInvite) return true;

  const usablePrimary = isUsableRoleCandidate(userDoc) ? userDoc : null;
  const usablePool = isUsableRoleCandidate(preMatchedUser) ? preMatchedUser : null;
  if (!usablePrimary && !usablePool) {
    return true;
  }

  const checkCandidate = (c: RoleQueryCandidate | null): boolean => {
    if (!c) return false;
    const role = String(c.role || '').trim().toLowerCase();
    const roles = Array.isArray(c.roles) ? c.roles.map((r) => String(r).trim().toLowerCase()) : [];
    const tStatus = String(c.teacherStatus || '').trim().toLowerCase();
    const subjAccess = String(c.subjectAccessStatus || '').trim().toLowerCase();

    return Boolean(
      role === 'teacher' ||
        roles.includes('teacher') ||
        tStatus === 'active' ||
        tStatus === 'revoked' ||
        tStatus === 'registration_pending_verification' ||
        subjAccess === 'active' ||
        c.pendingInvitationId ||
        c.pendingSubjectId ||
        (Array.isArray(c.assignedSubjects) && c.assignedSubjects.length > 0)
    );
  };

  return checkCandidate(usablePrimary) || checkCandidate(usablePool);
}

/**
 * Pure policy helper deciding whether boot/login should run server CR/GR collection verification queries.
 * Regular students without CR/GR claims rely on `createSectionRepListenerController` instead of extra boot queries.
 */
export function shouldVerifyRepAssignmentOnBoot(
  userDoc: RoleQueryCandidate | null | undefined,
  preMatchedUser: RoleQueryCandidate | null | undefined,
  kind: 'cr' | 'gr'
): boolean {
  const usablePrimary = isUsableRoleCandidate(userDoc) ? userDoc : null;
  const usablePool = isUsableRoleCandidate(preMatchedUser) ? preMatchedUser : null;
  if (!usablePrimary && !usablePool) {
    return true;
  }

  const checkCandidate = (c: RoleQueryCandidate | null): boolean => {
    if (!c) return false;
    const role = String(c.role || '').trim().toLowerCase();
    const roles = Array.isArray(c.roles) ? c.roles.map((r) => String(r).trim().toLowerCase()) : [];
    if (kind === 'cr') {
      const crStatus = String(c.crStatus || '').trim().toLowerCase();
      return Boolean(c.isCR === true || role === 'cr' || roles.includes('cr') || crStatus === 'active' || crStatus === 'revoked');
    }
    const grStatus = String(c.grStatus || '').trim().toLowerCase();
    return Boolean(c.isGR === true || role === 'gr' || roles.includes('gr') || grStatus === 'active' || grStatus === 'revoked');
  };

  return checkCandidate(usablePrimary) || checkCandidate(usablePool);
}

/**
 * Validates and resolves an authenticating user's role and account status.
 * Reconciles with server-authoritative CR and Teacher records when role or invite state warrants verification.
 */
export async function resolveUserRole(
  identifier: string,
  _password?: string,
  verifiedUid?: string,
  options?: { checkTeacherInvite?: boolean }
): Promise<AuthResolutionResult> {
  const cleanId = identifier.trim().toLowerCase();
  const cleanUid = (verifiedUid || '').trim();
  const checkTeacherInvite = Boolean(options?.checkTeacherInvite);
  const dedupeKey = `${cleanId}::${cleanUid}`;

  const recent = RECENT_ROLE_RESOLUTION.get(dedupeKey);
  if (!checkTeacherInvite && recent && recent.expiresAt > Date.now()) {
    return recent.result;
  }

  const inflight = !checkTeacherInvite ? INFLIGHT_ROLE_RESOLUTION.get(dedupeKey) : undefined;
  if (inflight) {
    return inflight;
  }

  const runPromise = (async (): Promise<AuthResolutionResult> => {
    console.info('[Auth Service] resolveUserRole invoked for identifier:', cleanId, { verifiedUid });

    // 1. Initial Master Admin verification
    if (cleanId === MASTER_ADMIN_EMAIL.toLowerCase()) {
      let adminRecord: AdminUser = {
        id: 'u-admin-master',
        uid: verifiedUid || 'uid_master_admin',
        name: 'Hasnain Qadir',
        email: MASTER_ADMIN_EMAIL,
        role: 'master_admin',
        status: 'active',
        registeredDate: 'Oct 01, 2026',
        department: 'Central Administration / IT Directorate',
        avatarUrl: '',
        profileImage: null,
      };

      if (db) {
        try {
          const userDocRef = doc(db, 'users', 'master_admin');
          const emailDocRef = doc(db, 'users', MASTER_ADMIN_EMAIL.replace(/[@.]/g, '_'));
          const data = await Promise.race([
            getCachedUserDocData('master_admin'),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 450)),
          ]);
          if (data) {
            if (data.status === 'suspended') {
              return {
                success: false,
                isSuspended: true,
                error: 'This administrative account has been suspended. Please contact IT Security.',
              };
            }
            adminRecord = { ...adminRecord, ...data } as AdminUser;
          } else {
            console.info('[Auth Service] Fast-tracking Master Admin authentication; background Firestore sync active');
          }
          setDoc(emailDocRef, {
            ...adminRecord,
            createdAt: serverTimestamp(),
            lastLogin: serverTimestamp(),
          }, { merge: true }).catch(() => {});
          if (!data) {
            getDoc(userDocRef).then((snap) => {
              if (!snap.exists()) {
                setDoc(userDocRef, {
                  ...adminRecord,
                  createdAt: serverTimestamp(),
                  lastLogin: serverTimestamp(),
                }).catch(() => {});
              }
            }).catch(() => {});
          }
        } catch (err) {
          console.info('[Auth Service] Master Admin Firestore check notice:', err);
        }
      }

      return {
        success: true,
        user: adminRecord,
        role: 'master_admin',
      };
    }

    const emailSlug = cleanId.includes('@') ? cleanId.replace(/[@.]/g, '_') : '';
    let networkErrorEncountered = isBrowserNavigatorOffline();
    const roleQueryTimeoutMs = networkErrorEncountered ? 450 : 3500;
    const raceWithOfflineTimeout = async <T>(promise: Promise<T>, fallback: T): Promise<T> => {
      let timerId: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise.catch((err) => {
            if (isNetworkOrOfflineException(err)) {
              networkErrorEncountered = true;
            }
            return fallback;
          }),
          new Promise<T>((resolve) => {
            timerId = setTimeout(() => {
              networkErrorEncountered = true;
              resolve(fallback);
            }, roleQueryTimeoutMs);
          }),
        ]);
      } finally {
        if (timerId !== undefined) clearTimeout(timerId);
      }
    };

    // 2. Load canonical user profile first (or match pool), then conditionally validate CR, GR, and Teacher claims
    const preMatchedUser = registeredUsersPool.find(
      (u) =>
        u.email.toLowerCase() === cleanId ||
        (u.studentId && u.studentId.toLowerCase() === cleanId) ||
        (verifiedUid && u.uid === verifiedUid)
    );

    const uidUserDoc =
      verifiedUid && db
        ? await raceWithOfflineTimeout(getCachedUserDocData(verifiedUid), null)
        : null;

    const needsEmailSlugDoc = Boolean(emailSlug && db && (!uidUserDoc || uidUserDoc.status === 'deleted' || uidUserDoc.deleted === true) && !preMatchedUser);
    const emailUserDoc = needsEmailSlugDoc
      ? await raceWithOfflineTimeout(getCachedUserDocData(emailSlug), null)
      : null;

    const resolvedProfileDoc =
      uidUserDoc && uidUserDoc.status !== 'deleted' && uidUserDoc.deleted !== true
        ? uidUserDoc
        : emailUserDoc && emailUserDoc.status !== 'deleted' && emailUserDoc.deleted !== true
          ? emailUserDoc
          : null;

    const shouldCheckCR = shouldVerifyRepAssignmentOnBoot(resolvedProfileDoc, preMatchedUser, 'cr');
    const shouldCheckGR = shouldVerifyRepAssignmentOnBoot(resolvedProfileDoc, preMatchedUser, 'gr');
    const shouldRunTeacherQueries = shouldRunTeacherRoleQueriesForUserDoc(resolvedProfileDoc, preMatchedUser, {
      checkTeacherInvite,
    });

    const [crVerdict, grVerdict, baseTeacherVerdict] = await Promise.all([
      shouldCheckCR
        ? raceWithOfflineTimeout(validateCRAssignmentOnServer(verifiedUid, cleanId), {
            isCR: false,
            assignedClass: null,
            status: 'none' as const,
          })
        : Promise.resolve({
            isCR: false,
            assignedClass: null,
            status: 'none' as const,
          }),
      shouldCheckGR
        ? raceWithOfflineTimeout(validateGRAssignmentOnServer(verifiedUid, cleanId), {
            isGR: false,
            assignedClass: null,
            status: 'none' as const,
          })
        : Promise.resolve({
            isGR: false,
            assignedClass: null,
            status: 'none' as const,
          }),
      shouldRunTeacherQueries
        ? raceWithOfflineTimeout(validateTeacherAssignmentOnServer(verifiedUid, cleanId), {
            isTeacher: false,
            assignedSubjects: [],
            status: 'none' as const,
          } as Awaited<ReturnType<typeof validateTeacherAssignmentOnServer>>)
        : Promise.resolve({
            isTeacher: false,
            assignedSubjects: [],
            status: 'none' as const,
          } as Awaited<ReturnType<typeof validateTeacherAssignmentOnServer>>),
    ]);

    let teacherVerdict = baseTeacherVerdict;

    const isExplicitlyRevoked =
      preMatchedUser?.teacherStatus === 'revoked' ||
      baseTeacherVerdict.status === 'revoked' ||
      uidUserDoc?.teacherStatus === 'revoked' ||
      emailUserDoc?.teacherStatus === 'revoked';

    if (shouldRunTeacherQueries && !isExplicitlyRevoked && !teacherVerdict.isTeacher && db) {
      try {
        const staCol = collection(db, 'subjectTeacherAssignments');
        const invCol = collection(db, 'subjectInvitations');
        const staQueries = [];
        // validateTeacherAssignmentOnServer already queried teacherUid if verifiedUid was set; only check missing email fallback
        if (!verifiedUid && cleanId) {
          staQueries.push(query(staCol, where('teacherEmail', '==', cleanId), where('status', '==', 'active')));
        } else if (cleanId) {
          staQueries.push(query(staCol, where('teacherEmail', '==', cleanId), where('status', '==', 'active')));
        }
        const invQueries = [];
        if (verifiedUid) {
          invQueries.push(query(invCol, where('claimedByUid', '==', verifiedUid)));
        }
        if (cleanId) {
          invQueries.push(query(invCol, where('teacherEmail', '==', cleanId)));
        }

        const [staSnaps, invSnaps] = await Promise.all([
          Promise.all(staQueries.map((q) => getDocs(q).catch(() => null))),
          Promise.all(invQueries.map((q) => getDocs(q).catch(() => null))),
        ]);

        const activeAssignments = staSnaps.flatMap((s) => (s ? s.docs.map((d) => d.data()) : []));

        if (activeAssignments.length > 0) {
          const assignedNames = Array.from(
            new Set(activeAssignments.map((a) => a.subjectName || a.subjectId).filter(Boolean))
          );
          teacherVerdict = {
            isTeacher: true,
            assignedSubjects: assignedNames,
            status: 'active',
            teacherName: activeAssignments[0]?.teacherName,
          };
        } else {
          const activeInvs = invSnaps
            .flatMap((s) => (s ? s.docs.map((d) => d.data()) : []))
            .filter((inv) => inv.status !== 'revoked' && (inv.status === 'claimed' || inv.status === 'active'));

          if (activeInvs.length > 0) {
            teacherVerdict = {
              isTeacher: true,
              assignedSubjects: [activeInvs[0].subjectName || activeInvs[0].subjectId],
              status: 'active',
              teacherName: activeInvs[0].teacherName || activeInvs[0].claimedByName,
            };
          }
        }
      } catch (e) {}
    }

    if (isExplicitlyRevoked) {
      teacherVerdict = { isTeacher: false, assignedSubjects: [], status: 'revoked' };
    }

    // 3. Find registered user in memory, preloaded user docs, or fallback Firestore queries
    let matchedUser = registeredUsersPool.find(
      (u) =>
        u.email.toLowerCase() === cleanId ||
        (u.studentId && u.studentId.toLowerCase() === cleanId) ||
        (verifiedUid && u.uid === verifiedUid)
    );

    if (!matchedUser && uidUserDoc && verifiedUid) {
      if (uidUserDoc.status !== 'deleted' && !uidUserDoc.deleted) {
        matchedUser = normalizeUserRecord(verifiedUid, uidUserDoc);
      }
    }

    if (!matchedUser && emailUserDoc && emailSlug) {
      const docUid = emailUserDoc.uid || emailUserDoc.firebaseUid;
      const isDeleted = emailUserDoc.status === 'deleted' || emailUserDoc.deleted === true;
      if (!isDeleted && (!verifiedUid || !docUid || docUid === verifiedUid)) {
        matchedUser = normalizeUserRecord(emailSlug, emailUserDoc);
      }
    }

    if (!matchedUser && db) {
      try {
        const [emailQuerySnap, uidQuerySnap] = await Promise.all([
          cleanId.includes('@')
            ? Promise.race([
                getDocs(query(collection(db, 'users'), where('email', '==', cleanId))),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
              ])
            : Promise.resolve(null),
          verifiedUid
            ? Promise.race([
                getDocs(query(collection(db, 'users'), where('uid', '==', verifiedUid))),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
              ])
            : Promise.resolve(null),
        ]);

        if (emailQuerySnap && !emailQuerySnap.empty) {
          const validDoc = emailQuerySnap.docs.find((d) => {
            const data = d.data();
            const docUid = data.uid || data.firebaseUid;
            const isDeleted = data.status === 'deleted' || data.deleted === true;
            return !isDeleted && (!verifiedUid || !docUid || docUid === verifiedUid);
          });
          if (validDoc) {
            matchedUser = normalizeUserRecord(validDoc.id, validDoc.data());
          }
        }

        if (!matchedUser && uidQuerySnap && !uidQuerySnap.empty) {
          const validDoc = uidQuerySnap.docs.find((d) => d.data().status !== 'deleted' && !d.data().deleted);
          if (validDoc) {
            matchedUser = normalizeUserRecord(validDoc.id, validDoc.data());
          }
        }
      } catch (err) {
        console.info('[Auth Service] Remote user lookup notice:', err);
      }
    }

  // 3e. Check backend server search endpoint if still not resolved (skipped cleanly offline)
  if (!matchedUser && cleanId.includes('@') && !isBrowserNavigatorOffline()) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const fetchTimer = controller ? setTimeout(() => controller.abort(), 2500) : null;
    try {
      const serverRes = await fetch(`/api/admin/search-users?q=${encodeURIComponent(cleanId)}`, {
        signal: controller?.signal,
      });
      if (serverRes.ok) {
        const serverData = await serverRes.json();
        const found = serverData?.users?.find((u: any) => {
          const isDeleted = u.status === 'deleted' || u.deleted === true;
          const matchesEmail = u.email?.toLowerCase() === cleanId;
          const matchesUid = verifiedUid && u.uid === verifiedUid;
          return !isDeleted && (matchesUid || (!verifiedUid && matchesEmail));
        });
        if (found) {
          matchedUser = normalizeUserRecord(found.id || found.uid, found);
        }
      } else if (serverRes.status >= 500) {
        networkErrorEncountered = true;
      }
    } catch (e) {
      networkErrorEncountered = true;
    } finally {
      if (fetchTimer !== null) clearTimeout(fetchTimer);
    }
  }

  // 3f. If user is authenticated in Firebase Auth (verifiedUid or auth.currentUser) but has no Firestore users doc yet:
  // NEVER auto-provision an unknown or pending-teacher account as a Student!
  if (!matchedUser && (verifiedUid || auth?.currentUser)) {
    const liveAuth = auth?.currentUser;
    const effectiveUid = verifiedUid || liveAuth?.uid || '';

    // Check if this UID has a pending teacher reservation or active assignment
    let hasPendingTeacherReservation = false;
    let pendingReservationInvId: string | undefined;
    let hasActiveTeacherAssignment = teacherVerdict.isTeacher;

    if (db && effectiveUid) {
      try {
        const reservedInvSnap = await getDocs(
          query(collection(db, 'subjectInvitations'), where('reservedForUid', '==', effectiveUid))
        );
        for (const d of reservedInvSnap.docs) {
          const inv = d.data();
          if (inv.status === 'reserved' || inv.status === 'registration_pending_verification') {
            hasPendingTeacherReservation = true;
            pendingReservationInvId = d.id;
            break;
          }
        }
      } catch {
        // Fallback: server endpoint will also resolve pending reservation by caller UID
      }

      if (!hasActiveTeacherAssignment) {
        try {
          const staSnap = await getDocs(
            query(
              collection(db, 'subjectTeacherAssignments'),
              where('teacherUid', '==', effectiveUid),
              where('status', '==', 'active')
            )
          );
          if (!staSnap.empty) {
            hasActiveTeacherAssignment = true;
          }
        } catch {
          // ignore
        }
      }
    }

    if (hasPendingTeacherReservation) {
      if (!liveAuth?.emailVerified) {
        return {
          success: false,
          requiresVerification: true,
          unverifiedEmail: cleanId,
          error: 'Please verify your email address to activate your Teacher Portal.',
        };
      }
      const completion = await completeReservedTeacherRegistration(pendingReservationInvId);
      if (!completion.success) {
        return {
          success: false,
          error:
            completion.error ||
            'Unable to finalize your teacher invitation assignment. Please contact administration.',
        };
      }
      if (completion.userProfile) {
        matchedUser = normalizeUserRecord(effectiveUid, completion.userProfile);
      } else if (db && effectiveUid) {
        const refreshedSnap = await getDoc(doc(db, 'users', effectiveUid)).catch(() => null);
        if (refreshedSnap?.exists()) {
          matchedUser = normalizeUserRecord(refreshedSnap.id, refreshedSnap.data());
        }
      }
    } else if (hasActiveTeacherAssignment && effectiveUid) {
      const displayName =
        teacherVerdict.teacherName || liveAuth?.displayName || cleanId.split('@')[0] || 'Faculty Member';
      matchedUser = normalizeUserRecord(effectiveUid, {
        id: `u-${effectiveUid}`,
        uid: effectiveUid,
        name: displayName,
        email: cleanId,
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        assignedSubjects: teacherVerdict.assignedSubjects || [],
        status: 'active',
        emailVerified: Boolean(liveAuth?.emailVerified),
        department: 'Department of Computer Science & Software Engineering',
        isFirebaseUser: true,
      });
    } else if (db && effectiveUid) {
      // Only hydrate as Student if an authoritative studentEnrollments record exists for this UID.
      try {
        const enrollSnap = await getDoc(doc(db, 'studentEnrollments', effectiveUid)).catch(() => null);
        if (enrollSnap?.exists()) {
          const enroll = enrollSnap.data();
          const nowDate = new Date();
          const nowIso = nowDate.toISOString();
          matchedUser = normalizeUserRecord(effectiveUid, {
            id: `u-${effectiveUid}`,
            uid: effectiveUid,
            name: enroll.studentName || liveAuth?.displayName || cleanId.split('@')[0] || 'Registered Student',
            fatherName: enroll.fatherName || undefined,
            email: cleanId,
            studentId: enroll.studentId || undefined,
            gender: parseExplicitStudentGender(enroll.gender),
            role: 'student',
            roles: ['student'],
            teacherStatus: 'none',
            status: 'active',
            emailVerified: Boolean(liveAuth?.emailVerified),
            enrollmentId: enrollSnap.id,
            classId: enroll.classId,
            className: enroll.className,
            sectionId: enroll.sectionId,
            sectionName: enroll.sectionName,
            assignedClass: enroll.assignedClass || `${enroll.className || ''} ${enroll.sectionName || ''}`.trim(),
            academicSession: enroll.academicSession,
            registeredAt: enroll.enrolledAt || nowIso,
            department: enroll.className || 'Academic Program',
            isFirebaseUser: true,
          });
        }
      } catch {
        // Do not fabricate a student profile if enrollment lookup fails
      }
    }

    if (!matchedUser) {
      if (networkErrorEncountered || isBrowserNavigatorOffline()) {
        return {
          success: false,
          isOffline: true,
          error: 'Device is offline; unable to verify account profile from server right now.',
        };
      }
      return {
        success: false,
        error:
          'Account profile is not provisioned yet. If you registered via a Teacher Invitation, please verify your email and complete onboarding, or contact administration.',
      };
    }
  }

  if (matchedUser) {
    if (matchedUser.status === 'suspended') {
      return {
        success: false,
        isSuspended: true,
        error: 'Your account has been suspended by the university administration. Please visit the CS Department / IT Center.',
      };
    }

    // Pending teacher onboarding gate: finalize via trusted backend once verified; NEVER fall back to Student.
    if (
      matchedUser.teacherStatus === 'registration_pending_verification' ||
      Boolean(matchedUser.pendingInvitationId && matchedUser.role === 'teacher' && matchedUser.teacherStatus !== 'active')
    ) {
      const liveAuth = auth?.currentUser;
      if (!liveAuth?.emailVerified) {
        return {
          success: false,
          requiresVerification: true,
          unverifiedEmail: cleanId,
          error: 'Please verify your email address to activate your Teacher Portal.',
        };
      }

      const completion = await completeReservedTeacherRegistration(matchedUser.pendingInvitationId || undefined);
      if (!completion.success) {
        return {
          success: false,
          error:
            completion.error ||
            'Your email is verified, but teacher activation could not be completed. Please contact administration.',
        };
      }
      if (completion.userProfile) {
        matchedUser = normalizeUserRecord(matchedUser.uid || verifiedUid || matchedUser.id, {
          ...matchedUser,
          ...completion.userProfile,
          role: 'teacher',
          roles: ['teacher'],
          teacherStatus: 'active',
          subjectAccessStatus: 'active',
          emailVerified: true,
          pendingInvitationId: null,
          pendingSubjectId: null,
        });
      } else if (db && (matchedUser.uid || verifiedUid)) {
        const refreshedSnap = await getDoc(doc(db, 'users', matchedUser.uid || verifiedUid!)).catch(() => null);
        if (refreshedSnap?.exists()) {
          matchedUser = normalizeUserRecord(refreshedSnap.id, refreshedSnap.data());
        }
      }
    }

    // Attach verified UID if not present
    if (verifiedUid && !matchedUser.uid) {
      matchedUser = { ...matchedUser, uid: verifiedUid };
    }

    const isExplicitlyRevokedUser = matchedUser.teacherStatus === 'revoked' || teacherVerdict.status === 'revoked';

    // Strict Revocation Priority: A revoked teacher must NEVER be converted to Student!
    if (isExplicitlyRevokedUser) {
      const revokedSubject = matchedUser.teacherRevocationSubject || matchedUser.assignedSubjects?.[0];
      const revokedUser: AdminUser = {
        ...matchedUser,
        role: 'teacher',
        roles: ['teacher'],
        isCR: false,
        crStatus: 'none',
        isGR: false,
        grStatus: 'none',
        teacherStatus: 'revoked',
        assignedSubjects: [],
        assignedClasses: [],
        teacherRevokedAt: matchedUser.teacherRevokedAt,
        teacherRevokedBy: matchedUser.teacherRevokedBy,
        teacherRevocationReason: matchedUser.teacherRevocationReason,
        teacherRevocationSubject: revokedSubject,
      };

      return {
        success: true,
        user: revokedUser,
        role: 'teacher',
        isRevokedTeacher: true,
        error: 'Teacher access revoked by Master Administrator.',
        revocationDetails: {
          revokedAt: matchedUser.teacherRevokedAt,
          revokedBy: matchedUser.teacherRevokedBy,
          reason: matchedUser.teacherRevocationReason,
          subjectName: revokedSubject,
        },
      };
    }

    if (teacherVerdict.isTeacher) {
      const resolvedTeacherName = teacherVerdict.teacherName || (matchedUser.name && !matchedUser.name.includes('@') && !matchedUser.name.toLowerCase().startsWith('teachertest') ? matchedUser.name : '');
      matchedUser = {
        ...matchedUser,
        name: resolvedTeacherName || matchedUser.name,
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: teacherVerdict.subjectAccessStatus ?? matchedUser.subjectAccessStatus,
        assignedSubjects: teacherVerdict.assignedSubjects,
      };
    } else if (crVerdict.isCR && crVerdict.assignedClass) {
      matchedUser = {
        ...matchedUser,
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        isGR: false,
        grStatus: matchedUser.grStatus === 'revoked' ? 'revoked' : 'none',
        assignedClass: crVerdict.assignedClass,
      };
    } else if (grVerdict.isGR && grVerdict.assignedClass) {
      matchedUser = {
        ...matchedUser,
        role: 'gr',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        isCR: false,
        crStatus: matchedUser.crStatus === 'revoked' ? 'revoked' : 'none',
        assignedClass: grVerdict.assignedClass,
      };
    } else {
      const preserveCR =
        crVerdict.status !== 'revoked' &&
        matchedUser.crStatus !== 'revoked' &&
        Boolean(
          matchedUser.isCR ||
            matchedUser.role === 'cr' ||
            (Array.isArray(matchedUser.roles) && matchedUser.roles.includes('cr'))
        );

      const preserveGR =
        !preserveCR &&
        grVerdict.status !== 'revoked' &&
        matchedUser.grStatus !== 'revoked' &&
        Boolean(
          matchedUser.isGR ||
            matchedUser.role === 'gr' ||
            (Array.isArray(matchedUser.roles) && matchedUser.roles.includes('gr'))
        );

      const preserveTeacher =
        teacherVerdict.status !== 'revoked' &&
        matchedUser.teacherStatus !== 'revoked' &&
        Boolean(
          matchedUser.role === 'teacher' ||
            (Array.isArray(matchedUser.roles) && matchedUser.roles.includes('teacher')) ||
            matchedUser.teacherStatus === 'active' ||
            matchedUser.teacherStatus === 'registration_pending_verification'
        );

      const effectiveRole: UserRole = preserveTeacher
        ? 'teacher'
        : preserveCR
        ? 'cr'
        : preserveGR
        ? 'gr'
        : 'student';
      const effectiveRoles: UserRole[] = preserveTeacher
        ? ['teacher']
        : Array.from(
            new Set<UserRole>([
              'student',
              ...(preserveCR ? (['cr'] as UserRole[]) : []),
              ...(preserveGR ? (['gr'] as UserRole[]) : []),
            ])
          );

      matchedUser = {
        ...matchedUser,
        role: effectiveRole,
        roles: effectiveRoles,
        isCR: preserveCR,
        crStatus: crVerdict.status === 'revoked' || matchedUser.crStatus === 'revoked' ? 'revoked' : (preserveCR ? 'active' : 'none'),
        isGR: preserveGR,
        grStatus: grVerdict.status === 'revoked' || matchedUser.grStatus === 'revoked' ? 'revoked' : (preserveGR ? 'active' : 'none'),
        teacherStatus:
          teacherVerdict.status === 'revoked' || matchedUser.teacherStatus === 'revoked'
            ? 'revoked'
            : matchedUser.teacherStatus === 'registration_pending_verification'
            ? 'registration_pending_verification'
            : preserveTeacher
            ? 'active'
            : 'none',
      };
    }

    const finalUser = matchedUser;

    // Self-healing Firestore repair: ONLY if user is verified active Teacher, never if revoked!
    if (finalUser.role === 'teacher' && finalUser.teacherStatus === 'active' && db) {
      const repairPayload: any = {
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        assignedSubjects: finalUser.assignedSubjects || [],
        ...(finalUser.assignedClasses && finalUser.assignedClasses.length > 0
          ? { assignedClasses: finalUser.assignedClasses }
          : {}),
      };
      if (finalUser.name && !finalUser.name.includes('@')) {
        repairPayload.name = finalUser.name;
        repairPayload.fullName = finalUser.name;
        repairPayload.displayName = finalUser.name;
      }
      if (finalUser.uid) {
        setDoc(doc(db, 'users', finalUser.uid), repairPayload, { merge: true }).catch(() => {});
      }
      setDoc(doc(db, 'users', finalUser.email.replace(/[@.]/g, '_')), repairPayload, { merge: true }).catch(() => {});
    }

    // Strict Email Verification Check: Only Master Admin is exempt; all student/teacher accounts must be verified in Firebase Auth
    if (cleanId !== MASTER_ADMIN_EMAIL.toLowerCase()) {
      const liveAuthUser = auth?.currentUser;
      const isLiveEmailMatch = liveAuthUser?.email?.toLowerCase() === cleanId;
      const isVerifiedInAuth = isLiveEmailMatch && liveAuthUser?.emailVerified === true;

      if (liveAuthUser && isLiveEmailMatch && !isVerifiedInAuth) {
        return {
          success: false,
          requiresVerification: true,
          unverifiedEmail: cleanId,
          error: 'Your email address is pending verification. Please verify your email before accessing the portal.',
        };
      }

      if (isVerifiedInAuth) {
        finalUser.emailVerified = true;
        if (finalUser.uid && db) {
          setDoc(doc(db, 'users', finalUser.uid), {
            emailVerified: true,
            verifiedAt: serverTimestamp(),
          }, { merge: true }).catch(() => {});
        }
      }
    }

    // Update in memory pool
    registeredUsersPool = registeredUsersPool.map((u) =>
      u.email.toLowerCase() === cleanId ? finalUser : u
    );

    return {
      success: true,
      user: finalUser,
      role: finalUser.role,
    };
  }

  // 4. If student is not registered, strictly prevent login (preserve offline continuity if network failed)
  if (networkErrorEncountered || isBrowserNavigatorOffline()) {
    return {
      success: false,
      isOffline: true,
      error: 'Device is offline; unable to verify account profile from server right now.',
    };
  }
  return {
    success: false,
    error: 'Account not registered. If you are a new student, please click "Register New Account" below to register for the 1st semester.',
  };
  })();

  INFLIGHT_ROLE_RESOLUTION.set(dedupeKey, runPromise);
  try {
    const result = await runPromise;
    if (result.success) {
      RECENT_ROLE_RESOLUTION.set(dedupeKey, {
        result,
        expiresAt: Date.now() + ROLE_RESOLUTION_DEDUPE_TTL_MS,
      });
    }
    return result;
  } finally {
    INFLIGHT_ROLE_RESOLUTION.delete(dedupeKey);
  }
}

/**
 * Live search for users in memory, Firestore, and Firebase Authentication via server.
 * Enables finding newly registered accounts instantly in Admin Panel.
 */
export async function searchUsersInFirestoreOrServer(queryStr: string): Promise<AdminUser[]> {
  const cleanQ = queryStr.trim().toLowerCase();
  const results: AdminUser[] = [];
  const seenEmails = new Set<string>();

  // 1. Search in-memory pool
  registeredUsersPool.forEach((u) => {
    if (!u || !u.email) return;
    const matches =
      !cleanQ ||
      u.email.toLowerCase().includes(cleanQ) ||
      u.name.toLowerCase().includes(cleanQ) ||
      (u.studentId && u.studentId.toLowerCase().includes(cleanQ));
    if (matches && !seenEmails.has(u.email.toLowerCase())) {
      seenEmails.add(u.email.toLowerCase());
      results.push(u);
    }
  });

  // 2. Query Firestore directly if search term is provided
  if (db && cleanQ) {
    try {
      if (cleanQ.includes('@')) {
        const directSnap = await getDoc(doc(db, 'users', cleanQ.replace(/[@.]/g, '_')));
        if (directSnap.exists()) {
          const norm = normalizeUserRecord(directSnap.id, directSnap.data());
          if (norm.email && !seenEmails.has(norm.email.toLowerCase())) {
            seenEmails.add(norm.email.toLowerCase());
            results.push(norm);
          }
        }
      }

      const qSnap = await getDocs(
        query(collection(db, 'users'), where('email', '==', cleanQ))
      );
      qSnap.forEach((d) => {
        if (d.exists()) {
          const norm = normalizeUserRecord(d.id, d.data());
          if (norm.email && !seenEmails.has(norm.email.toLowerCase())) {
            seenEmails.add(norm.email.toLowerCase());
            results.push(norm);
          }
        }
      });
    } catch (e) {
      console.info('[Auth Service] Firestore search notice:', e);
    }
  }

  // 3. Query server endpoint to catch any Firebase Auth users
  try {
    const res = await fetch(`/api/admin/search-users?q=${encodeURIComponent(cleanQ)}`);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.users)) {
        data.users.forEach((rawUser: any) => {
          if (rawUser && rawUser.email) {
            const norm = normalizeUserRecord(rawUser.id || rawUser.uid, rawUser);
            if (norm.email && !seenEmails.has(norm.email.toLowerCase())) {
              seenEmails.add(norm.email.toLowerCase());
              results.push(norm);
            }
          }
        });
      }
    }
  } catch (e) {
    // Non-blocking
  }

  // Merge newly discovered users into memory pool
  if (results.length > 0) {
    registeredUsersPool = mergeUsers(registeredUsersPool, results);
    notifyUserSubscribers(registeredUsersPool);
  }

  return results;
}

/**
 * Registers a new student account:
 * - Creates Firebase Auth user and immediately dispatches official email verification link
 * - Persists profile with Firebase UID as permanent primary identifier in users/{uid}
 * - Returns verification pending state
 */
export async function registerStudentAccount(
  input: StudentRegistrationInput
): Promise<AuthResolutionResult> {
  const cleanEmail = input.email.trim().toLowerCase();

  if (!cleanEmail || !cleanEmail.includes('@')) {
    return {
      success: false,
      error: 'Please enter a valid university or personal email address.',
    };
  }

  if (!input.fullName.trim()) {
    return {
      success: false,
      error: 'Please enter your full name.',
    };
  }

  if (!input.fatherName.trim()) {
    return {
      success: false,
      error: "Please enter your father's name.",
    };
  }

  const parsedGender = parseExplicitStudentGender(input.gender);
  if (!parsedGender) {
    return {
      success: false,
      error: 'Please select your gender (Male or Female).',
    };
  }

  // Auto-generate roll number for 1st Semester Software Engineering
  const randomRoll = Math.floor(1000 + Math.random() * 9000);
  const studentId = `26SE${randomRoll}`;

  let firebaseUid: string | undefined;
  setAuthOnboardingInProgress(true);
  try {
  if (auth && input.password) {
    try {
      const cred = await createUserWithEmailAndPassword(auth, cleanEmail, input.password);
      firebaseUid = cred.user.uid;
      try {
        await sendEmailVerification(cred.user);
      } catch (e) {
        console.info('[Auth Service] Email verification dispatch notice:', e);
      }
    } catch (authErr: any) {
      if (authErr?.code === 'auth/email-already-in-use') {
        // Handle existing unverified account gracefully without creating duplicate accounts
        try {
          const cred = await signInWithEmailAndPassword(auth, cleanEmail, input.password);
          if (!cred.user.emailVerified) {
            await sendEmailVerification(cred.user);
            return {
              success: false,
              requiresVerification: true,
              unverifiedEmail: cleanEmail,
              error: 'This account already exists in Firebase Authentication but is pending email verification. A new verification link has been sent to your email.',
            };
          } else {
            return {
              success: false,
              error: 'An account with this email address already exists. Please sign in.',
            };
          }
        } catch {
          return {
            success: false,
            error: 'An account with this email address already exists in Firebase Authentication. Please sign in.',
          };
        }
      }
      return {
        success: false,
        error: authErr?.message || 'Failed to create account in Firebase Authentication.',
      };
    }
  }

  const effectiveUid = firebaseUid || auth?.currentUser?.uid || `uid_${cleanEmail.replace(/[@.]/g, '_')}`;

  const nowDate = new Date();
  const nowIso = nowDate.toISOString();

  const resolvedAssignedClass =
    input.assignedClass ||
    (input.className && input.sectionName ? `${input.className} ${input.sectionName}`.trim() : undefined);

  const newStudent: AdminUser = {
    id: firebaseUid ? `u-${firebaseUid}` : `u-student-${Date.now()}`,
    uid: effectiveUid,
    name: input.fullName.trim(),
    fatherName: input.fatherName.trim(),
    email: cleanEmail,
    studentId,
    gender: parsedGender,
    role: 'student',
    roles: ['student'],
    status: 'active',
    emailVerified: false,
    registeredDate: nowDate.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }),
    registeredAt: nowIso,
    loginCount: 0,
    department: input.department || input.className || 'Academic Program',
    semester: input.academicSession || '1st Semester',
    assignedClass: resolvedAssignedClass,
    classId: input.classId || undefined,
    className: input.className || undefined,
    sectionId: input.sectionId || undefined,
    sectionName: input.sectionName || undefined,
    academicSession: input.academicSession || undefined,
    avatarUrl: '',
    profileImage: null,
    isFirebaseUser: true,
  };

  // Persist to Cloud Firestore: PRIMARY document is users/{uid}
  if (db) {
    try {
      const payloadForFirestore: Record<string, any> = {
        ...newStudent,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      Object.keys(payloadForFirestore).forEach((k) => {
        if (payloadForFirestore[k] === undefined) delete payloadForFirestore[k];
      });
      if (firebaseUid) {
        const uidDocRef = doc(db, 'users', firebaseUid);
        await setDoc(uidDocRef, payloadForFirestore, { merge: true });
      } else {
        const emailDocRef = doc(db, 'users', cleanEmail.replace(/[@.]/g, '_'));
        await setDoc(emailDocRef, payloadForFirestore, { merge: true });
      }
    } catch (err) {
      console.info('[Auth Service] User saved to session. Remote Firestore notice:', err);
    }
  }

  // Server-validated transactional Student Enrollment binding (when normalized classId + sectionId are selected)
  if (input.classId && input.sectionId && auth?.currentUser) {
    const enrollRes = await registerStudentSectionEnrollment({
      classId: input.classId,
      sectionId: input.sectionId,
      fullName: newStudent.name,
      fatherName: newStudent.fatherName,
      studentId: newStudent.studentId,
      gender: parsedGender,
    });
    if (!enrollRes.success) {
      return {
        success: false,
        error:
          enrollRes.error ||
          'Selected class or section is no longer available for enrollment. Please choose an active section.',
      };
    }
    if (enrollRes.enrollment) {
      newStudent.enrollmentId = enrollRes.enrollment.id;
      newStudent.classId = enrollRes.enrollment.classId;
      newStudent.className = enrollRes.enrollment.className;
      newStudent.sectionId = enrollRes.enrollment.sectionId;
      newStudent.sectionName = enrollRes.enrollment.sectionName;
      newStudent.assignedClass = enrollRes.enrollment.assignedClass;
      newStudent.academicSession = enrollRes.enrollment.academicSession;
    }
  }

  // Add to active memory directory (canonically deduplicated)
  registeredUsersPool = mergeUsers(registeredUsersPool, [newStudent]);
  notifyUserSubscribers(registeredUsersPool);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_user_registered', { detail: newStudent }));
  }

  // Asynchronously synchronize aggregate stats
  reconcileUserRegistryAndAggregates().catch(() => {});

  // Record immutable audit log
  await recordAuditLog({
    action: 'New Student Registered',
    performedBy: cleanEmail,
    details: `${newStudent.name} S/D of ${newStudent.fatherName} (${newStudent.studentId})${newStudent.assignedClass ? ` · ${newStudent.assignedClass}` : ''} registered in ${newStudent.department}. Verification email dispatched.`,
    category: 'user',
    status: 'success',
  });

  return {
    success: true,
    user: newStudent,
    role: 'student',
    requiresVerification: true,
    unverifiedEmail: cleanEmail,
  };
  } finally {
    setAuthOnboardingInProgress(false);
  }
}

/**
 * Verifies current Firebase Auth user's email status by reloading the user.
 * If verified, marks the profile as verified in Firestore and refreshes local state.
 */
export async function checkEmailVerificationStatus(): Promise<{
  isVerified: boolean;
  user?: AdminUser;
  role?: UserRole;
  error?: string;
}> {
  if (!auth?.currentUser) {
    return { isVerified: false, error: 'No active session' };
  }

  await auth.currentUser.reload();
  const isVerified = Boolean(auth.currentUser.emailVerified);
  const uid = auth.currentUser.uid;
  const email = (auth.currentUser.email || '').trim().toLowerCase();

  if (!isVerified) {
    return { isVerified: false };
  }

  // Force ID token refresh so backend & Firestore rules immediately see email_verified: true.
  try {
    await auth.currentUser.getIdToken(true);
  } catch {
    // continue and allow subsequent calls to handle token errors
  }

  let existingUserData: Record<string, any> | null = null;
  let isPendingTeacher = false;
  let pendingInvitationId: string | undefined;

  if (db && uid) {
    try {
      const uidDocRef = doc(db, 'users', uid);
      const existingSnap = await getDoc(uidDocRef).catch(() => null);
      if (existingSnap?.exists()) {
        existingUserData = existingSnap.data();
        if (
          existingUserData.teacherStatus === 'registration_pending_verification' ||
          Boolean(existingUserData.pendingInvitationId)
        ) {
          isPendingTeacher = true;
          pendingInvitationId = existingUserData.pendingInvitationId || undefined;
        }
      }

      if (!isPendingTeacher && existingUserData?.teacherStatus !== 'revoked') {
        try {
          const reservedSnap = await getDocs(
            query(collection(db, 'subjectInvitations'), where('reservedForUid', '==', uid))
          );
          const reservedDoc = reservedSnap.docs.find((d) => {
            const st = d.data()?.status;
            return st === 'reserved' || st === 'registration_pending_verification';
          });
          if (reservedDoc) {
            isPendingTeacher = true;
            pendingInvitationId = reservedDoc.id;
          }
        } catch {
          // Non-fatal: server will also look up reservation by caller UID if triggered
        }
      }

      // If this user is a pending teacher, ALWAYS complete provisioning through the trusted backend API.
      if (isPendingTeacher && existingUserData?.teacherStatus !== 'revoked') {
        const completion = await completeReservedTeacherRegistration(pendingInvitationId);
        if (!completion.success) {
          return {
            isVerified: true,
            error:
              completion.error ||
              'Your email is verified, but we could not finalize your teacher assignment. Please contact administration.',
          };
        }
      } else if (existingSnap?.exists()) {
        // Non-teacher existing user profile: mark emailVerified safely without overwriting role fields
        const wasAlreadyVerified = Boolean(existingUserData?.emailVerified === true);
        await setDoc(
          uidDocRef,
          {
            emailVerified: true,
            verifiedAt: new Date().toISOString(),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );

        if (email) {
          const emailSlugRef = doc(db, 'users', email.replace(/[@.]/g, '_'));
          const emailSnap = await getDoc(emailSlugRef).catch(() => null);
          if (emailSnap?.exists()) {
            await setDoc(
              emailSlugRef,
              {
                emailVerified: true,
                verifiedAt: new Date().toISOString(),
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          }

          if (!wasAlreadyVerified) {
            await recordAuditLog({
              action: 'Email Verified',
              performedBy: email,
              details: `${auth.currentUser.displayName || email} verified their email address (${email}).`,
              category: 'user',
              status: 'success',
            });
          }
        }
      }
    } catch (e) {
      console.info('[Auth Service] Verification Firestore update notice:', e);
    }
  }

  // Reconcile user role and return active user (never falling back to Student if resolution fails)
  const resolution = await resolveUserRole(email, undefined, uid);

  if (!resolution.success || !resolution.user || !resolution.role) {
    return {
      isVerified: true,
      error:
        resolution.error ||
        'Email verified, but your portal role could not be resolved. Please contact administration.',
    };
  }

  // Update aggregate stats
  reconcileUserRegistryAndAggregates().catch(() => {});

  return {
    isVerified: true,
    user: resolution.user,
    role: resolution.role,
  };
}

/**
 * Resends the official Firebase email verification link with rate limit safety.
 */
export async function resendVerificationEmail(): Promise<{ success: boolean; error?: string }> {
  if (!auth?.currentUser) {
    return { success: false, error: 'Authentication session expired. Please sign in again.' };
  }

  try {
    await sendEmailVerification(auth.currentUser);
    return { success: true };
  } catch (err: any) {
    if (err?.code === 'auth/too-many-requests') {
      return { success: false, error: 'Verification emails were recently sent. Please wait 60 seconds before requesting another.' };
    }
    return { success: false, error: err?.message || 'Unable to send verification email.' };
  }
}

/**
 * Real-time subscription to backend-maintained user aggregate metrics.
 */
export function subscribeToUserAggregateStats(
  onUpdate: (stats: UserAggregateStats) => void
): () => void {
  if (!db) {
    onUpdate(computeLocalStats(registeredUsersPool));
    return () => {};
  }

  return createSharedSubscription<UserAggregateStats>(
    'aggregates:userStats',
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      const docRef = doc(db, 'aggregates', 'userStats');
      const attach = () => {
        if (disposed) return;
        unsub = onSnapshot(
          docRef,
          (snapshot) => {
            if (snapshot.exists()) {
              const data = snapshot.data() as UserAggregateStats;
              emit(data);
            } else if (hasHydratedAllUsersPool || registeredUsersPool.length > INITIAL_USERS.length) {
              const computed = computeLocalStats(registeredUsersPool);
              emit(computed);
              setDoc(docRef, computed, { merge: true }).catch(() => {});
            }
          },
          (err) => {
            console.info('[Auth Service] Aggregates listener notice:', err.message);
            if (hasHydratedAllUsersPool || registeredUsersPool.length > INITIAL_USERS.length) {
              emit(computeLocalStats(registeredUsersPool));
            }
          }
        );
      };
      if (auth && !auth.currentUser) {
        void waitForFirebaseAuthReady(auth).then(() => {
          if (!disposed) attach();
        });
      } else {
        attach();
      }
      return () => {
        disposed = true;
        unsub?.();
      };
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const docRef = doc(db, 'aggregates', 'userStats');
        const snap = await getDoc(docRef);
        recordOneShotRead({
          collection: 'aggregates',
          label: 'user_stats_offhours',
          source: 'authService.subscribeToUserAggregateStats',
          operation: 'getDoc',
          docCount: snap.exists() ? 1 : 0,
          fromCache: isSnapshotFromCache(snap),
        });
        if (snap.exists()) {
          return snap.data() as UserAggregateStats;
        }
        return computeLocalStats(registeredUsersPool);
      },
      metrics: {
        collection: 'aggregates',
        label: 'user_stats_doc',
        source: 'authService.subscribeToUserAggregateStats',
      },
    }
  );
}

export function computeLocalStats(usersList: AdminUser[]): UserAggregateStats {
  const safe = Array.from(
    new Map(
      usersList
        .filter((u) => u && (u.status as string) !== 'deleted' && (u as any).deleted !== true)
        .map((u) => [u.email.toLowerCase(), u])
    ).values()
  );
  const verified = safe.filter((u) => u.emailVerified || u.email.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase()).length;
  const unverified = safe.filter((u) => !u.emailVerified && u.email.toLowerCase() !== MASTER_ADMIN_EMAIL.toLowerCase()).length;
  const teachers = safe.filter(
    (u) =>
      (u.role === 'teacher' || u.roles?.includes('teacher') || u.teacherStatus === 'active') &&
      u.teacherStatus !== 'revoked' &&
      u.teacherStatus !== 'registration_pending_verification' &&
      u.status !== 'suspended'
  ).length;
  const crs = safe.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      (u.isCR || u.role === 'cr' || u.roles?.includes('cr')) &&
      u.crStatus !== 'revoked'
  ).length;
  const grs = safe.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      (u.isGR || u.role === 'gr' || u.roles?.includes('gr')) &&
      u.grStatus !== 'revoked'
  ).length;
  const students = safe.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      u.teacherStatus !== 'active' &&
      u.teacherStatus !== 'registration_pending_verification' &&
      (u.role === 'student' || u.roles?.includes('student'))
  ).length;

  return {
    totalAccounts: safe.length,
    verifiedAccounts: verified,
    unverifiedAccounts: unverified,
    studentCount: students,
    crCount: crs,
    grCount: grs,
    teacherCount: teachers,
    adminCount: 1,
    lastReconciledAt: new Date().toISOString(),
  };
}

export async function reconcileUserRegistryAndAggregates(): Promise<UserAggregateStats> {
  const users = await getAllRegisteredUsersFromFirestore();
  const stats = computeLocalStats(users);

  if (db) {
    try {
      await setDoc(doc(db, 'aggregates', 'userStats'), {
        ...stats,
        lastReconciledAt: serverTimestamp(),
      }, { merge: true });
    } catch (e) {
      console.info('[Auth Service] Sync aggregates notice:', e);
    }
  }

  return stats;
}

/**
 * Syncs aggregates/userStats directly from an already-resolved live user list (Master Admin).
 */
export async function syncAggregateStatsFromUsers(usersList: AdminUser[]): Promise<void> {
  if (!db || !Array.isArray(usersList) || usersList.length <= INITIAL_USERS.length) return;
  try {
    const stats = computeLocalStats(usersList);
    await setDoc(doc(db, 'aggregates', 'userStats'), {
      ...stats,
      lastReconciledAt: serverTimestamp(),
    }, { merge: true });
  } catch {
    // Only Master Admin is permitted to write aggregates/userStats
  }
}

const recentLoginTelemetryCache = new Map<string, number>();

/**
 * Records a user login in Firestore users/{uid} (lastLogin, lastLoginAt, loginCount)
 * and appends an auditLogs entry so Master Admin detects every sign-in in real time.
 */
export async function recordUserLoginEvent(
  user: AdminUser,
  method: 'email' | 'teacher_invite' | 'session' = 'email'
): Promise<void> {
  const cleanEmail = (user.email || '').trim().toLowerCase();
  const effectiveUid = (user.uid || auth?.currentUser?.uid || '').trim();
  if (!cleanEmail && !effectiveUid) return;

  const nowMs = Date.now();

  // Prevent duplicate login audit entries when signInWithEmailAndPassword + onAuthStateChanged fire together
  if (method === 'session') {
    if (typeof window !== 'undefined') {
      try {
        const sessionFlag = `awkum_login_logged_${effectiveUid || cleanEmail}`;
        if (sessionStorage.getItem(sessionFlag)) {
          return;
        }
        sessionStorage.setItem(sessionFlag, String(nowMs));
      } catch {}
    }
  } else {
    const lastExplicit = recentLoginTelemetryCache.get(`${effectiveUid || cleanEmail}:explicit`) || 0;
    if (nowMs - lastExplicit < 5000) {
      return;
    }
    recentLoginTelemetryCache.set(`${effectiveUid || cleanEmail}:explicit`, nowMs);
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.setItem(`awkum_login_logged_${effectiveUid || cleanEmail}`, String(nowMs));
      } catch {}
    }
  }

  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const formattedLogin = nowDate.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  // Update in-memory pool immediately
  registeredUsersPool = registeredUsersPool.map((u) => {
    const matchesUid = Boolean(effectiveUid && u.uid === effectiveUid);
    const matchesEmail = Boolean(cleanEmail && u.email.toLowerCase() === cleanEmail);
    if (!matchesUid && !matchesEmail) return u;
    return {
      ...u,
      lastLogin: formattedLogin,
      lastLoginAt: nowIso,
      loginCount: (u.loginCount || 0) + 1,
      lastLoginMethod: method,
    };
  });
  notifyUserSubscribers(registeredUsersPool);

  if (!db) return;

  const loginUpdatePayload = {
    lastLogin: formattedLogin,
    lastLoginAt: nowIso,
    loginCount: increment(1),
    lastLoginMethod: method,
    updatedAt: serverTimestamp(),
  };

  const targetDocIds: string[] = [];
  if (cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase()) {
    targetDocIds.push('master_admin');
  }
  if (effectiveUid && !effectiveUid.startsWith('uid_')) {
    targetDocIds.push(effectiveUid);
  }

  for (const docId of Array.from(new Set(targetDocIds))) {
    const ref = doc(db, 'users', docId);
    try {
      await updateDoc(ref, loginUpdatePayload);
    } catch {
      // Only bootstrap a missing user doc for Master Admin; NEVER fabricate a 'student' doc on login telemetry.
      const isMaster = cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase();
      if (isMaster) {
        try {
          await setDoc(
            ref,
            {
              id: user.id || `u-${docId}`,
              uid: effectiveUid || docId,
              name: user.name || 'Master Administrator',
              email: cleanEmail,
              role: 'master_admin',
              roles: ['master_admin'],
              isCR: false,
              crStatus: 'none',
              status: 'active',
              emailVerified: true,
              registeredDate:
                user.registeredDate ||
                nowDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
              registeredAt: user.registeredAt || nowIso,
              profileImage: null,
              isFirebaseUser: true,
              lastLogin: formattedLogin,
              lastLoginAt: nowIso,
              loginCount: 1,
              lastLoginMethod: method,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
        } catch (e) {
          console.info('[Auth Service] Login metadata update notice:', e);
        }
      }
    }
  }

  // Also update legacy email-slug doc only if it already exists
  if (cleanEmail) {
    try {
      const slugRef = doc(db, 'users', cleanEmail.replace(/[@.]/g, '_'));
      const slugSnap = await getDoc(slugRef);
      if (slugSnap.exists()) {
        await updateDoc(slugRef, loginUpdatePayload).catch(() => {});
      }
    } catch {}
  }

  const roleLabel =
    user.role === 'master_admin'
      ? 'Master Admin'
      : user.role === 'teacher'
      ? 'Teacher'
      : user.role === 'cr' || user.isCR
      ? 'CR'
      : 'Student';

  const methodLabel =
    method === 'teacher_invite'
      ? 'Teacher Invitation'
      : method === 'session'
      ? 'Active Session'
      : 'Email & Password';

  if (method !== 'session') {
    await recordAuditLog({
      action: 'User Logged In',
      performedBy: cleanEmail || effectiveUid,
      details: `${user.name} (${roleLabel}${user.assignedClass ? ` · ${user.assignedClass}` : ''}) signed in via ${methodLabel}.`,
      category: 'user',
      status: 'success',
    });
  }
}

/**
 * Dispatches an immutable administrative audit log entry to Firestore auditLogs
 */
export async function recordAuditLog(
  item: Omit<AuditLogItem, 'id' | 'timestamp'>
): Promise<void> {
  if (db) {
    try {
      await addDoc(collection(db, 'auditLogs'), {
        ...item,
        ...(auth?.currentUser?.uid ? { actorUid: auth.currentUser.uid } : {}),
        timestamp: serverTimestamp(),
        date: new Date().toISOString(),
      });
      invalidateSharedCache('admin:auditLogs');
    } catch (err) {
      console.info('[Audit Service] Firestore audit record notice:', err);
    }
  }
}

function parseAuditTimestampMs(raw: any, fallbackDate?: any): number {
  if (raw && typeof raw.toDate === 'function') {
    const ms = raw.toDate().getTime();
    if (!Number.isNaN(ms)) return ms;
  }
  if (raw && typeof raw.seconds === 'number') {
    return raw.seconds * 1000;
  }
  if (typeof raw === 'string' || typeof raw === 'number') {
    const ms = Date.parse(String(raw));
    if (!Number.isNaN(ms)) return ms;
  }
  if (fallbackDate) {
    const ms = Date.parse(String(fallbackDate));
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

function formatAuditTimestampLabel(raw: any, fallbackDate?: any): string {
  const ms = parseAuditTimestampMs(raw, fallbackDate);
  if (ms > 0) {
    return new Date(ms).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return 'Just now';
}

export interface RoleAuditLogItem {
  id: string;
  action: string;
  performedBy: string;
  targetEmail: string;
  targetName: string;
  targetClass: string;
  reason: string;
  timestamp: string;
  timestampMs: number;
}

/**
 * On-demand bounded fetch of administrative audit logs from Cloud Firestore `auditLogs`.
 * Replaces continuous `onSnapshot` listeners to optimize Firestore read quotas.
 */
export async function fetchAuditLogs(
  maxLogs = 100,
  options?: { forceRefresh?: boolean }
): Promise<AuditLogItem[]> {
  if (!db) return [];

  const boundedLimit = Math.max(1, Math.min(250, Math.floor(maxLogs || 100)));
  const cacheKey = `admin:auditLogs:${boundedLimit}`;
  if (options?.forceRefresh) {
    invalidateSharedCache('admin:auditLogs');
  }

  return getCachedOrFetch<AuditLogItem[]>(
    cacheKey,
    async () => {
      const startedAt = Date.now();
      const q = query(
        collection(db, 'auditLogs'),
        orderBy('timestamp', 'desc'),
        limit(boundedLimit)
      );
      const snapshot = await getDocs(q);
      recordOneShotRead({
        collection: 'auditLogs',
        label: `admin_audit_logs_ondemand_${boundedLimit}`,
        source: 'authService.fetchAuditLogs',
        operation: 'getDocs',
        docCount: snapshot.size,
        fromCache: isSnapshotFromCache(snapshot),
        durationMs: Date.now() - startedAt,
        fetchMode: options?.forceRefresh ? 'manual' : 'initial',
      });

      const logs: AuditLogItem[] = [];
      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        logs.push({
          id: docSnap.id,
          action: data.action || 'System Action',
          performedBy: data.performedBy || 'System',
          details: data.details || '',
          category: data.category || 'security',
          status: data.status || 'success',
          timestamp: formatAuditTimestampLabel(data.timestamp, data.date),
        });
      });
      return logs;
    },
    60 * 1000
  );
}

/**
 * On-demand bounded fetch of immutable role-change records from `roleAuditLogs`.
 * Never opens a live Firestore listener.
 */
export async function fetchRoleAuditLogs(
  maxLogs = 100,
  options?: { forceRefresh?: boolean }
): Promise<RoleAuditLogItem[]> {
  if (!db) return [];

  const boundedLimit = Math.max(10, Math.min(250, Math.floor(maxLogs || 100)));
  const cacheKey = `admin:roleAuditLogs:${boundedLimit}`;
  if (options?.forceRefresh) {
    invalidateSharedCache('admin:roleAuditLogs');
  }

  return getCachedOrFetch<RoleAuditLogItem[]>(
    cacheKey,
    async () => {
      const startedAt = Date.now();
      let snapshot;
      try {
        const orderedQuery = query(
          collection(db, 'roleAuditLogs'),
          orderBy('timestamp', 'desc'),
          limit(boundedLimit)
        );
        snapshot = await getDocs(orderedQuery);
      } catch {
        const fallbackQuery = query(collection(db, 'roleAuditLogs'), limit(boundedLimit));
        snapshot = await getDocs(fallbackQuery);
      }

      recordOneShotRead({
        collection: 'roleAuditLogs',
        label: `admin_role_audit_logs_ondemand_${boundedLimit}`,
        source: 'authService.fetchRoleAuditLogs',
        operation: 'getDocs',
        docCount: snapshot.size,
        fromCache: isSnapshotFromCache(snapshot),
        durationMs: Date.now() - startedAt,
        fetchMode: options?.forceRefresh ? 'manual' : 'initial',
      });

      const logs: RoleAuditLogItem[] = [];
      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        const timestampMs = parseAuditTimestampMs(data.timestamp, data.createdAt || data.date);
        const subjectInfo = data.subjectName
          ? `${data.subjectName}${data.subjectCode ? ` (${data.subjectCode})` : ''}`
          : '';
        const targetClass =
          String(data.targetClass || data.assignedClass || '').trim() ||
          (subjectInfo || 'General Scope');

        logs.push({
          id: docSnap.id,
          action: String(data.action || 'ROLE_UPDATED'),
          performedBy: String(data.performedBy || 'Master Admin'),
          targetEmail: String(data.targetEmail || data.userEmail || data.targetUid || data.userUid || '—'),
          targetName: String(data.targetName || data.userName || ''),
          targetClass: subjectInfo && targetClass !== subjectInfo ? `${targetClass} · ${subjectInfo}` : targetClass,
          reason: String(data.reason || ''),
          timestamp: formatAuditTimestampLabel(data.timestamp, data.createdAt || data.date),
          timestampMs,
        });
      });

      logs.sort((a, b) => b.timestampMs - a.timestampMs);
      return logs;
    },
    60 * 1000
  );
}

/**
 * Grants Class Representative (CR) privileges to an existing student account.
 * Follows server-enforced rules:
 * - One active CR per class/section: automatically revokes previous CR for that class.
 * - Adds CR role while PRESERVING student role and full Student Portal access.
 * - Persists to crAssignments collection bound to verified Firebase Auth UID and Gmail.
 * - Updates Firestore users/{uid}, roleAssignments, and audit logs.
 */
export async function grantCRAccess(
  adminEmail: string,
  targetEmailOrId: string,
  assignedClass: string,
  targetUid?: string
): Promise<{ success: boolean; user?: AdminUser; previousCR?: AdminUser; error?: string }> {
  const cleanAdmin = adminEmail.trim().toLowerCase();
  const cleanTarget = targetEmailOrId.trim().toLowerCase();
  const cleanClass = assignedClass.trim();

  // 1. Authorize Master Admin
  if (!isAuthorizedMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only the Master Administrator has authority to appoint Class Representatives.',
    };
  }

  // 2. Find target student
  let targetUser = registeredUsersPool.find(
    (u) =>
      u.email.toLowerCase() === cleanTarget ||
      (u.studentId && u.studentId.toLowerCase() === cleanTarget)
  );

  if (!targetUser && db) {
    try {
      const snap = await getDoc(doc(db, 'users', cleanTarget.replace(/[@.]/g, '_')));
      if (snap.exists()) {
        targetUser = normalizeUserRecord(snap.id, snap.data());
      }
    } catch (err) {
      console.info('[Auth Service] User fetch notice:', err);
    }
  }

  if (!targetUser) {
    return {
      success: false,
      error: 'Target student account not found in university directory. Student must be registered first.',
    };
  }

  const effectiveUid = targetUid || targetUser.uid || `uid_${cleanTarget.replace(/[@.]/g, '_')}`;

  // 3. Update target student with active CR privileges
  const grantedAt = new Date().toISOString();
  const updatedUser: AdminUser = {
    ...targetUser,
    uid: effectiveUid,
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    assignedClass: cleanClass,
    crAssignedAt: grantedAt,
    crAssignedBy: adminEmail,
    crAcknowledged: false, // Triggers confirmation dialog strictly for this user
    crRevokedAt: undefined,
    crRevocationReason: undefined,
  };

  // Update in memory pool & notify
  registeredUsersPool = mergeUsers(registeredUsersPool, [updatedUser]);
  notifyUserSubscribers(registeredUsersPool);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_user_role_changed', { detail: updatedUser }));
  }

  // 4. Persist to Cloud Firestore: crAssignments (binding verified UID + Gmail) & users
  const assignmentDocId = `cr_${cleanTarget.replace(/[@.]/g, '_')}`;
  const assignmentRecord = {
    id: assignmentDocId,
    uid: effectiveUid,
    email: cleanTarget,
    name: updatedUser.name,
    studentId: updatedUser.studentId || '',
    assignedClass: cleanClass,
    status: 'active',
    grantedAt,
    grantedBy: adminEmail,
    revokedAt: null,
    revokedBy: null,
    revocationReason: null,
    updatedAt: serverTimestamp(),
  };

  if (db) {
    try {
      await setDoc(doc(db, 'crAssignments', assignmentDocId), assignmentRecord);
      const userPayload = {
        ...updatedUser,
        crStatus: 'active',
        crAcknowledged: false,
        crRevokedAt: null,
        crRevocationReason: null,
        updatedAt: serverTimestamp(),
      };
      const userDocRef = doc(db, 'users', updatedUser.email.replace(/[@.]/g, '_'));
      await setDoc(userDocRef, userPayload, { merge: true });

      if (effectiveUid && !effectiveUid.startsWith('uid_')) {
        await setDoc(doc(db, 'users', effectiveUid), userPayload, { merge: true }).catch(() => {});
      }

      // Synchronize classes collection to reflect the new assigned CR
      try {
        const clsSnap = await getDocs(collection(db, 'classes'));
        for (const cDoc of clsSnap.docs) {
          const cData = cDoc.data();
          const cLabel = `${cData.class || ''} ${cData.section || ''}`.trim().toLowerCase();
          if (cLabel === cleanClass.toLowerCase() || cDoc.id.toLowerCase().includes(cleanClass.toLowerCase().replace(/\s+/g, '_'))) {
            await setDoc(
              cDoc.ref,
              {
                assignedCR: updatedUser.name,
                assignedCREmail: cleanTarget,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          }
        }
      } catch (clsErr) {
        console.info('[Auth Service] Class update notice:', clsErr);
      }

      // Cleanup any lingering stale crAssignment documents for this user with status 'revoked'
      try {
        const staleSnap = await getDocs(query(collection(db, 'crAssignments'), where('email', '==', cleanTarget)));
        for (const sDoc of staleSnap.docs) {
          if (sDoc.id !== assignmentDocId) {
            await setDoc(sDoc.ref, { status: 'active', assignedClass: cleanClass, grantedAt, revokedAt: null, revokedBy: null }, { merge: true }).catch(() => {});
          }
        }
      } catch (staleErr) {
        console.info('[Auth Service] Stale CR cleanup notice:', staleErr);
      }

      // Save to roleAssignments history collection
      await addDoc(collection(db, 'roleAssignments'), {
        userId: updatedUser.id,
        userUid: effectiveUid,
        userEmail: updatedUser.email,
        userName: updatedUser.name,
        role: 'cr',
        assignedClass: cleanClass,
        assignedBy: adminEmail,
        timestamp: serverTimestamp(),
      });

      // Save to immutable roleAuditLogs
      await addDoc(collection(db, 'roleAuditLogs'), {
        action: 'CR_ROLE_GRANTED',
        userUid: effectiveUid,
        userEmail: cleanTarget,
        userName: updatedUser.name,
        assignedClass: cleanClass,
        performedBy: adminEmail,
        timestamp: serverTimestamp(),
      }).catch(() => {});
    } catch (err: any) {
      console.warn('[Auth Service] Firestore sync notice:', err?.message || err);
    }
  }

  // 6. Call backend server authorization endpoint
  fetch('/api/admin/grant-cr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      adminEmail,
      targetUid: effectiveUid,
      targetEmail: cleanTarget,
      targetName: updatedUser.name,
      targetStudentId: updatedUser.studentId,
      assignedClass: cleanClass,
    }),
  }).catch(() => {});

  // Record audit log
  await recordAuditLog({
    action: 'Class Representative Appointed',
    performedBy: adminEmail,
    details: `${updatedUser.name} (${updatedUser.email}) granted CR privileges for ${cleanClass} [UID: ${effectiveUid}]`,
    category: 'role',
    status: 'success',
  });

  return {
    success: true,
    user: updatedUser,
    previousCR: undefined,
  };
}

/**
 * Revokes CR access from a user while preserving their normal student account.
 * Updates crAssignments (marking status 'revoked') and users (reverting role to 'student').
 */
export async function revokeCRAccess(
  adminEmail: string,
  targetEmail: string,
  reason = 'Admin revocation'
): Promise<{ success: boolean; user?: AdminUser; error?: string }> {
  const cleanAdmin = adminEmail.trim().toLowerCase();
  const cleanTarget = targetEmail.trim().toLowerCase();

  if (!isAuthorizedMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can revoke CR privileges.',
    };
  }

  const targetUser = registeredUsersPool.find((u) => u.email.toLowerCase() === cleanTarget);
  if (!targetUser) {
    return { success: false, error: 'User account not found.' };
  }

  const revokedAt = new Date().toISOString();
  const revertedUser: AdminUser = {
    ...targetUser,
    role: 'student',
    roles: ['student'],
    isCR: false,
    crStatus: 'revoked',
    crRevokedAt: revokedAt,
    crRevocationReason: reason,
  };

  registeredUsersPool = registeredUsersPool.map((u) =>
    u.email.toLowerCase() === cleanTarget ? revertedUser : u
  );
  notifyUserSubscribers(registeredUsersPool);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_user_role_changed', { detail: revertedUser }));
    try {
      localStorage.removeItem(`awkum_cr_acked_${cleanTarget}`);
      if (targetUser.uid) {
        localStorage.removeItem(`awkum_cr_ack_${targetUser.uid}`);
      }
    } catch {}
  }

  if (db) {
    try {
      const assignmentDocId = `cr_${cleanTarget.replace(/[@.]/g, '_')}`;
      await setDoc(
        doc(db, 'crAssignments', assignmentDocId),
        {
          status: 'revoked',
          revokedAt,
          revokedBy: adminEmail,
          revocationReason: reason,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );

      // Invalidate any other crAssignments for this user
      try {
        const crCol = collection(db, 'crAssignments');
        const crDocs = await getDocs(query(crCol, where('email', '==', cleanTarget)));
        for (const cd of crDocs.docs) {
          await setDoc(cd.ref, { status: 'revoked', revokedAt, revokedBy: adminEmail, revocationReason: reason, updatedAt: serverTimestamp() }, { merge: true });
        }
      } catch {}

      const userDocRef = doc(db, 'users', cleanTarget.replace(/[@.]/g, '_'));
      const slugDocSnap = await getDoc(userDocRef).catch(() => null);
      if (slugDocSnap?.exists() || !targetUser.uid || targetUser.uid.startsWith('uid_')) {
        await setDoc(userDocRef, {
          email: cleanTarget,
          ...(targetUser.uid && !targetUser.uid.startsWith('uid_') ? { uid: targetUser.uid } : {}),
          role: 'student',
          roles: ['student'],
          isCR: false,
          crStatus: 'revoked',
          crRevokedAt: revokedAt,
          crRevokedBy: adminEmail,
          crRevocationReason: reason,
          updatedAt: serverTimestamp(),
        }, { merge: true });
      }

      if (targetUser.uid && !targetUser.uid.startsWith('uid_')) {
        await setDoc(doc(db, 'users', targetUser.uid), {
          role: 'student',
          roles: ['student'],
          isCR: false,
          crStatus: 'revoked',
          crRevokedAt: revokedAt,
          crRevokedBy: adminEmail,
          crRevocationReason: reason,
          updatedAt: serverTimestamp(),
        }, { merge: true }).catch(() => {});
      }

      // Clear from classes collection using targeted query
      try {
        const clsSnap = await getDocs(query(collection(db, 'classes'), where('assignedCREmail', '==', cleanTarget)));
        for (const cDoc of clsSnap.docs) {
          await setDoc(cDoc.ref, { assignedCR: null, assignedCREmail: null, updatedAt: serverTimestamp() }, { merge: true });
        }
      } catch {}

      // Add to roleAssignments log
      await addDoc(collection(db, 'roleAssignments'), {
        userId: targetUser.id,
        userUid: targetUser.uid || '',
        userEmail: cleanTarget,
        userName: targetUser.name,
        role: 'student',
        status: 'revoked',
        revocationReason: reason,
        assignedBy: adminEmail,
        timestamp: serverTimestamp(),
      }).catch(() => {});

      // Add to roleAuditLogs
      await addDoc(collection(db, 'roleAuditLogs'), {
        action: 'CR_ROLE_REVOKED',
        userUid: targetUser.uid || '',
        userEmail: cleanTarget,
        userName: targetUser.name,
        assignedClass: targetUser.assignedClass || '',
        reason,
        performedBy: adminEmail,
        timestamp: serverTimestamp(),
      }).catch(() => {});
    } catch (err) {
      console.info('[Auth Service] Revoke sync notice:', err);
    }
  }

  // Sync revocation across active sessions via server-side endpoint
  fetch('/api/admin/revoke-cr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      adminEmail,
      targetUid: targetUser.uid,
      targetEmail: cleanTarget,
      reason,
    }),
  }).catch(() => {});

  await recordAuditLog({
    action: 'CR Privileges Revoked',
    performedBy: adminEmail,
    details: `Revoked CR role from ${targetUser.name} (${cleanTarget}) [UID: ${targetUser.uid || 'None'}] - Reason: ${reason}`,
    category: 'role',
    status: 'warning',
  });

  return { success: true, user: revertedUser };
}

/**
 * Checks if a specific user has already acknowledged their CR role appointment
 */
export function hasUserAcknowledgedCR(user: AdminUser | null | undefined): boolean {
  if (!user) return true;
  if (user.crAcknowledged === true) return true;
  if (typeof window !== 'undefined') {
    try {
      const cleanEmail = (user.email || '').trim().toLowerCase();
      if (user.uid && localStorage.getItem(`awkum_cr_ack_${user.uid}`) === 'true') return true;
      if (cleanEmail && localStorage.getItem(`awkum_cr_acked_${cleanEmail}`) === 'true') return true;
    } catch (e) {}
  }
  return false;
}

/**
 * Checks if a specific user has already acknowledged their GR role appointment
 */
export function hasUserAcknowledgedGR(user: AdminUser | null | undefined): boolean {
  if (!user) return true;
  if (user.grAcknowledged === true) return true;
  if (typeof window !== 'undefined') {
    try {
      const cleanEmail = (user.email || '').trim().toLowerCase();
      if (user.uid && localStorage.getItem(`awkum_gr_ack_${user.uid}`) === 'true') return true;
      if (cleanEmail && localStorage.getItem(`awkum_gr_acked_${cleanEmail}`) === 'true') return true;
    } catch (e) {}
  }
  return false;
}

/**
 * Updates a user account status (e.g. 'suspended' | 'active')
 * Enforced by Master Admin only. Persists directly to Firestore and invalidates sessions.
 */
export async function updateUserAccountStatus(
  adminEmail: string,
  targetEmail: string,
  newStatus: UserStatus
): Promise<{ success: boolean; error?: string }> {
  const cleanAdmin = adminEmail.trim().toLowerCase();
  const cleanTarget = targetEmail.trim().toLowerCase();

  if (!isAuthorizedMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can change account status.' };
  }

  const targetUser = registeredUsersPool.find((u) => u.email.toLowerCase() === cleanTarget);
  if (!targetUser) {
    return { success: false, error: 'User account not found.' };
  }

  const updatedUser: AdminUser = {
    ...targetUser,
    status: newStatus,
  };

  registeredUsersPool = registeredUsersPool.map((u) =>
    u.email.toLowerCase() === cleanTarget ? updatedUser : u
  );
  notifyUserSubscribers(registeredUsersPool);

  if (db) {
    try {
      if (targetUser.uid && !targetUser.uid.startsWith('uid_')) {
        await setDoc(doc(db, 'users', targetUser.uid), { status: newStatus, statusUpdatedAt: serverTimestamp() }, { merge: true }).catch(() => {});
      }

      const userDocRef = doc(db, 'users', cleanTarget.replace(/[@.]/g, '_'));
      const slugSnap = await getDoc(userDocRef).catch(() => null);
      if (slugSnap?.exists() || !targetUser.uid || targetUser.uid.startsWith('uid_')) {
        await setDoc(
          userDocRef,
          {
            email: cleanTarget,
            ...(targetUser.uid && !targetUser.uid.startsWith('uid_') ? { uid: targetUser.uid } : {}),
            status: newStatus,
            statusUpdatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
    } catch (err: any) {
      console.info('[Auth Service] Status update error:', err?.message || err);
    }
  }

  if (typeof fetch === 'function' && auth?.currentUser && targetUser.assignedClass) {
    auth.currentUser
      .getIdToken()
      .then((idToken) =>
        fetch('/api/notifications/sync-recipient-index', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ sectionLabel: targetUser.assignedClass }),
        })
      )
      .catch(() => {});
  }

  await recordAuditLog({
    action: newStatus === 'suspended' ? 'Account Suspended' : 'Account Reactivated',
    performedBy: adminEmail,
    details: `${targetUser.name} (${cleanTarget}) account status set to ${newStatus.toUpperCase()}`,
    category: 'security',
    status: newStatus === 'suspended' ? 'warning' : 'success',
  });

  return { success: true };
}

/**
 * Subscribes to real-time role updates for the logged in user.
 * Combines in-memory speed, authoritative server validation, and Cloud Firestore listeners
 * for both user documents and crAssignments records.
 */
export interface SectionRepAssignmentSnapshot {
  assignedCRUid?: string | null;
  assignedCREmail?: string | null;
  assignedGRUid?: string | null;
  assignedGREmail?: string | null;
}

export interface SectionRepListenerEligibility {
  crEligible: boolean;
  grEligible: boolean;
  gender: 'male' | 'female';
  sectionHasActiveCR: boolean;
  sectionHasActiveGR: boolean;
  isAssignedCR: boolean;
  isAssignedGR: boolean;
}

/**
 * Pure eligibility resolver determining whether a student account should keep
 * real-time CR (`crAssignments`) and/or GR (`grAssignments`) listeners active.
 *
 * - Boys (`gender !== 'female'`) never listen to `grAssignments`; they only
 *   listen to `crAssignments` when their section has NO active CR or when they
 *   themselves are the active CR (to receive revocation updates).
 * - Girls (`gender === 'female'`) never listen to `crAssignments`; they only
 *   listen to `grAssignments` when their section has NO active GR or when they
 *   themselves are the active GR (to receive revocation updates).
 * - Admins and Teachers never listen to CR or GR assignment docs.
 */
export function resolveSectionRepListenerEligibility(
  user: Pick<
    AdminUser,
    'uid' | 'email' | 'gender' | 'role' | 'isCR' | 'crStatus' | 'isGR' | 'grStatus' | 'teacherStatus'
  >,
  sectionData?: SectionRepAssignmentSnapshot | null,
  authUidOverride?: string | null
): SectionRepListenerEligibility {
  const cleanEmail = String(user.email || '').trim().toLowerCase();
  const userId = String(user.uid || authUidOverride || '').trim();

  const isAdminOrTeacher =
    cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase() ||
    user.role === 'master_admin' ||
    user.role === 'teacher' ||
    user.teacherStatus === 'active' ||
    user.teacherStatus === 'revoked';

  const rawGender = String(user.gender || '').trim().toLowerCase();
  const isFemale = rawGender === 'female' || rawGender === 'f' || rawGender === 'girl';
  const gender: 'male' | 'female' = isFemale ? 'female' : 'male';

  const sectionCRUid = String(sectionData?.assignedCRUid || '').trim();
  const sectionCREmail = String(sectionData?.assignedCREmail || '').trim().toLowerCase();
  const sectionHasActiveCR = Boolean(sectionCRUid || sectionCREmail);

  const sectionGRUid = String(sectionData?.assignedGRUid || '').trim();
  const sectionGREmail = String(sectionData?.assignedGREmail || '').trim().toLowerCase();
  const sectionHasActiveGR = Boolean(sectionGRUid || sectionGREmail);

  const isAssignedCR = Boolean(
    (userId && sectionCRUid && userId === sectionCRUid) ||
      (cleanEmail && sectionCREmail && cleanEmail === sectionCREmail) ||
      (user.isCR && user.crStatus === 'active')
  );
  const isAssignedGR = Boolean(
    (userId && sectionGRUid && userId === sectionGRUid) ||
      (cleanEmail && sectionGREmail && cleanEmail === sectionGREmail) ||
      (user.isGR && user.grStatus === 'active')
  );

  if (isAdminOrTeacher) {
    return {
      crEligible: false,
      grEligible: false,
      gender,
      sectionHasActiveCR,
      sectionHasActiveGR,
      isAssignedCR: false,
      isAssignedGR: false,
    };
  }

  return {
    crEligible: isFemale ? isAssignedCR : !sectionHasActiveCR || isAssignedCR,
    grEligible: isFemale ? !sectionHasActiveGR || isAssignedGR : isAssignedGR,
    gender,
    sectionHasActiveCR,
    sectionHasActiveGR,
    isAssignedCR,
    isAssignedGR,
  };
}

export interface SectionRepListenerController {
  syncWithUser: (markProfileReady?: boolean) => void;
  dispose: () => void;
  getState: () => {
    watchedSectionId: string | null;
    crActive: boolean;
    grActive: boolean;
    sectionReady: boolean;
    profileReady: boolean;
  };
}

/**
 * Manages section-scoped CR and GR assignment listener lifecycles for a single
 * student account, reacting to both section rep assignments/revocations and
 * user profile updates (gender, sectionId transfer, teacher promotion).
 */
export function createSectionRepListenerController(params: {
  getUser: () => AdminUser;
  getAuthUid?: () => string | undefined;
  subscribeSection: (
    sectionId: string,
    onData: (sectionData: SectionRepAssignmentSnapshot | null) => void,
    onFallback: () => void
  ) => () => void;
  attachCR: () => () => void;
  attachGR: () => () => void;
  initialProfileReady?: boolean;
}): SectionRepListenerController {
  let disposed = false;
  let profileReady = Boolean(
    params.initialProfileReady || String(params.getUser().sectionId || '').trim()
  );
  let watchedSectionId: string | null = null;
  let sectionReady = false;
  let latestSectionData: SectionRepAssignmentSnapshot | null = null;
  let sectionCleanup: (() => void) | null = null;
  let crCleanup: (() => void) | null = null;
  let grCleanup: (() => void) | null = null;

  const detachCR = () => {
    if (crCleanup) {
      const fn = crCleanup;
      crCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  const detachGR = () => {
    if (grCleanup) {
      const fn = grCleanup;
      grCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  const detachSection = () => {
    if (sectionCleanup) {
      const fn = sectionCleanup;
      sectionCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  const evaluate = () => {
    if (disposed) return;
    const user = params.getUser();
    const cleanEmail = String(user.email || '').trim().toLowerCase();
    const isAdminOrTeacher =
      cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase() ||
      user.role === 'master_admin' ||
      user.role === 'teacher' ||
      user.teacherStatus === 'active' ||
      user.teacherStatus === 'revoked';

    if (isAdminOrTeacher) {
      detachSection();
      watchedSectionId = null;
      sectionReady = false;
      latestSectionData = null;
      detachCR();
      detachGR();
      return;
    }

    if (!profileReady) {
      return;
    }

    if (watchedSectionId && !sectionReady) {
      return;
    }

    const eligibility = resolveSectionRepListenerEligibility(
      user,
      latestSectionData,
      params.getAuthUid?.()
    );

    if (eligibility.crEligible) {
      if (!crCleanup) {
        crCleanup = params.attachCR();
      }
    } else {
      detachCR();
    }

    if (eligibility.grEligible) {
      if (!grCleanup) {
        grCleanup = params.attachGR();
      }
    } else {
      detachGR();
    }
  };

  const syncWithUser = (markProfileReady = false) => {
    if (disposed) return;
    if (markProfileReady) {
      profileReady = true;
    }

    const user = params.getUser();
    const cleanEmail = String(user.email || '').trim().toLowerCase();
    const isAdminOrTeacher =
      cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase() ||
      user.role === 'master_admin' ||
      user.role === 'teacher' ||
      user.teacherStatus === 'active' ||
      user.teacherStatus === 'revoked';

    if (isAdminOrTeacher) {
      detachSection();
      watchedSectionId = null;
      sectionReady = false;
      latestSectionData = null;
      detachCR();
      detachGR();
      return;
    }

    const desiredSectionId = String(user.sectionId || '').trim();
    if (desiredSectionId) {
      profileReady = true;
    }

    if (desiredSectionId !== (watchedSectionId || '')) {
      detachSection();
      watchedSectionId = desiredSectionId || null;
      latestSectionData = null;
      sectionReady = !watchedSectionId;

      if (watchedSectionId) {
        const targetSectionId = watchedSectionId;
        let pendingCleanup: (() => void) | null = null;
        let closedDuringSubscribe = false;
        const unsub = params.subscribeSection(
          targetSectionId,
          (data) => {
            if (disposed || watchedSectionId !== targetSectionId) return;
            sectionReady = true;
            latestSectionData = data;
            evaluate();
          },
          () => {
            if (disposed || watchedSectionId !== targetSectionId) return;
            sectionReady = true;
            latestSectionData = null;
            evaluate();
          }
        );
        if (disposed || watchedSectionId !== targetSectionId) {
          closedDuringSubscribe = true;
          try {
            unsub();
          } catch {
            // ignore
          }
        } else {
          pendingCleanup = unsub;
        }
        if (!closedDuringSubscribe) {
          sectionCleanup = pendingCleanup;
        }
        return;
      }
    }

    evaluate();
  };

  const dispose = () => {
    disposed = true;
    detachCR();
    detachGR();
    detachSection();
    watchedSectionId = null;
    latestSectionData = null;
    sectionReady = false;
  };

  return {
    syncWithUser,
    dispose,
    getState: () => ({
      watchedSectionId,
      crActive: Boolean(crCleanup),
      grActive: Boolean(grCleanup),
      sectionReady,
      profileReady,
    }),
  };
}

export function subscribeToUserAccount(
  email: string,
  onUpdate: (user: AdminUser) => void,
  initialSeedUser?: AdminUser | null
): () => void {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail.includes('@')) {
    return () => {};
  }

  const pooledUser = registeredUsersPool.find(
    (u) => u.email.toLowerCase() === cleanEmail
  );
  const matchingSeed =
    initialSeedUser && initialSeedUser.email?.trim().toLowerCase() === cleanEmail
      ? initialSeedUser
      : null;
  const authUid = auth?.currentUser?.uid || undefined;

  const hasAuthoritativeSeed = Boolean(pooledUser || matchingSeed);
  let activeUser: AdminUser = pooledUser
    ? {
        ...pooledUser,
        uid: pooledUser.uid || matchingSeed?.uid || authUid,
      }
    : matchingSeed
      ? {
          ...matchingSeed,
          uid: matchingSeed.uid || authUid,
        }
      : {
          id: authUid || `u-${cleanEmail.replace(/[@.]/g, '_')}`,
          uid: authUid,
          name: cleanEmail.split('@')[0],
          email: cleanEmail,
          role: 'student' as UserRole,
          roles: ['student'] as UserRole[],
          status: 'active' as UserStatus,
          registeredDate: 'Today',
          department: 'Software Engineering',
        };

  if (matchingSeed && !pooledUser) {
    registeredUsersPool = mergeUsers(registeredUsersPool, [activeUser]);
  }

  let lastEmittedFingerprint = '';
  const computeUserFingerprint = (u: AdminUser): string =>
    JSON.stringify({
      uid: u.uid,
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      roles: u.roles,
      status: u.status,
      isCR: u.isCR,
      crStatus: u.crStatus,
      crAcknowledged: u.crAcknowledged,
      isGR: u.isGR,
      grStatus: u.grStatus,
      grAcknowledged: u.grAcknowledged,
      teacherStatus: u.teacherStatus,
      subjectAccessStatus: u.subjectAccessStatus,
      assignedClass: u.assignedClass,
      classId: u.classId,
      className: u.className,
      sectionId: u.sectionId,
      sectionName: u.sectionName,
      studentId: u.studentId,
      gender: u.gender,
      department: u.department,
      assignedSubjects: u.assignedSubjects,
      profileVersion: u.profileImage?.version ?? null,
      profilePublicId: u.profileImage?.publicId ?? null,
    });

  // 1. Seed fingerprint from current state; only emit immediately when we have a real pooled record
  // that differs from the caller's already-hydrated seedUser. Never emit a uid-less placeholder that
  // would clobber instant-hydrated user state and trigger setSharedCacheUserScope(null) listener churn.
  lastEmittedFingerprint = computeUserFingerprint(activeUser);
  if (hasAuthoritativeSeed && pooledUser && !matchingSeed) {
    onUpdate({ ...activeUser });
  }

  let disposed = false;

  let onActiveUserMutated: ((markProfileReady?: boolean) => void) | null = null;

  // Helper to safely merge updates and notify subscribers ONLY when effective fields changed
  const applyUserUpdate = (partial: Partial<AdminUser>, fromCanonicalUidDoc = false) => {
    if (disposed) return;
    let nextProfileImage = activeUser.profileImage ?? null;
    if (fromCanonicalUidDoc && 'profileImage' in partial) {
      nextProfileImage = partial.profileImage ?? null;
    } else if ('profileImage' in partial) {
      const currVer = activeUser.profileImage?.version || 0;
      const nextVer = partial.profileImage?.version || 0;
      if (partial.profileImage && nextVer >= currVer) {
        nextProfileImage = partial.profileImage;
      } else if (partial.profileImage === null && !activeUser.uid) {
        nextProfileImage = null;
      }
    }

    const mergedNext: AdminUser = {
      ...activeUser,
      ...partial,
      uid: partial.uid || activeUser.uid,
      profileImage: nextProfileImage,
      roles: Array.isArray(partial.roles) && partial.roles.length > 0
        ? partial.roles
        : partial.isCR
        ? ['student', 'cr']
        : partial.isGR
        ? ['student', 'gr']
        : (activeUser.roles || [partial.role || activeUser.role]),
    };

    const isRevokedState =
      mergedNext.teacherStatus === 'revoked' ||
      (activeUser.teacherStatus === 'revoked' && partial.teacherStatus !== 'active');

    const candidateUser = isRevokedState
      ? {
          ...mergedNext,
          role: 'teacher' as UserRole,
          roles: ['teacher'] as UserRole[],
          isCR: false,
          crStatus: 'none' as const,
          isGR: false,
          grStatus: 'none' as const,
          teacherStatus: 'revoked' as const,
          assignedSubjects: [],
          assignedClasses: [],
        }
      : mergedNext;

    const nextFingerprint = computeUserFingerprint(candidateUser);
    activeUser = candidateUser;
    registeredUsersPool = mergeUsers(registeredUsersPool, [activeUser]);
    onActiveUserMutated?.(Boolean(partial.sectionId || partial.gender || fromCanonicalUidDoc));

    // Avoid redundant setCurrentUser objectChurn when multiple listeners confirm identical data
    if (nextFingerprint === lastEmittedFingerprint) {
      return;
    }
    lastEmittedFingerprint = nextFingerprint;
    onUpdate({ ...activeUser });
  };

  // 2. Authoritative Server-Side Validation on subscription initialization (gated for standard student accounts)
  const shouldInitCRCheck = hasAuthoritativeSeed
    ? shouldVerifyRepAssignmentOnBoot(activeUser, null, 'cr')
    : true;
  const shouldInitGRCheck = hasAuthoritativeSeed
    ? shouldVerifyRepAssignmentOnBoot(activeUser, null, 'gr')
    : true;
  const shouldInitTeacherCheck = hasAuthoritativeSeed
    ? shouldRunTeacherRoleQueriesForUserDoc(activeUser, null)
    : true;

  if (shouldInitCRCheck || shouldInitGRCheck || shouldInitTeacherCheck) {
    Promise.all([
      shouldInitCRCheck
        ? validateCRAssignmentOnServer(activeUser.uid, cleanEmail)
        : Promise.resolve({ isCR: false, assignedClass: null, status: 'none' as const }),
      shouldInitGRCheck
        ? validateGRAssignmentOnServer(activeUser.uid, cleanEmail)
        : Promise.resolve({ isGR: false, assignedClass: null, status: 'none' as const }),
      shouldInitTeacherCheck
        ? validateTeacherAssignmentOnServer(activeUser.uid, cleanEmail)
        : Promise.resolve({
            isTeacher: false,
            assignedSubjects: [],
            status: 'none' as const,
          } as Awaited<ReturnType<typeof validateTeacherAssignmentOnServer>>),
    ]).then(([crRes, grRes, teacherRes]) => {
    if (disposed) return;
    if (teacherRes.status === 'revoked') {
      applyUserUpdate({
        role: 'teacher',
        roles: ['teacher'],
        isCR: false,
        crStatus: 'none',
        isGR: false,
        grStatus: 'none',
        teacherStatus: 'revoked',
        assignedSubjects: [],
        assignedClasses: [],
      });
    } else if (teacherRes.isTeacher) {
      applyUserUpdate({
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: teacherRes.subjectAccessStatus ?? activeUser.subjectAccessStatus,
        assignedSubjects: teacherRes.assignedSubjects,
      });
    } else if (crRes.isCR && crRes.assignedClass) {
      applyUserUpdate({
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        isGR: false,
        grStatus: activeUser.grStatus === 'revoked' ? 'revoked' : 'none',
        assignedClass: crRes.assignedClass,
      });
    } else if (grRes.isGR && grRes.assignedClass) {
      applyUserUpdate({
        role: 'gr',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        isCR: false,
        crStatus: activeUser.crStatus === 'revoked' ? 'revoked' : 'none',
        assignedClass: grRes.assignedClass,
      });
    } else if (crRes.status === 'revoked' && (activeUser.role === 'cr' || activeUser.isCR) && activeUser.teacherStatus !== 'revoked') {
      applyUserUpdate({
        role: 'student',
        roles: ['student'],
        isCR: false,
        crStatus: 'revoked',
      });
    } else if (grRes.status === 'revoked' && (activeUser.role === 'gr' || activeUser.isGR) && activeUser.teacherStatus !== 'revoked') {
      applyUserUpdate({
        role: 'student',
        roles: ['student'],
        isGR: false,
        grStatus: 'revoked',
      });
    }
    }).catch((e) => {
      console.info('[Auth Service] Server CR/GR/Teacher validation notice:', e);
    });
  }

  // 3. Listen to in-app role change events for zero-delay cross-component reactivity
  const handleLocalRoleChange = (e: Event) => {
    const customEvent = e as CustomEvent<AdminUser>;
    const updated = customEvent.detail;
    if (updated && updated.email && updated.email.toLowerCase() === cleanEmail) {
      invalidateAuthValidationCaches();
      applyUserUpdate(updated);
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('classhub_user_role_changed', handleLocalRoleChange);
  }

  // 4. Live Cloud Firestore real-time subscriptions (minimized to 1-3 targeted doc listeners per user)
  const unsubs: (() => void)[] = [];

  if (db) {
    try {
      const emailSlug = cleanEmail.replace(/[@.]/g, '_');
      const liveUid = auth?.currentUser?.uid || activeUser.uid;
      const hasCanonicalUid = Boolean(liveUid && !liveUid.startsWith('uid_'));

      // 4a. Primary user profile document listener (prefer canonical users/{uid}; fall back to slug only if missing)
      let fallbackSlugAttached = false;
      const attachEmailSlugFallback = () => {
        if (disposed || fallbackSlugAttached || !db) return;
        fallbackSlugAttached = true;
        const slugTracker = recordListenerStart({
          collection: 'users',
          label: 'user_account_slug_fallback',
          source: 'authService.subscribeToUserAccount',
        });
        const userDocRef = doc(db, 'users', emailSlug);
        const unsubSlug = onSnapshot(
          userDocRef,
          (snapshot: DocumentSnapshot) => {
            slugTracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
            if (snapshot.exists()) {
              const normalized = normalizeUserRecord(snapshot.id, snapshot.data());
              applyUserUpdate(normalized, false);
            }
            onActiveUserMutated?.(true);
          },
          (error: FirestoreError) => {
            console.info('[Auth Service] User document listener notice:', error.message);
            onActiveUserMutated?.(true);
          }
        );
        unsubs.push(() => {
          unsubSlug();
          slugTracker.recordEnd();
        });
      };

      if (hasCanonicalUid && liveUid) {
        const canonicalTracker = recordListenerStart({
          collection: 'users',
          label: 'user_account_canonical_doc',
          source: 'authService.subscribeToUserAccount',
        });
        const canonicalDocRef = doc(db, 'users', liveUid);
        const unsubCanonical = onSnapshot(
          canonicalDocRef,
          (snapshot: DocumentSnapshot) => {
            canonicalTracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
            if (snapshot.exists()) {
              const normalized = normalizeUserRecord(snapshot.id, snapshot.data());
              applyUserUpdate(normalized, true);
              onActiveUserMutated?.(true);
            } else {
              // Legacy account without UID-keyed doc: attach slug fallback on demand
              attachEmailSlugFallback();
            }
          },
          (error: FirestoreError) => {
            console.info('[Auth Service] Canonical user document listener notice:', error.message);
            onActiveUserMutated?.(true);
          }
        );
        unsubs.push(() => {
          unsubCanonical();
          canonicalTracker.recordEnd();
        });
      } else {
        attachEmailSlugFallback();
      }

      const isKnownAdmin = cleanEmail === MASTER_ADMIN_EMAIL.toLowerCase() || activeUser.role === 'master_admin';
      const isKnownTeacher =
        activeUser.role === 'teacher' ||
        activeUser.teacherStatus === 'active' ||
        activeUser.teacherStatus === 'revoked';

      // 4b. CR/GR assignment doc listeners ONLY for eligible student/representative accounts (never Admin or Teacher)
      if (!isKnownAdmin && !isKnownTeacher && db) {
        const firestoreDb = db;
        const repController = createSectionRepListenerController({
          getUser: () => activeUser,
          getAuthUid: () => auth?.currentUser?.uid,
          initialProfileReady: Boolean(hasAuthoritativeSeed),
          subscribeSection: (sectionId, onData, onFallback) => {
            const secTracker = recordListenerStart({
              collection: 'sections',
              label: 'student_section_rep_status_1',
              source: 'authService.subscribeToUserAccount',
            });
            const sectionDocRef = doc(firestoreDb, 'sections', sectionId);
            const unsubSection = onSnapshot(
              sectionDocRef,
              (snap) => {
                secTracker.recordSnapshot(snap.exists() ? 1 : 0, isSnapshotFromCache(snap));
                onData(snap.exists() ? (snap.data() as SectionRepAssignmentSnapshot) : null);
              },
              () => {
                onFallback();
              }
            );
            return () => {
              try {
                unsubSection();
              } catch {
                // ignore
              }
              secTracker.recordEnd();
            };
          },
          attachCR: () => {
            const crTracker = recordListenerStart({
              collection: 'crAssignments',
              label: 'user_cr_assignment_doc',
              source: 'authService.subscribeToUserAccount',
            });
            const crDocRef = doc(firestoreDb, 'crAssignments', `cr_${emailSlug}`);
            const unsubCRDoc = onSnapshot(
              crDocRef,
              (snapshot: DocumentSnapshot) => {
                crTracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
                if (snapshot.exists()) {
                  const data = snapshot.data();
                  if (data?.status === 'active') {
                    applyUserUpdate({
                      role: 'cr',
                      roles: ['student', 'cr'],
                      isCR: true,
                      crStatus: 'active',
                      assignedClass: data.assignedClass || activeUser.assignedClass || undefined,
                    });
                  } else if (data?.status === 'revoked') {
                    const isExplicitRevocation =
                      data.revokedAt && activeUser.crAssignedAt
                        ? new Date(data.revokedAt).getTime() > new Date(activeUser.crAssignedAt).getTime()
                        : Boolean(data.revokedAt && !activeUser.isCR);
                    if (isExplicitRevocation) {
                      applyUserUpdate({
                        role: 'student',
                        roles: ['student'],
                        isCR: false,
                        crStatus: 'revoked',
                      });
                    }
                  }
                }
              },
              (error: FirestoreError) => {
                console.info('[Auth Service] CR document listener notice:', error.message);
              }
            );
            return () => {
              try {
                unsubCRDoc();
              } catch {
                // ignore
              }
              crTracker.recordEnd();
            };
          },
          attachGR: () => {
            const grTracker = recordListenerStart({
              collection: 'grAssignments',
              label: 'user_gr_assignment_doc',
              source: 'authService.subscribeToUserAccount',
            });
            const grDocRef = doc(firestoreDb, 'grAssignments', `gr_${emailSlug}`);
            const unsubGRDoc = onSnapshot(
              grDocRef,
              (snapshot: DocumentSnapshot) => {
                grTracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
                if (snapshot.exists()) {
                  const data = snapshot.data();
                  if (data?.status === 'active') {
                    applyUserUpdate({
                      role: 'gr',
                      roles: ['student', 'gr'],
                      isGR: true,
                      grStatus: 'active',
                      isCR: false,
                      assignedClass: data.assignedClass || activeUser.assignedClass || undefined,
                    });
                  } else if (data?.status === 'revoked') {
                    const isExplicitRevocation =
                      data.revokedAt && activeUser.grAssignedAt
                        ? new Date(data.revokedAt).getTime() > new Date(activeUser.grAssignedAt).getTime()
                        : Boolean(data.revokedAt && !activeUser.isGR);
                    if (isExplicitRevocation) {
                      applyUserUpdate({
                        role: 'student',
                        roles: ['student'],
                        isGR: false,
                        grStatus: 'revoked',
                      });
                    }
                  }
                }
              },
              (error: FirestoreError) => {
                console.info('[Auth Service] GR document listener notice:', error.message);
              }
            );
            return () => {
              try {
                unsubGRDoc();
              } catch {
                // ignore
              }
              grTracker.recordEnd();
            };
          },
        });

        onActiveUserMutated = (markProfileReady?: boolean) => {
          repController.syncWithUser(Boolean(markProfileReady));
        };
        repController.syncWithUser(Boolean(hasAuthoritativeSeed));
        unsubs.push(() => {
          onActiveUserMutated = null;
          repController.dispose();
        });
      }

      // 4c. Teacher assignment doc listener ONLY for teacher accounts (never students or admin)
      if (isKnownTeacher && !isKnownAdmin) {
        const teacherTracker = recordListenerStart({
          collection: 'teacherAssignments',
          label: 'user_teacher_assignment_doc',
          source: 'authService.subscribeToUserAccount',
        });
        const teacherDocRef = doc(db, 'teacherAssignments', `teacher_${emailSlug}`);
        const unsubTeacherDoc = onSnapshot(
          teacherDocRef,
          (snapshot: DocumentSnapshot) => {
            teacherTracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
            if (snapshot.exists()) {
              const data = snapshot.data();
              if (data?.status === 'active') {
                applyUserUpdate({
                  role: 'teacher',
                  roles: ['teacher'],
                  teacherStatus: 'active',
                  subjectAccessStatus: data.subjectAccessStatus ?? activeUser.subjectAccessStatus,
                  assignedSubjects: Array.isArray(data.assignedSubjects) ? data.assignedSubjects : activeUser.assignedSubjects,
                });
              } else if (data?.status === 'revoked') {
                applyUserUpdate({
                  role: 'teacher',
                  roles: ['teacher'],
                  isCR: false,
                  crStatus: 'none',
                  teacherStatus: 'revoked',
                  teacherRevokedAt: data.revokedAt,
                  teacherRevokedBy: data.revokedBy,
                  teacherRevocationReason: data.revocationReason,
                  assignedSubjects: [],
                  assignedClasses: [],
                });
              }
            }
          },
          (error: FirestoreError) => {
            console.info('[Auth Service] Teacher document listener notice:', error.message);
          }
        );
        unsubs.push(() => {
          unsubTeacherDoc();
          teacherTracker.recordEnd();
        });
      }
    } catch (err) {
      console.info('[Auth Service] Real-time listeners setup notice:', err);
    }
  }

  return () => {
    disposed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('classhub_user_role_changed', handleLocalRoleChange);
    }
    unsubs.forEach((u) => {
      try {
        u();
      } catch (e) {}
    });
  };
}

/**
 * Marks CR access dialog as acknowledged for a student
 */
export async function markCRAccessAcknowledged(email: string, uid?: string): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(`awkum_cr_acked_${cleanEmail}`, 'true');
    } catch (e) {}
  }
  registeredUsersPool = registeredUsersPool.map((u) =>
    (u.email.toLowerCase() === cleanEmail || (uid && u.uid === uid)) ? { ...u, crAcknowledged: true } : u
  );

  if (db) {
    try {
      if (uid) {
        await setDoc(doc(db, 'users', uid), { crAcknowledged: true }, { merge: true });
      }
      const userDocRef = doc(db, 'users', cleanEmail.replace(/[@.]/g, '_'));
      const slugSnap = await getDoc(userDocRef).catch(() => null);
      if (slugSnap?.exists()) {
        await setDoc(userDocRef, { email: cleanEmail, crAcknowledged: true }, { merge: true });
      }
    } catch (err) {
      console.info('[Auth Service] Acknowledgment notice:', err);
    }
  }
}

/**
 * Marks GR access dialog as acknowledged for a female student
 */
export async function markGRAccessAcknowledged(email: string, uid?: string): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  if (typeof window !== 'undefined') {
    try {
      if (uid) localStorage.setItem(`awkum_gr_ack_${uid}`, 'true');
      localStorage.setItem(`awkum_gr_acked_${cleanEmail}`, 'true');
    } catch (e) {}
  }
  registeredUsersPool = registeredUsersPool.map((u) =>
    (u.email.toLowerCase() === cleanEmail || (uid && u.uid === uid)) ? { ...u, grAcknowledged: true } : u
  );

  if (db) {
    try {
      if (uid) {
        await setDoc(doc(db, 'users', uid), { grAcknowledged: true }, { merge: true });
      }
      const userDocRef = doc(db, 'users', cleanEmail.replace(/[@.]/g, '_'));
      const slugSnap = await getDoc(userDocRef).catch(() => null);
      if (slugSnap?.exists()) {
        await setDoc(userDocRef, { email: cleanEmail, grAcknowledged: true }, { merge: true });
      }
    } catch (err) {
      console.info('[Auth Service] GR acknowledgment notice:', err);
    }
  }
}

/**
 * Grants Teacher Panel access to a registered user account.
 * Binds verified UID and Gmail to assigned subjects and classes.
 */
export async function grantTeacherAccess(
  adminEmail: string,
  targetEmail: string,
  assignedSubjects: string[],
  assignedClass?: string,
  targetUid?: string
): Promise<{ success: boolean; user?: AdminUser; error?: string }> {
  const cleanAdmin = adminEmail.trim().toLowerCase();
  const cleanTarget = targetEmail.trim().toLowerCase();

  if (!isAuthorizedMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can grant Teacher Panel access.',
    };
  }

  let targetUser = registeredUsersPool.find((u) => u.email.toLowerCase() === cleanTarget);
  if (!targetUser && db) {
    try {
      const snap = await getDoc(doc(db, 'users', cleanTarget.replace(/[@.]/g, '_')));
      if (snap.exists()) {
        targetUser = normalizeUserRecord(snap.id, snap.data());
      }
    } catch (err) {
      console.info('[Auth Service] Teacher target fetch notice:', err);
    }
  }

  if (!targetUser) {
    return { success: false, error: 'Target user account not found in directory.' };
  }

  const effectiveUid = targetUid || targetUser.uid || `uid_${cleanTarget.replace(/[@.]/g, '_')}`;
  const grantedAt = new Date().toISOString();

  const updatedUser: AdminUser = {
    ...targetUser,
    uid: effectiveUid,
    role: 'teacher',
    roles: ['teacher'],
    isCR: false,
    crStatus: 'none',
    assignedSubjects: assignedSubjects.length > 0 ? assignedSubjects : [],
    assignedClasses: assignedClass ? [assignedClass] : (targetUser.assignedClasses || []),
    assignedClass: assignedClass || targetUser.assignedClass,
    teacherStatus: 'active',
    teacherAssignedAt: grantedAt,
    teacherAssignedBy: adminEmail,
    teacherRevokedAt: undefined,
    teacherRevokedBy: undefined,
    teacherRevocationReason: undefined,
    teacherRevocationSubject: undefined,
  };

  registeredUsersPool = mergeUsers(registeredUsersPool, [updatedUser]);

  notifyUserSubscribers(registeredUsersPool);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_user_role_changed', { detail: updatedUser }));
  }

  const assignmentDocId = `teacher_${cleanTarget.replace(/[@.]/g, '_')}`;
  const assignmentRecord = {
    id: assignmentDocId,
    uid: effectiveUid,
    email: cleanTarget,
    name: updatedUser.name,
    panelType: 'teacher',
    assignedSubjects,
    assignedClass: assignedClass || '',
    status: 'active',
    grantedAt,
    grantedBy: adminEmail,
    revokedAt: null,
    revokedBy: null,
    revocationReason: null,
  };

  if (db) {
    try {
      await setDoc(doc(db, 'teacherAssignments', assignmentDocId), assignmentRecord);
      const userGrantPayload = {
        uid: effectiveUid,
        role: 'teacher',
        roles: ['teacher'],
        isCR: false,
        crStatus: 'none',
        assignedSubjects: updatedUser.assignedSubjects || [],
        assignedClasses: updatedUser.assignedClasses || [],
        assignedClass: updatedUser.assignedClass || null,
        teacherStatus: 'active',
        subjectAccessStatus: (updatedUser.assignedSubjects || []).length > 0 ? 'active' : 'none',
        teacherAssignedAt: grantedAt,
        teacherAssignedBy: adminEmail,
        teacherRevokedAt: null,
        teacherRevokedBy: null,
        teacherRevocationReason: null,
        teacherRevocationSubject: null,
        updatedAt: serverTimestamp(),
      };
      await setDoc(doc(db, 'users', cleanTarget.replace(/[@.]/g, '_')), userGrantPayload, { merge: true });
      if (effectiveUid && !effectiveUid.startsWith('uid_')) {
        await setDoc(doc(db, 'users', effectiveUid), userGrantPayload, { merge: true }).catch(() => {});
        await setDoc(
          doc(db, 'teacherProfiles', effectiveUid),
          {
            uid: effectiveUid,
            name: updatedUser.name,
            department: updatedUser.department || 'Department of Computer Science & Software Engineering',
            teacherStatus: 'active',
            subjectAccessStatus: (updatedUser.assignedSubjects || []).length > 0 ? 'active' : 'none',
            profileImage: updatedUser.profileImage ?? null,
            updatedAt: grantedAt,
          },
          { merge: true }
        ).catch(() => {});
      }
      await addDoc(collection(db, 'roleAssignments'), {
        userId: updatedUser.id,
        userEmail: updatedUser.email,
        userName: updatedUser.name,
        role: 'teacher',
        assignedSubjects,
        assignedBy: adminEmail,
        timestamp: serverTimestamp(),
      });
    } catch (err) {
      console.info('[Auth Service] Teacher grant sync notice:', err);
    }
  }

  await recordAuditLog({
    action: 'Teacher Panel Access Granted',
    performedBy: adminEmail,
    details: `Granted Teacher Panel access to ${updatedUser.name} (${cleanTarget}) for subjects: ${assignedSubjects.join(', ')}`,
    category: 'role',
    status: 'success',
  });

  return { success: true, user: updatedUser };
}

/**
 * Revokes Teacher Panel access from a user.
 */
export async function revokeTeacherAccess(
  adminEmail: string,
  targetEmail: string,
  reason = 'Admin revocation'
): Promise<{ success: boolean; user?: AdminUser; error?: string }> {
  const cleanAdmin = adminEmail.trim().toLowerCase();
  const cleanTarget = targetEmail.trim().toLowerCase();

  if (!isAuthorizedMasterAdminActor(adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can revoke Teacher Panel access.',
    };
  }

  const targetUser = registeredUsersPool.find((u) => u.email.toLowerCase() === cleanTarget);
  if (!targetUser) {
    return { success: false, error: 'User account not found.' };
  }

  const revokedAt = new Date().toISOString();
  const revokedSubject = targetUser.teacherRevocationSubject || targetUser.assignedSubjects?.[0] || '';
  const revertedUser: AdminUser = {
    ...targetUser,
    role: 'teacher',
    roles: ['teacher'],
    isCR: false,
    crStatus: 'none',
    teacherStatus: 'revoked',
    teacherRevokedAt: revokedAt,
    teacherRevokedBy: adminEmail,
    teacherRevocationReason: reason,
    teacherRevocationSubject: revokedSubject,
    assignedSubjects: [],
    assignedClasses: [],
  };

  registeredUsersPool = registeredUsersPool.map((u) =>
    u.email.toLowerCase() === cleanTarget ? revertedUser : u
  );
  notifyUserSubscribers(registeredUsersPool);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_user_role_changed', { detail: revertedUser }));
  }

  if (db) {
    try {
      const assignmentDocId = `teacher_${cleanTarget.replace(/[@.]/g, '_')}`;
      await setDoc(
        doc(db, 'teacherAssignments', assignmentDocId),
        {
          status: 'revoked',
          revokedAt,
          revokedBy: adminEmail,
          revocationReason: reason,
          assignedSubjects: [],
        },
        { merge: true }
      );

      // Query and revoke teacherAssignments docs for this email/uid without scanning entire collection
      try {
        const tQueries = [
          getDocs(query(collection(db, 'teacherAssignments'), where('email', '==', cleanTarget))),
          ...(targetUser.uid
            ? [getDocs(query(collection(db, 'teacherAssignments'), where('uid', '==', targetUser.uid)))]
            : []),
        ];
        const tSnaps = await Promise.all(tQueries);
        const seenT = new Set<string>();
        for (const snap of tSnaps) {
          for (const tDoc of snap.docs) {
            if (seenT.has(tDoc.id)) continue;
            seenT.add(tDoc.id);
            await setDoc(
              tDoc.ref,
              { status: 'revoked', revokedAt, revokedBy: adminEmail, revocationReason: reason, assignedSubjects: [] },
              { merge: true }
            );
          }
        }
      } catch (e) {}

      // Revoke active subjectTeacherAssignments for this teacher via targeted queries
      try {
        const staQueries = [
          getDocs(query(collection(db, 'subjectTeacherAssignments'), where('teacherEmail', '==', cleanTarget))),
          ...(targetUser.uid
            ? [getDocs(query(collection(db, 'subjectTeacherAssignments'), where('teacherUid', '==', targetUser.uid)))]
            : []),
        ];
        const staSnaps = await Promise.all(staQueries);
        const seenSta = new Set<string>();
        for (const snap of staSnaps) {
          for (const staDoc of snap.docs) {
            if (seenSta.has(staDoc.id)) continue;
            seenSta.add(staDoc.id);
            await setDoc(
              staDoc.ref,
              { status: 'revoked', revokedAt, revokedBy: adminEmail, revocationReason: reason },
              { merge: true }
            );
          }
        }
      } catch (e) {}

      // Revoke invitations reserved or claimed by this teacher via targeted queries
      try {
        const invQueries = [
          getDocs(query(collection(db, 'subjectInvitations'), where('teacherEmail', '==', cleanTarget))),
          getDocs(query(collection(db, 'subjectInvitations'), where('claimedByEmail', '==', cleanTarget))),
          ...(targetUser.uid
            ? [getDocs(query(collection(db, 'subjectInvitations'), where('teacherUid', '==', targetUser.uid)))]
            : []),
        ];
        const invSnaps = await Promise.all(invQueries);
        const seenInv = new Set<string>();
        for (const snap of invSnaps) {
          for (const invDoc of snap.docs) {
            if (seenInv.has(invDoc.id)) continue;
            seenInv.add(invDoc.id);
            await setDoc(invDoc.ref, { status: 'revoked', revokedAt, revokedBy: adminEmail }, { merge: true });
          }
        }
      } catch (e) {}

      // Update all variations of this user document in users collection
      const userRevokeWrite = {
        role: 'teacher',
        roles: ['teacher'],
        isCR: false,
        crStatus: 'none',
        teacherStatus: 'revoked',
        teacherRevokedAt: revokedAt,
        teacherRevokedBy: adminEmail,
        teacherRevocationReason: reason,
        teacherRevocationSubject: revokedSubject,
        assignedSubjects: [],
        assignedClasses: [],
        updatedAt: serverTimestamp(),
      };
      await setDoc(doc(db, 'users', cleanTarget.replace(/[@.]/g, '_')), userRevokeWrite, { merge: true });
      if (targetUser.uid && !targetUser.uid.startsWith('uid_')) {
        await setDoc(doc(db, 'users', targetUser.uid), userRevokeWrite, { merge: true }).catch(() => {});
        await setDoc(
          doc(db, 'teacherProfiles', targetUser.uid),
          {
            uid: targetUser.uid,
            name: targetUser.name || 'Faculty Instructor',
            teacherStatus: 'revoked',
            updatedAt: revokedAt,
          },
          { merge: true }
        ).catch(() => {});
      }
      try {
        const uSnap = await getDocs(query(collection(db, 'users'), where('email', '==', cleanTarget)));
        for (const uDoc of uSnap.docs) {
          await setDoc(uDoc.ref, userRevokeWrite, { merge: true });
        }
      } catch (e) {}

      // Vacate and unassign all subjects associated with this revoked teacher
      await vacateSubjectsForTeacher({
        teacherEmail: cleanTarget,
        teacherUid: targetUser.uid,
        adminEmail,
        reason,
      }).catch((e) => console.info('[Auth Service] Vacate subjects notice:', e));
    } catch (err) {
      console.info('[Auth Service] Revoke teacher sync notice:', err);
    }
  }

  await recordAuditLog({
    action: 'Teacher Panel Access Revoked',
    performedBy: adminEmail,
    details: `Revoked Teacher Panel access from ${targetUser.name} (${cleanTarget}) - Reason: ${reason}`,
    category: 'role',
    status: 'warning',
  });

  return { success: true, user: revertedUser };
}

/**
 * Permanently deletes a user account completely:
 * 1. Calls backend server to delete from Firebase Authentication.
 * 2. Revokes all active role assignments (CR assignments, Teacher assignments, role bindings).
 * 3. Vacates all subjects assigned to this teacher while preserving 100% of curriculum documents, assignments, submissions, and attendance history.
 * 4. Invalidates any pending or claimed invitations for this user.
 * 5. Archives user profile to users_backup_archive and removes/marks deleted in users collection.
 * 6. Completely excludes user from active registry, role tallies, and dashboard charts.
 * 7. Recomputes and updates aggregates in aggregates/userStats.
 * 8. Dispatches real-time broadcast events and records an immutable audit log.
 */
export async function deleteUserAccountCompletely(
  adminEmail: string,
  targetUser: AdminUser,
  reason = 'Admin Complete Deletion'
): Promise<{ success: boolean; error?: string }> {
  const cleanAdmin = (adminEmail || '').trim().toLowerCase();
  const cleanTargetEmail = (targetUser?.email || '').trim().toLowerCase();
  const cleanTargetUid = (targetUser?.uid || '').trim();

  if (!isAuthorizedMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can delete user accounts.' };
  }

  if (!cleanTargetEmail && !cleanTargetUid) {
    return { success: false, error: 'Invalid user account: Missing email and UID.' };
  }

  if (cleanTargetEmail === MASTER_ADMIN_EMAIL.toLowerCase()) {
    return { success: false, error: 'Safety Violation: Master Administrator account cannot be deleted.' };
  }

  const nowIso = new Date().toISOString();

  // 1. Call Backend Server to delete from Firebase Authentication and in-memory caches
  try {
    await fetch('/api/admin/delete-auth-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adminEmail: cleanAdmin,
        targetUid: cleanTargetUid,
        targetEmail: cleanTargetEmail,
        reason,
      }),
    });
  } catch (serverErr) {
    console.info('[Auth Service] Backend delete notice:', serverErr);
  }

  // 2. Revoke any active roles in crAssignments via targeted queries
  if (db) {
    try {
      const crQueries = [
        ...(cleanTargetEmail ? [getDocs(query(collection(db, 'crAssignments'), where('email', '==', cleanTargetEmail)))] : []),
        ...(cleanTargetUid ? [getDocs(query(collection(db, 'crAssignments'), where('uid', '==', cleanTargetUid)))] : []),
      ];
      const crSnaps = await Promise.all(crQueries);
      const seenCr = new Set<string>();
      for (const snap of crSnaps) {
        for (const d of snap.docs) {
          if (seenCr.has(d.id)) continue;
          seenCr.add(d.id);
          const data = d.data();
          if (data.status === 'active') {
            await setDoc(
              doc(db, 'crAssignments', d.id),
              {
                status: 'revoked',
                revokedAt: nowIso,
                revokedBy: cleanAdmin,
                revocationReason: `Account Deleted Completely: ${reason}`,
              },
              { merge: true }
            );
          }
        }
      }
    } catch (crErr) {
      console.info('[Auth Service] CR revocation notice:', crErr);
    }
  }

  // 3. Revoke any active teacher assignments in teacherAssignments via targeted queries
  if (db) {
    try {
      const tQueries = [
        ...(cleanTargetEmail ? [getDocs(query(collection(db, 'teacherAssignments'), where('email', '==', cleanTargetEmail)))] : []),
        ...(cleanTargetUid ? [getDocs(query(collection(db, 'teacherAssignments'), where('uid', '==', cleanTargetUid)))] : []),
      ];
      const tSnaps = await Promise.all(tQueries);
      const seenTeacher = new Set<string>();
      for (const snap of tSnaps) {
        for (const d of snap.docs) {
          if (seenTeacher.has(d.id)) continue;
          seenTeacher.add(d.id);
          const data = d.data();
          if (data.status === 'active') {
            await setDoc(
              doc(db, 'teacherAssignments', d.id),
              {
                status: 'revoked',
                revokedAt: nowIso,
                revokedBy: cleanAdmin,
                revocationReason: `Account Deleted Completely: ${reason}`,
              },
              { merge: true }
            );
          }
        }
      }
    } catch (teacherErr) {
      console.info('[Auth Service] Teacher assignment revocation notice:', teacherErr);
    }
  }

  // 4. Vacate all subjects assigned to this teacher (PRESERVING documents, assignments, submissions, attendance)
  try {
    await vacateSubjectsForTeacher({
      teacherUid: cleanTargetUid,
      teacherEmail: cleanTargetEmail,
      adminEmail: cleanAdmin,
      reason: `Account Deleted Completely: ${reason}`,
    });
  } catch (subjErr) {
    console.info('[Auth Service] Vacate subjects notice:', subjErr);
  }

  // 5. Invalidate/revoke any invitations reserved or claimed by this user via targeted queries
  if (db) {
    try {
      const invQueries = [
        ...(cleanTargetEmail ? [
          getDocs(query(collection(db, 'subjectInvitations'), where('teacherEmail', '==', cleanTargetEmail))),
          getDocs(query(collection(db, 'subjectInvitations'), where('reservedForEmail', '==', cleanTargetEmail))),
        ] : []),
        ...(cleanTargetUid ? [
          getDocs(query(collection(db, 'subjectInvitations'), where('teacherUid', '==', cleanTargetUid))),
          getDocs(query(collection(db, 'subjectInvitations'), where('reservedForUid', '==', cleanTargetUid))),
        ] : []),
      ];
      const invSnaps = await Promise.all(invQueries);
      const seenInv = new Set<string>();
      for (const snap of invSnaps) {
        for (const d of snap.docs) {
          if (seenInv.has(d.id)) continue;
          seenInv.add(d.id);
          const data = d.data();
          if (data.status === 'reserved') {
            await setDoc(
              doc(db, 'subjectInvitations', d.id),
              {
                status: 'active',
                reservedForEmail: null,
                reservedForUid: null,
                reservedAt: null,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          } else if (data.status === 'claimed') {
            await setDoc(
              doc(db, 'subjectInvitations', d.id),
              {
                status: 'revoked',
                revokedAt: nowIso,
                revokedBy: cleanAdmin,
                revocationReason: `Teacher account deleted: ${reason}`,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          }
        }
      }
    } catch (invErr) {
      console.info('[Auth Service] Invitation cleanup notice:', invErr);
    }
  }

  // 6. Archive user profile to users_backup_archive and delete from active users collection
  if (db) {
    try {
      const docIdsToPurge: string[] = [];
      if (cleanTargetUid) docIdsToPurge.push(cleanTargetUid);
      if (cleanTargetEmail) docIdsToPurge.push(cleanTargetEmail.replace(/[@.]/g, '_'));
      if (targetUser.id && targetUser.id.startsWith('u-')) {
        const raw = targetUser.id.replace('u-', '');
        if (!docIdsToPurge.includes(raw)) docIdsToPurge.push(raw);
      }

      for (const docId of docIdsToPurge) {
        try {
          const userDocRef = doc(db, 'users', docId);
          const snap = await getDoc(userDocRef);
          if (snap.exists()) {
            const data = snap.data();
            // A. Back up to users_backup_archive
            await setDoc(doc(db, 'users_backup_archive', docId), {
              ...data,
              archivedAt: serverTimestamp(),
              archivedBy: cleanAdmin,
              archiveReason: `Account Deleted Completely: ${reason}`,
              deletedAccountUid: cleanTargetUid,
              deletedAccountEmail: cleanTargetEmail,
            });
            // B. Mark status deleted or delete from users collection
            await deleteDoc(userDocRef).catch(async () => {
              await setDoc(userDocRef, {
                status: 'deleted',
                deleted: true,
                deletedAt: serverTimestamp(),
                deletedBy: cleanAdmin,
              }, { merge: true });
            });
          }
        } catch (docErr) {
          console.info(`[Auth Service] Notice purging doc ${docId}:`, docErr);
        }
      }
    } catch (archiveErr) {
      console.info('[Auth Service] Archive/purge notice:', archiveErr);
    }
  }

  // 7. Remove from local memory pool and notify subscribers
  registeredUsersPool = registeredUsersPool.filter(
    (u) =>
      u.email.toLowerCase() !== cleanTargetEmail &&
      (!cleanTargetUid || u.uid !== cleanTargetUid) &&
      u.id !== targetUser.id
  );
  notifyUserSubscribers(registeredUsersPool);

  // 8. Recompute local aggregates and persist to Firestore aggregates/userStats
  const updatedStats = computeLocalStats(registeredUsersPool);
  if (db) {
    try {
      await setDoc(
        doc(db, 'aggregates', 'userStats'),
        {
          ...updatedStats,
          lastReconciledAt: serverTimestamp(),
        },
        { merge: true }
      );
    } catch (statsErr) {
      console.info('[Auth Service] Stats update notice:', statsErr);
    }
  }

  // 9. Dispatch custom events for reactive UI updates
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_user_deleted', { detail: { targetUid: cleanTargetUid, targetEmail: cleanTargetEmail } }));
    window.dispatchEvent(new CustomEvent('classhub_user_registered', { detail: registeredUsersPool }));
  }

  // 10. Record immutable audit log
  await recordAuditLog({
    action: 'User Account Completely Deleted',
    performedBy: cleanAdmin,
    details: `Permanently deleted account ${targetUser.name} (${cleanTargetEmail}, UID: ${cleanTargetUid || 'N/A'}, Role: ${targetUser.role.toUpperCase()}). All associated roles revoked, occupied subjects vacated, and active directory updated.`,
    category: 'security',
    status: 'warning',
  });

  return { success: true };
}

/**
 * Automated reconciliation to synchronize Firestore, roles, and subject assignments:
 * - Detects orphaned or deleted accounts in Firestore.
 * - Vacates subjects assigned to deleted/missing teachers (preserving documents/submissions).
 * - Archives orphaned records and recomputes true dashboard metrics in real time.
 */
export async function reconcileAllAccountsWithAuth(
  adminEmail: string
): Promise<{ success: boolean; reconciledCount: number; vacatedSubjectsCount: number; message: string }> {
  const cleanAdmin = (adminEmail || '').trim().toLowerCase();
  if (cleanAdmin !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    return { success: false, reconciledCount: 0, vacatedSubjectsCount: 0, message: 'Unauthorized: Master Admin only.' };
  }

  // 1. Call server reconcile endpoint
  try {
    await fetch('/api/admin/reconcile-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminEmail: cleanAdmin }),
    });
  } catch (e) {}

  let reconciledCount = 0;
  let vacatedSubjectsCount = 0;

  if (db) {
    try {
      // 2. Fetch all user docs in Firestore
      const usersSnap = await getDocs(collection(db, 'users'));
      const activeUids = new Set<string>();
      const activeEmails = new Set<string>();

      for (const d of usersSnap.docs) {
        const data = d.data();
        if (data.status === 'deleted' || data.deleted === true) {
          reconciledCount++;
          continue;
        }
        const email = (data.email || (d.id.includes('@') ? d.id : '')).trim().toLowerCase();
        const uid = (data.uid || (!d.id.includes('@') && !d.id.includes('_') ? d.id : '')).trim();
        if (email) activeEmails.add(email);
        if (uid) activeUids.add(uid);
      }

      // 3. Check all subjects: if assigned to an orphaned or missing teacher, vacate!
      const subjectsSnap = await getDocs(collection(db, 'subjects'));
      for (const sDoc of subjectsSnap.docs) {
        const sData = sDoc.data();
        if (sData.status === 'Assigned' || sData.assignedTeacher) {
          const tUid = (sData.teacherUid || '').trim();
          const tEmail = (sData.teacherEmail || '').trim().toLowerCase();

          // Check if teacher still exists in active users
          const uidExists = tUid ? activeUids.has(tUid) : false;
          const emailExists = tEmail ? activeEmails.has(tEmail) : false;

          if (!uidExists && !emailExists) {
            // Orphaned teacher on subject! Vacate both private subject and sanitized public projection atomically!
            const vacateBatch = writeBatch(db);
            vacateBatch.set(
              doc(db, 'subjects', sDoc.id),
              {
                assignedTeacher: null,
                teacherEmail: null,
                teacherUid: null,
                assignmentId: null,
                status: 'Unassigned',
                teacherAssignedAt: null,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
            vacateBatch.set(
              doc(db, 'publicSubjectOfferings', sDoc.id),
              {
                assignedTeacher: null,
                teacherUid: null,
                status: 'Unassigned',
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
            await vacateBatch.commit();
            vacatedSubjectsCount++;
          }
        }
      }

      // 4. Reload fresh users and compute accurate aggregate stats
      const freshUsers = await getAllRegisteredUsersFromFirestore();
      const updatedStats = computeLocalStats(freshUsers);
      await setDoc(
        doc(db, 'aggregates', 'userStats'),
        {
          ...updatedStats,
          lastReconciledAt: serverTimestamp(),
        },
        { merge: true }
      );

      await recordAuditLog({
        action: 'Account Registry Reconciled',
        performedBy: cleanAdmin,
        details: `Reconciled user accounts with database records. Checked ${usersSnap.size} profile docs, verified active identities, and vacated ${vacatedSubjectsCount} orphaned subject assignments.`,
        category: 'security',
        status: 'success',
      });
    } catch (err: any) {
      console.error('[Auth Service] Reconcile error:', err);
      return { success: false, reconciledCount: 0, vacatedSubjectsCount: 0, message: err?.message || 'Reconciliation failed.' };
    }
  }

  return {
    success: true,
    reconciledCount,
    vacatedSubjectsCount,
    message: `Account registry successfully reconciled. ${vacatedSubjectsCount} orphaned subjects vacated, aggregates updated.`,
  };
}

export interface ChangePasswordResult {
  success: boolean;
  error?: string;
  code?: string;
}

/**
 * Changes the signed-in Firebase Auth user's password via real reauthentication
 * (`EmailAuthProvider.credential` + `reauthenticateWithCredential` + `updatePassword`).
 */
export async function changeAuthenticatedUserPassword(
  params: {
    currentPassword: string;
    newPassword: string;
  },
  options?: {
    currentUserOverride?: {
      email?: string | null;
      providerData?: Array<{ providerId?: string | null }>;
    } | null;
    reauthenticateFn?: (user: any, credential: any) => Promise<any>;
    updatePasswordFn?: (user: any, newPassword: string) => Promise<void>;
    credentialBuilderFn?: (email: string, password: string) => any;
  }
): Promise<ChangePasswordResult> {
  const currentPass = String(params.currentPassword || '');
  const newPass = String(params.newPassword || '');

  if (!currentPass) {
    return {
      success: false,
      error: 'Please enter your current password.',
      code: 'MISSING_CURRENT_PASSWORD',
    };
  }
  if (newPass.length < 6) {
    return {
      success: false,
      error: 'New password must be at least 6 characters.',
      code: 'WEAK_PASSWORD',
    };
  }
  if (currentPass === newPass) {
    return {
      success: false,
      error: 'New password must be different from your current password.',
      code: 'SAME_PASSWORD',
    };
  }

  const activeUser =
    options && 'currentUserOverride' in options ? options.currentUserOverride : auth?.currentUser;

  if (!activeUser || !activeUser.email) {
    return {
      success: false,
      error: 'No signed-in email/password session found. Please sign in again and retry.',
      code: 'UNAUTHENTICATED',
    };
  }

  const providers = Array.isArray(activeUser.providerData)
    ? activeUser.providerData.map((p) => String(p?.providerId || '').toLowerCase()).filter(Boolean)
    : [];

  if (providers.length > 0 && !providers.includes('password')) {
    return {
      success: false,
      error:
        'This account signs in with Google rather than a ClassHub password. Manage your password in your Google Account settings.',
      code: 'PASSWORD_PROVIDER_NOT_LINKED',
    };
  }

  try {
    const credFn = options?.credentialBuilderFn || EmailAuthProvider.credential;
    const reauthFn = options?.reauthenticateFn || reauthenticateWithCredential;
    const updateFn = options?.updatePasswordFn || updatePassword;

    const credential = credFn(activeUser.email, currentPass);
    await reauthFn(activeUser as User, credential);
    await updateFn(activeUser as User, newPass);

    return { success: true };
  } catch (err: any) {
    const code = String(err?.code || '').toLowerCase();
    const message = String(err?.message || '').toLowerCase();
    if (
      code.includes('wrong-password') ||
      code.includes('invalid-credential') ||
      code.includes('invalid-login-credentials') ||
      message.includes('wrong-password') ||
      message.includes('invalid-credential')
    ) {
      return {
        success: false,
        error: 'Current password is incorrect. Please check and try again.',
        code: 'WRONG_PASSWORD',
      };
    }
    if (code.includes('weak-password')) {
      return {
        success: false,
        error: 'New password is too weak. Please choose a stronger password.',
        code: 'WEAK_PASSWORD',
      };
    }
    if (code.includes('requires-recent-login')) {
      return {
        success: false,
        error: 'For security, please log out and sign back in before changing your password.',
        code: 'REQUIRES_RECENT_LOGIN',
      };
    }
    if (code.includes('too-many-requests')) {
      return {
        success: false,
        error: 'Too many attempts. Please wait a few minutes and try again.',
        code: 'TOO_MANY_REQUESTS',
      };
    }
    return {
      success: false,
      error: 'Unable to update password right now. Please try again later.',
      code: err?.code || 'PASSWORD_UPDATE_FAILED',
    };
  }
}

