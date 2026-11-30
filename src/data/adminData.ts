export type UserRole = 'master_admin' | 'teacher' | 'cr' | 'gr' | 'student';
export type UserStatus = 'active' | 'pending' | 'suspended';
export type StudentGender = 'male' | 'female';
export type RepresentativeRoleType = 'cr' | 'gr';
export type AnnouncementGenderTarget = 'all' | 'male' | 'female';

export function parseExplicitStudentGender(value?: unknown): StudentGender | null {
  const clean = String(value || '').trim().toLowerCase();
  if (clean === 'male' || clean === 'm' || clean === 'boy' || clean === 'boys') return 'male';
  if (clean === 'female' || clean === 'f' || clean === 'girl' || clean === 'girls') return 'female';
  return null;
}

export function normalizeStudentGender(
  value?: unknown,
  fallback: StudentGender = 'male'
): StudentGender {
  return parseExplicitStudentGender(value) ?? fallback;
}

export interface ProfileImageMetadata {
  publicId: string;
  assetId: string;
  version: number;
  cloudinaryVersion?: number;
  format: 'webp' | 'jpg' | 'jpeg' | 'png';
  bytes: number;
  storageProvider: 'cloudinary';
  updatedAt: string;
}

export type AcademicEntityStatus = 'Active' | 'Inactive' | 'Archived';
export type RegistrationStatus = 'open' | 'closed';

export interface AcademicClass {
  id: string;
  name: string;
  fullName?: string;
  classCode?: string;
  academicSession?: string;
  description?: string;
  status: AcademicEntityStatus;
  registrationStatus: RegistrationStatus;
  createdAt?: string;
  createdBy?: string;
  updatedAt?: string;
  updatedBy?: string;
  archivedAt?: string | null;
  archivedBy?: string | null;
  sectionsCount?: number;
  activeSectionsCount?: number;
  openSectionsCount?: number;
  enrolledStudentsCount?: number;
  offeringsCount?: number;
}

export interface AcademicSection {
  id: string;
  classId: string;
  className: string;
  academicSession?: string;
  name: string;
  sectionCode?: string;
  label: string;
  status: AcademicEntityStatus;
  registrationStatus: RegistrationStatus;
  assignedCRUid?: string | null;
  assignedCRName?: string | null;
  assignedCREmail?: string | null;
  assignedGRUid?: string | null;
  assignedGRName?: string | null;
  assignedGREmail?: string | null;
  createdAt?: string;
  createdBy?: string;
  updatedAt?: string;
  updatedBy?: string;
  archivedAt?: string | null;
  archivedBy?: string | null;
  enrolledStudentsCount?: number;
  offeringsCount?: number;
}

export interface SubjectCatalogItem {
  id: string;
  name: string;
  code: string;
  creditHours: number;
  description?: string;
  status: AcademicEntityStatus;
  createdAt?: string;
  createdBy?: string;
  updatedAt?: string;
  updatedBy?: string;
  archivedAt?: string | null;
  archivedBy?: string | null;
  activeOfferingsCount?: number;
  totalOfferingsCount?: number;
}

export type StudentEnrollmentStatus = 'active' | 'pending' | 'transferred' | 'inactive';

export interface StudentEnrollment {
  id: string;
  studentUid: string;
  studentEmail: string;
  studentName: string;
  studentId?: string;
  gender?: StudentGender;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  academicSession?: string;
  status: StudentEnrollmentStatus;
  registrationStatus: 'approved' | 'pending';
  enrolledAt: string;
  approvedAt?: string | null;
  approvedBy?: string | null;
  transferredAt?: string | null;
  transferredBy?: string | null;
  previousEnrollmentId?: string | null;
  transferReason?: string | null;
  updatedAt?: string;
}

