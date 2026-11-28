/**
 * Pure Policy Engine for AWKUM ClassHub Live Multi-Portal Announcements
 *
 * Enforces:
 * - Strict RBAC authoring rules (Master Admin, Teacher, CR, GR only — never Students)
 * - Audience resolution for Teacher ('enrolled_students' in authorized class/section; preserves legacy CR/GR-only read isolation)
 * - Multi-role + optional Class/Section targeting for Master Admin
 * - CR announcements pinned at the TOP for Student views
 * - Sequential newest-first queue for online & returning offline users
 * - Mandatory 7-second read-gate countdown math
 * - Clear sender attribution labels ("Announced by <Name> · <Role> · <Scope>")
 */

import type {
  AdminUser,
  AnnouncementAuthorRole,
  AnnouncementGenderTarget,
  AnnouncementItem,
  AnnouncementRoleTarget,
  StudentGender,
  SubjectConfig,
  TeacherAudienceMode,
} from '../data/adminData';
import { doesStudentContentBelongToSection } from './multiSubjectTeachingPolicy';

export const ANNOUNCEMENT_READ_GATE_SECONDS = 7;

export type AnnouncementViewerPortalContext = 'student' | 'cr' | 'gr' | 'teacher' | 'admin';

export interface AnnouncementViewerContext {
  uid?: string;
  email?: string;
  role?: string;
  roles?: string[];
  gender?: StudentGender | string;
  isCR?: boolean;
  crStatus?: string;
  isGR?: boolean;
  grStatus?: string;
  teacherStatus?: string;
  portalContext: AnnouncementViewerPortalContext;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  assignedClass?: string;
  assignedSubjects?: SubjectConfig[];
}

export function normalizeAnnouncementAuthorRole(role?: string | null): AnnouncementAuthorRole {
  const clean = String(role || '').trim().toLowerCase();
  if (clean === 'gr') return 'gr';
  if (clean === 'cr') return 'cr';
  if (clean === 'teacher') return 'teacher';
  return 'admin';
}

export function normalizeAnnouncementGenderTarget(
  targetGender?: string | null
): AnnouncementGenderTarget {
  const clean = String(targetGender || '').trim().toLowerCase();
  if (clean === 'male' || clean === 'boys') return 'male';
  if (clean === 'female' || clean === 'girls') return 'female';
  return 'all';
}

export function canRolePublishAnnouncement(
  role?: string | null,
  roles?: string[] | null
): boolean {
  const clean = String(role || '').trim().toLowerCase();
  if (
    clean === 'master_admin' ||
    clean === 'admin' ||
    clean === 'teacher' ||
    clean === 'cr' ||
    clean === 'gr'
  ) {
    return true;
  }
  if (Array.isArray(roles)) {
    return roles.some((r) => {
      const normalized = String(r || '').trim().toLowerCase();
      return (
        normalized === 'master_admin' ||
        normalized === 'admin' ||
        normalized === 'teacher' ||
        normalized === 'cr' ||
        normalized === 'gr'
      );
    });
  }
  return false;
}

export function resolveTeacherAudienceRoles(mode?: TeacherAudienceMode | null): AnnouncementRoleTarget[] {
  if (mode === 'cr_only') return ['cr'];
  if (mode === 'gr_only') return ['gr'];
  if (mode === 'cr_and_gr_only') return ['cr', 'gr'];
  // Confirmed policy: Teacher announcements target students enrolled in their authorized class/section.
  // A CR or GR receives the announcement when they are also an enrolled student in that section.
  return ['student'];
}

