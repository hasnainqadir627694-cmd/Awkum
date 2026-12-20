import { AdminUser, ProfileImageMetadata, isUserCR } from '../data/adminData';

export const MASTER_ADMIN_EMAIL_POLICY = 'hasnainbuilds724656@gmail.com';

export const ALLOWED_SOURCE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const ALLOWED_OUTPUT_MIME_TYPES = ['image/webp', 'image/jpeg'] as const;

export const MAX_SOURCE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_OPTIMIZED_IMAGE_BYTES = 512 * 1024; // 512 KB (matches Firestore rules ceiling)
export const TARGET_AVATAR_DIMENSION = 1024; // Up to 1024 x 1024 px crisp WebP
export const MIN_AVATAR_DIMENSION = 256;
export const HIGH_QUALITY_WEBP_QUALITIES = [0.92, 0.9, 0.86] as const;
export const PROFILE_IMAGES_CLOUDINARY_ROOT = 'awkum_classhub/profile_images';

export function computeAvatarOutputDimension(
  cropSide: number,
  maxDimension: number = TARGET_AVATAR_DIMENSION
): number {
  if (!Number.isFinite(cropSide) || cropSide <= 0) return maxDimension;
  return Math.min(maxDimension, Math.max(MIN_AVATAR_DIMENSION, Math.round(cropSide)));
}

export type AllowedSourceMimeType = (typeof ALLOWED_SOURCE_MIME_TYPES)[number];
export type AllowedOutputMimeType = (typeof ALLOWED_OUTPUT_MIME_TYPES)[number];

export type AvatarPortalContext =
  | 'student_portal'
  | 'teacher_portal'
  | 'cr_portal'
  | 'admin_portal';

export interface ProfileImageTarget {
  uid?: string;
  id?: string;
  email?: string;
  assignedClass?: string;
  subjectIds?: string[];
  role?: string;
  roles?: string[];
  teacherStatus?: string;
  assignedSubjects?: string[];
  assignedClasses?: string[];
  profileImage?: ProfileImageMetadata | null;
}

export interface TeacherScopeSubject {
  id?: string | null;
  name?: string | null;
  code?: string | null;
  assignedClass?: string | null;
  teacherUid?: string | null;
  teacherEmail?: string | null;
  status?: string | null;
}

export interface VisibilityDecision {
  allowed: boolean;
  reason:
    | 'owner'
    | 'admin'
    | 'teacher_scoped'
    | 'cr_scoped'
    | 'student_teacher_scoped'
    | 'denied_unauthenticated'
    | 'denied_suspended'
    | 'denied_student_to_student'
    | 'denied_revoked_staff'
    | 'denied_out_of_scope'
    | 'denied_invalid_target';
}

export interface FileValidationResult {
  valid: boolean;
  error?: string;
  detectedMime?: AllowedSourceMimeType;
}

const ALLOWED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);

