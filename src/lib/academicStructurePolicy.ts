import type {
  AcademicClass,
  AcademicEntityStatus,
  AcademicSection,
  AdminUser,
  RegistrationStatus,
  StudentEnrollment,
  SubjectCatalogItem,
  SubjectConfig,
} from '../data/adminData';

/**
 * Pure domain policy for AWKUM ClassHub Academic Structure Management:
 * Institution -> Academic Classes -> Sections -> [Students | Section CR | Section Subject Offerings -> Teacher Assignments]
 */

export function normalizeAcademicText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizeAcademicKey(value: unknown): string {
  return normalizeAcademicText(value).toLowerCase();
}

export function normalizeAcademicCode(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function slugifyAcademicToken(value: unknown, fallback = 'item'): string {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return slug || fallback;
}

export function normalizeEntityStatus(value: unknown): AcademicEntityStatus {
  const lower = String(value ?? '').trim().toLowerCase();
  if (lower === 'inactive' || lower === 'disabled') return 'Inactive';
  if (lower === 'archived') return 'Archived';
  return 'Active';
}

export function normalizeRegistrationStatus(value: unknown): RegistrationStatus {
  const lower = String(value ?? '').trim().toLowerCase();
  return lower === 'closed' ? 'closed' : 'open';
}

export function formatSectionDisplayLabel(
  className: string,
  sectionName: string
): string {
  const cls = normalizeAcademicText(className);
  const rawSec = normalizeAcademicText(sectionName);
  const cleanSec = rawSec.replace(/^section\s+/i, '').trim();
  if (!cls) return rawSec;
  if (!cleanSec) return cls;
  return `${cls} ${cleanSec}`.trim();
}

export function formatSectionHumanLabel(
  className: string,
  sectionName: string
): string {
  const cls = normalizeAcademicText(className);
  const rawSec = normalizeAcademicText(sectionName);
  const cleanSec = rawSec.replace(/^section\s+/i, '').trim();
  if (!cls) return rawSec;
  if (!cleanSec) return cls;
  return `${cls} — Section ${cleanSec}`;
}

export function buildAcademicClassId(name: string, academicSession?: string): string {
  const base = slugifyAcademicToken(name, 'class');
  const session = academicSession ? slugifyAcademicToken(academicSession, '') : '';
  return session ? `acls_${base}_${session}` : `acls_${base}`;
}

export function buildAcademicSectionId(classId: string, sectionName: string): string {
  const clsPart = slugifyAcademicToken(classId.replace(/^acls_/, ''), 'class');
  const secPart = slugifyAcademicToken(sectionName.replace(/^section\s+/i, ''), 'sec');
  return `sec_${clsPart}_${secPart}`;
}

export function buildSubjectCatalogId(codeOrName: string): string {
  return `cat_${slugifyAcademicToken(codeOrName, 'subject')}`;
}

export function buildSectionOfferingId(sectionId: string, catalogSubjectId: string): string {
  const secPart = slugifyAcademicToken(sectionId.replace(/^sec_/, ''), 'sec');
  const catPart = slugifyAcademicToken(catalogSubjectId.replace(/^cat_/, ''), 'subj');
  return `off_${secPart}_${catPart}`;
}

export function isClassEligibleForRegistration(
  cls: Pick<AcademicClass, 'status' | 'registrationStatus'> | null | undefined
): boolean {
  if (!cls) return false;
  return cls.status === 'Active' && cls.registrationStatus === 'open';
}

export function isSectionEligibleForRegistration(
  sec: Pick<AcademicSection, 'classId' | 'status' | 'registrationStatus'> | null | undefined,
  parentClass: Pick<AcademicClass, 'id' | 'status' | 'registrationStatus'> | null | undefined
): boolean {
  if (!sec || !parentClass) return false;
  if (!isClassEligibleForRegistration(parentClass)) return false;
  if (sec.classId !== parentClass.id) return false;
  return sec.status === 'Active' && sec.registrationStatus === 'open';
}

export function hasDuplicateAcademicClass(
  existing: AcademicClass[],
  candidate: { name: string; classCode?: string; academicSession?: string },
  excludeId?: string
): AcademicClass | null {
  const candName = normalizeAcademicKey(candidate.name);
  const candSession = normalizeAcademicKey(candidate.academicSession || '');
  const candCode = normalizeAcademicCode(candidate.classCode || '');

  for (const item of existing) {
    if (excludeId && item.id === excludeId) continue;
    if (item.status === 'Archived') continue;
    const itemName = normalizeAcademicKey(item.name);
    const itemSession = normalizeAcademicKey(item.academicSession || '');
    const itemCode = normalizeAcademicCode(item.classCode || '');

    if (itemName === candName && itemSession === candSession) {
      return item;
    }
    if (candCode && itemCode && itemCode === candCode && itemSession === candSession) {
      return item;
    }
  }
  return null;
}

export function hasDuplicateSectionInClass(
  existing: AcademicSection[],
  classId: string,
  candidateName: string,
  excludeId?: string
): AcademicSection | null {
  const cleanClassId = String(classId || '').trim();
  const candName = normalizeAcademicKey(candidateName).replace(/^section\s+/i, '').trim();

  for (const sec of existing) {
    if (excludeId && sec.id === excludeId) continue;
    if (sec.status === 'Archived') continue;
    if (sec.classId !== cleanClassId) continue;
    const secName = normalizeAcademicKey(sec.name).replace(/^section\s+/i, '').trim();
    if (secName === candName) {
      return sec;
    }
  }
  return null;
}

export function hasDuplicateCatalogSubject(
  existing: SubjectCatalogItem[],
  candidate: { name: string; code: string },
  excludeId?: string
): SubjectCatalogItem | null {
  const candName = normalizeAcademicKey(candidate.name);
  const candCode = normalizeAcademicCode(candidate.code);

  for (const item of existing) {
    if (excludeId && item.id === excludeId) continue;
    if (item.status === 'Archived') continue;
    if (candCode && normalizeAcademicCode(item.code) === candCode) {
      return item;
    }
    if (candName && normalizeAcademicKey(item.name) === candName) {
      return item;
    }
  }
  return null;
}

export type CatalogSubjectMatchResult =
  | { kind: 'none'; item: null }
  | { kind: 'exact_match'; item: SubjectCatalogItem }
  | { kind: 'code_conflict'; item: SubjectCatalogItem }
  | { kind: 'name_conflict'; item: SubjectCatalogItem };

/**
 * Classifies how a candidate (code, name) relates to the Central Subject Catalogue:
 * - exact_match: Same code AND same normalized name -> safe to reuse seamlessly across multiple sections.
 * - code_conflict: Same code with a DIFFERENT subject name -> reject (prevent silent merge).
 * - name_conflict: Same name with a DIFFERENT subject code -> reject (prevent silent merge).
 */
function namesAreSimilar(a: string, b: string): boolean {
  const wordsA = new Set(a.toLowerCase().split(/[^a-z0-9]+/g).filter((w) => w.length > 2));
  const wordsB = new Set(b.toLowerCase().split(/[^a-z0-9]+/g).filter((w) => w.length > 2));
  if (wordsA.size === 0 || wordsB.size === 0) return a === b;
  let matches = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) matches++;
  }
  const overlapRatio = matches / Math.min(wordsA.size, wordsB.size);
  return overlapRatio >= 0.5 || a.includes(b) || b.includes(a) || b.toLowerCase().replace(/[^a-z0-9]/g, '') === a.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function classifyCatalogSubjectConflict(
  existing: SubjectCatalogItem[],
  candidate: { name: string; code: string },
  excludeId?: string
): CatalogSubjectMatchResult {
  const candName = normalizeAcademicKey(candidate.name);
  const candCode = normalizeAcademicCode(candidate.code);

  let codeMatch: SubjectCatalogItem | null = null;
  let nameMatch: SubjectCatalogItem | null = null;

  for (const item of existing) {
    if (excludeId && item.id === excludeId) continue;
    if (item.status === 'Archived') continue;
    const itemCode = normalizeAcademicCode(item.code);
    const itemName = normalizeAcademicKey(item.name);

    if (candCode && itemCode === candCode) {
      if (namesAreSimilar(candidate.name, item.name)) {
        return { kind: 'exact_match', item };
      }
      if (!codeMatch) {
        codeMatch = item;
      }
    }
    if (candCode && itemCode === candCode && candName && itemName === candName) {
      return { kind: 'exact_match', item };
    }
    if (!nameMatch && candName && itemName === candName) {
      nameMatch = item;
    }
  }

  if (codeMatch) {
    return { kind: 'code_conflict', item: codeMatch };
  }
  if (nameMatch) {
    return { kind: 'name_conflict', item: nameMatch };
  }
  return { kind: 'none', item: null };
}

