import type {
  AdminUser,
  SubjectConfig,
  SubjectInvitation,
  SubjectTeacherAssignment,
} from '../data/adminData';

export const DEFAULT_INSTITUTION_NAME = 'Abdul Wali Khan University Mardan (AWKUM)';

export interface ParsedClassAndSection {
  className: string;
  sectionName: string;
  displayClass: string;
}

export interface InvitationMetadataPreview {
  invitationId: string;
  invitationCode: string;
  subjectId: string;
  sectionSubjectOfferingId?: string;
  catalogSubjectId?: string | null;
  subjectName: string;
  subjectCode: string;
  creditHours: number;
  assignedClass: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  academicSession?: string | null;
  institutionName: string;
  status: SubjectInvitation['status'];
  expiresAt: string | null;
  maxUses: number;
  usedCount: number;
  remainingUses: number;
  boundTeacherEmail: string | null;
  teacherIdentity: {
    uid: string;
    name: string;
    email: string;
  } | null;
  alreadyAssigned: boolean;
  existingAssignmentId: string | null;
}

export const INVITATION_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const INVITATION_PASSWORD_ALPHABET =
  '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';

export const STANDARD_INVITATION_CODE_REGEX =
  /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;

export const STANDARD_INVITATION_PASSWORD_REGEX =
  /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz]{3}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz]{3}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz]{3}$/;

export function normalizeInvitationCode(code: string | null | undefined): string {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/\s*-\s*/g, '-');
}

export function isStandardInvitationCode(code: string | null | undefined): boolean {
  const normalized = normalizeInvitationCode(code);
  return STANDARD_INVITATION_CODE_REGEX.test(normalized);
}

export function isStandardInvitationPassword(password: string | null | undefined): boolean {
  const value = String(password || '');
  if (!STANDARD_INVITATION_PASSWORD_REGEX.test(value)) {
    return false;
  }
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
}

export function areInvitationCredentialsDistinct(
  code: string | null | undefined,
  password: string | null | undefined
): boolean {
  const normCode = normalizeInvitationCode(code);
  const rawPass = String(password || '').trim();
  if (!normCode || !rawPass) return false;

  if (normCode === rawPass) return false;
  if (normCode.toLowerCase() === rawPass.toLowerCase()) return false;

  const flatCode = normCode.replace(/-/g, '').toLowerCase();
  const flatPass = rawPass.replace(/-/g, '').toLowerCase();
  if (!flatCode || !flatPass || flatCode === flatPass) return false;

  const passGroups = rawPass
    .toLowerCase()
    .split('-')
    .filter((seg) => seg.length >= 3);
  if (passGroups.some((seg) => flatCode.includes(seg))) {
    return false;
  }

  const codeGroups = normCode
    .toLowerCase()
    .split('-')
    .filter((seg) => seg.length >= 3);
  if (codeGroups.some((seg) => flatPass.includes(seg))) {
    return false;
  }

  return true;
}

export function normalizeEmail(email: string | null | undefined): string {
  return String(email || '').trim().toLowerCase();
}

export function parseClassAndSection(
  assignedClass?: string | null,
  explicitClass?: string | null,
  explicitSection?: string | null
): ParsedClassAndSection {
  const rawAssigned = String(assignedClass || '').trim();
  const rawClass = String(explicitClass || '').trim();
  const rawSection = String(explicitSection || '').trim();

  if (rawClass && rawSection) {
    const cleanSec = rawSection.replace(/^(?:section|sec\.?)\s*[-:]?\s*/i, '').trim();
    return {
      className: rawClass,
      sectionName: cleanSec,
      displayClass: rawAssigned || `${rawClass} ${cleanSec}`.trim(),
    };
  }

  if (rawAssigned) {
    const sectionMatch = rawAssigned.match(
      /^(.+?)\s*(?:[·\-—–|,]\s*|\s+)(?:section|sec\.?)\s*[-:]?\s*([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)?)$/i
    );
    if (sectionMatch) {
      const cls = rawClass || sectionMatch[1].trim();
      const rawSec = (rawSection || sectionMatch[2]).replace(/^(?:section|sec\.?)\s*[-:]?\s*/i, '').trim();
      const sec = /^[A-Za-z0-9]{1,3}$/.test(rawSec) ? rawSec.toUpperCase() : rawSec;
      return {
        className: cls,
        sectionName: sec,
        displayClass: rawAssigned,
      };
    }

    const dashMatch = rawAssigned.match(/^(.+?)\s*[—–\-·]\s*([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)?)$/);
    if (dashMatch) {
      const cls = rawClass || dashMatch[1].trim();
      const rawSec = (rawSection || dashMatch[2]).replace(/^(?:section|sec\.?)\s*[-:]?\s*/i, '').trim();
      const sec = /^[A-Za-z0-9]{1,3}$/.test(rawSec) ? rawSec.toUpperCase() : rawSec;
      return {
        className: cls,
        sectionName: sec,
        displayClass: rawAssigned,
      };
    }

    const tokens = rawAssigned.split(/\s+/).filter(Boolean);
    if (tokens.length >= 2) {
      const lastToken = tokens[tokens.length - 1];
      const prefix = tokens.slice(0, -1).join(' ');
      if (/^[A-Z0-9]{1,4}$/i.test(lastToken) && !/^section$/i.test(prefix)) {
        return {
          className: rawClass || prefix,
          sectionName: rawSection || lastToken.toUpperCase(),
          displayClass: rawAssigned,
        };
      }
    }
    return {
      className: rawClass || rawAssigned,
      sectionName: rawSection || 'All',
      displayClass: rawAssigned,
    };
  }

  return {
    className: rawClass || 'Unassigned Class',
    sectionName: rawSection || 'All',
    displayClass: rawClass ? (rawSection ? `${rawClass} ${rawSection}` : rawClass) : 'Unassigned Class',
  };
}

export function buildAssignmentScopeKey(scope: {
  subjectId?: string | null;
  classId?: string | null;
  className?: string | null;
  assignedClass?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
}): string {
  const subj = String(scope.subjectId || '').trim().toLowerCase();
  const parsed = parseClassAndSection(scope.assignedClass, scope.className, scope.sectionName);
  const cls = String(scope.classId || parsed.className || '').trim().toLowerCase();
  const sec = String(scope.sectionId || parsed.sectionName || 'all').trim().toLowerCase();
  return `${subj}::${cls}::${sec}`;
}

/**
 * Formats an unambiguous Class & Section label for faculty and admin interfaces:
 * - Single/short section codes (A, B, 1A) -> "BSSE - Sec-A"
 * - Named shifts/tracks (Morning, Evening) -> "BSSE - Morning"
 * - Class-only fallback -> "BSSE"
 */
export function formatTeacherClassSectionBadge(scope: {
  assignedClass?: string | null;
  className?: string | null;
  sectionName?: string | null;
}): string {
  const parsed = parseClassAndSection(scope.assignedClass, scope.className, scope.sectionName);
  if (!parsed.sectionName || parsed.sectionName.toLowerCase() === 'all') {
    return parsed.className;
  }
  const cleanSec = parsed.sectionName.replace(/^(?:section|sec\.?)\s*[-:]?\s*/i, '').trim();
  if (!cleanSec || cleanSec.toLowerCase() === 'all') {
    return parsed.className;
  }
  const isShortCode = /^[A-Za-z0-9]{1,3}$/.test(cleanSec);
  const secLabel = isShortCode ? `Sec-${cleanSec.toUpperCase()}` : cleanSec;
  return `${parsed.className} - ${secLabel}`;
}