export interface AdminUser {
  id: string;
  uid?: string; // Verified Firebase Authentication UID
  name: string;
  email: string;
  studentId?: string;
  gender?: StudentGender;
  role: UserRole;
  roles?: UserRole[]; // Supports combined roles: ['student', 'cr'] or ['student', 'gr']
  isCR?: boolean;
  crStatus?: 'active' | 'revoked' | 'none';
  isGR?: boolean;
  grStatus?: 'active' | 'revoked' | 'none';
  status: UserStatus;
  registeredDate: string;
  registeredAt?: string;
  lastLogin?: string;
  lastLoginAt?: string;
  loginCount?: number;
  lastLoginMethod?: 'email' | 'teacher_invite' | 'session';
  avatarUrl?: string;
  profileImage?: ProfileImageMetadata | null;
  assignedSubjects?: string[]; // e.g. ['PF Theory', 'PF Lab']
  assignedClasses?: string[]; // e.g. ['BSSE 1A'] for teacher storage rule scope checks
  assignedClass?: string; // e.g. 'BSCS 3A'
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  enrollmentId?: string;
  academicSession?: string;
  phone?: string;
  whatsappNumber?: string;
  department?: string;
  fatherName?: string;
  semester?: string;
  crAssignedAt?: string;
  crAssignedBy?: string;
  crRevokedAt?: string;
  crRevocationReason?: string;
  crAcknowledged?: boolean;
  grAssignedAt?: string;
  grAssignedBy?: string;
  grRevokedAt?: string;
  grRevocationReason?: string;
  grAcknowledged?: boolean;
  teacherStatus?: 'active' | 'registration_pending_verification' | 'revoked' | 'none';
  teacherAssignedAt?: string;
  teacherAssignedBy?: string;
  teacherRevokedAt?: string;
  teacherRevokedBy?: string;
  teacherRevocationReason?: string;
  teacherRevocationSubject?: string;
  subjectAccessStatus?: 'active' | 'revoked' | 'none';
  lastSubjectRevokedAt?: string;
  lastSubjectRevokedBy?: string;
  lastSubjectRevocationReason?: string;
  lastRevokedSubjectName?: string;
  lastReactivatedAssignmentId?: string | null;
  lastReactivatedSubjectId?: string | null;
  lastReactivatedSubjectName?: string | null;
  lastReactivatedAt?: string | null;
  pendingInvitationId?: string | null;
  pendingSubjectId?: string | null;
  isFirebaseUser?: boolean;
  emailVerified?: boolean;
  verifiedAt?: string;
}

export interface UserAggregateStats {
  totalAccounts: number;
  verifiedAccounts: number;
  unverifiedAccounts: number;
  studentCount: number;
  crCount: number;
  grCount?: number;
  teacherCount: number;
  adminCount: number;
  lastReconciledAt: string;
}

export function isUserCR(user: AdminUser | null | undefined): boolean {
  if (!user) return false;
  // Teachers (active or revoked) and Master Admin are strictly never evaluated as Class Representatives
  if (
    user.role === 'teacher' ||
    user.teacherStatus === 'active' ||
    user.teacherStatus === 'revoked' ||
    user.role === 'master_admin'
  ) {
    return false;
  }
  // An account is strictly ONLY a CR if their crStatus is explicitly 'active'
  if (user.crStatus !== 'active') return false;
  return user.role === 'cr' || !!user.isCR || (user.roles?.includes('cr') ?? false);
}

export function isUserGR(user: AdminUser | null | undefined): boolean {
  if (!user) return false;
  if (
    user.role === 'teacher' ||
    user.teacherStatus === 'active' ||
    user.teacherStatus === 'revoked' ||
    user.role === 'master_admin'
  ) {
    return false;
  }
  if (user.grStatus !== 'active') return false;
  return user.role === 'gr' || !!user.isGR || (user.roles?.includes('gr') ?? false);
}

export function isUserRepresentative(user: AdminUser | null | undefined): boolean {
  return isUserCR(user) || isUserGR(user);
}

export function getUserRepresentativeType(
  user: AdminUser | null | undefined
): RepresentativeRoleType | null {
  if (isUserGR(user)) return 'gr';
  if (isUserCR(user)) return 'cr';
  return null;
}

export function getRepresentativeGenderScope(repType: RepresentativeRoleType): StudentGender {
  return repType === 'gr' ? 'female' : 'male';
}

export interface ClassSection {
  id: string;
  class: string; // e.g. 'BSCS'
  section: string; // e.g. '3A'
  classId?: string;
  sectionId?: string;
  academicSession?: string;
  registrationStatus?: RegistrationStatus;
  totalStudents: number;
  assignedCR: string | null; // e.g. 'Hamza Malik'
  assignedCREmail?: string;
  assignedCRUid?: string | null;
  assignedGR?: string | null;
  assignedGREmail?: string;
  assignedGRUid?: string | null;
  status: 'Active' | 'Inactive' | 'Archived';
  isArchived?: boolean;
  archivedAt?: string;
  archivedBy?: string;
}