export function hasDuplicateSectionOffering(
  existingOfferings: SubjectConfig[],
  sectionId: string,
  catalogSubjectId: string,
  subjectCode?: string,
  excludeOfferingId?: string
): SubjectConfig | null {
  const cleanSecId = String(sectionId || '').trim();
  const cleanCatId = String(catalogSubjectId || '').trim();
  const cleanCode = normalizeAcademicCode(subjectCode || '');

  for (const off of existingOfferings) {
    if (excludeOfferingId && off.id === excludeOfferingId) continue;
    if (off.isArchived === true || off.status === 'Archived' || off.offeringStatus === 'archived') {
      continue;
    }
    if (off.sectionId !== cleanSecId) continue;
    if (cleanCatId && off.catalogSubjectId && off.catalogSubjectId === cleanCatId) {
      return off;
    }
    if (cleanCode && normalizeAcademicCode(off.code) === cleanCode) {
      return off;
    }
  }
  return null;
}

export interface StrictSectionTarget {
  sectionId?: string | null;
  classId?: string | null;
  className?: string | null;
  sectionName?: string | null;
  sectionLabel?: string | null;
}

function parseCanonicalClassSection(
  assignedClass?: string | null,
  explicitClass?: string | null,
  explicitSection?: string | null
): { classKey: string; sectionKey: string; fullKey: string } {
  const rawAssigned = normalizeAcademicText(assignedClass);
  const rawClass = normalizeAcademicText(explicitClass);
  const rawSection = normalizeAcademicText(explicitSection);

  const cleanSectionToken = (val: string) =>
    normalizeAcademicKey(val)
      .replace(/^(?:section|sec\.?)\s*[-:]?\s*/i, '')
      .replace(/\s+/g, '');

  const fullSource =
    rawClass && rawSection
      ? formatSectionDisplayLabel(rawClass, rawSection)
      : rawAssigned || rawClass;
  const fullKey = normalizeAcademicKey(fullSource).replace(/\s+/g, '');

  if (rawClass && rawSection) {
    const secKey = cleanSectionToken(rawSection);
    return {
      classKey: normalizeAcademicKey(rawClass).replace(/\s+/g, ''),
      sectionKey: secKey === 'all' ? '' : secKey,
      fullKey,
    };
  }

  if (rawAssigned) {
    const sectionMatch = rawAssigned.match(
      /^(.+?)\s*(?:[·\-—–|,]\s*|\s+)(?:section|sec\.?)\s*[-:]?\s*([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)?)$/i
    );
    if (sectionMatch) {
      const cls = rawClass || sectionMatch[1];
      const secKey = cleanSectionToken(rawSection || sectionMatch[2]);
      return {
        classKey: normalizeAcademicKey(cls).replace(/\s+/g, ''),
        sectionKey: secKey === 'all' ? '' : secKey,
        fullKey,
      };
    }

    const dashMatch = rawAssigned.match(/^(.+?)\s*[—–\-·]\s*([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)?)$/);
    if (dashMatch) {
      const cls = rawClass || dashMatch[1];
      const secKey = cleanSectionToken(rawSection || dashMatch[2]);
      return {
        classKey: normalizeAcademicKey(cls).replace(/\s+/g, ''),
        sectionKey: secKey === 'all' ? '' : secKey,
        fullKey,
      };
    }

    const tokens = rawAssigned.split(/\s+/).filter(Boolean);
    if (tokens.length >= 2) {
      const lastToken = tokens[tokens.length - 1];
      const prefix = tokens.slice(0, -1).join(' ');
      if (/^[A-Z0-9]{1,4}$/i.test(lastToken) && !/^section$/i.test(prefix)) {
        const secKey = cleanSectionToken(rawSection || lastToken);
        return {
          classKey: normalizeAcademicKey(rawClass || prefix).replace(/\s+/g, ''),
          sectionKey: secKey === 'all' ? '' : secKey,
          fullKey,
        };
      }
    }

    const fallbackSecKey = cleanSectionToken(rawSection);
    return {
      classKey: normalizeAcademicKey(rawClass || rawAssigned).replace(/\s+/g, ''),
      sectionKey: fallbackSecKey === 'all' ? '' : fallbackSecKey,
      fullKey,
    };
  }

  const secKey = cleanSectionToken(rawSection);
  return {
    classKey: normalizeAcademicKey(rawClass).replace(/\s+/g, ''),
    sectionKey: secKey === 'all' ? '' : secKey,
    fullKey,
  };
}