export function formatAssignmentSectionLabel(scope: {
  assignedClass?: string | null;
  className?: string | null;
  sectionName?: string | null;
}): string {
  return formatTeacherClassSectionBadge(scope);
}

export function formatAssignmentDisplayLabel(scope: {
  subjectName?: string | null;
  assignedClass?: string | null;
  className?: string | null;
  sectionName?: string | null;
}): string {
  const name = String(scope.subjectName || 'Untitled Subject').trim();
  return `${name} (${formatTeacherClassSectionBadge(scope)})`;
}

export function computeEffectiveInvitationStatus(
  inv: Partial<SubjectInvitation>,
  nowMs: number = Date.now()
): SubjectInvitation['status'] {
  const rawStatus = inv.status || 'active';
  if (rawStatus === 'revoked') return 'revoked';

  const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
  const usedCount =
    typeof inv.usedCount === 'number' && inv.usedCount >= 0
      ? inv.usedCount
      : rawStatus === 'claimed'
      ? maxUses
      : 0;

  if (usedCount >= maxUses || rawStatus === 'claimed') {
    return 'claimed';
  }

  if (inv.expiresAt) {
    const expMs = Date.parse(inv.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      return 'expired';
    }
  }

  if (rawStatus === 'reserved' || rawStatus === 'registration_pending_verification') {
    return rawStatus;
  }

  return rawStatus === 'available' ? 'available' : 'active';
}

export interface RedemptionEligibilityResult {
  eligible: boolean;
  reason?: string;
  code?: string;
}

export function isTeacherEligibleToRedeem(
  user: Partial<AdminUser> | null | undefined,
  emailVerified: boolean
): RedemptionEligibilityResult {
  if (!user) {
    return {
      eligible: false,
      reason: 'Authenticated user profile is required before joining a subject.',
      code: 'PROFILE_REQUIRED',
    };
  }
  if (!emailVerified && user.emailVerified !== true) {
    return {
      eligible: false,
      reason: 'Please verify your email address before joining a teaching subject.',
      code: 'EMAIL_NOT_VERIFIED',
    };
  }
  if (user.status === 'suspended') {
    return {
      eligible: false,
      reason: 'Your account is suspended. Contact the Master Administrator.',
      code: 'ACCOUNT_SUSPENDED',
    };
  }
  if (user.teacherStatus === 'revoked') {
    return {
      eligible: false,
      reason:
        'Your Teacher access has been revoked by the Master Administrator and cannot join additional subjects.',
      code: 'TEACHER_REVOKED',
    };
  }
  const primaryRole = String(user.role || '').trim().toLowerCase();
  const rolesList = Array.isArray(user.roles)
    ? user.roles.map((r) => String(r).trim().toLowerCase())
    : [];
  const hasTeacherRole = primaryRole === 'teacher' || rolesList.includes('teacher');
  if (!hasTeacherRole) {
    return {
      eligible: false,
      reason: 'Only active verified Teacher accounts can redeem teaching subject invitations.',
      code: 'FORBIDDEN_NON_TEACHER',
    };
  }
  return { eligible: true };
}

export function getTeacherPreferredAssignmentStorageKey(uid: string): string {
  return `awkum_teacher_selected_assignment_${uid}`;
}

export interface SelectedAssignmentResolution {
  selected: SubjectTeacherAssignment | null;
  wasPreviousRevoked: boolean;
}

export function resolveSelectedAssignment(
  activeAssignments: SubjectTeacherAssignment[],
  preferredId: string | null | undefined,
  previousSelectedId?: string | null
): SelectedAssignmentResolution {
  if (!Array.isArray(activeAssignments) || activeAssignments.length === 0) {
    return {
      selected: null,
      wasPreviousRevoked: Boolean(previousSelectedId),
    };
  }

  if (activeAssignments.length === 1) {
    const only = activeAssignments[0];
    const wasPreviousRevoked = Boolean(
      previousSelectedId && previousSelectedId !== only.id && !activeAssignments.some((a) => a.id === previousSelectedId)
    );
    return {
      selected: only,
      wasPreviousRevoked,
    };
  }

  if (previousSelectedId) {
    const current = activeAssignments.find((a) => a.id === previousSelectedId);
    if (current) {
      return { selected: current, wasPreviousRevoked: false };
    }
    const fallbackFromPreferred = preferredId
      ? activeAssignments.find((a) => a.id === preferredId)
      : undefined;
    return {
      selected: fallbackFromPreferred || activeAssignments[0],
      wasPreviousRevoked: true,
    };
  }

  if (preferredId) {
    const preferred = activeAssignments.find((a) => a.id === preferredId);
    if (preferred) {
      return { selected: preferred, wasPreviousRevoked: false };
    }
  }

  return {
    selected: activeAssignments[0],
    wasPreviousRevoked: false,
  };
}

export type TeacherRevocationNoticeMode =
  | 'none'
  | 'all_subjects_revoked'
  | 'awaiting_first_assignment'
  | 'global_role_revoked';

export interface RevocationNoticePolicyInput {
  activeAssignmentsCount: number;
  isLoading: boolean;
  hasSyncedOnce?: boolean;
  syncError?: string | null;
  globalTeacherStatus?: AdminUser['teacherStatus'];
  subjectAccessStatus?: AdminUser['subjectAccessStatus'];
  hadActivePreviously?: boolean;
}

export function computeRevocationNoticePolicy(
  input: RevocationNoticePolicyInput
): TeacherRevocationNoticeMode {
  if (input.globalTeacherStatus === 'revoked') {
    return 'global_role_revoked';
  }
  // Never display a revocation warning while any active assignment remains
  if (input.activeAssignmentsCount > 0) {
    return 'none';
  }
  // Never infer zero assignments during loading, initial un-synced render, or transient errors
  if (input.isLoading || input.syncError || input.hasSyncedOnce === false) {
    return 'none';
  }
  if (input.subjectAccessStatus === 'revoked' || input.hadActivePreviously) {
    return 'all_subjects_revoked';
  }
  return 'awaiting_first_assignment';
}

export interface ScopedContentItem {
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  assignmentId?: string | null;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  targetClass?: string | null;
  assignedClass?: string | null;
  targetSubjectId?: string | null;
  targetSubjectName?: string | null;
  scope?: string | null;
  targetAudience?: string | null;
}

export interface ScopedSelectionTarget {
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  assignmentId?: string | null;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
}

function isDistinctOfferingIdConflict(
  itemSubjectId: string,
  targetSubjectId: string,
  targetSubjectName: string,
  targetSubjectCode: string
): boolean {
  if (!itemSubjectId || !targetSubjectId) return false;
  if (itemSubjectId === targetSubjectId) return false;
  // Legacy content sometimes stored subjectCode or subjectName in subjectId
  if (targetSubjectCode && itemSubjectId === targetSubjectCode) return false;
  if (targetSubjectName && itemSubjectId === targetSubjectName) return false;
  return true;
}

