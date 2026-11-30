import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import {
  AcademicClass,
  AcademicEntityStatus,
  AcademicSection,
  AdminUser,
  RegistrationStatus,
  StudentEnrollment,
  StudentGender,
  SubjectCatalogItem,
  SubjectConfig,
  normalizeStudentGender,
  parseExplicitStudentGender,
} from '../data/adminData';
import {
  buildAcademicClassId,
  buildAcademicSectionId,
  buildActiveEnrollmentByUidMap,
  buildSectionOfferingId,
  buildSubjectCatalogId,
  classifyCatalogSubjectConflict,
  deduplicateCanonicalUserRecords,
  doesStudentBelongToSection,
  evaluateClassTransitionDependencies,
  evaluateSectionTransitionDependencies,
  formatSectionDisplayLabel,
  formatSectionHumanLabel,
  getNormalizedStudentGender,
  hasDuplicateAcademicClass,
  hasDuplicateCatalogSubject,
  hasDuplicateSectionInClass,
  hasDuplicateSectionOffering,
  isActiveStudentAccount,
  isClassEligibleForRegistration,
  isSectionEligibleForRegistration,
  isStudentEligibleForSectionCR,
  isStudentEligibleForSectionGR,
  normalizeAcademicCode,
  normalizeAcademicKey,
  normalizeAcademicText,
  normalizeEntityStatus,
  normalizeRegistrationStatus,
} from '../lib/academicStructurePolicy';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';

export interface AcademicVerifiedCaller {
  uid: string;
  email: string;
  emailVerified?: boolean;
  authTime?: number;
  signInProvider?: string;
  idToken: string;
}

export interface AcademicStructureTxContext {
  getDoc: (collection: string, docId: string) => Promise<Record<string, any> | null>;
  setDoc: (collection: string, docId: string, data: Record<string, any>) => Promise<void>;
  listDocs: (
    collection: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  addDoc: (collection: string, data: Record<string, any>) => Promise<string>;
}

export interface AcademicStructureDbAdapter {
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
  listDocs: (
    collection: string,
    idToken: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  addDoc: (collection: string, data: Record<string, any>, idToken: string) => Promise<string>;
  runTransaction: <T>(
    idToken: string,
    fn: (tx: AcademicStructureTxContext) => Promise<T>
  ) => Promise<T>;
}

export interface AcademicStructureRouterDeps {
  authenticate: (req: Request) => Promise<AcademicVerifiedCaller | null>;
  db: AcademicStructureDbAdapter;
  now?: () => number;
  onSectionMembershipChanged?: (event: {
    sectionLabels: string[];
    idToken: string;
  }) => Promise<void> | void;
}

function toEmailSlug(email: string): string {
  return String(email || '').trim().toLowerCase().replace(/[@.]/g, '_');
}

function cleanRecord(obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && '_methodName' in v) continue;
    out[k] = v;
  }
  return out;
}

function toAcademicClass(id: string, data: Record<string, any>): AcademicClass {
  const status = normalizeEntityStatus(data.status || (data.isArchived ? 'Archived' : 'Active'));
  const registrationStatus =
    status === 'Active' ? normalizeRegistrationStatus(data.registrationStatus) : 'closed';
  return {
    id: String(data.id || id),
    name: normalizeAcademicText(data.name),
    fullName: normalizeAcademicText(data.fullName || data.name),
    classCode: normalizeAcademicCode(data.classCode || ''),
    academicSession: normalizeAcademicText(data.academicSession || ''),
    description: normalizeAcademicText(data.description || ''),
    status,
    registrationStatus,
    createdAt: data.createdAt ? String(data.createdAt) : undefined,
    createdBy: data.createdBy ? String(data.createdBy) : undefined,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    archivedAt: data.archivedAt || null,
    archivedBy: data.archivedBy || null,
  };
}

function toAcademicSection(id: string, data: Record<string, any>): AcademicSection {
  const status = normalizeEntityStatus(data.status || (data.isArchived ? 'Archived' : 'Active'));
  const registrationStatus =
    status === 'Active' ? normalizeRegistrationStatus(data.registrationStatus) : 'closed';
  const className = normalizeAcademicText(data.className || '');
  const name = normalizeAcademicText(data.name || '');
  return {
    id: String(data.id || id),
    classId: String(data.classId || ''),
    className,
    academicSession: normalizeAcademicText(data.academicSession || ''),
    name,
    sectionCode: normalizeAcademicCode(data.sectionCode || name.replace(/^section\s+/i, '')),
    label: normalizeAcademicText(data.label || formatSectionDisplayLabel(className, name)),
    status,
    registrationStatus,
    assignedCRUid: data.assignedCRUid || null,
    assignedCRName: data.assignedCRName || null,
    assignedCREmail: data.assignedCREmail || null,
    assignedGRUid: data.assignedGRUid || null,
    assignedGRName: data.assignedGRName || null,
    assignedGREmail: data.assignedGREmail || null,
    createdAt: data.createdAt ? String(data.createdAt) : undefined,
    createdBy: data.createdBy ? String(data.createdBy) : undefined,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    archivedAt: data.archivedAt || null,
    archivedBy: data.archivedBy || null,
  };
}

function toCatalogSubject(id: string, data: Record<string, any>): SubjectCatalogItem {
  const status = normalizeEntityStatus(data.status || (data.isArchived ? 'Archived' : 'Active'));
  return {
    id: String(data.id || id),
    name: normalizeAcademicText(data.name),
    code: normalizeAcademicCode(data.code),
    creditHours: Number(data.creditHours) > 0 ? Number(data.creditHours) : 3,
    description: normalizeAcademicText(data.description || ''),
    status,
    createdAt: data.createdAt ? String(data.createdAt) : undefined,
    createdBy: data.createdBy ? String(data.createdBy) : undefined,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    archivedAt: data.archivedAt || null,
    archivedBy: data.archivedBy || null,
  };
}

function toEnrollment(id: string, data: Record<string, any>): StudentEnrollment {
  return {
    id: String(data.id || id),
    studentUid: String(data.studentUid || ''),
    studentEmail: String(data.studentEmail || '').trim().toLowerCase(),
    studentName: String(data.studentName || ''),
    studentId: data.studentId ? String(data.studentId) : undefined,
    gender: parseExplicitStudentGender(data.gender) || undefined,
    classId: String(data.classId || ''),
    className: String(data.className || ''),
    sectionId: String(data.sectionId || ''),
    sectionName: String(data.sectionName || ''),
    assignedClass: String(
      data.assignedClass || formatSectionDisplayLabel(data.className || '', data.sectionName || '')
    ),
    academicSession: data.academicSession ? String(data.academicSession) : undefined,
    status: (data.status || 'active') as StudentEnrollment['status'],
    registrationStatus: data.registrationStatus === 'pending' ? 'pending' : 'approved',
    enrolledAt: String(data.enrolledAt || data.createdAt || ''),
    approvedAt: data.approvedAt || null,
    approvedBy: data.approvedBy || null,
    transferredAt: data.transferredAt || null,
    transferredBy: data.transferredBy || null,
    previousEnrollmentId: data.previousEnrollmentId || null,
    transferReason: data.transferReason || null,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
  };
}

async function resolveMasterAdmin(
  req: Request,
  res: Response,
  deps: AcademicStructureRouterDeps
): Promise<AcademicVerifiedCaller | null> {
  const caller = await deps.authenticate(req);
  if (!caller) {
    res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
    return null;
  }
  if (!isMasterAdminEmailPolicy(caller.email)) {
    res.status(403).json({
      error: 'Forbidden: Only the authorized Master Administrator can manage academic structure.',
      code: 'FORBIDDEN_NON_MASTER_ADMIN',
    });
    return null;
  }

  const emailSlug = toEmailSlug(caller.email);
  const [adminDoc, uidProfile, emailProfile] = await Promise.all([
    deps.db.getDoc('admins', caller.uid, caller.idToken).catch(() => null),
    deps.db.getDoc('users', caller.uid, caller.idToken).catch(() => null),
    deps.db.getDoc('users', emailSlug, caller.idToken).catch(() => null),
  ]);

  if (adminDoc && (adminDoc.revoked === true || adminDoc.active === false || adminDoc.status === 'revoked')) {
    res.status(403).json({
      error: 'Master Admin authorization record has been revoked.',
      code: 'FORBIDDEN_REVOKED_ADMIN',
    });
    return null;
  }

  const profile = uidProfile || emailProfile;
  if (profile && (profile.status === 'suspended' || profile.status === 'deleted' || profile.deleted === true)) {
    res.status(403).json({
      error: 'Account is suspended or deleted.',
      code: 'ACCOUNT_SUSPENDED',
    });
    return null;
  }

  return caller;
}