export function normalizeClassKey(className?: string | null): string {
  return (className || '')
    .trim()
    .toLowerCase()
    .replace(/\bsection\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export function normalizeEmailKey(email?: string | null): string {
  return (email || '').trim().toLowerCase();
}

/**
 * Inspects file header magic bytes to reject disguised non-image files, SVGs, HTML,
 * or empty/corrupted buffers regardless of file extension or declared MIME type.
 */
export function detectImageMagicBytes(bytes: Uint8Array): AllowedSourceMimeType | null {
  if (!bytes || bytes.length < 12) return null;

  // Reject text-based XML / SVG / HTML payloads cleanly
  const asciiHead = String.fromCharCode(...Array.from(bytes.slice(0, Math.min(64, bytes.length))))
    .trimStart()
    .toLowerCase();
  if (
    asciiHead.startsWith('<svg') ||
    asciiHead.startsWith('<?xml') ||
    asciiHead.startsWith('<!doctype') ||
    asciiHead.startsWith('<html') ||
    asciiHead.startsWith('<script')
  ) {
    return null;
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Validates file extension, MIME type, size bounds, and optional binary magic bytes.
 */
export function validateProfileImageFileMeta(input: {
  name: string;
  type: string;
  size: number;
  bytes?: Uint8Array;
}): FileValidationResult {
  const cleanName = (input.name || '').trim();
  const ext = cleanName.includes('.') ? cleanName.split('.').pop()?.toLowerCase() || '' : '';
  const declaredType = (input.type || '').trim().toLowerCase();

  if (!input.size || input.size <= 0) {
    return {
      valid: false,
      error: 'The selected file is empty. Please choose a valid JPEG, PNG, or WebP photo.',
    };
  }

  if (input.size > MAX_SOURCE_IMAGE_BYTES) {
    return {
      valid: false,
      error: 'Image exceeds the 5 MB upload limit. Please select a smaller photo.',
    };
  }

  if (ext === 'svg' || declaredType === 'image/svg+xml' || declaredType.includes('html') || declaredType.includes('xml')) {
    return {
      valid: false,
      error: 'SVG, HTML, and vector script files are not permitted. Use JPEG, PNG, or WebP.',
    };
  }

  if (declaredType && !(ALLOWED_SOURCE_MIME_TYPES as readonly string[]).includes(declaredType)) {
    return {
      valid: false,
      error: 'Unsupported image format. Please choose a JPEG, PNG, or WebP photo.',
    };
  }

  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: 'Unsupported file extension. Only .jpg, .jpeg, .png, and .webp are accepted.',
    };
  }

  if (input.bytes) {
    const detected = detectImageMagicBytes(input.bytes);
    if (!detected) {
      return {
        valid: false,
        error: 'The file content does not appear to be a valid JPEG, PNG, or WebP image.',
      };
    }

    // Reject spoofed MIME mismatches when a non-compatible type was declared
    if (declaredType && declaredType !== detected && !(declaredType === 'image/jpg' && detected === 'image/jpeg')) {
      return {
        valid: false,
        error: 'Image file header does not match its declared file type.',
      };
    }

    return { valid: true, detectedMime: detected };
  }

  return {
    valid: true,
    detectedMime: (declaredType as AllowedSourceMimeType) || undefined,
  };
}

/**
 * Generates strict, non-traversable Cloudinary folder and publicId bound to auth UID and version.
 */
export function buildProfileImageCloudinaryTarget(
  authUid: string,
  version: number
): { folder: string; publicId: string; fullPublicId: string } {
  const cleanUid = (authUid || '').trim();
  if (
    !cleanUid ||
    cleanUid.includes('/') ||
    cleanUid.includes('..') ||
    cleanUid.includes('\\') ||
    !/^[a-zA-Z0-9_-]{3,128}$/.test(cleanUid)
  ) {
    throw new Error('Invalid authenticated UID for Cloudinary asset path.');
  }
  if (!Number.isFinite(version) || version <= 0) {
    throw new Error('Invalid profile image version.');
  }
  const safeVersion = Math.floor(version);
  const folder = `${PROFILE_IMAGES_CLOUDINARY_ROOT}/${cleanUid}`;
  const publicId = `avatar_${safeVersion}`;
  return {
    folder,
    publicId,
    fullPublicId: `${folder}/${publicId}`,
  };
}

export function isValidProfileImagePublicIdForUid(publicId: string, uid: string): boolean {
  const cleanPublicId = (publicId || '').trim();
  const cleanUid = (uid || '').trim();
  if (!cleanPublicId || !cleanUid || cleanUid.includes('/') || cleanUid.includes('..')) {
    return false;
  }
  const escapedUid = cleanUid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${PROFILE_IMAGES_CLOUDINARY_ROOT}/${escapedUid}/avatar_[0-9]+$`).test(
    cleanPublicId
  );
}

export function extractProfileImageOwnerUid(publicId?: string | null): string | null {
  if (!publicId) return null;
  const prefix = `${PROFILE_IMAGES_CLOUDINARY_ROOT}/`;
  if (!publicId.startsWith(prefix)) return null;
  const rest = publicId.slice(prefix.length);
  const parts = rest.split('/');
  if (parts.length !== 2 || !parts[0] || !/^avatar_[0-9]+$/.test(parts[1])) {
    return null;
  }
  return parts[0];
}

/**
 * Prevents stale delayed writes from overwriting newer profile image versions.
 */
export function isNextVersionValid(
  currentVersion: number | null | undefined,
  candidateVersion: number
): boolean {
  if (!Number.isFinite(candidateVersion) || candidateVersion <= 0) return false;
  if (currentVersion === null || currentVersion === undefined) return true;
  return candidateVersion > currentVersion;
}

export function isTargetTeacherProfile(target: ProfileImageTarget | null | undefined): boolean {
  if (!target) return false;
  return Boolean(
    target.role === 'teacher' ||
      (Array.isArray(target.roles) && target.roles.includes('teacher')) ||
      target.teacherStatus === 'active' ||
      target.teacherStatus === 'revoked'
  );
}

/**
 * Checks whether a student (or CR browsing Student Portal) is authorized to view
 * a specific teacher's profile photo based on active subject/class/schedule assignments.
 * Matches strictly via canonical teacher UID (falling back to email ONLY when teacherUid is absent).
 */
export function isStudentAuthorizedForTeacher(params: {
  viewer: Partial<AdminUser> | null | undefined;
  target: ProfileImageTarget | null | undefined;
  studentScopedSubjects?: TeacherScopeSubject[];
}): VisibilityDecision {
  const { viewer, target, studentScopedSubjects } = params;
  if (!viewer || !target) {
    return { allowed: false, reason: 'denied_invalid_target' };
  }
  if (!isTargetTeacherProfile(target)) {
    return { allowed: false, reason: 'denied_student_to_student' };
  }
  if (target.teacherStatus === 'revoked') {
    return { allowed: false, reason: 'denied_revoked_staff' };
  }

  const targetUid = (target.uid || '').trim();
  const targetEmail = normalizeEmailKey(target.email);
  const viewerClassKey = normalizeClassKey(viewer.assignedClass);

  const activeScoped = (studentScopedSubjects || []).filter(
    (s) =>
      !s.status ||
      !['archived', 'unassigned', 'revoked'].includes(s.status.toLowerCase())
  );

  const hasMatchingAssignment = activeScoped.some((subj) => {
    const subjTeacherUid = (subj.teacherUid || '').trim();
    const subjTeacherEmail = normalizeEmailKey(subj.teacherEmail);

    const teacherMatched = subjTeacherUid
      ? Boolean(targetUid && subjTeacherUid === targetUid)
      : Boolean(targetEmail && subjTeacherEmail && subjTeacherEmail === targetEmail);

    if (!teacherMatched) return false;

    const subjClassKey = normalizeClassKey(subj.assignedClass);
    if (!subjClassKey || subjClassKey === 'all' || subjClassKey === 'allclasses') {
      return true;
    }
    if (!viewerClassKey) {
      return true;
    }
    return (
      subjClassKey === viewerClassKey ||
      subjClassKey.includes(viewerClassKey) ||
      viewerClassKey.includes(subjClassKey)
    );
  });

  if (hasMatchingAssignment) {
    return { allowed: true, reason: 'student_teacher_scoped' };
  }

  return { allowed: false, reason: 'denied_out_of_scope' };
}

/**
 * Evaluates authoritative Staff-Only + Owner + Student-to-Assigned-Teacher visibility & scope rules.
 *
 * Policy matrix:
 * - Owner viewing own avatar: YES
 * - Other students: NO (always blocked, regardless of portal)
 * - Student Portal context: NEVER reveals any classmate's avatar even for CR users
 * - Student viewing actively assigned Teacher (same subject/class/schedule): YES
 * - Student viewing unrelated / out-of-scope / revoked Teacher: NO
 * - Master Admin: YES
 * - Active unrevoked Teacher: YES only when student falls within teacher's active subject/class scope
 * - Active unrevoked CR: YES in CR Portal only for students within CR's assigned class/section
 * - Revoked / unassigned / suspended staff: NO
 */
export function evaluateProfileImageVisibility(params: {
  viewer: Partial<AdminUser> | null | undefined;
  target: ProfileImageTarget | null | undefined;
  portalContext: AvatarPortalContext;
  teacherSubjects?: TeacherScopeSubject[];
  studentScopedSubjects?: TeacherScopeSubject[];
}): VisibilityDecision {
  const { viewer, target, portalContext, teacherSubjects, studentScopedSubjects } = params;

  if (!viewer || (!viewer.uid && !viewer.email && !viewer.id)) {
    return { allowed: false, reason: 'denied_unauthenticated' };
  }

  if (viewer.status === 'suspended') {
    return { allowed: false, reason: 'denied_suspended' };
  }

  if (!target || (!target.uid && !target.id && !target.email)) {
    return { allowed: false, reason: 'denied_invalid_target' };
  }

  // 1. Owner check — strictly anchored to authenticated UID when available
  const viewerUid = (viewer.uid || '').trim();
  const targetUid = (target.uid || '').trim();
  const isOwnerByUid = Boolean(viewerUid && targetUid && viewerUid === targetUid);
  const isOwnerById = Boolean(!viewerUid && viewer.id && target.id && viewer.id === target.id);
  const isOwnerByEmail = Boolean(
    !targetUid &&
      viewer.email &&
      target.email &&
      normalizeEmailKey(viewer.email) === normalizeEmailKey(target.email)
  );

  if (isOwnerByUid || isOwnerById || isOwnerByEmail) {
    return { allowed: true, reason: 'owner' };
  }

  // 2. Master Admin access
  const viewerEmail = normalizeEmailKey(viewer.email);
  const isMasterAdmin =
    viewer.role === 'master_admin' ||
    (Array.isArray(viewer.roles) && viewer.roles.includes('master_admin')) ||
    viewerEmail === MASTER_ADMIN_EMAIL_POLICY;

  if (isMasterAdmin) {
    return { allowed: true, reason: 'admin' };
  }

  // 3. Student Portal privacy & assigned teacher visibility
  if (portalContext === 'student_portal') {
    if (!isTargetTeacherProfile(target)) {
      return { allowed: false, reason: 'denied_student_to_student' };
    }
    return isStudentAuthorizedForTeacher({
      viewer,
      target,
      studentScopedSubjects,
    });
  }

  // 4. Teacher access: must be active & unrevoked AND scoped to student's class/subject
  const viewerIsTeacherRole =
    viewer.role === 'teacher' || (Array.isArray(viewer.roles) && viewer.roles.includes('teacher'));

  if (viewerIsTeacherRole) {
    if (viewer.teacherStatus !== 'active') {
      return { allowed: false, reason: 'denied_revoked_staff' };
    }

    if (portalContext !== 'teacher_portal') {
      return { allowed: false, reason: 'denied_out_of_scope' };
    }

    const targetClassKey = normalizeClassKey(target.assignedClass);
    const activeSubjects = (teacherSubjects || []).filter(
      (s) =>
        !s.status ||
        !['archived', 'unassigned'].includes(s.status.toLowerCase())
    );

    if (activeSubjects.length > 0) {
      const hasClassScope = activeSubjects.some((subj) => {
        const subjClassKey = normalizeClassKey(subj.assignedClass);
        if (!subjClassKey || subjClassKey === 'all') return true;
        if (!targetClassKey) return false;
        return (
          subjClassKey === targetClassKey ||
          subjClassKey.includes(targetClassKey) ||
          targetClassKey.includes(subjClassKey)
        );
      });

      const hasSubjectMatch =
        Array.isArray(target.subjectIds) &&
        target.subjectIds.some((sid) =>
          activeSubjects.some(
            (subj) =>
              subj.id === sid ||
              normalizeClassKey(subj.name) === normalizeClassKey(sid) ||
              normalizeClassKey(subj.code) === normalizeClassKey(sid)
          )
        );

      if (hasClassScope || hasSubjectMatch) {
        return { allowed: true, reason: 'teacher_scoped' };
      }

      return { allowed: false, reason: 'denied_out_of_scope' };
    }

    // Fallback if caller did not pass teacherSubjects list: require non-empty assignedSubjects
    // and matching assignedClasses if present on teacher profile.
    const assignedSubjects = Array.isArray(viewer.assignedSubjects) ? viewer.assignedSubjects : [];
    if (assignedSubjects.length === 0) {
      return { allowed: false, reason: 'denied_out_of_scope' };
    }

    const assignedClasses = Array.isArray(viewer.assignedClasses) ? viewer.assignedClasses : [];
    if (assignedClasses.length > 0 && targetClassKey) {
      const matchesTeacherClass = assignedClasses.some((cls) => {
        const key = normalizeClassKey(cls);
        return key === 'all' || key === targetClassKey || key.includes(targetClassKey) || targetClassKey.includes(key);
      });
      if (!matchesTeacherClass) {
        return { allowed: false, reason: 'denied_out_of_scope' };
      }
    }

    return { allowed: true, reason: 'teacher_scoped' };
  }

  // 5. CR access: must be active & unrevoked, in cr_portal, and strictly within assigned class/section
  const viewerHadRevokedCR = viewer.crStatus === 'revoked';
  const activeCR = isUserCR(viewer as AdminUser);

  if (viewerHadRevokedCR && !activeCR) {
    return { allowed: false, reason: 'denied_revoked_staff' };
  }

  if (activeCR) {
    if (portalContext !== 'cr_portal') {
      return { allowed: false, reason: 'denied_out_of_scope' };
    }

    const crClassKey = normalizeClassKey(viewer.assignedClass);
    const targetClassKey = normalizeClassKey(target.assignedClass);

    if (!crClassKey || !targetClassKey) {
      return { allowed: false, reason: 'denied_out_of_scope' };
    }

    if (crClassKey === targetClassKey) {
      return { allowed: true, reason: 'cr_scoped' };
    }

    return { allowed: false, reason: 'denied_out_of_scope' };
  }

  // 6. Plain student / everyone else viewing another user
  return { allowed: false, reason: 'denied_student_to_student' };
}

export function canViewerSeeStudentProfileImage(params: {
  viewer: Partial<AdminUser> | null | undefined;
  target: ProfileImageTarget | null | undefined;
  portalContext: AvatarPortalContext;
  teacherSubjects?: TeacherScopeSubject[];
  studentScopedSubjects?: TeacherScopeSubject[];
}): boolean {
  return evaluateProfileImageVisibility(params).allowed;
}