function normalizedClassScopeMatches(
  item: {
    targetClass?: string | null;
    assignedClass?: string | null;
    className?: string | null;
    sectionName?: string | null;
  },
  target: {
    assignedClass?: string | null;
    className?: string | null;
    sectionName?: string | null;
  },
  allowClassOnlyMatch: boolean
): 'match' | 'conflict' | 'unspecified' {
  const rawItemClass = String(item.targetClass || item.assignedClass || '').trim();
  const hasItemClassInfo = Boolean(rawItemClass || item.className || item.sectionName);
  if (!hasItemClassInfo) return 'unspecified';

  const itemClassLower = rawItemClass.toLowerCase();
  if (itemClassLower === 'all' || itemClassLower === 'all classes') {
    return 'unspecified';
  }

  const parsedSel = parseClassAndSection(
    target.assignedClass,
    target.className,
    target.sectionName
  );
  const parsedItem = parseClassAndSection(
    rawItemClass || undefined,
    item.className,
    item.sectionName
  );

  const selDisplay = parsedSel.displayClass.toLowerCase();
  const selClassOnly = parsedSel.className.toLowerCase();
  const selSec = parsedSel.sectionName.toLowerCase();
  const itemDisplay = parsedItem.displayClass.toLowerCase();
  const itemClassOnly = parsedItem.className.toLowerCase();
  const itemSec = parsedItem.sectionName.toLowerCase();

  if (!selDisplay && !selClassOnly) return 'unspecified';

  // If both specify a section, BOTH class and section must match!
  if (itemSec && selSec) {
    if (itemSec !== selSec) return 'conflict';
    if (itemClassOnly && selClassOnly && itemClassOnly !== selClassOnly) return 'conflict';
    return 'match';
  }

  if (itemDisplay && selDisplay && itemDisplay === selDisplay) {
    return 'match';
  }

  if (allowClassOnlyMatch && selClassOnly && itemClassOnly && itemClassOnly === selClassOnly && !itemSec) {
    return 'match';
  }

  return 'conflict';
}

export function isScopedContentMatch(
  item: ScopedContentItem,
  selected: ScopedSelectionTarget | null,
  hasMultipleSectionsForSameSubject: boolean
): boolean {
  if (!selected) return false;

  const itemSectionId = String(item.sectionId || '').trim().toLowerCase();
  const selSectionId = String(selected.sectionId || '').trim().toLowerCase();
  if (itemSectionId && selSectionId && itemSectionId !== selSectionId) {
    return false;
  }

  const itemClassId = String(item.classId || '').trim().toLowerCase();
  const selClassId = String(selected.classId || '').trim().toLowerCase();
  if (itemClassId && selClassId && itemClassId !== selClassId) {
    return false;
  }

  const itemAsgId = String(item.assignmentId || '').trim().toLowerCase();
  const selAsgId = String(selected.assignmentId || '').trim().toLowerCase();
  if (itemAsgId && selAsgId && itemAsgId !== selAsgId) {
    return false;
  }

  const itemSubjId = String(item.subjectId || item.targetSubjectId || '').trim().toLowerCase();
  const itemSubjName = String(item.subjectName || item.targetSubjectName || '').trim().toLowerCase();
  const selSubjId = String(selected.subjectId || '').trim().toLowerCase();
  const selSubjName = String(selected.subjectName || '').trim().toLowerCase();
  const selSubjCode = String(selected.subjectCode || '').trim().toLowerCase();

  // Never allow content bound to a different canonical offering ID to bleed via matching subjectName
  if (isDistinctOfferingIdConflict(itemSubjId, selSubjId, selSubjName, selSubjCode)) {
    return false;
  }

  const matchesExactSubjectId = Boolean(selSubjId && itemSubjId && itemSubjId === selSubjId);
  const matchesLegacyNameOrCode =
    Boolean(selSubjName && itemSubjName && itemSubjName === selSubjName) ||
    Boolean(selSubjCode && itemSubjId && itemSubjId === selSubjCode);

  if (!matchesExactSubjectId && !matchesLegacyNameOrCode) {
    return false;
  }

  // Verify class/section compatibility (strictly rejects conflicting sections even if subjectName matches)
  const classMatch = normalizedClassScopeMatches(
    item,
    selected,
    !hasMultipleSectionsForSameSubject
  );
  if (classMatch === 'conflict') {
    return false;
  }
  if (classMatch === 'match') {
    return true;
  }

  // Unspecified targetClass (legacy record without class/section metadata):
  // allow exact offering ID match OR legacy name match only when teacher does not split across multiple sections
  if (matchesExactSubjectId) return true;
  if (itemSectionId && selSectionId && itemSectionId === selSectionId) return true;
  return !hasMultipleSectionsForSameSubject;
}

export interface StudentSectionScope {
  sectionId?: string | null;
  classId?: string | null;
  className?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
}

export interface StudentSubjectScope {
  id: string;
  name: string;
  fullName?: string;
  code?: string;
  assignedClass?: string | null;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
}

/**
 * Strictly determines whether a document, assignment, or subject notice belongs
 * to a specific enrolled student subject offering in their class & section.
 */
export function doesStudentContentMatchSubject(
  item: ScopedContentItem,
  subject: StudentSubjectScope,
  studentScope?: StudentSectionScope | null
): boolean {
  const effectiveSectionId = String(subject.sectionId || studentScope?.sectionId || '').trim().toLowerCase();
  const itemSectionId = String(item.sectionId || '').trim().toLowerCase();
  if (itemSectionId && effectiveSectionId && itemSectionId !== effectiveSectionId) {
    return false;
  }

  const effectiveClassId = String(subject.classId || studentScope?.classId || '').trim().toLowerCase();
  const itemClassId = String(item.classId || '').trim().toLowerCase();
  if (itemClassId && effectiveClassId && itemClassId !== effectiveClassId) {
    return false;
  }

  const classMatch = normalizedClassScopeMatches(
    item,
    {
      assignedClass: subject.assignedClass || studentScope?.assignedClass,
      className: subject.className || studentScope?.className,
      sectionName: subject.sectionName || studentScope?.sectionName,
    },
    false
  );
  if (classMatch === 'conflict') {
    return false;
  }

  const itemSubjId = String(item.subjectId || item.targetSubjectId || '').trim().toLowerCase();
  const itemSubjName = String(item.subjectName || item.targetSubjectName || (item as any).subject || '')
    .trim()
    .toLowerCase();
  const subjId = String(subject.id || '').trim().toLowerCase();
  const subjName = String(subject.name || '').trim().toLowerCase();
  const subjFullName = String(subject.fullName || '').trim().toLowerCase();
  const subjCode = String(subject.code || '').trim().toLowerCase();

  if (isDistinctOfferingIdConflict(itemSubjId, subjId, subjName, subjCode)) {
    return false;
  }

  if (subjId && itemSubjId && itemSubjId === subjId) return true;
  if (subjCode && itemSubjId && itemSubjId === subjCode) return true;
  if (subjName && itemSubjName && itemSubjName === subjName) return true;
  if (subjFullName && itemSubjName && itemSubjName === subjFullName) return true;
  return false;
}

/**
 * Strictly filters Firestore documents, assignments, or announcements for a student
 * so content published by a teacher in another class/section never leaks across sections.
 */