export function deriveLegacyAudienceRoles(
  targetAudience?: string | null,
  authorRole?: string | null
): AnnouncementRoleTarget[] {
  const cleanAuthor = normalizeAnnouncementAuthorRole(authorRole);
  const cleanTarget = String(targetAudience || '').trim().toLowerCase();

  if (cleanAuthor === 'teacher') {
    if (cleanTarget === 'crs') return ['cr'];
    if (cleanTarget === 'grs') return ['gr'];
    return ['student'];
  }

  if (cleanTarget === 'teachers') return ['teacher'];
  if (cleanTarget === 'crs') return ['cr'];
  if (cleanTarget === 'grs') return ['gr'];
  if (cleanTarget === 'students') {
    return cleanAuthor === 'admin' ? ['student'] : ['student', 'cr', 'gr'];
  }
  if (cleanTarget === 'all') return ['student', 'cr', 'gr', 'teacher'];

  if (cleanAuthor === 'cr' || cleanAuthor === 'gr') return ['student', 'cr', 'gr'];
  return ['student', 'cr', 'gr', 'teacher'];
}

export function resolveAnnouncementAudienceRoles(
  announcement: Partial<AnnouncementItem>
): AnnouncementRoleTarget[] {
  const authorRole = normalizeAnnouncementAuthorRole(announcement.authorRole);
  if (Array.isArray(announcement.audienceRoles) && announcement.audienceRoles.length > 0) {
    const valid = announcement.audienceRoles
      .map((r) => String(r).trim().toLowerCase())
      .filter(
        (r): r is AnnouncementRoleTarget =>
          r === 'student' || r === 'cr' || r === 'gr' || r === 'teacher'
      );
    if (valid.length > 0) {
      const unique = Array.from(new Set(valid));
      if (authorRole === 'teacher') {
        if (unique.includes('student')) {
          return ['student'];
        }
        const repOnly = unique.filter((r): r is AnnouncementRoleTarget => r === 'cr' || r === 'gr');
        return repOnly.length > 0 ? repOnly : ['student'];
      }
      return unique;
    }
  }
  if (announcement.teacherAudienceMode) {
    return resolveTeacherAudienceRoles(announcement.teacherAudienceMode);
  }
  return deriveLegacyAudienceRoles(announcement.targetAudience, announcement.authorRole);
}

export function summarizeAudienceTargets(roles: AnnouncementRoleTarget[]): AnnouncementItem['targetAudience'] {
  const unique = Array.from(new Set(roles));
  if (unique.length === 1) {
    if (unique[0] === 'teacher') return 'teachers';
    if (unique[0] === 'cr') return 'crs';
    if (unique[0] === 'gr') return 'grs';
    return 'students';
  }
  if (unique.includes('teacher') && (unique.includes('student') || unique.includes('cr') || unique.includes('gr'))) {
    return 'all';
  }
  if (unique.includes('student') && !unique.includes('teacher')) {
    return 'students';
  }
  if (unique.includes('cr') && unique.includes('gr') && !unique.includes('student') && !unique.includes('teacher')) {
    return 'crs';
  }
  return 'all';
}

export function isCRAnnouncement(announcement: Partial<AnnouncementItem>): boolean {
  const authorRole = normalizeAnnouncementAuthorRole(announcement.authorRole);
  return (
    announcement.pinPriority === 'cr_top' ||
    authorRole === 'cr' ||
    authorRole === 'gr'
  );
}

function cleanKey(value?: string | null): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeCompactKey(value?: string | null): string {
  return cleanKey(value).replace(/[^a-z0-9]/g, '');
}