function doCanonicalSectionLabelsMatch(
  candidate: {
    assignedClass?: string | null;
    className?: string | null;
    sectionName?: string | null;
  },
  target: StrictSectionTarget
): boolean {
  const targetParsed = parseCanonicalClassSection(
    target.sectionLabel,
    target.className,
    target.sectionName
  );
  if (
    !targetParsed.fullKey ||
    targetParsed.fullKey === 'all' ||
    targetParsed.fullKey === 'allclasses' ||
    targetParsed.fullKey === 'unassignedclass'
  ) {
    return false;
  }

  const candParsed = parseCanonicalClassSection(
    candidate.assignedClass,
    candidate.className,
    candidate.sectionName
  );
  if (
    !candParsed.fullKey ||
    candParsed.fullKey === 'all' ||
    candParsed.fullKey === 'allclasses' ||
    candParsed.fullKey === 'unassignedclass'
  ) {
    return false;
  }

  // Exact structured (classKey, sectionKey) match when both sides have an explicit section token
  if (candParsed.sectionKey && targetParsed.sectionKey) {
    return (
      candParsed.classKey === targetParsed.classKey &&
      candParsed.sectionKey === targetParsed.sectionKey
    );
  }

  // Fallback for multi-word section names without delimiter (e.g. "BSSE Morning") — strictly exact equality
  if (targetParsed.sectionKey && candParsed.fullKey === targetParsed.fullKey) {
    return true;
  }

  return false;
}