export function doesStudentContentBelongToSection(
  item: ScopedContentItem,
  enrolledSubjects: StudentSubjectScope[],
  studentScope: StudentSectionScope | null | undefined,
  options: { allowInstitutionWide?: boolean } = {}
): boolean {
  const itemSectionId = String(item.sectionId || '').trim().toLowerCase();
  const studentSectionId = String(studentScope?.sectionId || '').trim().toLowerCase();
  if (itemSectionId && studentSectionId && itemSectionId !== studentSectionId) {
    return false;
  }

  const itemClassId = String(item.classId || '').trim().toLowerCase();
  const studentClassId = String(studentScope?.classId || '').trim().toLowerCase();
  if (itemClassId && studentClassId && itemClassId !== studentClassId) {
    return false;
  }

  const itemSubjId = String(item.subjectId || item.targetSubjectId || '').trim();
  const itemSubjName = String(item.subjectName || item.targetSubjectName || (item as any).subject || '').trim();
  const hasSubjectBinding = Boolean(itemSubjId || itemSubjName);

  // Institution-wide notices without subject or specific section binding remain visible to students
  if (options.allowInstitutionWide) {
    const scope = String(item.scope || '').trim().toLowerCase();
    const audience = String(item.targetAudience || '').trim().toLowerCase();
    const rawTargetClass = String(item.targetClass || item.assignedClass || '').trim().toLowerCase();
    const isGlobalNotice =
      !hasSubjectBinding &&
      !itemSectionId &&
      !itemClassId &&
      (!rawTargetClass || rawTargetClass === 'all' || rawTargetClass === 'all classes' || scope === 'institution' || audience === 'all');
    if (isGlobalNotice) {
      return true;
    }
  }

  const classMatch = normalizedClassScopeMatches(
    item,
    {
      assignedClass: studentScope?.assignedClass,
      className: studentScope?.className,
      sectionName: studentScope?.sectionName,
    },
    false
  );
  if (classMatch === 'conflict') {
    return false;
  }

  if (hasSubjectBinding) {
    if (enrolledSubjects.length > 0) {
      return enrolledSubjects.some((subj) => doesStudentContentMatchSubject(item, subj, studentScope));
    }
    // If enrolled subjects haven't loaded yet, rely strictly on section/class scope match
    if (itemSectionId && studentSectionId) return itemSectionId === studentSectionId;
    return classMatch === 'match';
  }

  // Class-level (non-subject) announcement or item
  if (itemSectionId && studentSectionId) return itemSectionId === studentSectionId;
  if (classMatch === 'match') return true;
  return Boolean(options.allowInstitutionWide && classMatch === 'unspecified');
}

export interface ReconciledSubjectConfig extends SubjectConfig {
  isAssigned: boolean;
  activeAssignments: SubjectTeacherAssignment[];
  primaryTeacherSubjectCount: number;
}

export interface TeacherWorkloadSubjectItem {
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  assignedClass: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  assignmentId?: string;
  assignedAt?: string;
}

export interface TeacherWorkloadSummary {
  teacherKey: string;
  teacherUid?: string;
  teacherEmail: string;
  teacherName: string;
  subjectCount: number;
  subjects: TeacherWorkloadSubjectItem[];
}

function buildCanonicalTeacherKey(uid?: string | null, email?: string | null, name?: string | null): string {
  const cleanEmail = normalizeEmail(email);
  if (cleanEmail) return `email:${cleanEmail}`;
  const cleanUid = String(uid || '').trim();
  if (cleanUid) return `uid:${cleanUid}`;
  const cleanName = String(name || '').trim().toLowerCase();
  return cleanName ? `name:${cleanName}` : '';
}

/**
 * Reconciles curriculum subject offerings (`subjects`) against authoritative active
 * `subjectTeacherAssignments` so the Admin Panel always displays managing teacher details
 * on every subject (1st, 2nd, 3rd, Nth) even if a denormalized subject field was out of sync.
 */
export function reconcileSubjectsWithActiveAssignments(
  subjects: SubjectConfig[],
  activeAssignments: SubjectTeacherAssignment[]
): ReconciledSubjectConfig[] {
  const activeOnly = (Array.isArray(activeAssignments) ? activeAssignments : []).filter(
    (a) => a && a.status === 'active' && Boolean(a.subjectId)
  );

  const assignmentsBySubject = new Map<string, SubjectTeacherAssignment[]>();
  for (const asg of activeOnly) {
    const sid = String(asg.subjectId).trim();
    const list = assignmentsBySubject.get(sid) || [];
    list.push(asg);
    assignmentsBySubject.set(sid, list);
  }

  // Count distinct subjects managed per teacher across both active assignments and reconciled subjects
  const teacherSubjectSetMap = new Map<string, Set<string>>();
  const recordTeacherSubject = (teacherKey: string, subjectId: string) => {
    if (!teacherKey || !subjectId) return;
    const set = teacherSubjectSetMap.get(teacherKey) || new Set<string>();
    set.add(subjectId);
    teacherSubjectSetMap.set(teacherKey, set);
  };

  for (const asg of activeOnly) {
    const key = buildCanonicalTeacherKey(asg.teacherUid, asg.teacherEmail, asg.teacherName);
    recordTeacherSubject(key, asg.subjectId);
  }
  for (const subj of subjects) {
    if (!subj || subj.isArchived) continue;
    const matched = assignmentsBySubject.get(subj.id) || [];
    if (matched.length === 0 && subj.assignedTeacher && subj.status === 'Assigned') {
      const key = buildCanonicalTeacherKey(
        subj.teacherUid || subj.assignedTeacherId,
        subj.teacherEmail || subj.assignedTeacherEmail,
        subj.assignedTeacher
      );
      recordTeacherSubject(key, subj.id);
    }
  }

  return subjects.map((subj) => {
    const matched = (assignmentsBySubject.get(subj.id) || []).slice().sort((a, b) =>
      String(a.assignedAt || '').localeCompare(String(b.assignedAt || ''))
    );

    if (matched.length > 0) {
      const primary = matched[0];
      const teacherName = primary.teacherName || subj.assignedTeacher || 'Faculty Instructor';
      const teacherEmail = primary.teacherEmail || subj.teacherEmail || subj.assignedTeacherEmail || null;
      const teacherUid = primary.teacherUid || subj.teacherUid || subj.assignedTeacherId || null;
      const teacherKey = buildCanonicalTeacherKey(teacherUid, teacherEmail, teacherName);
      const count = teacherSubjectSetMap.get(teacherKey)?.size || 1;

      return {
        ...subj,
        assignedTeacher: teacherName,
        assignedTeacherId: teacherUid,
        assignedTeacherEmail: teacherEmail,
        teacherEmail,
        teacherUid,
        status: 'Assigned',
        assignmentId: primary.id || subj.assignmentId || null,
        teacherAssignedAt: primary.assignedAt || subj.teacherAssignedAt || null,
        isAssigned: true,
        activeAssignments: matched,
        primaryTeacherSubjectCount: count,
      };
    }

    const legacyAssigned = Boolean(subj.assignedTeacher && subj.status === 'Assigned');
    const teacherKey = legacyAssigned
      ? buildCanonicalTeacherKey(
          subj.teacherUid || subj.assignedTeacherId,
          subj.teacherEmail || subj.assignedTeacherEmail,
          subj.assignedTeacher
        )
      : '';
    const count = legacyAssigned ? teacherSubjectSetMap.get(teacherKey)?.size || 1 : 0;

    return {
      ...subj,
      isAssigned: legacyAssigned,
      activeAssignments: [],
      primaryTeacherSubjectCount: count,
    };
  });
}