function matchesClassOrSectionScope(
  announcement: Partial<AnnouncementItem>,
  target: {
    classId?: string | null;
    className?: string | null;
    sectionId?: string | null;
    sectionName?: string | null;
    assignedClass?: string | null;
  }
): boolean {
  const annClassId = cleanKey(announcement.classId);
  const annClassName = cleanKey(announcement.className);
  const annSectionId = cleanKey(announcement.sectionId);
  const annSectionName = cleanKey(announcement.sectionName);
  const annTargetClass = cleanKey(announcement.targetClass);

  const hasSectionScope = Boolean(annSectionId || annSectionName || annTargetClass);
  const hasClassScope = Boolean(annClassId || annClassName);

  // Institution-wide (no class or section filter) matches everyone matching the role
  if (!hasSectionScope && !hasClassScope) {
    return true;
  }

  // If section-level scope is specified, verify exact section match
  if (annSectionId || annTargetClass) {
    if (
      doesStudentContentBelongToSection(
        {
          classId: announcement.classId || undefined,
          className: announcement.className || undefined,
          sectionId: announcement.sectionId || undefined,
          sectionName: announcement.sectionName || undefined,
          targetClass: announcement.targetClass || undefined,
        },
        [],
        {
          classId: target.classId || undefined,
          className: target.className || undefined,
          sectionId: target.sectionId || undefined,
          sectionName: target.sectionName || undefined,
          assignedClass: target.assignedClass || undefined,
        },
        { allowInstitutionWide: false }
      )
    ) {
      return true;
    }
    // If sectionId was explicitly set and didn't match, do not fall back to class-only
    if (annSectionId) return false;
  }

  // Class-level scope (e.g. Master Admin filtered to BSSE without choosing a specific section)
  if (hasClassScope && !annSectionId && !annSectionName) {
    if (annClassId && target.classId && cleanKey(target.classId) === annClassId) {
      return true;
    }
    if (annClassName) {
      const targetClassName = cleanKey(target.className);
      const targetAssigned = cleanKey(target.assignedClass);
      if (targetClassName && targetClassName === annClassName) return true;
      if (targetAssigned && targetAssigned.startsWith(annClassName)) return true;
      if (
        targetAssigned &&
        normalizeCompactKey(targetAssigned).startsWith(normalizeCompactKey(annClassName))
      ) {
        return true;
      }
    }
    return false;
  }

  // Section name fallback when class matches
  if (annSectionName) {
    const classMatches =
      !hasClassScope ||
      (annClassId && target.classId && cleanKey(target.classId) === annClassId) ||
      (annClassName && target.className && cleanKey(target.className) === annClassName);
    const secMatches =
      target.sectionName && cleanKey(target.sectionName) === annSectionName;
    if (classMatches && secMatches) return true;
  }

  return false;
}

export function isViewerActiveCR(viewer: AnnouncementViewerContext | Partial<AdminUser>): boolean {
  const roles = Array.isArray(viewer.roles) ? viewer.roles.map((r) => String(r).toLowerCase()) : [];
  const role = String(viewer.role || '').toLowerCase();
  const crStatus = String(viewer.crStatus || '').toLowerCase();
  if (crStatus === 'revoked') return false;
  return Boolean(viewer.isCR || crStatus === 'active' || role === 'cr' || roles.includes('cr'));
}

export function isViewerActiveGR(viewer: AnnouncementViewerContext | Partial<AdminUser>): boolean {
  const roles = Array.isArray(viewer.roles) ? viewer.roles.map((r) => String(r).toLowerCase()) : [];
  const role = String(viewer.role || '').toLowerCase();
  const grStatus = String(viewer.grStatus || '').toLowerCase();
  if (grStatus === 'revoked') return false;
  return Boolean(viewer.isGR || grStatus === 'active' || role === 'gr' || roles.includes('gr'));
}

function doesViewerMatchAnnouncementGender(
  announcement: Partial<AnnouncementItem>,
  viewer: AnnouncementViewerContext
): boolean {
  const targetGender = normalizeAnnouncementGenderTarget(announcement.targetGender);
  if (targetGender === 'all') return true;
  // Authors always see their own announcements in their portal feed
  if (
    viewer.uid &&
    announcement.authorUid &&
    cleanKey(viewer.uid) === cleanKey(announcement.authorUid)
  ) {
    return true;
  }
  const viewerGender = String(viewer.gender || '').trim().toLowerCase() === 'female' ? 'female' : 'male';
  return viewerGender === targetGender;
}