/**
 * Verifies whether a user record represents an active (non-deleted, non-teacher, non-admin) student account.
 * Accounts holding dual ['student', 'cr'] roles return true.
 */
export function isActiveStudentAccount(
  user: Partial<AdminUser> | null | undefined,
  options?: { includeSuspended?: boolean }
): boolean {
  if (!user || typeof user !== 'object') return false;
  const anyUser = user as Record<string, any>;
  if (
    anyUser.status === 'deleted' ||
    anyUser.deleted === true ||
    anyUser.accountStatus === 'deleted'
  ) {
    return false;
  }
  if (!options?.includeSuspended && user.status === 'suspended') {
    return false;
  }

  const role = String(user.role || '').trim().toLowerCase();
  const roles = Array.isArray(user.roles)
    ? user.roles.map((r) => String(r || '').trim().toLowerCase())
    : [];

  if (
    role === 'teacher' ||
    role === 'master_admin' ||
    roles.includes('teacher') ||
    roles.includes('master_admin') ||
    user.teacherStatus === 'active' ||
    user.teacherStatus === 'registration_pending_verification' ||
    user.teacherStatus === 'revoked'
  ) {
    return false;
  }

  return (
    role === 'student' ||
    role === 'cr' ||
    roles.includes('student') ||
    roles.includes('cr')
  );
}

export function buildActiveEnrollmentByUidMap(
  enrollments: StudentEnrollment[]
): Map<string, StudentEnrollment> {
  const map = new Map<string, StudentEnrollment>();
  if (!Array.isArray(enrollments)) return map;
  for (const enr of enrollments) {
    if (!enr || enr.status !== 'active') continue;
    const uid = String(enr.studentUid || '').trim();
    if (!uid) continue;
    map.set(uid, enr);
  }
  return map;
}

export function deduplicateCanonicalUserRecords<
  T extends Partial<AdminUser> & { id?: string; uid?: string; email?: string }