/**
 * Aggregates every active managing teacher across all classes and sections
 * for the Admin Panel Teacher Summary View.
 */
export function buildTeacherWorkloadSummaries(
  subjects: SubjectConfig[],
  activeAssignments: SubjectTeacherAssignment[]
): TeacherWorkloadSummary[] {
  const reconciled = reconcileSubjectsWithActiveAssignments(subjects, activeAssignments);
  const subjectById = new Map<string, ReconciledSubjectConfig>();
  reconciled.forEach((s) => subjectById.set(s.id, s));

  const teacherMap = new Map<
    string,
    {
      teacherKey: string;
      teacherUid?: string;
      teacherEmail: string;
      teacherName: string;
      subjectsById: Map<string, TeacherWorkloadSubjectItem>;
    }
  >();

  const upsertEntry = (params: {
    teacherUid?: string | null;
    teacherEmail?: string | null;
    teacherName?: string | null;
    item: TeacherWorkloadSubjectItem;
  }) => {
    const key = buildCanonicalTeacherKey(params.teacherUid, params.teacherEmail, params.teacherName);
    if (!key) return;
    let bucket = teacherMap.get(key);
    if (!bucket) {
      bucket = {
        teacherKey: key,
        teacherUid: params.teacherUid || undefined,
        teacherEmail: normalizeEmail(params.teacherEmail) || '',
        teacherName: String(params.teacherName || 'Faculty Instructor').trim(),
        subjectsById: new Map(),
      };
      teacherMap.set(key, bucket);
    } else {
      if (!bucket.teacherUid && params.teacherUid) bucket.teacherUid = params.teacherUid;
      if (!bucket.teacherEmail && params.teacherEmail) bucket.teacherEmail = normalizeEmail(params.teacherEmail);
      if (params.teacherName && bucket.teacherName === 'Faculty Instructor') {
        bucket.teacherName = params.teacherName.trim();
      }
    }
    if (!bucket.subjectsById.has(params.item.subjectId)) {
      bucket.subjectsById.set(params.item.subjectId, params.item);
    }
  };

  for (const subj of reconciled) {
    if (subj.isArchived) continue;
    const parsedSubj = parseClassAndSection(subj.assignedClass, subj.className, subj.sectionName);
    if (subj.activeAssignments.length > 0) {
      for (const asg of subj.activeAssignments) {
        const parsedAsg = parseClassAndSection(
          asg.assignedClass || subj.assignedClass,
          asg.className || subj.className,
          asg.sectionName || subj.sectionName
        );
        upsertEntry({
          teacherUid: asg.teacherUid,
          teacherEmail: asg.teacherEmail,
          teacherName: asg.teacherName,
          item: {
            subjectId: subj.id,
            subjectName: subj.name || asg.subjectName,
            subjectCode: subj.code || asg.subjectCode,
            assignedClass: parsedAsg.displayClass || parsedSubj.displayClass,
            classId: asg.classId || subj.classId,
            className: parsedAsg.className || parsedSubj.className,
            sectionId: asg.sectionId || subj.sectionId,
            sectionName: parsedAsg.sectionName || parsedSubj.sectionName,
            assignmentId: asg.id,
            assignedAt: asg.assignedAt,
          },
        });
      }
    } else if (subj.isAssigned && subj.assignedTeacher) {
      upsertEntry({
        teacherUid: subj.teacherUid || subj.assignedTeacherId,
        teacherEmail: subj.teacherEmail || subj.assignedTeacherEmail,
        teacherName: subj.assignedTeacher,
        item: {
          subjectId: subj.id,
          subjectName: subj.name,
          subjectCode: subj.code,
          assignedClass: parsedSubj.displayClass,
          classId: subj.classId,
          className: parsedSubj.className,
          sectionId: subj.sectionId,
          sectionName: parsedSubj.sectionName,
          assignmentId: subj.assignmentId || undefined,
          assignedAt: subj.teacherAssignedAt || undefined,
        },
      });
    }
  }

  // Also include any active assignment whose subject wasn't in `subjects` yet (e.g., loading lag)
  for (const asg of activeAssignments) {
    if (!asg || asg.status !== 'active' || !asg.subjectId) continue;
    if (subjectById.has(asg.subjectId)) continue;
    const parsedAsg = parseClassAndSection(asg.assignedClass, asg.className, asg.sectionName);
    upsertEntry({
      teacherUid: asg.teacherUid,
      teacherEmail: asg.teacherEmail,
      teacherName: asg.teacherName,
      item: {
        subjectId: asg.subjectId,
        subjectName: asg.subjectName || 'Assigned Subject',
        subjectCode: asg.subjectCode || '',
        assignedClass: parsedAsg.displayClass,
        classId: asg.classId,
        className: parsedAsg.className,
        sectionId: asg.sectionId,
        sectionName: parsedAsg.sectionName,
        assignmentId: asg.id,
        assignedAt: asg.assignedAt,
      },
    });
  }

  return Array.from(teacherMap.values())
    .map((bucket) => {
      const sortedSubjects = Array.from(bucket.subjectsById.values()).sort((a, b) => {
        const classCmp = (a.assignedClass || '').localeCompare(b.assignedClass || '');
        if (classCmp !== 0) return classCmp;
        return (a.subjectName || '').localeCompare(b.subjectName || '');
      });
      return {
        teacherKey: bucket.teacherKey,
        teacherUid: bucket.teacherUid,
        teacherEmail: bucket.teacherEmail,
        teacherName: bucket.teacherName,
        subjectCount: sortedSubjects.length,
        subjects: sortedSubjects,
      };
    })
    .sort((a, b) => {
      if (b.subjectCount !== a.subjectCount) return b.subjectCount - a.subjectCount;
      return a.teacherName.localeCompare(b.teacherName);
    });
}