export function isAnnouncementTargetedToViewer(
  announcement: Partial<AnnouncementItem>,
  viewer: AnnouncementViewerContext,
  enrolledSubjects: SubjectConfig[] = []
): boolean {
  if (!announcement || announcement.status === 'withdrawn') return false;

  if (viewer.portalContext === 'admin') {
    return true;
  }

  const audienceRoles = resolveAnnouncementAudienceRoles(announcement);
  const authorRole = normalizeAnnouncementAuthorRole(announcement.authorRole);
  const viewerPrimaryRole = String(viewer.role || '').trim().toLowerCase();
  const viewerRoles = Array.isArray(viewer.roles)
    ? viewer.roles.map((r) => String(r || '').trim().toLowerCase())
    : [];
  const viewerIsCR = isViewerActiveCR(viewer);
  const viewerIsGR = isViewerActiveGR(viewer);

  // 1. TEACHER PORTAL VIEWER
  if (viewer.portalContext === 'teacher') {
    if (!audienceRoles.includes('teacher')) return false;

    const annHasClassOrSection = Boolean(
      announcement.classId || announcement.className || announcement.sectionId || announcement.sectionName || announcement.targetClass
    );
    if (!annHasClassOrSection) return true;

    const subjects = viewer.assignedSubjects || enrolledSubjects || [];
    if (subjects.length === 0) return false;

    return subjects.some((subj) =>
      matchesClassOrSectionScope(announcement, {
        classId: subj.classId,
        className: subj.className,
        sectionId: subj.sectionId,
        sectionName: subj.sectionName,
        assignedClass: subj.assignedClass,
      })
    );
  }

  // 2. CR / GR WORKSPACE VIEWER
  if (viewer.portalContext === 'cr' || viewer.portalContext === 'gr') {
    const repRole: 'cr' | 'gr' = viewer.portalContext === 'gr' || (viewerIsGR && !viewerIsCR) ? 'gr' : 'cr';
    const targetsRep = audienceRoles.includes(repRole);
    // A CR or GR who is also an enrolled student in the section sees teacher enrolled-student notices
    const viewerIsEnrolledStudent =
      viewerRoles.includes('student') || viewerPrimaryRole === 'student' || viewerIsCR || viewerIsGR;
    const isTeacherEnrolledStudentNotice =
      authorRole === 'teacher' &&
      audienceRoles.includes('student') &&
      viewerIsEnrolledStudent;

    const isOwnClassRepBroadcast =
      (authorRole === 'cr' || authorRole === 'gr') &&
      matchesClassOrSectionScope(announcement, {
        classId: viewer.classId,
        className: viewer.className,
        sectionId: viewer.sectionId,
        sectionName: viewer.sectionName,
        assignedClass: viewer.assignedClass,
      });

    if (!targetsRep && !isOwnClassRepBroadcast && !isTeacherEnrolledStudentNotice) return false;

    if (isOwnClassRepBroadcast) {
      return doesViewerMatchAnnouncementGender(announcement, {
        ...viewer,
        gender: viewer.gender || (repRole === 'gr' ? 'female' : 'male'),
      });
    }

    const scopeOk = matchesClassOrSectionScope(announcement, {
      classId: viewer.classId,
      className: viewer.className,
      sectionId: viewer.sectionId,
      sectionName: viewer.sectionName,
      assignedClass: viewer.assignedClass,
    });
    if (!scopeOk) return false;

    return doesViewerMatchAnnouncementGender(announcement, {
      ...viewer,
      gender: viewer.gender || (repRole === 'gr' ? 'female' : 'male'),
    });
  }

  // 3. STUDENT PORTAL VIEWER (includes dual-role Student+CR and Student+GR users switching to Student Portal)
  const targetsStudents = audienceRoles.includes('student');
  const targetsCR = audienceRoles.includes('cr');
  const targetsGR = audienceRoles.includes('gr');
  const targetsRepOnly = (targetsCR || targetsGR) && !targetsStudents;

  if (targetsRepOnly) {
    // Strictly block regular students from seeing legacy CR-only / GR-only notices
    const allowedAsCR = targetsCR && viewerIsCR;
    const allowedAsGR = targetsGR && viewerIsGR;
    if (!allowedAsCR && !allowedAsGR) return false;
  } else if (!targetsStudents) {
    // e.g. Teacher-only announcement from Admin
    return false;
  } else if (authorRole === 'admin') {
    // Admin 'Students' selection targets regular students; active CR/GR only match when 'cr'/'gr' is also selected
    if (viewerIsCR && !targetsCR && !(viewerIsGR && targetsGR)) return false;
    if (viewerIsGR && !targetsGR && !(viewerIsCR && targetsCR)) return false;
  }

  // Optional gender filter (Whole Section vs Boys Only vs Girls Only)
  if (!doesViewerMatchAnnouncementGender(announcement, viewer)) {
    return false;
  }

  // Scope check for section/class/subject
  const matchesSection = matchesClassOrSectionScope(announcement, {
    classId: viewer.classId,
    className: viewer.className,
    sectionId: viewer.sectionId,
    sectionName: viewer.sectionName,
    assignedClass: viewer.assignedClass,
  });

  if (!matchesSection) return false;

  if (
    authorRole === 'teacher' &&
    announcement.subjectId &&
    enrolledSubjects.length > 0 &&
    !announcement.sectionId &&
    !announcement.targetClass
  ) {
    const annSubjId = cleanKey(announcement.subjectId);
    const annSubjName = cleanKey(announcement.subjectName);
    return enrolledSubjects.some(
      (s) =>
        cleanKey(s.id) === annSubjId ||
        (annSubjName && cleanKey(s.name) === annSubjName)
    );
  }

  return true;
}