export interface SubjectConfig {
  id: string;
  catalogSubjectId?: string;
  name: string;
  code: string;
  assignedTeacher: string | null;
  assignedTeacherId?: string | null;
  assignedTeacherEmail?: string | null;
  teacherEmail?: string | null;
  teacherUid?: string | null;
  teacherWhatsappNumber?: string | null;
  sectionSubjectOfferingId?: string;
  status: 'Assigned' | 'Unassigned' | 'Archived';
  offeringStatus?: 'active' | 'inactive' | 'archived';
  creditHours: number;
  assignedClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  academicSession?: string;
  institutionId?: string;
  institutionName?: string;
  description?: string;
  isActive?: boolean;
  isArchived?: boolean;
  archivedAt?: string;
  archivedBy?: string;
  teacherAssignedAt?: string | null;
  assignmentId?: string | null;
  lastConfirmedActiveAt?: string | null;
  invitationId?: string | null;
  invitationCode?: string | null;
  invitationStatus?: 'active' | 'awaiting_teacher' | 'claimed' | 'revoked' | 'expired' | null;
}

export interface InvitationRedemptionRecord {
  teacherUid: string;
  teacherEmail: string;
  teacherName?: string;
  teacherWhatsappNumber?: string | null;
  assignmentId: string;
  sectionSubjectOfferingId?: string;
  assignedClass?: string;
  classId?: string;
  sectionId?: string;
  redeemedAt: string;
}

export interface SubjectInvitation {
  id: string; // e.g. "inv_subj_pf_xxx"
  subjectId: string;
  sectionSubjectOfferingId?: string;
  catalogSubjectId?: string | null;
  subjectName: string;
  subjectCode?: string;
  assignedClass?: string;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  academicSession?: string | null;
  institutionId?: string;
  institutionName?: string;
  creditHours?: number;
  invitationCode: string; // e.g. "PF-X7K9Q2"
  invitationCodeHash?: string; // SHA-256 hash of normalized invitationCode
  invitationPasswordHash?: string; // Salted scrypt hash (never plaintext in Firestore)
  invitationPassword?: string; // Returned ONLY once at creation response; never persisted in Firestore
  passwordHash?: string; // Legacy SHA-256 hash fallback for pre-upgrade records
  status:
    | 'available'
    | 'active'
    | 'reserved'
    | 'registration_pending_verification'
    | 'claimed'
    | 'revoked'
    | 'expired';
  boundTeacherEmail?: string | null;
  maxUses?: number;
  usedCount?: number;
  remainingUses?: number;
  redemptions?: InvitationRedemptionRecord[];
  teacherUid?: string;
  teacherName?: string;
  teacherEmail?: string;
  teacherWhatsappNumber?: string | null;
  createdAt: string;
  createdBy: string;
  updatedAt?: string | null;
  redeemedAt?: string | null;
  claimedAt?: string | null;
  claimedByEmail?: string | null;
  claimedByName?: string | null;
  claimedByUid?: string | null;
  claimedByWhatsApp?: string | null;
  reservedAt?: string | null;
  reservedExpiresAt?: string | null;
  reservedForEmail?: string | null;
  reservedForUid?: string | null;
  revokedAt?: string | null;
  revokedBy?: string | null;
  revocationReason?: string | null;
  expiresAt?: string | null;
}

export interface SubjectTeacherAssignment {
  id: string; // e.g. "sta_subj_pf_uid123"
  subjectId: string;
  sectionSubjectOfferingId?: string;
  catalogSubjectId?: string | null;
  subjectName: string;
  subjectCode: string;
  assignedClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  academicSession?: string;
  institutionId?: string;
  institutionName?: string;
  creditHours?: number;
  invitationId?: string;
  invitationCode?: string;
  teacherUid: string;
  teacherEmail: string;
  teacherName: string;
  teacherWhatsappNumber?: string | null;
  status: 'active' | 'revoked';
  assignedBy: string;
  assignedAt: string;
  revokedBy?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
  reactivatedBy?: string | null;
  reactivatedByUid?: string | null;
  reactivatedAt?: string | null;
  reactivationReason?: string | null;
  lastConfirmedActiveAt?: string | null;
}

export interface AuditLogItem {
  id: string;
  action: string;
  performedBy: string;
  details: string;
  timestamp: string;
  category: 'role' | 'user' | 'branding' | 'academic' | 'security';
  status: 'success' | 'warning' | 'error';
}