export function sanitizeAssignmentToSubjectConfig(
  assignment: SubjectTeacherAssignment,
  subjectCatalog?: SubjectConfig | null
): SubjectConfig {
  const parsed = parseClassAndSection(
    assignment.assignedClass || subjectCatalog?.assignedClass,
    assignment.className || subjectCatalog?.className,
    assignment.sectionName || subjectCatalog?.sectionName
  );

  return {
    id: assignment.subjectId,
    name: assignment.subjectName || subjectCatalog?.name || 'Untitled Subject',
    code: assignment.subjectCode || subjectCatalog?.code || '',
    assignedTeacher: assignment.teacherName || subjectCatalog?.assignedTeacher || null,
    assignedTeacherId: assignment.teacherUid || subjectCatalog?.assignedTeacherId || null,
    assignedTeacherEmail: assignment.teacherEmail || subjectCatalog?.assignedTeacherEmail || null,
    teacherEmail: assignment.teacherEmail || subjectCatalog?.teacherEmail || null,
    teacherUid: assignment.teacherUid || subjectCatalog?.teacherUid || null,
    status: 'Assigned',
    creditHours: assignment.creditHours ?? subjectCatalog?.creditHours ?? 3,
    assignedClass: parsed.displayClass,
    classId: assignment.classId || subjectCatalog?.classId,
    className: parsed.className,
    sectionId: assignment.sectionId || subjectCatalog?.sectionId,
    sectionName: parsed.sectionName,
    institutionId: assignment.institutionId || subjectCatalog?.institutionId,
    institutionName: assignment.institutionName || subjectCatalog?.institutionName,
    description: subjectCatalog?.description,
    isActive: true,
    isArchived: false,
    teacherAssignedAt: assignment.assignedAt,
    assignmentId: assignment.id,
    lastConfirmedActiveAt: assignment.lastConfirmedActiveAt || assignment.assignedAt,
    invitationId: assignment.invitationId || subjectCatalog?.invitationId || null,
    invitationCode: assignment.invitationCode || subjectCatalog?.invitationCode || null,
    invitationStatus: 'claimed',
  };
}

export interface RevokedTeacherHistorySource {
  id: string;
  assignmentId?: string | null;
  subjectId: string;
  subjectName?: string;
  subjectCode?: string;
  assignedClass?: string;
  teacherUid?: string;
  teacherName?: string;
  teacherEmail?: string;
  revokedAt?: string;
  revokedBy?: string;
  reason?: string;
}

export interface RevokedTeacherCandidate {
  key: string;
  assignmentId: string | null;
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  assignedClass: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  teacherUid: string;
  teacherEmail: string;
  teacherName: string;
  revokedAt: string;
  revokedBy?: string;
  revocationReason?: string;
  source: 'assignment' | 'history';
}

export interface ActiveTeacherConflictInfo {
  hasConflict: boolean;
  isSameTeacherActive: boolean;
  activeTeacherName: string;
  activeTeacherEmail: string;
  activeTeacherUid: string;
  activeAssignmentId: string | null;
}

export function getTeacherLastReactivationAckStorageKey(uid: string): string {
  return `awkum_teacher_reactivation_ack_${uid}`;
}

/**
 * Pure check evaluating whether a subject currently has an active teacher assigned.
 * Checks both authoritative active `subjectTeacherAssignments` and denormalized `subjects` fields.
 */
export function evaluateSubjectActiveTeacherConflict(
  subject: Partial<SubjectConfig> | null | undefined,
  allAssignments: SubjectTeacherAssignment[],
  targetTeacher?: { uid?: string | null; email?: string | null } | null
): ActiveTeacherConflictInfo {
  const subjectId = String(subject?.id || '').trim();
  const targetUid = String(targetTeacher?.uid || '').trim();
  const targetEmail = normalizeEmail(targetTeacher?.email);

  const activeForSubject = (Array.isArray(allAssignments) ? allAssignments : []).filter(
    (a) => a && a.status === 'active' && String(a.subjectId || '').trim() === subjectId
  );

  if (activeForSubject.length > 0) {
    const primary = activeForSubject[0];
    const activeUid = String(primary.teacherUid || '').trim();
    const activeEmail = normalizeEmail(primary.teacherEmail);
    const isSame = Boolean(
      (targetUid && activeUid && targetUid === activeUid) ||
        (targetEmail && activeEmail && targetEmail === activeEmail)
    );
    return {
      hasConflict: true,
      isSameTeacherActive: isSame,
      activeTeacherName: String(primary.teacherName || primary.teacherEmail || 'Active Instructor').trim(),
      activeTeacherEmail: activeEmail,
      activeTeacherUid: activeUid,
      activeAssignmentId: primary.id || null,
    };
  }

  const hasSubjectHolder = Boolean(
    subject &&
      subject.status === 'Assigned' &&
      (String(subject.assignedTeacher || '').trim() ||
        String(subject.teacherUid || subject.assignedTeacherId || '').trim() ||
        normalizeEmail(subject.teacherEmail || subject.assignedTeacherEmail))
  );

  if (hasSubjectHolder && subject) {
    const activeUid = String(subject.teacherUid || subject.assignedTeacherId || '').trim();
    const activeEmail = normalizeEmail(subject.teacherEmail || subject.assignedTeacherEmail);
    const isSame = Boolean(
      (targetUid && activeUid && targetUid === activeUid) ||
        (targetEmail && activeEmail && targetEmail === activeEmail)
    );
    return {
      hasConflict: true,
      isSameTeacherActive: isSame,
      activeTeacherName: String(subject.assignedTeacher || activeEmail || 'Active Instructor').trim(),
      activeTeacherEmail: activeEmail,
      activeTeacherUid: activeUid,
      activeAssignmentId: subject.assignmentId || null,
    };
  }

  return {
    hasConflict: false,
    isSameTeacherActive: false,
    activeTeacherName: '',
    activeTeacherEmail: '',
    activeTeacherUid: '',
    activeAssignmentId: null,
  };
}