export function getAnnouncementTimestampMs(announcement: Partial<AnnouncementItem>): number {
  if (typeof announcement.createdAtMs === 'number' && Number.isFinite(announcement.createdAtMs)) {
    return announcement.createdAtMs;
  }
  const parsed = Date.parse(String(announcement.date || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Display ordering for Student Home & All Announcements Hub:
 * 1. CR announcements pinned at the TOP
 * 2. Newest createdAtMs descending
 * 3. Urgent first as tie-breaker
 */
export function compareAnnouncementsForDisplay(
  a: Partial<AnnouncementItem>,
  b: Partial<AnnouncementItem>
): number {
  const aIsCR = isCRAnnouncement(a) ? 1 : 0;
  const bIsCR = isCRAnnouncement(b) ? 1 : 0;
  if (aIsCR !== bIsCR) return bIsCR - aIsCR;

  const timeDiff = getAnnouncementTimestampMs(b) - getAnnouncementTimestampMs(a);
  if (timeDiff !== 0) return timeDiff;

  const aUrgent = a.urgent || a.priority === 'urgent' ? 1 : 0;
  const bUrgent = b.urgent || b.priority === 'urgent' ? 1 : 0;
  return bUrgent - aUrgent;
}

/**
 * Popup queue ordering for online & returning offline users:
 * Strictly newest-first across all live announcements (Admin, Teacher, CR).
 */
export function compareAnnouncementsForPopupQueue(
  a: Partial<AnnouncementItem>,
  b: Partial<AnnouncementItem>
): number {
  const timeDiff = getAnnouncementTimestampMs(b) - getAnnouncementTimestampMs(a);
  if (timeDiff !== 0) return timeDiff;
  return String(b.id || '').localeCompare(String(a.id || ''));
}

export function getPendingPopupAnnouncements(
  announcements: AnnouncementItem[],
  acknowledgedIds: ReadonlySet<string>,
  viewerUid?: string | null,
  viewerEmail?: string | null
): AnnouncementItem[] {
  const cleanViewerUid = cleanKey(viewerUid);
  const cleanViewerEmail = cleanKey(viewerEmail);

  return announcements
    .filter((ann) => {
      if (!ann || !ann.id || ann.status === 'withdrawn') return false;
      if (acknowledgedIds.has(ann.id)) return false;
      if (cleanViewerUid && ann.authorUid && cleanKey(ann.authorUid) === cleanViewerUid) {
        return false;
      }
      if (cleanViewerEmail && ann.authorEmail && cleanKey(ann.authorEmail) === cleanViewerEmail) {
        return false;
      }
      return true;
    })
    .sort(compareAnnouncementsForPopupQueue);
}

export function getRemainingReadGateSeconds(
  openedAtMs: number,
  nowMs: number,
  durationSec = ANNOUNCEMENT_READ_GATE_SECONDS
): number {
  const totalMs = Math.max(0, durationSec) * 1000;
  const elapsedMs = Math.max(0, nowMs - openedAtMs);
  const remainingMs = Math.max(0, totalMs - elapsedMs);
  return Math.ceil(remainingMs / 1000);
}

export function getAuthorRoleLabel(role?: string | null): string {
  const normalized = normalizeAnnouncementAuthorRole(role);
  if (normalized === 'gr') return 'Girl Representative (GR)';
  if (normalized === 'cr') return 'Class Representative (CR)';
  if (normalized === 'teacher') return 'Subject Teacher';
  return 'Master Admin';
}

export function getAudienceSummaryLabel(announcement: Partial<AnnouncementItem>): string {
  const roles = resolveAnnouncementAudienceRoles(announcement);
  const labels: string[] = [];
  if (roles.includes('student')) labels.push('Students');
  if (roles.includes('cr')) labels.push('CRs');
  if (roles.includes('gr')) labels.push('GRs');
  if (roles.includes('teacher')) labels.push('Teachers');

  const genderTarget = normalizeAnnouncementGenderTarget(announcement.targetGender);
  const genderLabel =
    genderTarget === 'male'
      ? 'Boys Only'
      : genderTarget === 'female'
        ? 'Girls Only'
        : null;

  const roleText =
    announcement.teacherAudienceMode === 'enrolled_students' ||
    announcement.teacherAudienceMode === 'students_and_cr'
      ? 'Enrolled Students'
      : announcement.teacherAudienceMode === 'cr_only'
        ? 'CR Only'
        : announcement.teacherAudienceMode === 'gr_only'
          ? 'GR Only'
          : announcement.teacherAudienceMode === 'cr_and_gr_only'
            ? 'CR & GR Only'
            : labels.length >= 4
              ? 'All Users'
              : labels.join(' & ') || 'Targeted Recipients';

  const scopeBits = [
    genderLabel,
    announcement.subjectName
      ? `${announcement.subjectName}${announcement.subjectCode ? ` (${announcement.subjectCode})` : ''}`
      : null,
    announcement.targetClass ||
      [announcement.className, announcement.sectionName].filter(Boolean).join(' ') ||
      null,
  ].filter(Boolean);

  return scopeBits.length > 0 ? `${roleText} · ${scopeBits.join(' · ')}` : roleText;
}

export function formatAnnouncementAttribution(announcement: Partial<AnnouncementItem>): string {
  const authorName =
    String(announcement.authorName || announcement.postedBy || '').trim() || 'AWKUM Administration';
  const roleLabel = getAuthorRoleLabel(announcement.authorRole);
  const contextBits = [
    announcement.subjectName
      ? `${announcement.subjectName}${announcement.subjectCode ? ` (${announcement.subjectCode})` : ''}`
      : null,
    announcement.targetClass ||
      [announcement.className, announcement.sectionName].filter(Boolean).join(' ') ||
      null,
  ].filter(Boolean);

  return contextBits.length > 0
    ? `Announced by ${authorName} · ${roleLabel} · ${contextBits.join(' · ')}`
    : `Announced by ${authorName} · ${roleLabel}`;
}

export function isAnnouncementRecent(
  announcement: Partial<AnnouncementItem>,
  nowMs = Date.now(),
  windowDays = 7
): boolean {
  const ts = getAnnouncementTimestampMs(announcement);
  if (ts <= 0) return true;
  return nowMs - ts <= windowDays * 24 * 60 * 60 * 1000;
}