export type AnnouncementRoleTarget = 'student' | 'cr' | 'gr' | 'teacher';
export type AnnouncementAuthorRole = 'admin' | 'teacher' | 'cr' | 'gr';
export type TeacherAudienceMode = 'enrolled_students' | 'students_and_cr' | 'cr_and_gr_only' | 'cr_only' | 'gr_only';

export interface PwaNotificationPreferences {
  enabled: boolean;
  announcements: boolean;
  cancellations: boolean;
  assignments: boolean;
  marks: boolean;
  scheduleReminders?: boolean;
  attendance?: boolean;
}

export interface AnnouncementItem {
  id: string;
  title: string;
  message: string;
  targetAudience: 'all' | 'students' | 'teachers' | 'crs' | 'grs';
  postedBy: string;
  date: string;
  urgent?: boolean;
  authorUid?: string;
  authorName?: string;
  authorEmail?: string;
  authorRole?: AnnouncementAuthorRole;
  audienceRoles?: AnnouncementRoleTarget[];
  targetGender?: AnnouncementGenderTarget;
  teacherAudienceMode?: TeacherAudienceMode;
  pinPriority?: 'cr_top' | 'normal';
  scope?: 'institution' | 'class' | 'subject';
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  targetClass?: string | null;
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  assignmentId?: string | null;
  category?: string;
  priority?: 'normal' | 'important' | 'urgent';
  status?: 'published' | 'withdrawn';
  createdAtMs?: number;
}

export interface BrandingConfig {
  logoUrl: string;
  pwaIconUrl?: string;
  pwaIcon192Url?: string;
  pwaIcon512Url?: string;
  pwaIconMaskable512Url?: string;
  pwaAppleTouchIconUrl?: string;
  pwaIconBackground?: string;
  pwaIconSafeScale?: number;
  bottomImageUrl: string;
  bottomImageEnabled?: boolean;
  bottomImageScale?: number;
  bgImageUrl?: string;
  bgImageEnabled?: boolean;
  bgImageScale?: number;
  lastUpdated: string;
  updatedBy: string;
  version: number;
  previousLogoUrl?: string;
  previousPwaIconUrl?: string;
  previousPwaIcon192Url?: string;
  previousPwaIcon512Url?: string;
  previousPwaIconMaskable512Url?: string;
  previousPwaAppleTouchIconUrl?: string;
  previousPwaIconBackground?: string;
  previousPwaIconSafeScale?: number;
  previousBottomImageUrl?: string;
  previousBottomImageEnabled?: boolean;
  previousBottomImageScale?: number;
  previousBgImageUrl?: string;
  previousBgImageEnabled?: boolean;
  previousBgImageScale?: number;
}

export const DEFAULT_BRANDING: BrandingConfig = {
  logoUrl: '/favicon.png',
  pwaIconUrl: '/pwa-512x512.png',
  pwaIcon192Url: '',
  pwaIcon512Url: '',
  pwaIconMaskable512Url: '',
  pwaAppleTouchIconUrl: '',
  pwaIconBackground: 'auto',
  pwaIconSafeScale: 62,
  bottomImageUrl: '/images/awkum-campus-building.jpg',
  bottomImageEnabled: true,
  bottomImageScale: 100,
  bgImageUrl: '',
  bgImageEnabled: false,
  bgImageScale: 100,
  lastUpdated: 'Oct 24, 2026',
  updatedBy: 'System',
  version: 1,
};

// Official Subjects Catalog (Purely empty baseline - Master Admin dynamically configures subjects)
export const OFFICIAL_SUBJECTS: readonly string[] = [];

// Initial Classes & Sections (Purely empty baseline - Master Admin dynamically configures classes)
export const INITIAL_CLASSES: ClassSection[] = [];

// Initial Subject Management Data (Purely empty baseline - Master Admin dynamically configures curriculum)
export const INITIAL_SUBJECTS: SubjectConfig[] = [];

// Initial Users List (Clean, born new with master admin)
export const INITIAL_USERS: AdminUser[] = [
  {
    id: 'u-admin-1',
    name: 'Hasnain Qadir',
    email: 'hasnainbuilds724656@gmail.com',
    role: 'master_admin',
    status: 'active',
    registeredDate: 'Oct 01, 2026',
    department: 'Central Administration / IT Directorate',
  },
];

// Initial Audit Logs (Empty - born fresh)
export const INITIAL_AUDIT_LOGS: AuditLogItem[] = [];

// Initial Announcements (Empty - born fresh)
export const INITIAL_ANNOUNCEMENTS: AnnouncementItem[] = [];