function parseSortableTimeMs(val?: string | null): number {
  if (!val) return 0;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Builds the deduplicated list of previously revoked teachers eligible for reactivation on a subject.
 * Merges revoked `subjectTeacherAssignments` and `subjectRevocationHistory`, excludes teachers
 * currently active on the same subject, and prefers the canonical assignment record.
 */
export function buildRevokedCandidatesForSubject(
  subject: Partial<SubjectConfig> | null | undefined,
  allAssignments: SubjectTeacherAssignment[],
  revocationHistory: RevokedTeacherHistorySource[]
): RevokedTeacherCandidate[] {
  const subjectId = String(subject?.id || '').trim();
  if (!subjectId) return [];

  const activeTeacherKeys = new Set<string>();
  const safeAssignments = Array.isArray(allAssignments) ? allAssignments : [];
  for (const asg of safeAssignments) {
    if (!asg || asg.subjectId !== subjectId || asg.status !== 'active') continue;
    const key = buildCanonicalTeacherKey(asg.teacherUid, asg.teacherEmail, asg.teacherName);
    if (key) activeTeacherKeys.add(key);
  }
  if (subject?.status === 'Assigned') {
    const subjKey = buildCanonicalTeacherKey(
      subject.teacherUid || subject.assignedTeacherId,
      subject.teacherEmail || subject.assignedTeacherEmail,
      subject.assignedTeacher
    );
    if (subjKey) activeTeacherKeys.add(subjKey);
  }

  const parsedSubj = parseClassAndSection(
    subject?.assignedClass,
    subject?.className,
    subject?.sectionName
  );
  const candidateMap = new Map<string, RevokedTeacherCandidate>();

  const upsertCandidate = (cand: RevokedTeacherCandidate) => {
    if (!cand.key || activeTeacherKeys.has(cand.key)) return;
    if (!cand.teacherUid && !cand.teacherEmail) return;
    const existing = candidateMap.get(cand.key);
    if (!existing) {
      candidateMap.set(cand.key, cand);
      return;
    }
    const existingMs = parseSortableTimeMs(existing.revokedAt);
    const incomingMs = parseSortableTimeMs(cand.revokedAt);
    const preferIncoming =
      (cand.source === 'assignment' && existing.source !== 'assignment') ||
      (cand.source === existing.source && incomingMs > existingMs);

    if (preferIncoming) {
      candidateMap.set(cand.key, {
        ...cand,
        assignmentId: cand.assignmentId || existing.assignmentId,
        teacherUid: cand.teacherUid || existing.teacherUid,
        teacherEmail: cand.teacherEmail || existing.teacherEmail,
        teacherName: cand.teacherName || existing.teacherName,
        revokedAt: incomingMs >= existingMs ? cand.revokedAt : existing.revokedAt,
        revokedBy: cand.revokedBy || existing.revokedBy,
        revocationReason: cand.revocationReason || existing.revocationReason,
      });
    } else {
      candidateMap.set(cand.key, {
        ...existing,
        assignmentId: existing.assignmentId || cand.assignmentId,
        teacherUid: existing.teacherUid || cand.teacherUid,
        teacherEmail: existing.teacherEmail || cand.teacherEmail,
        teacherName: existing.teacherName || cand.teacherName,
        revokedAt: incomingMs > existingMs ? cand.revokedAt : existing.revokedAt,
        revokedBy: existing.revokedBy || cand.revokedBy,
        revocationReason: existing.revocationReason || cand.revocationReason,
      });
    }
  };

  for (const asg of safeAssignments) {
    if (!asg || asg.subjectId !== subjectId || asg.status !== 'revoked') continue;
    const key = buildCanonicalTeacherKey(asg.teacherUid, asg.teacherEmail, asg.teacherName);
    const parsedAsg = parseClassAndSection(
      asg.assignedClass || subject?.assignedClass,
      asg.className || subject?.className,
      asg.sectionName || subject?.sectionName
    );
    upsertCandidate({
      key,
      assignmentId: asg.id,
      subjectId,
      subjectName: asg.subjectName || subject?.name || 'Subject',
      subjectCode: asg.subjectCode || subject?.code || '',
      assignedClass: parsedAsg.displayClass || parsedSubj.displayClass,
      classId: asg.classId || subject?.classId,
      className: parsedAsg.className || parsedSubj.className,
      sectionId: asg.sectionId || subject?.sectionId,
      sectionName: parsedAsg.sectionName || parsedSubj.sectionName,
      teacherUid: String(asg.teacherUid || '').trim(),
      teacherEmail: normalizeEmail(asg.teacherEmail),
      teacherName: String(asg.teacherName || asg.teacherEmail || 'Faculty Instructor').trim(),
      revokedAt: String(asg.revokedAt || asg.assignedAt || ''),
      revokedBy: asg.revokedBy || undefined,
      revocationReason: asg.revocationReason || undefined,
      source: 'assignment',
    });
  }

  for (const item of Array.isArray(revocationHistory) ? revocationHistory : []) {
    if (!item || item.subjectId !== subjectId) continue;
    const key = buildCanonicalTeacherKey(item.teacherUid, item.teacherEmail, item.teacherName);
    upsertCandidate({
      key,
      assignmentId: item.assignmentId || null,
      subjectId,
      subjectName: item.subjectName || subject?.name || 'Subject',
      subjectCode: item.subjectCode || subject?.code || '',
      assignedClass: item.assignedClass || parsedSubj.displayClass,
      classId: subject?.classId,
      className: parsedSubj.className,
      sectionId: subject?.sectionId,
      sectionName: parsedSubj.sectionName,
      teacherUid: String(item.teacherUid || '').trim(),
      teacherEmail: normalizeEmail(item.teacherEmail),
      teacherName: String(item.teacherName || item.teacherEmail || 'Faculty Instructor').trim(),
      revokedAt: String(item.revokedAt || ''),
      revokedBy: item.revokedBy || undefined,
      revocationReason: item.reason || undefined,
      source: 'history',
    });
  }

  return Array.from(candidateMap.values()).sort(
    (a, b) => parseSortableTimeMs(b.revokedAt) - parseSortableTimeMs(a.revokedAt)
  );
}

/**
 * Filters a user's revoked subject assignments, deduplicated per subjectId and excluding
 * any subject where the same user currently holds an active assignment.
 */
export function buildRevokedAssignmentsForUser(
  user: { uid?: string | null; email?: string | null } | null | undefined,
  allAssignments: SubjectTeacherAssignment[]
): SubjectTeacherAssignment[] {
  if (!user) return [];
  const uid = String(user.uid || '').trim();
  const email = normalizeEmail(user.email);
  if (!uid && !email) return [];

  const safeAssignments = Array.isArray(allAssignments) ? allAssignments : [];
  const matchesUser = (a: SubjectTeacherAssignment) =>
    Boolean(
      (uid && a.teacherUid && a.teacherUid === uid) ||
        (email && a.teacherEmail && normalizeEmail(a.teacherEmail) === email)
    );

  const activeSubjectIds = new Set<string>();
  for (const a of safeAssignments) {
    if (a && a.status === 'active' && matchesUser(a) && a.subjectId) {
      activeSubjectIds.add(a.subjectId);
    }
  }

  const bySubject = new Map<string, SubjectTeacherAssignment>();
  for (const a of safeAssignments) {
    if (!a || a.status !== 'revoked' || !matchesUser(a) || !a.subjectId) continue;
    if (activeSubjectIds.has(a.subjectId)) continue;
    const prev = bySubject.get(a.subjectId);
    if (!prev || parseSortableTimeMs(a.revokedAt) > parseSortableTimeMs(prev.revokedAt)) {
      bySubject.set(a.subjectId, a);
    }
  }

  return Array.from(bySubject.values()).sort(
    (a, b) => parseSortableTimeMs(b.revokedAt) - parseSortableTimeMs(a.revokedAt)
  );
}

/**
 * Determines whether the Teacher Portal should automatically focus a newly reactivated
 * subject assignment (one-time per reactivation event so future manual switches are preserved).
 */
export function shouldApplyReactivationFocus(params: {
  lastReactivatedAssignmentId?: string | null;
  lastReactivatedSubjectId?: string | null;
  lastReactivatedAt?: string | null;
  acknowledgedAt?: string | null;
  activeAssignments: SubjectTeacherAssignment[];
}): SubjectTeacherAssignment | null {
  const reactivatedAt = String(params.lastReactivatedAt || '').trim();
  if (!reactivatedAt) return null;
  const ackAt = String(params.acknowledgedAt || '').trim();
  if (ackAt && parseSortableTimeMs(ackAt) >= parseSortableTimeMs(reactivatedAt)) {
    return null;
  }

  const assignments = Array.isArray(params.activeAssignments) ? params.activeAssignments : [];
  if (assignments.length === 0) return null;

  const targetAssignmentId = String(params.lastReactivatedAssignmentId || '').trim();
  if (targetAssignmentId) {
    const exact = assignments.find((a) => a.id === targetAssignmentId);
    if (exact) return exact;
  }

  const targetSubjectId = String(params.lastReactivatedSubjectId || '').trim();
  if (targetSubjectId) {
    const bySubject = assignments.find((a) => a.subjectId === targetSubjectId);
    if (bySubject) return bySubject;
  }

  return null;
}

export type OfferingAssignmentLifecycleStatus =
  | 'teacher_assigned'
  | 'awaiting_registration'
  | 'invitation_generated'
  | 'invitation_expired'
  | 'invitation_revoked'
  | 'assignment_revoked'
  | 'unassigned';

export interface OfferingAssignmentLifecycleResult {
  status: OfferingAssignmentLifecycleStatus;
  label: string;
  activeAssignment: SubjectTeacherAssignment | null;
  latestRevokedAssignment: SubjectTeacherAssignment | null;
  latestInvitation: SubjectInvitation | null;
  effectiveInvitationStatus: SubjectInvitation['status'] | null;
  isReservationPending: boolean;
}

export const OFFERING_LIFECYCLE_LABELS: Record<OfferingAssignmentLifecycleStatus, string> = {
  teacher_assigned: 'Teacher Assigned',
  awaiting_registration: 'Awaiting Registration',
  invitation_generated: 'Invitation Generated',
  invitation_expired: 'Invitation Expired',
  invitation_revoked: 'Invitation Revoked',
  assignment_revoked: 'Assignment Revoked',
  unassigned: 'Unassigned',
};

/**
 * Strictly checks whether a subject offering belongs to the given active class & section.
 * Matches by canonical sectionId and classId so identical subject names/codes across different
 * sections never collide.
 */
export function doesOfferingBelongToClassSection(
  subject: Pick<SubjectConfig, 'id' | 'classId' | 'sectionId' | 'isArchived' | 'status' | 'offeringStatus'>,
  classId: string,
  sectionId: string
): boolean {
  if (!subject || !classId || !sectionId) return false;
  if (
    subject.isArchived === true ||
    subject.status === 'Archived' ||
    subject.offeringStatus === 'archived' ||
    subject.offeringStatus === 'inactive'
  ) {
    return false;
  }
  const subjSectionId = String(subject.sectionId || '').trim();
  const subjClassId = String(subject.classId || '').trim();
  if (!subjSectionId || subjSectionId !== sectionId.trim()) return false;
  if (subjClassId && subjClassId !== classId.trim()) return false;
  return true;
}

/**
 * Deterministically computes the authoritative Admin lifecycle state for a specific
 * section-subject offering across all 6 required workflow states plus unassigned.
 * Never reports 'teacher_assigned' unless an authoritative active assignment exists.
 */
export function deriveOfferingAssignmentLifecycleState(params: {
  offeringId: string;
  activeAssignments: SubjectTeacherAssignment[];
  revokedAssignments: SubjectTeacherAssignment[];
  invitations: SubjectInvitation[];
  nowMs?: number;
}): OfferingAssignmentLifecycleResult {
  const nowMs = params.nowMs ?? Date.now();
  const offeringId = String(params.offeringId || '').trim();

  const matchesOffering = (item: { subjectId?: string; sectionSubjectOfferingId?: string }) =>
    Boolean(
      offeringId &&
        (String(item.sectionSubjectOfferingId || '').trim() === offeringId ||
          String(item.subjectId || '').trim() === offeringId)
    );

  const activeForOffering = (Array.isArray(params.activeAssignments) ? params.activeAssignments : [])
    .filter((a) => a && a.status === 'active' && matchesOffering(a))
    .sort((a, b) => parseSortableTimeMs(b.assignedAt) - parseSortableTimeMs(a.assignedAt));

  const revokedForOffering = (Array.isArray(params.revokedAssignments) ? params.revokedAssignments : [])
    .filter((a) => a && a.status === 'revoked' && matchesOffering(a))
    .sort((a, b) => parseSortableTimeMs(b.revokedAt) - parseSortableTimeMs(a.revokedAt));

  const invitationsForOffering = (Array.isArray(params.invitations) ? params.invitations : [])
    .filter((inv) => inv && matchesOffering(inv))
    .sort((a, b) => parseSortableTimeMs(b.createdAt) - parseSortableTimeMs(a.createdAt));

  const activeAssignment = activeForOffering[0] || null;
  const latestRevokedAssignment = revokedForOffering[0] || null;
  const latestInvitation = invitationsForOffering[0] || null;
  const effectiveInvitationStatus = latestInvitation
    ? computeEffectiveInvitationStatus(latestInvitation, nowMs)
    : null;

  const isReservationPending =
    Boolean(latestInvitation) &&
    (effectiveInvitationStatus === 'reserved' ||
      effectiveInvitationStatus === 'registration_pending_verification');

  if (activeAssignment) {
    return {
      status: 'teacher_assigned',
      label: OFFERING_LIFECYCLE_LABELS.teacher_assigned,
      activeAssignment,
      latestRevokedAssignment,
      latestInvitation,
      effectiveInvitationStatus,
      isReservationPending: false,
    };
  }

  if (isReservationPending) {
    return {
      status: 'awaiting_registration',
      label: OFFERING_LIFECYCLE_LABELS.awaiting_registration,
      activeAssignment: null,
      latestRevokedAssignment,
      latestInvitation,
      effectiveInvitationStatus,
      isReservationPending: true,
    };
  }

  if (
    latestInvitation &&
    (effectiveInvitationStatus === 'active' || effectiveInvitationStatus === 'available')
  ) {
    return {
      status: 'invitation_generated',
      label: OFFERING_LIFECYCLE_LABELS.invitation_generated,
      activeAssignment: null,
      latestRevokedAssignment,
      latestInvitation,
      effectiveInvitationStatus,
      isReservationPending: false,
    };
  }

  if (latestInvitation && effectiveInvitationStatus === 'expired') {
    const revMs = latestRevokedAssignment ? parseSortableTimeMs(latestRevokedAssignment.revokedAt) : 0;
    const invMs = parseSortableTimeMs(latestInvitation.createdAt);
    if (!latestRevokedAssignment || invMs >= revMs) {
      return {
        status: 'invitation_expired',
        label: OFFERING_LIFECYCLE_LABELS.invitation_expired,
        activeAssignment: null,
        latestRevokedAssignment,
        latestInvitation,
        effectiveInvitationStatus,
        isReservationPending: false,
      };
    }
  }

  if (latestInvitation && effectiveInvitationStatus === 'revoked') {
    const revMs = latestRevokedAssignment ? parseSortableTimeMs(latestRevokedAssignment.revokedAt) : 0;
    const invActionMs = Math.max(
      parseSortableTimeMs(latestInvitation.revokedAt),
      parseSortableTimeMs(latestInvitation.createdAt)
    );
    if (!latestRevokedAssignment || invActionMs >= revMs) {
      return {
        status: 'invitation_revoked',
        label: OFFERING_LIFECYCLE_LABELS.invitation_revoked,
        activeAssignment: null,
        latestRevokedAssignment,
        latestInvitation,
        effectiveInvitationStatus,
        isReservationPending: false,
      };
    }
  }

  if (latestRevokedAssignment) {
    return {
      status: 'assignment_revoked',
      label: OFFERING_LIFECYCLE_LABELS.assignment_revoked,
      activeAssignment: null,
      latestRevokedAssignment,
      latestInvitation,
      effectiveInvitationStatus,
      isReservationPending: false,
    };
  }

  return {
    status: 'unassigned',
    label: OFFERING_LIFECYCLE_LABELS.unassigned,
    activeAssignment: null,
    latestRevokedAssignment: null,
    latestInvitation,
    effectiveInvitationStatus,
    isReservationPending: false,
  };
}