export function createAcademicStructureRouter(deps: AcademicStructureRouterDeps) {
  const router = express.Router();
  const getNowMs = deps.now || (() => Date.now());

  // =========================================================================
  // 1. PUBLIC / REGISTRATION DISCOVERY ROUTES (Active + Open Only, Zero PII)
  // =========================================================================

  router.get('/registration/classes', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req).catch(() => null);
    const idToken = caller?.idToken || '';
    try {
      const [classDocs, sectionDocs] = await Promise.all([
        deps.db.listDocs('academicClasses', idToken, 500),
        deps.db.listDocs('sections', idToken, 1000),
      ]);

      const sections = sectionDocs.map((d) => toAcademicSection(d.id, d.data));
      const classes = classDocs
        .map((d) => toAcademicClass(d.id, d.data))
        .filter((cls) => isClassEligibleForRegistration(cls))
        .map((cls) => {
          const openSections = sections.filter((s) => isSectionEligibleForRegistration(s, cls));
          return {
            id: cls.id,
            name: cls.name,
            fullName: cls.fullName,
            classCode: cls.classCode,
            academicSession: cls.academicSession,
            openSectionsCount: openSections.length,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      res.json({ success: true, classes });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Unable to load available academic classes.',
        code: 'REGISTRATION_CLASSES_FAILED',
      });
    }
  });

  router.get('/registration/sections', async (req: Request, res: Response) => {
    const classId = String(req.query.classId || '').trim();
    if (!classId) {
      res.status(400).json({ error: 'classId query parameter is required.', code: 'MISSING_CLASS_ID' });
      return;
    }

    const caller = await deps.authenticate(req).catch(() => null);
    const idToken = caller?.idToken || '';
    try {
      const classRaw = await deps.db.getDoc('academicClasses', classId, idToken);
      if (!classRaw) {
        res.status(404).json({
          error: 'Selected class was not found.',
          code: 'CLASS_NOT_FOUND',
          sections: [],
        });
        return;
      }

      const parentClass = toAcademicClass(classId, classRaw);
      if (!isClassEligibleForRegistration(parentClass)) {
        res.status(409).json({
          error: 'Registration is currently closed for the selected class.',
          code: 'CLASS_REGISTRATION_CLOSED',
          sections: [],
        });
        return;
      }

      const sectionDocs = await deps.db.listDocs('sections', idToken, 1000);
      const sections = sectionDocs
        .map((d) => toAcademicSection(d.id, d.data))
        .filter((sec) => isSectionEligibleForRegistration(sec, parentClass))
        .map((sec) => ({
          id: sec.id,
          classId: sec.classId,
          className: parentClass.name,
          academicSession: parentClass.academicSession || sec.academicSession || '',
          name: sec.name,
          sectionCode: sec.sectionCode,
          label: formatSectionDisplayLabel(parentClass.name, sec.name),
          humanLabel: formatSectionHumanLabel(parentClass.name, sec.name),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      res.json({
        success: true,
        classId: parentClass.id,
        className: parentClass.name,
        academicSession: parentClass.academicSession || '',
        sections,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Unable to load available sections for the selected class.',
        code: 'REGISTRATION_SECTIONS_FAILED',
      });
    }
  });

  // =========================================================================
  // 2. STUDENT ENROLLMENT (Transactional Registration + Authenticated Resolution)
  // =========================================================================

  router.post('/enrollments/register', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required to complete enrollment.', code: 'UNAUTHENTICATED' });
      return;
    }

    const { classId, sectionId, fullName, fatherName, studentId, gender } = req.body || {};
    const cleanClassId = String(classId || '').trim();
    const cleanSectionId = String(sectionId || '').trim();
    const explicitGender = parseExplicitStudentGender(gender);

    if (!cleanClassId || !cleanSectionId) {
      res.status(400).json({
        error: 'Both classId and sectionId are required for student enrollment.',
        code: 'MISSING_CLASS_OR_SECTION',
      });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();
    const emailSlug = toEmailSlug(caller.email);

    try {
      const outcome = await deps.db.runTransaction(caller.idToken, async (tx) => {
        const [classRaw, sectionRaw, existingUser, existingEmailUser, allEnrollments] = await Promise.all([
          tx.getDoc('academicClasses', cleanClassId),
          tx.getDoc('sections', cleanSectionId),
          tx.getDoc('users', caller.uid),
          emailSlug ? tx.getDoc('users', emailSlug) : Promise.resolve(null),
          tx.listDocs('studentEnrollments', 1000),
        ]);

        if (!classRaw) {
          throw { status: 404, code: 'CLASS_NOT_FOUND', message: 'Selected academic class does not exist.' };
        }
        const parentClass = toAcademicClass(cleanClassId, classRaw);
        if (!isClassEligibleForRegistration(parentClass)) {
          throw {
            status: 409,
            code: 'CLASS_REGISTRATION_CLOSED',
            message: 'The selected class is inactive or closed for student registration.',
          };
        }

        if (!sectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Selected section does not exist.' };
        }
        const targetSection = toAcademicSection(cleanSectionId, sectionRaw);
        if (targetSection.classId !== parentClass.id) {
          throw {
            status: 400,
            code: 'SECTION_CLASS_MISMATCH',
            message: 'The selected section does not belong to the chosen academic class.',
          };
        }
        if (!isSectionEligibleForRegistration(targetSection, parentClass)) {
          throw {
            status: 409,
            code: 'SECTION_REGISTRATION_CLOSED',
            message: 'The selected section is inactive or closed for student registration.',
          };
        }

        const profile = existingUser || existingEmailUser;
        if (profile && (profile.role === 'teacher' || profile.role === 'master_admin')) {
          throw {
            status: 403,
            code: 'FORBIDDEN_ROLE_ENROLLMENT',
            message: 'Faculty and administrator accounts cannot enroll as students.',
          };
        }

        const existingActive = allEnrollments
          .map((d) => toEnrollment(d.id, d.data))
          .find((e) => e.studentUid === caller.uid && e.status === 'active');

        if (existingActive) {
          if (existingActive.sectionId === targetSection.id && existingActive.classId === parentClass.id) {
            return { enrollment: existingActive, alreadyEnrolled: true };
          }
          throw {
            status: 409,
            code: 'ALREADY_ENROLLED',
            message:
              'You already hold an active section enrollment. Section transfers must be performed by the Master Administrator.',
          };
        }

        const assignedClassLabel = formatSectionDisplayLabel(parentClass.name, targetSection.name);
        const enrollmentId = `enr_${caller.uid}_${crypto.randomBytes(4).toString('hex')}`;
        const studentName = normalizeAcademicText(
          fullName || profile?.name || caller.email.split('@')[0] || 'Student'
        );
        const resolvedGender: StudentGender =
          explicitGender || parseExplicitStudentGender(profile?.gender) || 'male';

        const enrollment: StudentEnrollment = {
          id: enrollmentId,
          studentUid: caller.uid,
          studentEmail: caller.email,
          studentName,
          studentId: studentId ? String(studentId).trim() : profile?.studentId || undefined,
          gender: resolvedGender,
          classId: parentClass.id,
          className: parentClass.name,
          sectionId: targetSection.id,
          sectionName: targetSection.name,
          assignedClass: assignedClassLabel,
          academicSession: parentClass.academicSession || targetSection.academicSession || '',
          status: 'active',
          registrationStatus: 'approved',
          enrolledAt: nowIso,
          approvedAt: nowIso,
          approvedBy: 'self_registration',
          transferredAt: null,
          transferredBy: null,
          previousEnrollmentId: null,
          transferReason: null,
          updatedAt: nowIso,
        };

        await tx.setDoc('studentEnrollments', enrollmentId, cleanRecord(enrollment));

        // Synchronize users/{uid} without allowing privilege escalation
        const existingRole =
          existingUser?.role === 'cr' ? 'cr' : existingUser?.role === 'gr' ? 'gr' : 'student';
        const existingRoles =
          existingRole === 'cr'
            ? ['student', 'cr']
            : existingRole === 'gr'
              ? ['student', 'gr']
              : ['student'];

        const safeUserUpdate = cleanRecord({
          ...(existingUser || {}),
          id: existingUser?.id || `u-${caller.uid}`,
          uid: caller.uid,
          email: caller.email,
          name: studentName,
          fatherName: fatherName ? normalizeAcademicText(fatherName) : existingUser?.fatherName || undefined,
          studentId: enrollment.studentId || existingUser?.studentId || undefined,
          gender: resolvedGender,
          role: existingRole,
          roles: existingRoles,
          status: existingUser?.status || 'active',
          classId: parentClass.id,
          className: parentClass.name,
          sectionId: targetSection.id,
          sectionName: targetSection.name,
          assignedClass: assignedClassLabel,
          academicSession: enrollment.academicSession,
          enrollmentId,
          department: existingUser?.department || parentClass.fullName || parentClass.name,
          updatedAt: nowIso,
        });

        await tx.setDoc('users', caller.uid, safeUserUpdate);
        await tx.addDoc('auditLogs', {
          action: 'STUDENT_ENROLLED_SECTION',
          performedBy: caller.email,
          details: `${studentName} enrolled in ${parentClass.name} — Section ${targetSection.name} (${enrollmentId})`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });

        return { enrollment, alreadyEnrolled: false };
      });

      if (deps.onSectionMembershipChanged && outcome.enrollment?.assignedClass) {
        Promise.resolve(
          deps.onSectionMembershipChanged({
            sectionLabels: [outcome.enrollment.assignedClass],
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.status(outcome.alreadyEnrolled ? 200 : 201).json({
        success: true,
        enrollment: outcome.enrollment,
        alreadyEnrolled: outcome.alreadyEnrolled,
      });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to complete student enrollment.',
        code: err?.code || 'ENROLLMENT_FAILED',
      });
    }
  });

  router.get('/enrollments/me', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const [allEnrollments, allSubjects] = await Promise.all([
        deps.db.listDocs('studentEnrollments', caller.idToken, 1000),
        deps.db.listDocs('subjects', caller.idToken, 500),
      ]);

      const myActive = allEnrollments
        .map((d) => toEnrollment(d.id, d.data))
        .find((e) => e.studentUid === caller.uid && e.status === 'active');

      if (!myActive) {
        res.json({ success: true, enrollment: null, section: null, academicClass: null, offerings: [] });
        return;
      }

      const [classRaw, sectionRaw] = await Promise.all([
        deps.db.getDoc('academicClasses', myActive.classId, caller.idToken).catch(() => null),
        deps.db.getDoc('sections', myActive.sectionId, caller.idToken).catch(() => null),
      ]);

      const offerings = allSubjects
        .map((d) => ({ id: d.id, ...d.data }) as SubjectConfig)
        .filter(
          (s) =>
            s.sectionId === myActive.sectionId &&
            s.isArchived !== true &&
            s.status !== 'Archived' &&
            s.offeringStatus !== 'archived' &&
            s.offeringStatus !== 'inactive'
        );

      res.json({
        success: true,
        enrollment: myActive,
        academicClass: classRaw ? toAcademicClass(myActive.classId, classRaw) : null,
        section: sectionRaw ? toAcademicSection(myActive.sectionId, sectionRaw) : null,
        offerings,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load student enrollment.' });
    }
  });

  // =========================================================================
  // 3. MASTER ADMIN: ACADEMIC CLASSES MANAGEMENT
  // =========================================================================

  router.get('/admin/classes', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    try {
      const [classDocs, sectionDocs, enrollmentDocs, subjectDocs] = await Promise.all([
        deps.db.listDocs('academicClasses', admin.idToken, 500),
        deps.db.listDocs('sections', admin.idToken, 1000),
        deps.db.listDocs('studentEnrollments', admin.idToken, 2000),
        deps.db.listDocs('subjects', admin.idToken, 1000),
      ]);

      const sections = sectionDocs.map((d) => toAcademicSection(d.id, d.data));
      const enrollments = enrollmentDocs.map((d) => toEnrollment(d.id, d.data));
      const subjects = subjectDocs.map((d) => ({ id: d.id, ...d.data }) as SubjectConfig);

      const classes = classDocs
        .map((d) => {
          const cls = toAcademicClass(d.id, d.data);
          const childSections = sections.filter((s) => s.classId === cls.id);
          const activeSections = childSections.filter((s) => s.status === 'Active');
          const openSections = childSections.filter((s) => isSectionEligibleForRegistration(s, cls));
          const activeStudents = enrollments.filter(
            (e) => e.classId === cls.id && e.status === 'active'
          );
          const activeOfferings = subjects.filter(
            (s) =>
              s.classId === cls.id &&
              s.isArchived !== true &&
              s.status !== 'Archived' &&
              s.offeringStatus !== 'archived'
          );
          return {
            ...cls,
            sectionsCount: childSections.length,
            activeSectionsCount: activeSections.length,
            openSectionsCount: openSections.length,
            enrolledStudentsCount: activeStudents.length,
            offeringsCount: activeOfferings.length,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      res.json({ success: true, classes });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load academic classes.' });
    }
  });

  router.post('/admin/classes', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { name, fullName, classCode, academicSession, description, registrationStatus } = req.body || {};
    const cleanName = normalizeAcademicText(name);
    if (!cleanName || cleanName.length < 2) {
      res.status(400).json({
        error: 'Class name is required (e.g., BSSE, BSCS, Grade 10).',
        code: 'INVALID_CLASS_NAME',
      });
      return;
    }

    const cleanFullName = normalizeAcademicText(fullName || cleanName);
    const cleanCode = normalizeAcademicCode(classCode || cleanName.replace(/[^A-Za-z0-9]/g, '').slice(0, 12));
    const cleanSession = normalizeAcademicText(academicSession || '');
    const cleanDescription = normalizeAcademicText(description || '');
    const cleanRegStatus: RegistrationStatus = normalizeRegistrationStatus(registrationStatus);
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const created = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const canonicalClassId = buildAcademicClassId(cleanName, cleanSession);
        const [canonicalRaw, existingDocs] = await Promise.all([
          tx.getDoc('academicClasses', canonicalClassId),
          tx.listDocs('academicClasses', 500),
        ]);
        const existing = existingDocs.map((d) => toAcademicClass(d.id, d.data));
        const dup = hasDuplicateAcademicClass(existing, {
          name: cleanName,
          classCode: cleanCode,
          academicSession: cleanSession,
        });
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_CLASS',
            message: `This class already exists in the selected academic scope: "${dup.name}"${dup.academicSession ? ` (${dup.academicSession})` : ''}.`,
          };
        }

        let classId = canonicalClassId;
        if (canonicalRaw || existing.some((c) => c.id === classId)) {
          classId = `${classId}_${crypto.randomBytes(3).toString('hex')}`;
        }

        const record: AcademicClass = {
          id: classId,
          name: cleanName,
          fullName: cleanFullName,
          classCode: cleanCode,
          academicSession: cleanSession,
          description: cleanDescription,
          status: 'Active',
          registrationStatus: cleanRegStatus,
          createdAt: nowIso,
          createdBy: admin.email,
          updatedAt: nowIso,
          updatedBy: admin.email,
          archivedAt: null,
          archivedBy: null,
        };

        await tx.setDoc('academicClasses', classId, cleanRecord(record));
        await tx.addDoc('auditLogs', {
          action: 'ACADEMIC_CLASS_CREATED',
          performedBy: admin.email,
          details: `Created academic class ${cleanName}${cleanSession ? ` (${cleanSession})` : ''} · registration=${cleanRegStatus}`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });
        return record;
      });

      res.status(201).json({ success: true, academicClass: created });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to create academic class.',
        code: err?.code || 'CREATE_CLASS_FAILED',
      });
    }
  });

  router.put('/admin/classes/:classId', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const classId = String(req.params.classId || '').trim();
    if (!classId) {
      res.status(400).json({ error: 'classId is required.' });
      return;
    }

    const { name, fullName, classCode, academicSession, description, registrationStatus } = req.body || {};
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const updated = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [existingRaw, allClassDocs, allSectionDocs] = await Promise.all([
          tx.getDoc('academicClasses', classId),
          tx.listDocs('academicClasses', 500),
          tx.listDocs('sections', 1000),
        ]);

        if (!existingRaw) {
          throw { status: 404, code: 'CLASS_NOT_FOUND', message: 'Academic class not found.' };
        }

        const current = toAcademicClass(classId, existingRaw);
        const nextName = name !== undefined ? normalizeAcademicText(name) : current.name;
        if (!nextName || nextName.length < 2) {
          throw { status: 400, code: 'INVALID_CLASS_NAME', message: 'Valid class name is required.' };
        }
        const nextFullName = fullName !== undefined ? normalizeAcademicText(fullName) : current.fullName;
        const nextCode = classCode !== undefined ? normalizeAcademicCode(classCode) : current.classCode;
        const nextSession =
          academicSession !== undefined ? normalizeAcademicText(academicSession) : current.academicSession;
        const nextDesc =
          description !== undefined ? normalizeAcademicText(description) : current.description;
        const nextRegStatus =
          current.status === 'Active'
            ? registrationStatus !== undefined
              ? normalizeRegistrationStatus(registrationStatus)
              : current.registrationStatus
            : 'closed';

        const allClasses = allClassDocs.map((d) => toAcademicClass(d.id, d.data));
        const dup = hasDuplicateAcademicClass(
          allClasses,
          { name: nextName, classCode: nextCode, academicSession: nextSession },
          classId
        );
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_CLASS',
            message: `Another class "${dup.name}" already uses this name or code in the same session.`,
          };
        }

        const nextRecord: AcademicClass = {
          ...current,
          name: nextName,
          fullName: nextFullName,
          classCode: nextCode,
          academicSession: nextSession,
          description: nextDesc,
          registrationStatus: nextRegStatus,
          updatedAt: nowIso,
          updatedBy: admin.email,
        };

        await tx.setDoc('academicClasses', classId, cleanRecord(nextRecord));

        // Propagate updated className/academicSession to child sections & mirrored classes docs
        const childSections = allSectionDocs.filter((d) => d.data.classId === classId);
        for (const secDoc of childSections) {
          const sec = toAcademicSection(secDoc.id, secDoc.data);
          const nextLabel = formatSectionDisplayLabel(nextName, sec.name);
          await tx.setDoc(
            'sections',
            secDoc.id,
            cleanRecord({
              ...secDoc.data,
              className: nextName,
              academicSession: nextSession,
              label: nextLabel,
              updatedAt: nowIso,
              updatedBy: admin.email,
            })
          );
          await tx.setDoc(
            'classes',
            secDoc.id,
            cleanRecord({
              id: secDoc.id,
              class: nextName,
              section: sec.name,
              classId,
              sectionId: secDoc.id,
              academicSession: nextSession,
              registrationStatus: sec.registrationStatus,
              assignedCR: sec.assignedCRName || null,
              assignedCREmail: sec.assignedCREmail || null,
              assignedCRUid: sec.assignedCRUid || null,
              status: sec.status,
              isArchived: sec.status === 'Archived',
              updatedAt: nowIso,
            })
          );
        }

        await tx.addDoc('auditLogs', {
          action: 'ACADEMIC_CLASS_UPDATED',
          performedBy: admin.email,
          details: `Updated academic class ${nextName}${nextSession ? ` (${nextSession})` : ''} · registration=${nextRegStatus}`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });

        return nextRecord;
      });

      res.json({ success: true, academicClass: updated });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update academic class.',
        code: err?.code || 'UPDATE_CLASS_FAILED',
      });
    }
  });

  router.post('/admin/classes/:classId/status', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const classId = String(req.params.classId || '').trim();
    const targetStatus: AcademicEntityStatus = normalizeEntityStatus(req.body?.status);
    const confirmWithDependencies = req.body?.confirmWithDependencies === true;
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const result = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [classRaw, allClassDocs, sectionDocs, enrollmentDocs, subjectDocs] = await Promise.all([
          tx.getDoc('academicClasses', classId),
          tx.listDocs('academicClasses', 500),
          tx.listDocs('sections', 1000),
          tx.listDocs('studentEnrollments', 2000),
          tx.listDocs('subjects', 1000),
        ]);

        if (!classRaw) {
          throw { status: 404, code: 'CLASS_NOT_FOUND', message: 'Academic class not found.' };
        }

        const current = toAcademicClass(classId, classRaw);

        // When restoring an archived class to Active, ensure no active duplicate exists in the same scope
        if (targetStatus === 'Active' && current.status === 'Archived') {
          const allClasses = allClassDocs.map((d) => toAcademicClass(d.id, d.data));
          const dup = hasDuplicateAcademicClass(
            allClasses,
            {
              name: current.name,
              classCode: current.classCode,
              academicSession: current.academicSession,
            },
            classId
          );
          if (dup) {
            throw {
              status: 409,
              code: 'DUPLICATE_CLASS',
              message: `Cannot restore "${current.name}": an active class "${dup.name}"${dup.academicSession ? ` (${dup.academicSession})` : ''} already exists in this scope.`,
            };
          }
        }
        const childSections = sectionDocs
          .map((d) => toAcademicSection(d.id, d.data))
          .filter((s) => s.classId === classId);
        const childEnrollments = enrollmentDocs
          .map((d) => toEnrollment(d.id, d.data))
          .filter((e) => e.classId === classId);
        const childOfferings = subjectDocs
          .map((d) => ({ id: d.id, ...d.data }) as SubjectConfig)
          .filter((s) => s.classId === classId);

        const depsSummary = evaluateClassTransitionDependencies({
          sections: childSections,
          enrollments: childEnrollments,
          offerings: childOfferings,
        });

        if (targetStatus !== 'Active' && depsSummary.hasDependencies && !confirmWithDependencies) {
          throw {
            status: 409,
            code: 'DEPENDENCIES_REQUIRE_CONFIRMATION',
            message: `This class currently has ${depsSummary.summaryText}. Confirm status change to ${targetStatus}; historical records will be preserved safely.`,
            dependencies: depsSummary,
          };
        }

        const nextRecord: AcademicClass = {
          ...current,
          status: targetStatus,
          registrationStatus: targetStatus === 'Active' ? current.registrationStatus : 'closed',
          archivedAt: targetStatus === 'Archived' ? nowIso : null,
          archivedBy: targetStatus === 'Archived' ? admin.email : null,
          updatedAt: nowIso,
          updatedBy: admin.email,
        };

        await tx.setDoc('academicClasses', classId, cleanRecord(nextRecord));
        await tx.addDoc('auditLogs', {
          action: `ACADEMIC_CLASS_${targetStatus.toUpperCase()}`,
          performedBy: admin.email,
          details: `Transitioned class "${current.name}" status from ${current.status} to ${targetStatus} (${depsSummary.summaryText})`,
          category: 'academic',
          status: targetStatus === 'Archived' ? 'warning' : 'success',
          timestamp: nowIso,
        });

        return { academicClass: nextRecord, dependencies: depsSummary };
      });

      res.json({ success: true, ...result });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update class status.',
        code: err?.code || 'CLASS_STATUS_FAILED',
        dependencies: err?.dependencies,
      });
    }
  });

  // =========================================================================
  // 4. MASTER ADMIN: SECTIONS MANAGEMENT (Strictly Class-Bound)
  // =========================================================================

  router.get('/admin/sections', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const filterClassId = req.query.classId ? String(req.query.classId).trim() : '';
    try {
      const [sectionDocs, enrollmentDocs, subjectDocs] = await Promise.all([
        deps.db.listDocs('sections', admin.idToken, 1000),
        deps.db.listDocs('studentEnrollments', admin.idToken, 2000),
        deps.db.listDocs('subjects', admin.idToken, 1000),
      ]);

      const enrollments = enrollmentDocs.map((d) => toEnrollment(d.id, d.data));
      const subjects = subjectDocs.map((d) => ({ id: d.id, ...d.data }) as SubjectConfig);

      const sections = sectionDocs
        .map((d) => toAcademicSection(d.id, d.data))
        .filter((s) => !filterClassId || s.classId === filterClassId)
        .map((sec) => ({
          ...sec,
          enrolledStudentsCount: enrollments.filter(
            (e) => e.sectionId === sec.id && e.status === 'active'
          ).length,
          offeringsCount: subjects.filter(
            (o) =>
              o.sectionId === sec.id &&
              o.isArchived !== true &&
              o.status !== 'Archived' &&
              o.offeringStatus !== 'archived'
          ).length,
        }))
        .sort((a, b) => a.label.localeCompare(b.label));

      res.json({ success: true, sections });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load sections.' });
    }
  });

  router.post('/admin/sections', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { classId, name, sectionCode, registrationStatus } = req.body || {};
    const cleanClassId = String(classId || '').trim();
    const cleanName = normalizeAcademicText(name);
    if (!cleanClassId) {
      res.status(400).json({ error: 'Parent classId is required to create a section.', code: 'MISSING_CLASS_ID' });
      return;
    }
    if (!cleanName) {
      res.status(400).json({ error: 'Section name is required (e.g., A, B, Morning, Evening).', code: 'INVALID_SECTION_NAME' });
      return;
    }

    const cleanRegStatus: RegistrationStatus = normalizeRegistrationStatus(registrationStatus);
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const created = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [classRaw, allSectionDocs] = await Promise.all([
          tx.getDoc('academicClasses', cleanClassId),
          tx.listDocs('sections', 1000),
        ]);

        if (!classRaw) {
          throw { status: 404, code: 'CLASS_NOT_FOUND', message: 'Parent academic class does not exist.' };
        }
        const parentClass = toAcademicClass(cleanClassId, classRaw);
        if (parentClass.status === 'Archived') {
          throw {
            status: 409,
            code: 'PARENT_CLASS_ARCHIVED',
            message: 'Cannot add sections to an archived academic class.',
          };
        }

        const existingSections = allSectionDocs.map((d) => toAcademicSection(d.id, d.data));
        const dup = hasDuplicateSectionInClass(existingSections, cleanClassId, cleanName);
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_SECTION',
            message: `Section "${dup.name}" already exists in ${parentClass.name}.`,
          };
        }

        const canonicalSectionId = buildAcademicSectionId(cleanClassId, cleanName);
        const canonicalSecRaw = await tx.getDoc('sections', canonicalSectionId);
        let sectionId = canonicalSectionId;
        if (canonicalSecRaw || existingSections.some((s) => s.id === sectionId)) {
          sectionId = `${sectionId}_${crypto.randomBytes(3).toString('hex')}`;
        }

        const label = formatSectionDisplayLabel(parentClass.name, cleanName);
        const record: AcademicSection = {
          id: sectionId,
          classId: parentClass.id,
          className: parentClass.name,
          academicSession: parentClass.academicSession || '',
          name: cleanName,
          sectionCode: normalizeAcademicCode(sectionCode || cleanName.replace(/^section\s+/i, '')),
          label,
          status: 'Active',
          registrationStatus: cleanRegStatus,
          assignedCRUid: null,
          assignedCRName: null,
          assignedCREmail: null,
          createdAt: nowIso,
          createdBy: admin.email,
          updatedAt: nowIso,
          updatedBy: admin.email,
          archivedAt: null,
          archivedBy: null,
        };

        await tx.setDoc('sections', sectionId, cleanRecord(record));
        // Mirror to legacy `classes/{sectionId}` collection so attendance/timetables/legacy CR lookups remain 100% compatible
        await tx.setDoc(
          'classes',
          sectionId,
          cleanRecord({
            id: sectionId,
            class: parentClass.name,
            section: cleanName,
            classId: parentClass.id,
            sectionId,
            academicSession: parentClass.academicSession || '',
            registrationStatus: cleanRegStatus,
            totalStudents: 0,
            assignedCR: null,
            assignedCREmail: null,
            assignedCRUid: null,
            status: 'Active',
            isArchived: false,
            updatedAt: nowIso,
          })
        );
        await tx.addDoc('auditLogs', {
          action: 'ACADEMIC_SECTION_CREATED',
          performedBy: admin.email,
          details: `Created Section "${cleanName}" under ${parentClass.name} (${sectionId})`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });

        return record;
      });

      res.status(201).json({ success: true, section: created });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to create section.',
        code: err?.code || 'CREATE_SECTION_FAILED',
      });
    }
  });

  router.put('/admin/sections/:sectionId', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    const { name, sectionCode, registrationStatus } = req.body || {};
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const updated = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [secRaw, allSectionDocs] = await Promise.all([
          tx.getDoc('sections', sectionId),
          tx.listDocs('sections', 1000),
        ]);
        if (!secRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
        }
        const current = toAcademicSection(sectionId, secRaw);
        const nextName = name !== undefined ? normalizeAcademicText(name) : current.name;
        if (!nextName) {
          throw { status: 400, code: 'INVALID_SECTION_NAME', message: 'Section name cannot be empty.' };
        }

        const existingSections = allSectionDocs.map((d) => toAcademicSection(d.id, d.data));
        const dup = hasDuplicateSectionInClass(existingSections, current.classId, nextName, sectionId);
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_SECTION',
            message: `Another section "${dup.name}" already exists in ${current.className}.`,
          };
        }

        const nextRegStatus =
          current.status === 'Active'
            ? registrationStatus !== undefined
              ? normalizeRegistrationStatus(registrationStatus)
              : current.registrationStatus
            : 'closed';
        const nextLabel = formatSectionDisplayLabel(current.className, nextName);

        const nextRecord: AcademicSection = {
          ...current,
          name: nextName,
          sectionCode:
            sectionCode !== undefined
              ? normalizeAcademicCode(sectionCode)
              : normalizeAcademicCode(nextName.replace(/^section\s+/i, '')),
          label: nextLabel,
          registrationStatus: nextRegStatus,
          updatedAt: nowIso,
          updatedBy: admin.email,
        };

        await tx.setDoc('sections', sectionId, cleanRecord(nextRecord));
        await tx.setDoc(
          'classes',
          sectionId,
          cleanRecord({
            id: sectionId,
            class: nextRecord.className,
            section: nextRecord.name,
            classId: nextRecord.classId,
            sectionId,
            academicSession: nextRecord.academicSession || '',
            registrationStatus: nextRecord.registrationStatus,
            assignedCR: nextRecord.assignedCRName || null,
            assignedCREmail: nextRecord.assignedCREmail || null,
            assignedCRUid: nextRecord.assignedCRUid || null,
            status: nextRecord.status,
            isArchived: nextRecord.status === 'Archived',
            updatedAt: nowIso,
          })
        );
        return nextRecord;
      });

      res.json({ success: true, section: updated });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update section.',
        code: err?.code || 'UPDATE_SECTION_FAILED',
      });
    }
  });

  router.post('/admin/sections/:sectionId/status', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    const targetStatus: AcademicEntityStatus = normalizeEntityStatus(req.body?.status);
    const confirmWithDependencies = req.body?.confirmWithDependencies === true;
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const result = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [secRaw, allSectionDocs, enrollmentDocs, subjectDocs] = await Promise.all([
          tx.getDoc('sections', sectionId),
          tx.listDocs('sections', 1000),
          tx.listDocs('studentEnrollments', 2000),
          tx.listDocs('subjects', 1000),
        ]);
        if (!secRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
        }
        const current = toAcademicSection(sectionId, secRaw);

        // When restoring an archived section to Active, ensure no active duplicate exists in the parent class
        if (targetStatus === 'Active' && current.status === 'Archived') {
          const allSections = allSectionDocs.map((d) => toAcademicSection(d.id, d.data));
          const dup = hasDuplicateSectionInClass(allSections, current.classId, current.name, sectionId);
          if (dup) {
            throw {
              status: 409,
              code: 'DUPLICATE_SECTION',
              message: `Cannot restore Section "${current.name}": an active Section "${dup.name}" already exists in ${current.className}.`,
            };
          }
        }
        const childEnrollments = enrollmentDocs
          .map((d) => toEnrollment(d.id, d.data))
          .filter((e) => e.sectionId === sectionId);
        const childOfferings = subjectDocs
          .map((d) => ({ id: d.id, ...d.data }) as SubjectConfig)
          .filter((s) => s.sectionId === sectionId);

        const depsSummary = evaluateSectionTransitionDependencies({
          section: current,
          enrollments: childEnrollments,
          offerings: childOfferings,
        });

        if (targetStatus !== 'Active' && depsSummary.hasDependencies && !confirmWithDependencies) {
          throw {
            status: 409,
            code: 'DEPENDENCIES_REQUIRE_CONFIRMATION',
            message: `Section "${current.label}" currently has ${depsSummary.summaryText}. Confirm status change to ${targetStatus}; all historical academic records will remain preserved.`,
            dependencies: depsSummary,
          };
        }

        const nextRecord: AcademicSection = {
          ...current,
          status: targetStatus,
          registrationStatus: targetStatus === 'Active' ? current.registrationStatus : 'closed',
          archivedAt: targetStatus === 'Archived' ? nowIso : null,
          archivedBy: targetStatus === 'Archived' ? admin.email : null,
          updatedAt: nowIso,
          updatedBy: admin.email,
        };

        await tx.setDoc('sections', sectionId, cleanRecord(nextRecord));
        await tx.setDoc(
          'classes',
          sectionId,
          cleanRecord({
            id: sectionId,
            class: nextRecord.className,
            section: nextRecord.name,
            classId: nextRecord.classId,
            sectionId,
            academicSession: nextRecord.academicSession || '',
            registrationStatus: nextRecord.registrationStatus,
            assignedCR: nextRecord.assignedCRName || null,
            assignedCREmail: nextRecord.assignedCREmail || null,
            assignedCRUid: nextRecord.assignedCRUid || null,
            status: nextRecord.status,
            isArchived: nextRecord.status === 'Archived',
            archivedAt: nextRecord.archivedAt,
            archivedBy: nextRecord.archivedBy,
            updatedAt: nowIso,
          })
        );
        await tx.addDoc('auditLogs', {
          action: `ACADEMIC_SECTION_${targetStatus.toUpperCase()}`,
          performedBy: admin.email,
          details: `Transitioned section "${current.label}" to ${targetStatus} (${depsSummary.summaryText})`,
          category: 'academic',
          status: targetStatus === 'Archived' ? 'warning' : 'success',
          timestamp: nowIso,
        });

        return { section: nextRecord, dependencies: depsSummary };
      });

      res.json({ success: true, ...result });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update section status.',
        code: err?.code || 'SECTION_STATUS_FAILED',
        dependencies: err?.dependencies,
      });
    }
  });

  // =========================================================================
  // 5. MASTER ADMIN: CENTRAL SUBJECT CATALOGUE
  // =========================================================================

  router.get('/admin/subject-catalog', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    try {
      const [catalogDocs, subjectDocs] = await Promise.all([
        deps.db.listDocs('subjectCatalog', admin.idToken, 500),
        deps.db.listDocs('subjects', admin.idToken, 1000),
      ]);

      const offerings = subjectDocs.map((d) => ({ id: d.id, ...d.data }) as SubjectConfig);
      const items = catalogDocs
        .map((d) => {
          const item = toCatalogSubject(d.id, d.data);
          const linked = offerings.filter(
            (o) =>
              o.catalogSubjectId === item.id ||
              (item.code && normalizeAcademicCode(o.code) === item.code)
          );
          const activeLinked = linked.filter(
            (o) => o.isArchived !== true && o.status !== 'Archived' && o.offeringStatus !== 'archived'
          );
          return {
            ...item,
            totalOfferingsCount: linked.length,
            activeOfferingsCount: activeLinked.length,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      res.json({ success: true, subjects: items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load subject catalogue.' });
    }
  });

  router.post('/admin/subject-catalog', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { name, code, creditHours, description } = req.body || {};
    const cleanName = normalizeAcademicText(name);
    const cleanCode = normalizeAcademicCode(code);
    const parsedCredits = Number(creditHours) || 3;
    if (!cleanName || !cleanCode) {
      res.status(400).json({
        error: 'Subject name and subject code are required.',
        code: 'INVALID_CATALOG_SUBJECT',
      });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const created = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const existingDocs = await tx.listDocs('subjectCatalog', 500);
        const existing = existingDocs.map((d) => toCatalogSubject(d.id, d.data));
        const dup = hasDuplicateCatalogSubject(existing, { name: cleanName, code: cleanCode });
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_CATALOG_SUBJECT',
            message: `Subject "${dup.name}" (${dup.code}) already exists in the central catalogue.`,
          };
        }

        let catalogId = buildSubjectCatalogId(cleanCode || cleanName);
        if (existing.some((c) => c.id === catalogId)) {
          catalogId = `${catalogId}_${crypto.randomBytes(3).toString('hex')}`;
        }

        const item: SubjectCatalogItem = {
          id: catalogId,
          name: cleanName,
          code: cleanCode,
          creditHours: parsedCredits,
          description: normalizeAcademicText(description || ''),
          status: 'Active',
          createdAt: nowIso,
          createdBy: admin.email,
          updatedAt: nowIso,
          updatedBy: admin.email,
          archivedAt: null,
          archivedBy: null,
        };

        await tx.setDoc('subjectCatalog', catalogId, cleanRecord(item));
        await tx.addDoc('auditLogs', {
          action: 'CATALOG_SUBJECT_CREATED',
          performedBy: admin.email,
          details: `Added "${cleanName}" (${cleanCode}, ${parsedCredits} CH) to Central Subject Catalogue`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });
        return item;
      });

      res.status(201).json({ success: true, subject: created });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to add subject to catalogue.',
        code: err?.code || 'CREATE_CATALOG_FAILED',
      });
    }
  });

  router.put('/admin/subject-catalog/:catalogId', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const catalogId = String(req.params.catalogId || '').trim();
    const { name, code, creditHours, description, status: reqStatus } = req.body || {};
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const updated = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [raw, allDocs] = await Promise.all([
          tx.getDoc('subjectCatalog', catalogId),
          tx.listDocs('subjectCatalog', 500),
        ]);
        if (!raw) {
          throw { status: 404, code: 'CATALOG_SUBJECT_NOT_FOUND', message: 'Catalogue subject not found.' };
        }
        const current = toCatalogSubject(catalogId, raw);
        const nextName = name !== undefined ? normalizeAcademicText(name) : current.name;
        const nextCode = code !== undefined ? normalizeAcademicCode(code) : current.code;
        const nextCredits = creditHours !== undefined ? Number(creditHours) || current.creditHours : current.creditHours;
        const nextDesc = description !== undefined ? normalizeAcademicText(description) : current.description;
        const nextStatus = reqStatus !== undefined ? normalizeEntityStatus(reqStatus) : current.status;

        const existing = allDocs.map((d) => toCatalogSubject(d.id, d.data));
        const dup = hasDuplicateCatalogSubject(existing, { name: nextName, code: nextCode }, catalogId);
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_CATALOG_SUBJECT',
            message: `Another catalogue subject "${dup.name}" (${dup.code}) already uses this name or code.`,
          };
        }

        const nextRecord: SubjectCatalogItem = {
          ...current,
          name: nextName,
          code: nextCode,
          creditHours: nextCredits,
          description: nextDesc,
          status: nextStatus,
          archivedAt: nextStatus === 'Archived' ? nowIso : null,
          archivedBy: nextStatus === 'Archived' ? admin.email : null,
          updatedAt: nowIso,
          updatedBy: admin.email,
        };

        await tx.setDoc('subjectCatalog', catalogId, cleanRecord(nextRecord));
        return nextRecord;
      });

      res.json({ success: true, subject: updated });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update catalogue subject.',
        code: err?.code || 'UPDATE_CATALOG_FAILED',
      });
    }
  });

  // =========================================================================
  // 6. MASTER ADMIN: SECTION-SPECIFIC SUBJECT OFFERINGS
  // =========================================================================

  router.get('/admin/offerings', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = req.query.sectionId ? String(req.query.sectionId).trim() : '';
    const classId = req.query.classId ? String(req.query.classId).trim() : '';

    try {
      const subjectDocs = await deps.db.listDocs('subjects', admin.idToken, 1000);
      const offerings = subjectDocs
        .map((d) => ({ id: d.id, ...d.data }) as SubjectConfig)
        .filter((s) => (!sectionId || s.sectionId === sectionId) && (!classId || s.classId === classId))
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

      res.json({ success: true, offerings });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load section subject offerings.' });
    }
  });

  router.post('/admin/offerings', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { classId, sectionId, catalogSubjectId, customName, customCode, creditHours, description } =
      req.body || {};
    const cleanClassId = String(classId || '').trim();
    const cleanSectionId = String(sectionId || '').trim();
    const cleanCatalogId = String(catalogSubjectId || '').trim();

    if (!cleanClassId || !cleanSectionId) {
      res.status(400).json({
        error: 'classId and sectionId are required to create a section subject offering.',
        code: 'MISSING_CLASS_OR_SECTION',
      });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const offering = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [classRaw, sectionRaw, catalogRaw, allSubjectDocs, allCatalogDocs] = await Promise.all([
          tx.getDoc('academicClasses', cleanClassId),
          tx.getDoc('sections', cleanSectionId),
          cleanCatalogId ? tx.getDoc('subjectCatalog', cleanCatalogId) : Promise.resolve(null),
          tx.listDocs('subjects', 1000),
          tx.listDocs('subjectCatalog', 500),
        ]);

        if (!classRaw) {
          throw { status: 404, code: 'CLASS_NOT_FOUND', message: 'Parent class not found.' };
        }
        const parentClass = toAcademicClass(cleanClassId, classRaw);
        if (parentClass.status === 'Archived') {
          throw { status: 409, code: 'CLASS_ARCHIVED', message: 'Cannot add offerings to an archived class.' };
        }

        if (!sectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Target section not found.' };
        }
        const targetSection = toAcademicSection(cleanSectionId, sectionRaw);
        if (targetSection.classId !== parentClass.id) {
          throw {
            status: 400,
            code: 'SECTION_CLASS_MISMATCH',
            message: 'Section does not belong to the specified academic class.',
          };
        }
        if (targetSection.status === 'Archived') {
          throw { status: 409, code: 'SECTION_ARCHIVED', message: 'Cannot add offerings to an archived section.' };
        }

        let resolvedCatalog: SubjectCatalogItem | null = catalogRaw
          ? toCatalogSubject(cleanCatalogId, catalogRaw)
          : null;

        if (cleanCatalogId && !resolvedCatalog) {
          throw {
            status: 404,
            code: 'CATALOG_SUBJECT_NOT_FOUND',
            message: 'Selected catalogue subject was not found.',
          };
        }
        if (resolvedCatalog && resolvedCatalog.status !== 'Active') {
          throw {
            status: 409,
            code: 'CATALOG_SUBJECT_INACTIVE',
            message: `Catalogue subject "${resolvedCatalog.name}" is ${resolvedCatalog.status} and cannot be newly offered.`,
          };
        }

        // If admin creates a quick subject directly from section workspace, also register it cleanly in Central Subject Catalogue
        if (!resolvedCatalog) {
          const cleanName = normalizeAcademicText(customName);
          const cleanCode = normalizeAcademicCode(customCode);
          if (!cleanName || !cleanCode) {
            throw {
              status: 400,
              code: 'MISSING_SUBJECT_SELECTION',
              message: 'Select a subject from the Central Catalogue or provide both subject name and code.',
            };
          }
          const existingCatalog = allCatalogDocs.map((d) => toCatalogSubject(d.id, d.data));
          const conflictCheck = classifyCatalogSubjectConflict(existingCatalog, {
            name: cleanName,
            code: cleanCode,
          });
          if (conflictCheck.kind === 'code_conflict') {
            throw {
              status: 409,
              code: 'CATALOG_CODE_CONFLICT',
              message: `Subject code "${cleanCode}" is already registered in the Central Catalogue as "${conflictCheck.item.name}". Use the matching subject name or pick a distinct subject code.`,
            };
          }
          if (conflictCheck.kind === 'name_conflict') {
            throw {
              status: 409,
              code: 'CATALOG_NAME_CONFLICT',
              message: `Subject "${cleanName}" is already registered in the Central Catalogue under code "${conflictCheck.item.code}". Use code "${conflictCheck.item.code}" or select it from the catalogue.`,
            };
          }
          if (conflictCheck.kind === 'exact_match') {
            // Exact same canonical subject (same code AND same normalized name) -> reuse seamlessly across sections!
            resolvedCatalog = conflictCheck.item;
          } else {
            let newCatId = buildSubjectCatalogId(cleanCode || cleanName);
            if (existingCatalog.some((c) => c.id === newCatId)) {
              newCatId = `${newCatId}_${crypto.randomBytes(3).toString('hex')}`;
            }
            resolvedCatalog = {
              id: newCatId,
              name: cleanName,
              code: cleanCode,
              creditHours: Number(creditHours) || 3,
              description: normalizeAcademicText(description || ''),
              status: 'Active',
              createdAt: nowIso,
              createdBy: admin.email,
              updatedAt: nowIso,
              updatedBy: admin.email,
              archivedAt: null,
              archivedBy: null,
            };
            await tx.setDoc('subjectCatalog', newCatId, cleanRecord(resolvedCatalog));
          }
        }

        const existingOfferings = allSubjectDocs.map((d) => ({ id: d.id, ...d.data }) as SubjectConfig);
        const dup = hasDuplicateSectionOffering(
          existingOfferings,
          targetSection.id,
          resolvedCatalog.id,
          resolvedCatalog.code
        );
        if (dup) {
          throw {
            status: 409,
            code: 'DUPLICATE_SECTION_OFFERING',
            message: `"${resolvedCatalog.name}" (${resolvedCatalog.code}) is already actively offered in ${targetSection.label}.`,
          };
        }

        const canonicalOfferingId = buildSectionOfferingId(targetSection.id, resolvedCatalog.id);
        const canonicalOfferingRaw = await tx.getDoc('subjects', canonicalOfferingId);
        let offeringId = canonicalOfferingId;
        if (canonicalOfferingRaw || existingOfferings.some((o) => o.id === offeringId)) {
          offeringId = `${offeringId}_${crypto.randomBytes(3).toString('hex')}`;
        }

        const assignedClassLabel = formatSectionDisplayLabel(parentClass.name, targetSection.name);
        const newOffering: SubjectConfig = {
          id: offeringId,
          catalogSubjectId: resolvedCatalog.id,
          name: resolvedCatalog.name,
          code: resolvedCatalog.code,
          creditHours: resolvedCatalog.creditHours,
          description: resolvedCatalog.description || '',
          assignedClass: assignedClassLabel,
          classId: parentClass.id,
          className: parentClass.name,
          sectionId: targetSection.id,
          sectionName: targetSection.name,
          academicSession: parentClass.academicSession || targetSection.academicSession || '',
          institutionId: 'awkum',
          institutionName: 'Abdul Wali Khan University Mardan (AWKUM)',
          assignedTeacher: null,
          assignedTeacherId: null,
          assignedTeacherEmail: null,
          teacherEmail: null,
          teacherUid: null,
          status: 'Unassigned',
          offeringStatus: 'active',
          isActive: true,
          isArchived: false,
          invitationId: null,
          invitationCode: null,
          invitationStatus: null,
        };

        await tx.setDoc(
          'subjects',
          offeringId,
          cleanRecord({
            ...newOffering,
            createdAt: nowIso,
            createdBy: admin.email,
            updatedAt: nowIso,
          })
        );
        await tx.addDoc('auditLogs', {
          action: 'SECTION_OFFERING_CREATED',
          performedBy: admin.email,
          details: `Offered "${resolvedCatalog.name}" (${resolvedCatalog.code}) in ${parentClass.name} — Section ${targetSection.name} (${offeringId})`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });

        return newOffering;
      });

      res.status(201).json({ success: true, offering });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to add subject to section.',
        code: err?.code || 'CREATE_OFFERING_FAILED',
      });
    }
  });

  router.post('/admin/offerings/:offeringId/status', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const offeringId = String(req.params.offeringId || '').trim();
    const targetStatus = normalizeEntityStatus(req.body?.status ?? req.body?.offeringStatus);
    const offeringStatusMap: Record<AcademicEntityStatus, 'active' | 'inactive' | 'archived'> = {
      Active: 'active',
      Inactive: 'inactive',
      Archived: 'archived',
    };
    const nextOfferingStatus = offeringStatusMap[targetStatus];
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const updated = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const raw = await tx.getDoc('subjects', offeringId);
        if (!raw) {
          throw { status: 404, code: 'OFFERING_NOT_FOUND', message: 'Section subject offering not found.' };
        }

        const hasTeacher = Boolean(raw.teacherUid || raw.assignedTeacherEmail);
        const nextSubjectStatus =
          targetStatus === 'Archived'
            ? 'Archived'
            : hasTeacher
            ? 'Assigned'
            : 'Unassigned';

        const nextDoc = cleanRecord({
          ...raw,
          offeringStatus: nextOfferingStatus,
          status: nextSubjectStatus,
          isActive: targetStatus === 'Active',
          isArchived: targetStatus === 'Archived',
          archivedAt: targetStatus === 'Archived' ? nowIso : null,
          archivedBy: targetStatus === 'Archived' ? admin.email : null,
          updatedAt: nowIso,
        });

        await tx.setDoc('subjects', offeringId, nextDoc);
        // SECURITY & INTEGRITY: Central Subject Catalogue entry is NEVER deleted or altered here.
        await tx.addDoc('auditLogs', {
          action: `SECTION_OFFERING_${targetStatus.toUpperCase()}`,
          performedBy: admin.email,
          details: `Updated offering "${raw.name}" in ${raw.assignedClass || raw.sectionId} to ${targetStatus} (central catalogue preserved)`,
          category: 'academic',
          status: targetStatus === 'Archived' ? 'warning' : 'success',
          timestamp: nowIso,
        });

        return nextDoc;
      });

      res.json({ success: true, offering: updated });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update offering status.',
        code: err?.code || 'OFFERING_STATUS_FAILED',
      });
    }
  });

  // =========================================================================
  // 7. MASTER ADMIN: STUDENT SECTION ROSTER & CONTROLLED TRANSFER
  // =========================================================================

  router.get('/admin/sections/:sectionId/students', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    try {
      const [sectionRaw, enrollmentDocs, userDocs] = await Promise.all([
        deps.db.getDoc('sections', sectionId, admin.idToken),
        deps.db.listDocs('studentEnrollments', admin.idToken, 2000),
        deps.db.listDocs('users', admin.idToken, 2000),
      ]);

      if (!sectionRaw) {
        res.status(404).json({ error: 'Section not found.', code: 'SECTION_NOT_FOUND' });
        return;
      }
      const section = toAcademicSection(sectionId, sectionRaw);
      const allActiveEnrollments = enrollmentDocs
        .map((d) => toEnrollment(d.id, d.data))
        .filter((e) => e.status === 'active');
      const activeEnrollmentByUid = buildActiveEnrollmentByUidMap(allActiveEnrollments);
      const sectionEnrollments = allActiveEnrollments.filter((e) => e.sectionId === sectionId);

      const dedupedUsers = deduplicateCanonicalUserRecords(
        userDocs
          .filter((u) => !(u.data.status === 'deleted' || u.data.deleted === true || u.data.accountStatus === 'deleted'))
          .map((u) => ({
            ...u.data,
            id: u.id,
            uid: String(u.data.uid || u.id),
          })) as Array<Partial<AdminUser> & Record<string, any>>
      );

      const userByUid = new Map<string, Partial<AdminUser> & Record<string, any>>();
      for (const u of dedupedUsers) {
        const uid = String(u.uid || u.id || '').trim();
        if (uid) userByUid.set(uid, u);
      }

      const requestedGenderFilter = parseExplicitStudentGender(req.query?.gender);
      const enrolledUidSet = new Set<string>();
      const students: Array<{
        enrollmentId: string;
        uid: string;
        name: string;
        email: string;
        studentId: string;
        gender: 'male' | 'female';
        isCR: boolean;
        isGR: boolean;
        status: string;
        enrolledAt: string;
        sectionId: string;
        classId: string;
      }> = [];

      for (const enr of sectionEnrollments) {
        const u = userByUid.get(enr.studentUid);
        if (u && !isActiveStudentAccount(u, { includeSuspended: true })) {
          continue;
        }
        enrolledUidSet.add(enr.studentUid);
        const resolvedGender = normalizeStudentGender(u?.gender ?? enr.gender);
        students.push({
          enrollmentId: enr.id,
          uid: enr.studentUid,
          name: u?.name || enr.studentName,
          email: u?.email || enr.studentEmail,
          studentId: u?.studentId || enr.studentId || '',
          gender: resolvedGender,
          isCR:
            section.assignedCRUid === enr.studentUid ||
            (Boolean(section.assignedCREmail) &&
              normalizeAcademicKey(section.assignedCREmail) === normalizeAcademicKey(enr.studentEmail)),
          isGR:
            section.assignedGRUid === enr.studentUid ||
            (Boolean(section.assignedGREmail) &&
              normalizeAcademicKey(section.assignedGREmail) === normalizeAcademicKey(enr.studentEmail)),
          status: u?.status || 'active',
          enrolledAt: enr.enrolledAt,
          sectionId: enr.sectionId,
          classId: enr.classId,
        });
      }

      // Include legacy students without an active enrollment in ANY section whose strict section placement matches this section
      const targetScope = {
        sectionId: section.id,
        classId: section.classId,
        className: section.className,
        sectionName: section.name,
        sectionLabel: section.label,
      };
      for (const [uid, u] of userByUid.entries()) {
        if (enrolledUidSet.has(uid)) continue;
        // If student has an active enrollment in another section, NEVER fall back to user profile fields
        if (activeEnrollmentByUid.has(uid)) continue;
        if (
          !doesStudentBelongToSection({
            user: u,
            activeEnrollment: null,
            targetSection: targetScope,
            options: { includeSuspended: true },
          })
        ) {
          continue;
        }
        const resolvedGender = normalizeStudentGender(u.gender);
        students.push({
          enrollmentId: u.enrollmentId || '',
          uid,
          name: u.name || u.email || 'Student',
          email: u.email || '',
          studentId: u.studentId || '',
          gender: resolvedGender,
          isCR:
            section.assignedCRUid === uid ||
            (Boolean(section.assignedCREmail) &&
              normalizeAcademicKey(section.assignedCREmail) === normalizeAcademicKey(u.email)),
          isGR:
            section.assignedGRUid === uid ||
            (Boolean(section.assignedGREmail) &&
              normalizeAcademicKey(section.assignedGREmail) === normalizeAcademicKey(u.email)),
          status: u.status || 'active',
          enrolledAt: u.registeredAt || '',
          sectionId: section.id,
          classId: section.classId,
        });
      }

      const filteredStudents = requestedGenderFilter
        ? students.filter((s) => s.gender === requestedGenderFilter)
        : students;

      filteredStudents.sort((a, b) => a.name.localeCompare(b.name));
      res.json({ success: true, section, students: filteredStudents });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load section students.' });
    }
  });

  router.post('/admin/enrollments/transfer', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const { studentUid, targetClassId, targetSectionId, reason } = req.body || {};
    const cleanUid = String(studentUid || '').trim();
    const cleanTargetClassId = String(targetClassId || '').trim();
    const cleanTargetSectionId = String(targetSectionId || '').trim();
    const cleanReason = normalizeAcademicText(reason || 'Admin-controlled section transfer');

    if (!cleanUid || !cleanTargetClassId || !cleanTargetSectionId) {
      res.status(400).json({
        error: 'studentUid, targetClassId, and targetSectionId are required.',
        code: 'MISSING_TRANSFER_PARAMS',
      });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const result = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [
          targetClassRaw,
          targetSectionRaw,
          userRaw,
          allEnrollments,
          allCRAssignments,
          allGRAssignments,
        ] = await Promise.all([
          tx.getDoc('academicClasses', cleanTargetClassId),
          tx.getDoc('sections', cleanTargetSectionId),
          tx.getDoc('users', cleanUid),
          tx.listDocs('studentEnrollments', 2000),
          tx.listDocs('crAssignments', 1000),
          tx.listDocs('grAssignments', 1000).catch(() => []),
        ]);

        if (!userRaw) {
          throw { status: 404, code: 'STUDENT_NOT_FOUND', message: 'Student profile not found.' };
        }
        if (userRaw.role === 'teacher' || userRaw.role === 'master_admin') {
          throw {
            status: 400,
            code: 'INVALID_TRANSFER_TARGET',
            message: 'Only student accounts can be transferred between academic sections.',
          };
        }
        if (!targetClassRaw) {
          throw { status: 404, code: 'CLASS_NOT_FOUND', message: 'Destination class not found.' };
        }
        const destClass = toAcademicClass(cleanTargetClassId, targetClassRaw);
        if (destClass.status !== 'Active') {
          throw {
            status: 409,
            code: 'DESTINATION_CLASS_INACTIVE',
            message: 'Cannot transfer student into an inactive or archived class.',
          };
        }
        if (!targetSectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Destination section not found.' };
        }
        const destSection = toAcademicSection(cleanTargetSectionId, targetSectionRaw);
        if (destSection.classId !== destClass.id) {
          throw {
            status: 400,
            code: 'SECTION_CLASS_MISMATCH',
            message: 'Destination section does not belong to destination class.',
          };
        }
        if (destSection.status !== 'Active') {
          throw {
            status: 409,
            code: 'DESTINATION_SECTION_INACTIVE',
            message: 'Cannot transfer student into an inactive or archived section.',
          };
        }

        const activeEnrollments = allEnrollments
          .map((d) => toEnrollment(d.id, d.data))
          .filter((e) => e.studentUid === cleanUid && e.status === 'active');

        const previousEnrollment = activeEnrollments[0] || null;
        if (previousEnrollment && previousEnrollment.sectionId === destSection.id) {
          throw {
            status: 409,
            code: 'ALREADY_IN_TARGET_SECTION',
            message: 'Student is already actively enrolled in this section.',
          };
        }

        // Transition all existing active enrollments for this student to 'transferred'
        for (const oldEnr of activeEnrollments) {
          await tx.setDoc(
            'studentEnrollments',
            oldEnr.id,
            cleanRecord({
              ...oldEnr,
              status: 'transferred',
              transferredAt: nowIso,
              transferredBy: admin.email,
              transferReason: cleanReason,
              updatedAt: nowIso,
            })
          );
        }

        // Revalidate CR & GR appointments: revoke any active appointment in the old section automatically
        const studentEmail = String(userRaw.email || '').trim().toLowerCase();
        const oldActiveCRs = allCRAssignments.filter(
          (d) =>
            d.data.status === 'active' &&
            (d.data.uid === cleanUid ||
              (studentEmail && String(d.data.email || '').trim().toLowerCase() === studentEmail))
        );
        const oldActiveGRs = allGRAssignments.filter(
          (d) =>
            d.data.status === 'active' &&
            (d.data.uid === cleanUid ||
              (studentEmail && String(d.data.email || '').trim().toLowerCase() === studentEmail))
        );
        let crRevokedOnTransfer = false;
        let grRevokedOnTransfer = false;

        for (const crDoc of oldActiveCRs) {
          crRevokedOnTransfer = true;
          await tx.setDoc(
            'crAssignments',
            crDoc.id,
            cleanRecord({
              ...crDoc.data,
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: admin.email,
              revocationReason: `Automatic CR revocation upon section transfer to ${destSection.label}`,
            })
          );

          const oldSecId = String(crDoc.data.sectionId || previousEnrollment?.sectionId || '');
          if (oldSecId) {
            const oldSecRaw = await tx.getDoc('sections', oldSecId);
            if (oldSecRaw && (oldSecRaw.assignedCRUid === cleanUid || normalizeAcademicKey(oldSecRaw.assignedCREmail) === studentEmail)) {
              await tx.setDoc(
                'sections',
                oldSecId,
                cleanRecord({
                  ...oldSecRaw,
                  assignedCRUid: null,
                  assignedCRName: null,
                  assignedCREmail: null,
                  updatedAt: nowIso,
                })
              );
              await tx.setDoc(
                'classes',
                oldSecId,
                cleanRecord({
                  id: oldSecId,
                  class: oldSecRaw.className || '',
                  section: oldSecRaw.name || '',
                  classId: oldSecRaw.classId || '',
                  sectionId: oldSecId,
                  assignedCR: null,
                  assignedCREmail: null,
                  assignedCRUid: null,
                  assignedGR: oldSecRaw.assignedGRName || null,
                  assignedGREmail: oldSecRaw.assignedGREmail || null,
                  assignedGRUid: oldSecRaw.assignedGRUid || null,
                  status: oldSecRaw.status || 'Active',
                  isArchived: oldSecRaw.status === 'Archived',
                  updatedAt: nowIso,
                })
              );
            }
          }
        }

        for (const grDoc of oldActiveGRs) {
          grRevokedOnTransfer = true;
          await tx.setDoc(
            'grAssignments',
            grDoc.id,
            cleanRecord({
              ...grDoc.data,
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: admin.email,
              revocationReason: `Automatic GR revocation upon section transfer to ${destSection.label}`,
            })
          );

          const oldSecId = String(grDoc.data.sectionId || previousEnrollment?.sectionId || '');
          if (oldSecId) {
            const oldSecRaw = await tx.getDoc('sections', oldSecId);
            if (oldSecRaw && (oldSecRaw.assignedGRUid === cleanUid || normalizeAcademicKey(oldSecRaw.assignedGREmail) === studentEmail)) {
              await tx.setDoc(
                'sections',
                oldSecId,
                cleanRecord({
                  ...oldSecRaw,
                  assignedGRUid: null,
                  assignedGRName: null,
                  assignedGREmail: null,
                  updatedAt: nowIso,
                })
              );
              await tx.setDoc(
                'classes',
                oldSecId,
                cleanRecord({
                  id: oldSecId,
                  class: oldSecRaw.className || '',
                  section: oldSecRaw.name || '',
                  classId: oldSecRaw.classId || '',
                  sectionId: oldSecId,
                  assignedCR: oldSecRaw.assignedCRName || null,
                  assignedCREmail: oldSecRaw.assignedCREmail || null,
                  assignedCRUid: oldSecRaw.assignedCRUid || null,
                  assignedGR: null,
                  assignedGREmail: null,
                  assignedGRUid: null,
                  status: oldSecRaw.status || 'Active',
                  isArchived: oldSecRaw.status === 'Archived',
                  updatedAt: nowIso,
                })
              );
            }
          }
        }

        const newEnrollmentId = `enr_${cleanUid}_${crypto.randomBytes(4).toString('hex')}`;
        const destLabel = formatSectionDisplayLabel(destClass.name, destSection.name);
        const newEnrollment: StudentEnrollment = {
          id: newEnrollmentId,
          studentUid: cleanUid,
          studentEmail,
          studentName: String(userRaw.name || studentEmail || 'Student'),
          studentId: userRaw.studentId || undefined,
          gender: getNormalizedStudentGender(userRaw, previousEnrollment),
          classId: destClass.id,
          className: destClass.name,
          sectionId: destSection.id,
          sectionName: destSection.name,
          assignedClass: destLabel,
          academicSession: destClass.academicSession || destSection.academicSession || '',
          status: 'active',
          registrationStatus: 'approved',
          enrolledAt: nowIso,
          approvedAt: nowIso,
          approvedBy: admin.email,
          transferredAt: null,
          transferredBy: null,
          previousEnrollmentId: previousEnrollment?.id || null,
          transferReason: cleanReason,
          updatedAt: nowIso,
        };

        await tx.setDoc('studentEnrollments', newEnrollmentId, cleanRecord(newEnrollment));

        // Update user profile (revoking CR/GR role if student held representative role in previous section)
        const updatedUser = cleanRecord({
          ...userRaw,
          classId: destClass.id,
          className: destClass.name,
          sectionId: destSection.id,
          sectionName: destSection.name,
          assignedClass: destLabel,
          academicSession: newEnrollment.academicSession,
          enrollmentId: newEnrollmentId,
          ...(crRevokedOnTransfer
            ? {
                role: 'student',
                roles: ['student'],
                isCR: false,
                crStatus: 'revoked',
                crRevokedAt: nowIso,
                crRevocationReason: `Automatically revoked upon transfer to ${destLabel}`,
              }
            : {}),
          ...(grRevokedOnTransfer
            ? {
                role: 'student',
                roles: ['student'],
                isGR: false,
                grStatus: 'revoked',
                grRevokedAt: nowIso,
                grRevocationReason: `Automatically revoked upon transfer to ${destLabel}`,
              }
            : {}),
          updatedAt: nowIso,
        });
        await tx.setDoc('users', cleanUid, updatedUser);

        await tx.addDoc('auditLogs', {
          action: 'STUDENT_SECTION_TRANSFERRED',
          performedBy: admin.email,
          details: `Transferred ${newEnrollment.studentName} (${studentEmail}) from ${previousEnrollment?.assignedClass || userRaw.assignedClass || 'Unassigned'} to ${destLabel}${crRevokedOnTransfer ? ' (previous section CR revoked)' : ''}${grRevokedOnTransfer ? ' (previous section GR revoked)' : ''}`,
          category: 'academic',
          status: 'success',
          timestamp: nowIso,
        });

        return {
          enrollment: newEnrollment,
          previousEnrollmentId: previousEnrollment?.id || null,
          previousSectionLabel: previousEnrollment?.assignedClass || userRaw.assignedClass || null,
          crRevokedOnTransfer,
          grRevokedOnTransfer,
        };
      });

      if (deps.onSectionMembershipChanged) {
        const labels = Array.from(
          new Set(
            [
              result.enrollment?.assignedClass,
              result.previousSectionLabel,
              ...(Array.isArray((result as any).affectedSectionLabels)
                ? (result as any).affectedSectionLabels
                : []),
            ]
              .map((v) => String(v || '').trim())
              .filter(Boolean)
          )
        );
        if (labels.length > 0) {
          Promise.resolve(
            deps.onSectionMembershipChanged({ sectionLabels: labels, idToken: admin.idToken })
          ).catch(() => {});
        }
      }

      res.json({ success: true, ...result });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to transfer student.',
        code: err?.code || 'TRANSFER_FAILED',
      });
    }
  });

  // =========================================================================
  // 8. MASTER ADMIN: SECTION-WISE CR MANAGEMENT (Strict Section Scope)
  // =========================================================================

  router.get('/admin/sections/:sectionId/cr', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    try {
      const [sectionRaw, crDocs] = await Promise.all([
        deps.db.getDoc('sections', sectionId, admin.idToken),
        deps.db.listDocs('crAssignments', admin.idToken, 1000),
      ]);

      if (!sectionRaw) {
        res.status(404).json({ error: 'Section not found.', code: 'SECTION_NOT_FOUND' });
        return;
      }
      const section = toAcademicSection(sectionId, sectionRaw);
      const sectionLabelKey = normalizeAcademicKey(section.label).replace(/\s+/g, '');

      const history = crDocs
        .map((d) => ({ id: d.id, ...d.data }))
        .filter((a: any) => {
          if (a.sectionId && a.sectionId === sectionId) return true;
          if (!a.sectionId && a.assignedClass) {
            return normalizeAcademicKey(a.assignedClass).replace(/\s+/g, '') === sectionLabelKey;
          }
          return false;
        })
        .sort((a: any, b: any) => Date.parse(b.grantedAt || '') - Date.parse(a.grantedAt || ''));

      const activeCR = history.find((a: any) => a.status === 'active') || null;
      res.json({ success: true, section, activeCR, history });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load section CR details.' });
    }
  });

  router.post('/admin/sections/:sectionId/cr/appoint', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    const { studentUid } = req.body || {};
    const cleanUid = String(studentUid || '').trim();
    if (!cleanUid) {
      res.status(400).json({ error: 'studentUid is required to appoint a Section CR.', code: 'MISSING_STUDENT_UID' });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const outcome = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [sectionRaw, userRaw, enrollmentDocs, crDocs] = await Promise.all([
          tx.getDoc('sections', sectionId),
          tx.getDoc('users', cleanUid),
          tx.listDocs('studentEnrollments', 2000),
          tx.listDocs('crAssignments', 1000),
        ]);

        if (!sectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
        }
        const section = toAcademicSection(sectionId, sectionRaw);
        if (section.status !== 'Active') {
          throw {
            status: 409,
            code: 'SECTION_INACTIVE',
            message: 'Cannot appoint a CR for an inactive or archived section.',
          };
        }

        const studentEnrollment = enrollmentDocs
          .map((d) => toEnrollment(d.id, d.data))
          .find((e) => e.studentUid === cleanUid && e.status === 'active');

        const eligibility = isStudentEligibleForSectionCR(
          userRaw as Partial<AdminUser> | null,
          studentEnrollment || null,
          section.id,
          section.label
        );
        if (!eligibility.eligible) {
          const isGenderMismatch = eligibility.code === 'GENDER_MISMATCH_FOR_CR';
          throw {
            status: isGenderMismatch ? 409 : 403,
            code: eligibility.code || 'STUDENT_NOT_ENROLLED_IN_SECTION',
            message: eligibility.reason || 'Student is not eligible for CR appointment in this section.',
          };
        }

        const studentEmail = String(userRaw!.email || '').trim().toLowerCase();
        const studentName = String(userRaw!.name || studentEmail || 'Student');
        const sectionLabelKey = normalizeAcademicKey(section.label).replace(/\s+/g, '');

        // Enforce strict One Active CR Per Section (Revoke-Before-Reappoint)
        const existingSectionCRs = crDocs.filter((d) => {
          if (d.data.status !== 'active') return false;
          if (d.data.sectionId) return d.data.sectionId === section.id;
          return (
            d.data.assignedClass &&
            normalizeAcademicKey(d.data.assignedClass).replace(/\s+/g, '') === sectionLabelKey
          );
        });
        const hasExistingSectionCR =
          existingSectionCRs.length > 0 ||
          Boolean(section.assignedCRUid || section.assignedCREmail);

        if (hasExistingSectionCR) {
          const activeCRDoc = existingSectionCRs[0]?.data;
          const activeCRUid = String(activeCRDoc?.uid || section.assignedCRUid || '').trim();
          const activeCRName = String(
            activeCRDoc?.name || section.assignedCRName || activeCRDoc?.email || section.assignedCREmail || 'Another student'
          ).trim();
          throw {
            status: 409,
            code: 'ACTIVE_CR_ALREADY_EXISTS',
            message:
              activeCRUid && activeCRUid === cleanUid
                ? `${studentName} is already the active Class Representative for ${section.label}.`
                : `${activeCRName} is currently appointed as Class Representative for ${section.label}. Revoke the active CR role first before appointing another student.`,
          };
        }

        // Create authoritative CR assignment record bound to classId + sectionId + uid
        const crDocId = `cr_${section.id}_${cleanUid}_${crypto.randomBytes(3).toString('hex')}`;
        const crRecord = cleanRecord({
          id: crDocId,
          uid: cleanUid,
          email: studentEmail,
          name: studentName,
          studentId: userRaw!.studentId || '',
          classId: section.classId,
          className: section.className,
          sectionId: section.id,
          sectionName: section.name,
          assignedClass: section.label,
          status: 'active',
          grantedAt: nowIso,
          grantedBy: admin.email,
          revokedAt: null,
          revokedBy: null,
          revocationReason: null,
        });
        await tx.setDoc('crAssignments', crDocId, crRecord);

        // Maintain dual-experience role for appointed student (Student Portal + CR Workspace)
        await tx.setDoc(
          'users',
          cleanUid,
          cleanRecord({
            ...userRaw,
            role: 'cr',
            roles: ['student', 'cr'],
            isCR: true,
            crStatus: 'active',
            classId: section.classId,
            className: section.className,
            sectionId: section.id,
            sectionName: section.name,
            assignedClass: section.label,
            crAssignedAt: nowIso,
            crAssignedBy: admin.email,
            crRevokedAt: null,
            crRevocationReason: null,
            crAcknowledged: false,
            updatedAt: nowIso,
          })
        );

        // Sync section & legacy classes mirror
        const updatedSection = cleanRecord({
          ...section,
          assignedCRUid: cleanUid,
          assignedCRName: studentName,
          assignedCREmail: studentEmail,
          updatedAt: nowIso,
          updatedBy: admin.email,
        });
        await tx.setDoc('sections', section.id, updatedSection);
        await tx.setDoc(
          'classes',
          section.id,
          cleanRecord({
            id: section.id,
            class: section.className,
            section: section.name,
            classId: section.classId,
            sectionId: section.id,
            academicSession: section.academicSession || '',
            registrationStatus: section.registrationStatus,
            assignedCR: studentName,
            assignedCREmail: studentEmail,
            assignedCRUid: cleanUid,
            status: section.status,
            isArchived: false,
            updatedAt: nowIso,
          })
        );

        await tx.addDoc('roleAuditLogs', {
          action: 'grant_cr',
          targetUid: cleanUid,
          targetEmail: studentEmail,
          targetClass: section.label,
          classId: section.classId,
          sectionId: section.id,
          performedBy: admin.email,
          reason: `Appointed as Section CR for ${section.label}`,
          timestamp: nowIso,
        });
        await tx.addDoc('auditLogs', {
          action: 'SECTION_CR_APPOINTED',
          performedBy: admin.email,
          details: `Appointed ${studentName} (${studentEmail}) as CR for ${section.label}`,
          category: 'role',
          status: 'success',
          timestamp: nowIso,
        });

        return { appointment: crRecord, section: updatedSection };
      });

      if (deps.onSectionMembershipChanged && outcome.section?.label) {
        Promise.resolve(
          deps.onSectionMembershipChanged({
            sectionLabels: [outcome.section.label],
            idToken: admin.idToken,
          })
        ).catch(() => {});
      }

      res.status(201).json({ success: true, ...outcome });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to appoint Section CR.',
        code: err?.code || 'APPOINT_CR_FAILED',
      });
    }
  });

  router.post('/admin/sections/:sectionId/cr/revoke', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    const cleanReason = normalizeAcademicText(req.body?.reason || 'Revoked by Master Administrator');
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const outcome = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [sectionRaw, crDocs] = await Promise.all([
          tx.getDoc('sections', sectionId),
          tx.listDocs('crAssignments', 1000),
        ]);
        if (!sectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
        }
        const section = toAcademicSection(sectionId, sectionRaw);
        const sectionLabelKey = normalizeAcademicKey(section.label).replace(/\s+/g, '');

        const activeSectionCRs = crDocs.filter((d) => {
          if (d.data.status !== 'active') return false;
          if (d.data.sectionId) return d.data.sectionId === section.id;
          return (
            d.data.assignedClass &&
            normalizeAcademicKey(d.data.assignedClass).replace(/\s+/g, '') === sectionLabelKey
          );
        });

        const revokedUids = new Set<string>();
        for (const crDoc of activeSectionCRs) {
          await tx.setDoc(
            'crAssignments',
            crDoc.id,
            cleanRecord({
              ...crDoc.data,
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: admin.email,
              revocationReason: cleanReason,
            })
          );
          if (crDoc.data.uid) revokedUids.add(String(crDoc.data.uid));
        }
        if (section.assignedCRUid) {
          revokedUids.add(section.assignedCRUid);
        }

        for (const uid of revokedUids) {
          const uRaw = await tx.getDoc('users', uid);
          if (uRaw) {
            await tx.setDoc(
              'users',
              uid,
              cleanRecord({
                ...uRaw,
                role: 'student',
                roles: ['student'],
                isCR: false,
                crStatus: 'revoked',
                crRevokedAt: nowIso,
                crRevocationReason: cleanReason,
                updatedAt: nowIso,
              })
            );
          }
        }

        const updatedSection = cleanRecord({
          ...section,
          assignedCRUid: null,
          assignedCRName: null,
          assignedCREmail: null,
          updatedAt: nowIso,
          updatedBy: admin.email,
        });
        await tx.setDoc('sections', section.id, updatedSection);
        await tx.setDoc(
          'classes',
          section.id,
          cleanRecord({
            id: section.id,
            class: section.className,
            section: section.name,
            classId: section.classId,
            sectionId: section.id,
            academicSession: section.academicSession || '',
            registrationStatus: section.registrationStatus,
            assignedCR: null,
            assignedCREmail: null,
            assignedCRUid: null,
            status: section.status,
            isArchived: section.status === 'Archived',
            updatedAt: nowIso,
          })
        );

        await tx.addDoc('roleAuditLogs', {
          action: 'revoke_cr',
          targetUid: section.assignedCRUid || '',
          targetEmail: section.assignedCREmail || '',
          targetClass: section.label,
          classId: section.classId,
          sectionId: section.id,
          performedBy: admin.email,
          reason: cleanReason,
          timestamp: nowIso,
        });
        await tx.addDoc('auditLogs', {
          action: 'SECTION_CR_REVOKED',
          performedBy: admin.email,
          details: `Revoked Section CR access for ${section.label}: ${cleanReason}`,
          category: 'role',
          status: 'warning',
          timestamp: nowIso,
        });

        return { section: updatedSection, revokedCount: revokedUids.size };
      });

      if (deps.onSectionMembershipChanged && outcome.section?.label) {
        Promise.resolve(
          deps.onSectionMembershipChanged({
            sectionLabels: [outcome.section.label],
            idToken: admin.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, ...outcome });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to revoke Section CR.',
        code: err?.code || 'REVOKE_CR_FAILED',
      });
    }
  });

  // =========================================================================
  // 9. MASTER ADMIN: SECTION-WISE GR MANAGEMENT (Strict Female-Only Scope)
  // =========================================================================

  router.get('/admin/sections/:sectionId/gr', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    try {
      const [sectionRaw, grDocs] = await Promise.all([
        deps.db.getDoc('sections', sectionId, admin.idToken),
        deps.db.listDocs('grAssignments', admin.idToken, 1000).catch(() => []),
      ]);

      if (!sectionRaw) {
        res.status(404).json({ error: 'Section not found.', code: 'SECTION_NOT_FOUND' });
        return;
      }
      const section = toAcademicSection(sectionId, sectionRaw);
      const sectionLabelKey = normalizeAcademicKey(section.label).replace(/\s+/g, '');

      const history = grDocs
        .map((d) => ({ id: d.id, ...d.data }))
        .filter((a: any) => {
          if (a.sectionId && a.sectionId === sectionId) return true;
          if (!a.sectionId && a.assignedClass) {
            return normalizeAcademicKey(a.assignedClass).replace(/\s+/g, '') === sectionLabelKey;
          }
          return false;
        })
        .sort((a: any, b: any) => Date.parse(b.grantedAt || '') - Date.parse(a.grantedAt || ''));

      const activeGR = history.find((a: any) => a.status === 'active') || null;
      res.json({ success: true, section, activeGR, history });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load section GR details.' });
    }
  });

  router.post('/admin/sections/:sectionId/gr/appoint', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    const { studentUid } = req.body || {};
    const cleanUid = String(studentUid || '').trim();
    if (!cleanUid) {
      res.status(400).json({ error: 'studentUid is required to appoint a Section GR.', code: 'MISSING_STUDENT_UID' });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const outcome = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [sectionRaw, userRaw, enrollmentDocs, grDocs] = await Promise.all([
          tx.getDoc('sections', sectionId),
          tx.getDoc('users', cleanUid),
          tx.listDocs('studentEnrollments', 2000),
          tx.listDocs('grAssignments', 1000).catch(() => []),
        ]);

        if (!sectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
        }
        const section = toAcademicSection(sectionId, sectionRaw);
        if (section.status !== 'Active') {
          throw {
            status: 409,
            code: 'SECTION_INACTIVE',
            message: 'Cannot appoint a GR for an inactive or archived section.',
          };
        }

        const studentEnrollment = enrollmentDocs
          .map((d) => toEnrollment(d.id, d.data))
          .find((e) => e.studentUid === cleanUid && e.status === 'active');

        const eligibility = isStudentEligibleForSectionGR(
          userRaw as Partial<AdminUser> | null,
          studentEnrollment || null,
          section.id,
          section.label
        );
        if (!eligibility.eligible) {
          const isGenderMismatch = eligibility.code === 'GENDER_MISMATCH_FOR_GR';
          throw {
            status: isGenderMismatch ? 409 : 403,
            code: eligibility.code || 'STUDENT_NOT_ENROLLED_IN_SECTION',
            message: eligibility.reason || 'Student is not eligible for GR appointment in this section.',
          };
        }

        const studentEmail = String(userRaw!.email || '').trim().toLowerCase();
        const studentName = String(userRaw!.name || studentEmail || 'Student');
        const sectionLabelKey = normalizeAcademicKey(section.label).replace(/\s+/g, '');

        // Enforce strict One Active GR Per Section (Revoke-Before-Reappoint)
        const existingSectionGRs = grDocs.filter((d) => {
          if (d.data.status !== 'active') return false;
          if (d.data.sectionId) return d.data.sectionId === section.id;
          return (
            d.data.assignedClass &&
            normalizeAcademicKey(d.data.assignedClass).replace(/\s+/g, '') === sectionLabelKey
          );
        });
        const hasExistingSectionGR =
          existingSectionGRs.length > 0 ||
          Boolean(section.assignedGRUid || section.assignedGREmail);

        if (hasExistingSectionGR) {
          const activeGRDoc = existingSectionGRs[0]?.data;
          const activeGRUid = String(activeGRDoc?.uid || section.assignedGRUid || '').trim();
          const activeGRName = String(
            activeGRDoc?.name || section.assignedGRName || activeGRDoc?.email || section.assignedGREmail || 'Another student'
          ).trim();
          throw {
            status: 409,
            code: 'ACTIVE_GR_ALREADY_EXISTS',
            message:
              activeGRUid && activeGRUid === cleanUid
                ? `${studentName} is already the active Girl Representative for ${section.label}.`
                : `${activeGRName} is currently appointed as Girl Representative for ${section.label}. Revoke the active GR role first before appointing another student.`,
          };
        }

        const grDocId = `gr_${section.id}_${cleanUid}_${crypto.randomBytes(3).toString('hex')}`;
        const grRecord = cleanRecord({
          id: grDocId,
          uid: cleanUid,
          email: studentEmail,
          name: studentName,
          studentId: userRaw!.studentId || '',
          gender: 'female',
          classId: section.classId,
          className: section.className,
          sectionId: section.id,
          sectionName: section.name,
          assignedClass: section.label,
          status: 'active',
          grantedAt: nowIso,
          grantedBy: admin.email,
          revokedAt: null,
          revokedBy: null,
          revocationReason: null,
        });
        await tx.setDoc('grAssignments', grDocId, grRecord);

        // Maintain dual-experience role for appointed student (Student Portal + GR Workspace)
        await tx.setDoc(
          'users',
          cleanUid,
          cleanRecord({
            ...userRaw,
            gender: 'female',
            role: 'gr',
            roles: ['student', 'gr'],
            isGR: true,
            grStatus: 'active',
            isCR: false,
            crStatus: userRaw?.crStatus === 'revoked' ? 'revoked' : 'none',
            classId: section.classId,
            className: section.className,
            sectionId: section.id,
            sectionName: section.name,
            assignedClass: section.label,
            grAssignedAt: nowIso,
            grAssignedBy: admin.email,
            grRevokedAt: null,
            grRevocationReason: null,
            grAcknowledged: false,
            updatedAt: nowIso,
          })
        );

        // Sync section & legacy classes mirror (preserving active CR slot untouched!)
        const updatedSection = cleanRecord({
          ...section,
          assignedGRUid: cleanUid,
          assignedGRName: studentName,
          assignedGREmail: studentEmail,
          updatedAt: nowIso,
          updatedBy: admin.email,
        });
        await tx.setDoc('sections', section.id, updatedSection);
        await tx.setDoc(
          'classes',
          section.id,
          cleanRecord({
            id: section.id,
            class: section.className,
            section: section.name,
            classId: section.classId,
            sectionId: section.id,
            academicSession: section.academicSession || '',
            registrationStatus: section.registrationStatus,
            assignedCR: section.assignedCRName || null,
            assignedCREmail: section.assignedCREmail || null,
            assignedCRUid: section.assignedCRUid || null,
            assignedGR: studentName,
            assignedGREmail: studentEmail,
            assignedGRUid: cleanUid,
            status: section.status,
            isArchived: false,
            updatedAt: nowIso,
          })
        );

        await tx.addDoc('roleAuditLogs', {
          action: 'grant_gr',
          targetUid: cleanUid,
          targetEmail: studentEmail,
          targetClass: section.label,
          classId: section.classId,
          sectionId: section.id,
          performedBy: admin.email,
          reason: `Appointed as Section GR for ${section.label}`,
          timestamp: nowIso,
        });
        await tx.addDoc('auditLogs', {
          action: 'SECTION_GR_APPOINTED',
          performedBy: admin.email,
          details: `Appointed ${studentName} (${studentEmail}) as GR for ${section.label}`,
          category: 'role',
          status: 'success',
          timestamp: nowIso,
        });

        return { appointment: grRecord, section: updatedSection };
      });

      if (deps.onSectionMembershipChanged && outcome.section?.label) {
        Promise.resolve(
          deps.onSectionMembershipChanged({
            sectionLabels: [outcome.section.label],
            idToken: admin.idToken,
          })
        ).catch(() => {});
      }

      res.status(201).json({ success: true, ...outcome });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to appoint Section GR.',
        code: err?.code || 'APPOINT_GR_FAILED',
      });
    }
  });

  router.post('/admin/sections/:sectionId/gr/revoke', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const sectionId = String(req.params.sectionId || '').trim();
    const cleanReason = normalizeAcademicText(req.body?.reason || 'Revoked by Master Administrator');
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const outcome = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [sectionRaw, grDocs] = await Promise.all([
          tx.getDoc('sections', sectionId),
          tx.listDocs('grAssignments', 1000).catch(() => []),
        ]);
        if (!sectionRaw) {
          throw { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
        }
        const section = toAcademicSection(sectionId, sectionRaw);
        const sectionLabelKey = normalizeAcademicKey(section.label).replace(/\s+/g, '');

        const activeSectionGRs = grDocs.filter((d) => {
          if (d.data.status !== 'active') return false;
          if (d.data.sectionId) return d.data.sectionId === section.id;
          return (
            d.data.assignedClass &&
            normalizeAcademicKey(d.data.assignedClass).replace(/\s+/g, '') === sectionLabelKey
          );
        });

        const revokedUids = new Set<string>();
        for (const grDoc of activeSectionGRs) {
          await tx.setDoc(
            'grAssignments',
            grDoc.id,
            cleanRecord({
              ...grDoc.data,
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: admin.email,
              revocationReason: cleanReason,
            })
          );
          if (grDoc.data.uid) revokedUids.add(String(grDoc.data.uid));
        }
        if (section.assignedGRUid) {
          revokedUids.add(section.assignedGRUid);
        }

        for (const uid of revokedUids) {
          const uRaw = await tx.getDoc('users', uid);
          if (uRaw) {
            await tx.setDoc(
              'users',
              uid,
              cleanRecord({
                ...uRaw,
                role: 'student',
                roles: ['student'],
                isGR: false,
                grStatus: 'revoked',
                grRevokedAt: nowIso,
                grRevocationReason: cleanReason,
                updatedAt: nowIso,
              })
            );
          }
        }

        const updatedSection = cleanRecord({
          ...section,
          assignedGRUid: null,
          assignedGRName: null,
          assignedGREmail: null,
          updatedAt: nowIso,
          updatedBy: admin.email,
        });
        await tx.setDoc('sections', section.id, updatedSection);
        await tx.setDoc(
          'classes',
          section.id,
          cleanRecord({
            id: section.id,
            class: section.className,
            section: section.name,
            classId: section.classId,
            sectionId: section.id,
            academicSession: section.academicSession || '',
            registrationStatus: section.registrationStatus,
            assignedCR: section.assignedCRName || null,
            assignedCREmail: section.assignedCREmail || null,
            assignedCRUid: section.assignedCRUid || null,
            assignedGR: null,
            assignedGREmail: null,
            assignedGRUid: null,
            status: section.status,
            isArchived: section.status === 'Archived',
            updatedAt: nowIso,
          })
        );

        await tx.addDoc('roleAuditLogs', {
          action: 'revoke_gr',
          targetUid: section.assignedGRUid || '',
          targetEmail: section.assignedGREmail || '',
          targetClass: section.label,
          classId: section.classId,
          sectionId: section.id,
          performedBy: admin.email,
          reason: cleanReason,
          timestamp: nowIso,
        });
        await tx.addDoc('auditLogs', {
          action: 'SECTION_GR_REVOKED',
          performedBy: admin.email,
          details: `Revoked Section GR access for ${section.label}: ${cleanReason}`,
          category: 'role',
          status: 'warning',
          timestamp: nowIso,
        });

        return { section: updatedSection, revokedCount: revokedUids.size };
      });

      if (deps.onSectionMembershipChanged && outcome.section?.label) {
        Promise.resolve(
          deps.onSectionMembershipChanged({
            sectionLabels: [outcome.section.label],
            idToken: admin.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, ...outcome });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to revoke Section GR.',
        code: err?.code || 'REVOKE_GR_FAILED',
      });
    }
  });

  // =========================================================================
  // 10. MASTER ADMIN: STUDENT GENDER GOVERNANCE & LEGACY MALE BACKFILL
  // =========================================================================

  router.post('/admin/students/backfill-gender', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const [userDocs, enrollmentDocs] = await Promise.all([
        deps.db.listDocs('users', admin.idToken, 2500),
        deps.db.listDocs('studentEnrollments', admin.idToken, 2500).catch(() => []),
      ]);

      let updatedUsersCount = 0;
      let skippedAlreadySetCount = 0;
      const updatedUserUids = new Set<string>();

      for (const uDoc of userDocs) {
        const data = uDoc.data || {};
        if (!isActiveStudentAccount(data as Partial<AdminUser>) && data.role !== 'student' && data.role !== 'cr' && data.role !== 'gr') {
          continue;
        }
        if (data.role === 'teacher' || data.role === 'master_admin') continue;
        const explicit = parseExplicitStudentGender(data.gender);
        if (explicit) {
          skippedAlreadySetCount += 1;
          continue;
        }
        await deps.db.setDoc(
          'users',
          uDoc.id,
          cleanRecord({
            ...data,
            gender: 'male',
            updatedAt: nowIso,
          }),
          admin.idToken
        );
        updatedUsersCount += 1;
        updatedUserUids.add(String(data.uid || uDoc.id));
      }

      let updatedEnrollmentsCount = 0;
      for (const eDoc of enrollmentDocs) {
        const data = eDoc.data || {};
        if (parseExplicitStudentGender(data.gender)) continue;
        await deps.db.setDoc(
          'studentEnrollments',
          eDoc.id,
          cleanRecord({
            ...data,
            gender: 'male',
            updatedAt: nowIso,
          }),
          admin.idToken
        );
        updatedEnrollmentsCount += 1;
      }

      await deps.db.addDoc(
        'auditLogs',
        {
          action: 'LEGACY_STUDENTS_GENDER_BACKFILLED',
          performedBy: admin.email,
          details: `Assigned default gender 'male' to ${updatedUsersCount} legacy student profile(s) and ${updatedEnrollmentsCount} enrollment record(s). Skipped ${skippedAlreadySetCount} already-tagged account(s).`,
          category: 'user',
          status: 'success',
          timestamp: nowIso,
        },
        admin.idToken
      );

      res.json({
        success: true,
        updatedUsersCount,
        updatedEnrollmentsCount,
        skippedAlreadySetCount,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to backfill legacy student genders.',
        code: 'GENDER_BACKFILL_FAILED',
      });
    }
  });

  router.patch('/admin/users/:uid/gender', async (req: Request, res: Response) => {
    const admin = await resolveMasterAdmin(req, res, deps);
    if (!admin) return;

    const targetUid = String(req.params.uid || '').trim();
    const targetGender = parseExplicitStudentGender(req.body?.gender);
    if (!targetUid || !targetGender) {
      res.status(400).json({
        error: 'A valid target uid and gender ("male" or "female") are required.',
        code: 'INVALID_GENDER_INPUT',
      });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();

    try {
      const outcome = await deps.db.runTransaction(admin.idToken, async (tx) => {
        const [userRaw, enrollmentDocs] = await Promise.all([
          tx.getDoc('users', targetUid),
          tx.listDocs('studentEnrollments', 2000).catch(() => []),
        ]);

        if (!userRaw) {
          throw { status: 404, code: 'USER_NOT_FOUND', message: 'Student profile not found.' };
        }
        if (userRaw.role === 'teacher' || userRaw.role === 'master_admin') {
          throw {
            status: 400,
            code: 'NON_STUDENT_GENDER_UPDATE',
            message: 'Gender scoping applies to student accounts only.',
          };
        }

        // Guardrail: cannot flip gender while holding an active CR or GR appointment
        const isCurrentlyActiveCR =
          userRaw.crStatus === 'active' ||
          userRaw.role === 'cr' ||
          Boolean(userRaw.isCR);
        const isCurrentlyActiveGR =
          userRaw.grStatus === 'active' ||
          userRaw.role === 'gr' ||
          Boolean(userRaw.isGR);

        if (isCurrentlyActiveCR && targetGender !== 'male') {
          throw {
            status: 409,
            code: 'ACTIVE_ROLE_GENDER_CONFLICT',
            message:
              'Revoke this student’s active Class Representative (CR) role first before changing their gender to Female.',
          };
        }
        if (isCurrentlyActiveGR && targetGender !== 'female') {
          throw {
            status: 409,
            code: 'ACTIVE_ROLE_GENDER_CONFLICT',
            message:
              'Revoke this student’s active Girl Representative (GR) role first before changing their gender to Male.',
          };
        }

        const previousGender = parseExplicitStudentGender(userRaw.gender) || 'unset';

        await tx.setDoc(
          'users',
          targetUid,
          cleanRecord({
            ...userRaw,
            gender: targetGender,
            updatedAt: nowIso,
          })
        );

        const matchingEnrollments = enrollmentDocs.filter(
          (d) =>
            d.data.status === 'active' &&
            (d.data.studentUid === targetUid ||
              (userRaw.email &&
                String(d.data.studentEmail || '').trim().toLowerCase() ===
                  String(userRaw.email || '').trim().toLowerCase()))
        );
        for (const enrDoc of matchingEnrollments) {
          await tx.setDoc(
            'studentEnrollments',
            enrDoc.id,
            cleanRecord({
              ...enrDoc.data,
              gender: targetGender,
              updatedAt: nowIso,
            })
          );
        }

        await tx.addDoc('auditLogs', {
          action: 'STUDENT_GENDER_UPDATED',
          performedBy: admin.email,
          details: `Updated gender for ${userRaw.name || userRaw.email || targetUid} from '${previousGender}' to '${targetGender}'`,
          category: 'user',
          status: 'success',
          timestamp: nowIso,
        });

        return { uid: targetUid, gender: targetGender, previousGender };
      });

      res.json({ success: true, ...outcome });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      res.status(status).json({
        error: err?.message || 'Failed to update student gender.',
        code: err?.code || 'UPDATE_GENDER_FAILED',
      });
    }
  });

  return router;
}