>(users: T[]): T[] {
  if (!Array.isArray(users)) return [];
  const byKey = new Map<string, { item: T; isCanonical: boolean }>();
  const uidToKey = new Map<string, string>();
  const slugToKey = new Map<string, string>();
  const idToKey = new Map<string, string>();

  const toSlug = (email: string) => (email && email.includes('@') ? email.replace(/[@.]/g, '_') : '');

  const extractSlugFromId = (rawId: string): string => {
    const clean = rawId.trim().toLowerCase().replace(/^u-/, '');
    if (clean && clean.includes('_') && !clean.startsWith('uid_') && !clean.startsWith('student-')) {
      return clean;
    }
    return '';
  };

  for (const item of users) {
    if (!item || typeof item !== 'object') continue;
    const uid = String(item.uid || '').trim();
    const docId = String(item.id || '').trim();
    const email = normalizeAcademicKey(item.email);
    const emailSlug = toSlug(email);
    const idSlug = extractSlugFromId(docId);

    const isConflictingEntry = (candidateKey: string): boolean => {
      const existingEntry = byKey.get(candidateKey)?.item;
      if (!existingEntry) return false;
      const existingEmail = normalizeAcademicKey(existingEntry.email);
      const existingUid = String(existingEntry.uid || '').trim();
      const emailConflict = Boolean(existingEmail && email && existingEmail !== email);
      const uidConflict = Boolean(existingUid && uid && existingUid !== uid);
      return emailConflict || uidConflict;
    };

    const safeLookup = (candidateKey?: string): string =>
      candidateKey && !isConflictingEntry(candidateKey) ? candidateKey : '';

    const existingKey =
      (email && byKey.has(email) ? email : '') ||
      (uid && uidToKey.get(uid)) ||
      safeLookup(emailSlug ? slugToKey.get(emailSlug) : undefined) ||
      safeLookup(idSlug ? slugToKey.get(idSlug) : undefined) ||
      safeLookup(docId ? idToKey.get(docId) : undefined) ||
      '';

    const dedupeKey = existingKey || email || (uid ? `uid:${uid}` : docId ? `id:${docId}` : '');
    if (!dedupeKey) continue;

    const isCanonical = Boolean(
      (uid && docId && (docId === uid || docId === `u-${uid}`)) ||
        (docId && !docId.includes('@') && !docId.includes('_') && !docId.startsWith('u-'))
    );

    const existing = byKey.get(dedupeKey);
    if (!existing) {
      byKey.set(dedupeKey, { item, isCanonical });
    } else if (!existing.isCanonical && isCanonical) {
      byKey.set(dedupeKey, {
        item: {
          ...item,
          profileImage: item.profileImage !== undefined ? item.profileImage : existing.item.profileImage,
        },
        isCanonical: true,
      });
    } else if (existing.isCanonical && isCanonical) {
      const existingHasSection = Boolean(existing.item.sectionId || existing.item.enrollmentId);
      const nextHasSection = Boolean(item.sectionId || item.enrollmentId);
      if (!existingHasSection && nextHasSection) {
        byKey.set(dedupeKey, { item, isCanonical: true });
      }
    }

    if (uid) uidToKey.set(uid, dedupeKey);
    if (emailSlug) slugToKey.set(emailSlug, dedupeKey);
    if (idSlug) slugToKey.set(idSlug, dedupeKey);
    if (docId) idToKey.set(docId, dedupeKey);
  }

  // Guarantee unique stable id across deduplicated records
  const usedIds = new Set<string>();
  return Array.from(byKey.values()).map(({ item }) => {
    const rawId = String(item.id || '').trim();
    if (rawId && !usedIds.has(rawId)) {
      usedIds.add(rawId);
      return item;
    }
    const uid = String(item.uid || '').trim();
    const email = normalizeAcademicKey(item.email);
    const fallbackBase =
      (uid && !usedIds.has(uid) ? uid : '') ||
      (uid && !usedIds.has(`u-${uid}`) ? `u-${uid}` : '') ||
      (email && !usedIds.has(`u-${toSlug(email)}`) ? `u-${toSlug(email)}` : '') ||
      rawId ||
      'u-student';
    let candidate = fallbackBase;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${fallbackBase}-${suffix++}`;
    }
    usedIds.add(candidate);
    return { ...item, id: candidate };
  });
}

/**
 * Unified 3-tier strict section membership resolver:
 *  Tier 1: Active `studentEnrollments` record exists -> match exclusively by `enrollment.sectionId` (or exact enrollment label when target lacks sectionId).
 *  Tier 2: Else `user.sectionId` is non-empty -> match exclusively by `user.sectionId` (never fall back to label matching).
 *  Tier 3: Else (legacy accounts lacking both) -> exact canonical (className, sectionName) / sectionLabel equality only.
 * Explicitly bans `.includes()` substring checks and `'All'`/`'all'` wildcards.
 */
export function doesStudentBelongToSection(params: {
  user: Partial<AdminUser> | null | undefined;
  activeEnrollment?: StudentEnrollment | null;
  targetSection: StrictSectionTarget;
  options?: { includeSuspended?: boolean };
}): boolean {
  const { user, activeEnrollment, targetSection, options } = params;
  if (!isActiveStudentAccount(user, options)) return false;

  const cleanTargetSectionId = String(targetSection.sectionId || '').trim();
  const hasValidTargetLabel = Boolean(
    (targetSection.className && targetSection.sectionName) ||
      (targetSection.sectionLabel &&
        normalizeAcademicKey(targetSection.sectionLabel) !== 'all' &&
        normalizeAcademicKey(targetSection.sectionLabel) !== 'all classes')
  );
  if (!cleanTargetSectionId && !hasValidTargetLabel) {
    return false;
  }

  // Tier 1: Authoritative active studentEnrollments record takes absolute precedence
  if (activeEnrollment && activeEnrollment.status === 'active') {
    const enrSecId = String(activeEnrollment.sectionId || '').trim();
    if (cleanTargetSectionId && enrSecId) {
      if (enrSecId === cleanTargetSectionId) return true;
      // If synthetic vs Firestore custom doc ID representations differ, check canonical section labels
      if (
        doCanonicalSectionLabelsMatch(
          {
            assignedClass: activeEnrollment.assignedClass,
            className: activeEnrollment.className,
            sectionName: activeEnrollment.sectionName,
          },
          targetSection
        )
      ) {
        return true;
      }
      return false;
    }
    // Critical safeguard: If target section has sectionId, but enrollment record was created without sectionId,
    // match by canonical section labels or user profile sectionId to prevent enrolled students from vanishing
    if (cleanTargetSectionId && !enrSecId) {
      if (
        doCanonicalSectionLabelsMatch(
          {
            assignedClass: activeEnrollment.assignedClass,
            className: activeEnrollment.className,
            sectionName: activeEnrollment.sectionName,
          },
          targetSection
        )
      ) {
        return true;
      }
      const cleanUserSecId = String(user?.sectionId || '').trim();
      if (cleanUserSecId && cleanUserSecId === cleanTargetSectionId) {
        return true;
      }
      return false;
    }
    return doCanonicalSectionLabelsMatch(
      {
        assignedClass: activeEnrollment.assignedClass,
        className: activeEnrollment.className,
        sectionName: activeEnrollment.sectionName,
      },
      targetSection
    );
  }

  // Tier 2: Authoritative user.sectionId on profile (never fall back to stale assignedClass label)
  const cleanUserSectionId = String(user?.sectionId || '').trim();
  if (cleanUserSectionId) {
    if (cleanTargetSectionId) {
      return cleanUserSectionId === cleanTargetSectionId;
    }
    return doCanonicalSectionLabelsMatch(
      {
        assignedClass: user?.assignedClass,
        className: user?.className,
        sectionName: user?.sectionName,
      },
      targetSection
    );
  }

  // Tier 3: Legacy accounts lacking both enrollment record and user.sectionId
  return doCanonicalSectionLabelsMatch(
    {
      assignedClass: user?.assignedClass,
      className: user?.className,
      sectionName: user?.sectionName,
    },
    targetSection
  );
}

export function filterStudentsStrictlyForSection<
  T extends Partial<AdminUser> & { id?: string; uid?: string; email?: string }
>(params: {
  users: T[];
  enrollments?: StudentEnrollment[];
  targetSection: StrictSectionTarget;
  includeSuspended?: boolean;
}): T[] {
  const dedupedUsers = deduplicateCanonicalUserRecords(params.users);
  const enrollmentByUid = buildActiveEnrollmentByUidMap(params.enrollments || []);
  const emailEnrollmentMap = new Map<string, StudentEnrollment>();
  for (const enr of enrollmentByUid.values()) {
    const eKey = normalizeAcademicKey(enr.studentEmail);
    if (eKey) emailEnrollmentMap.set(eKey, enr);
  }

  return dedupedUsers.filter((user) => {
    const uid = String(user.uid || user.id || '').trim();
    const emailKey = normalizeAcademicKey(user.email);
    const activeEnrollment =
      (uid ? enrollmentByUid.get(uid) : undefined) ||
      (emailKey ? emailEnrollmentMap.get(emailKey) : undefined) ||
      null;

    return doesStudentBelongToSection({
      user,
      activeEnrollment,
      targetSection: params.targetSection,
      options: { includeSuspended: params.includeSuspended },
    });
  });
}

export function getNormalizedStudentGender(
  user?: { gender?: unknown } | null,
  enrollment?: { gender?: unknown } | null
): 'male' | 'female' {
  const raw = String(user?.gender ?? enrollment?.gender ?? '')
    .trim()
    .toLowerCase();
  if (raw === 'female' || raw === 'f' || raw === 'girl' || raw === 'girls') {
    return 'female';
  }
  return 'male';
}

export function filterStudentsByGender<T extends { gender?: unknown }>(
  students: T[],
  gender: 'male' | 'female' | 'all'
): T[] {
  if (gender === 'all') return students;
  return students.filter((s) => getNormalizedStudentGender(s) === gender);
}

export function isStudentEligibleForSectionRepresentative(
  repType: 'cr' | 'gr',
  user: Partial<AdminUser> | null | undefined,
  enrollment: Partial<StudentEnrollment> | null | undefined,
  targetSectionId: string,
  targetSectionDisplayLabel?: string
): { eligible: boolean; reason?: string; code?: string } {
  const repLabel = repType === 'gr' ? 'Girl Representative (GR)' : 'Class Representative (CR)';
  const requiredGender = repType === 'gr' ? 'female' : 'male';
  const genderLabel = repType === 'gr' ? 'female' : 'male';

  if (!user) {
    return { eligible: false, reason: 'Student account not found.' };
  }
  const anyUser = user as Record<string, any>;
  if (
    user.status === 'suspended' ||
    (user.status as string) === 'deleted' ||
    anyUser.deleted === true ||
    anyUser.accountStatus === 'deleted'
  ) {
    return { eligible: false, reason: `Suspended or deleted accounts cannot be appointed as ${repLabel}.` };
  }
  if (!isActiveStudentAccount(user)) {
    return { eligible: false, reason: `Only enrolled student accounts can be appointed as Section ${repLabel}.` };
  }

  // Strict gender isolation: CR is strictly Male-only; GR is strictly Female-only
  const studentGender = getNormalizedStudentGender(user, enrollment);
  if (studentGender !== requiredGender) {
    return {
      eligible: false,
      code: repType === 'gr' ? 'GENDER_MISMATCH_FOR_GR' : 'GENDER_MISMATCH_FOR_CR',
      reason: `Only ${genderLabel} students can be appointed as ${repLabel}.`,
    };
  }

  const cleanSecId = String(targetSectionId || '').trim();
  if (enrollment) {
    if (enrollment.status !== 'active') {
      return {
        eligible: false,
        reason: `Student enrollment is currently "${enrollment.status}" and not active in this section.`,
      };
    }
    const cleanEnrSecId = String(enrollment.sectionId || '').trim();
    if (cleanEnrSecId !== cleanSecId) {
      if (
        targetSectionDisplayLabel &&
        doesStudentBelongToSection({
          user,
          activeEnrollment: enrollment as StudentEnrollment,
          targetSection: { sectionLabel: targetSectionDisplayLabel, sectionId: cleanSecId },
        })
      ) {
        return { eligible: true };
      }
      return {
        eligible: false,
        reason: `Student is enrolled in a different section and cannot be appointed ${repLabel} for this section.`,
      };
    }
    return { eligible: true };
  }

  // Tier 2: user.sectionId is strictly authoritative when present (never fall back to label matching)
  const cleanUserSecId = String(user.sectionId || '').trim();
  if (cleanUserSecId) {
    if (cleanUserSecId === cleanSecId) {
      return { eligible: true };
    }
    return {
      eligible: false,
      reason: `Student belongs to a different section and cannot be appointed ${repLabel} for this section.`,
    };
  }

  // Tier 3: Backward-compatible fallback for legacy students lacking both enrollment and sectionId
  if (
    targetSectionDisplayLabel &&
    doesStudentBelongToSection({
      user,
      activeEnrollment: null,
      targetSection: { sectionLabel: targetSectionDisplayLabel },
    })
  ) {
    return { eligible: true };
  }

  return {
    eligible: false,
    reason: `Only ${genderLabel} students actively enrolled in this exact section can be appointed as its ${repLabel}.`,
  };
}

export function isStudentEligibleForSectionCR(
  user: Partial<AdminUser> | null | undefined,
  enrollment: Partial<StudentEnrollment> | null | undefined,
  targetSectionId: string,
  targetSectionDisplayLabel?: string
): { eligible: boolean; reason?: string; code?: string } {
  return isStudentEligibleForSectionRepresentative(
    'cr',
    user,
    enrollment,
    targetSectionId,
    targetSectionDisplayLabel
  );
}

export function isStudentEligibleForSectionGR(
  user: Partial<AdminUser> | null | undefined,
  enrollment: Partial<StudentEnrollment> | null | undefined,
  targetSectionId: string,
  targetSectionDisplayLabel?: string
): { eligible: boolean; reason?: string; code?: string } {
  return isStudentEligibleForSectionRepresentative(
    'gr',
    user,
    enrollment,
    targetSectionId,
    targetSectionDisplayLabel
  );
}

export interface AcademicDependencySummary {
  hasDependencies: boolean;
  activeSectionsCount: number;
  activeEnrollmentsCount: number;
  activeOfferingsCount: number;
  activeTeachersCount: number;
  hasActiveCR: boolean;
  hasActiveGR?: boolean;
  summaryText: string;
}

export function evaluateClassTransitionDependencies(params: {
  sections: AcademicSection[];
  enrollments: StudentEnrollment[];
  offerings: SubjectConfig[];
}): AcademicDependencySummary {
  const activeSectionsCount = params.sections.filter((s) => s.status === 'Active').length;
  const activeEnrollmentsCount = params.enrollments.filter((e) => e.status === 'active').length;
  const activeOfferingsCount = params.offerings.filter(
    (o) => o.isArchived !== true && o.status !== 'Archived' && o.offeringStatus !== 'archived' && o.offeringStatus !== 'inactive'
  ).length;
  const activeTeachersCount = params.offerings.filter(
    (o) => o.isArchived !== true && o.status === 'Assigned' && Boolean(o.teacherUid || o.assignedTeacherEmail)
  ).length;
  const hasActiveCR = params.sections.some((s) => Boolean(s.assignedCRUid || s.assignedCREmail));
  const hasActiveGR = params.sections.some((s) => Boolean(s.assignedGRUid || s.assignedGREmail));

  const parts: string[] = [];
  if (activeSectionsCount > 0) parts.push(`${activeSectionsCount} active section(s)`);
  if (activeEnrollmentsCount > 0) parts.push(`${activeEnrollmentsCount} enrolled student(s)`);
  if (activeOfferingsCount > 0) parts.push(`${activeOfferingsCount} active subject offering(s)`);
  if (activeTeachersCount > 0) parts.push(`${activeTeachersCount} assigned teacher(s)`);
  if (hasActiveCR) parts.push('active CR appointment(s)');
  if (hasActiveGR) parts.push('active GR appointment(s)');

  return {
    hasDependencies: parts.length > 0,
    activeSectionsCount,
    activeEnrollmentsCount,
    activeOfferingsCount,
    activeTeachersCount,
    hasActiveCR,
    hasActiveGR,
    summaryText: parts.length > 0 ? parts.join(', ') : 'No active linked dependencies.',
  };
}

export function evaluateSectionTransitionDependencies(params: {
  section: Pick<AcademicSection, 'assignedCRUid' | 'assignedCREmail' | 'assignedGRUid' | 'assignedGREmail'>;
  enrollments: StudentEnrollment[];
  offerings: SubjectConfig[];
}): AcademicDependencySummary {
  const activeEnrollmentsCount = params.enrollments.filter((e) => e.status === 'active').length;
  const activeOfferingsCount = params.offerings.filter(
    (o) => o.isArchived !== true && o.status !== 'Archived' && o.offeringStatus !== 'archived' && o.offeringStatus !== 'inactive'
  ).length;
  const activeTeachersCount = params.offerings.filter(
    (o) => o.isArchived !== true && o.status === 'Assigned' && Boolean(o.teacherUid || o.assignedTeacherEmail)
  ).length;
  const hasActiveCR = Boolean(params.section.assignedCRUid || params.section.assignedCREmail);
  const hasActiveGR = Boolean(params.section.assignedGRUid || params.section.assignedGREmail);

  const parts: string[] = [];
  if (activeEnrollmentsCount > 0) parts.push(`${activeEnrollmentsCount} enrolled student(s)`);
  if (activeOfferingsCount > 0) parts.push(`${activeOfferingsCount} active subject offering(s)`);
  if (activeTeachersCount > 0) parts.push(`${activeTeachersCount} assigned teacher(s)`);
  if (hasActiveCR) parts.push('1 active Section CR');
  if (hasActiveGR) parts.push('1 active Section GR');

  return {
    hasDependencies: parts.length > 0,
    activeSectionsCount: 0,
    activeEnrollmentsCount,
    activeOfferingsCount,
    activeTeachersCount,
    hasActiveCR,
    hasActiveGR,
    summaryText: parts.length > 0 ? parts.join(', ') : 'No active linked dependencies.',
  };
}

/**
 * Matches a section subject offering to a student's authoritative section placement.
 * Prioritizes exact sectionId matching; falls back cleanly to normalized assignedClass for legacy subjects.
 */
export function doesOfferingMatchStudentSection(
  offering: Pick<SubjectConfig, 'sectionId' | 'classId' | 'assignedClass' | 'className' | 'sectionName' | 'isArchived' | 'status' | 'offeringStatus'>,
  studentScope: { sectionId?: string | null; classId?: string | null; assignedClass?: string | null }
): boolean {
  const normalizedOfferingStatus = String(offering.offeringStatus || '').trim().toLowerCase();
  if (
    offering.isArchived === true ||
    offering.status === 'Archived' ||
    normalizedOfferingStatus === 'archived' ||
    normalizedOfferingStatus === 'inactive'
  ) {
    return false;
  }

  const studentSecId = String(studentScope.sectionId || '').trim();
  const offeringSecId = String(offering.sectionId || '').trim();

  // Strict ID isolation when both sides carry authoritative sectionId
  if (studentSecId && offeringSecId) {
    return studentSecId === offeringSecId;
  }

  const studentClassLabel = normalizeAcademicKey(studentScope.assignedClass).replace(/\s+/g, '');
  const offeringClassLabel = normalizeAcademicKey(
    offering.assignedClass ||
      (offering.className && offering.sectionName
        ? formatSectionDisplayLabel(offering.className, offering.sectionName)
        : '')
  ).replace(/\s+/g, '');

  // If the offering belongs to a specific section, require matching label
  if (offeringClassLabel) {
    if (!studentClassLabel) return false;
    return studentClassLabel === offeringClassLabel;
  }

  // Legacy global subject with no class/section scoping remains visible if student has no sectionId
  return !studentSecId;
}
