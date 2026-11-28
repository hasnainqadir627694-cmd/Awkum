# AWKUM ClassHub — Target Academic Structure Architecture, Schema, RBAC & UI Blueprint

**Document Status:** Planning Deliverable 2 of 6 (Target Architecture — No Code Modified)  
**Design Precedence:** Preserves all AWKUM ClassHub invariants (`AGENTS.md`, `rules.md`, `design.md`, `DECISIONS.md`), reuses existing multi-subject teacher, Cloudinary profile image, and timetable engines, and eliminates redundant collections.

---

## 1. Architectural Principles & Entity Hierarchy

### 1.1 Target Academic Hierarchy
```
Institution (AWKUM — Garden Campus, Mardan)
 └── Academic Session / Term (optional active term metadata, e.g., Fall 2026)
      └── Academic Class / Program-Batch (academicClasses/{classId})
           │   e.g., "BSCS — 3rd Semester" or "BS Software Engineering — 1st Semester"
           └── Section (sections/{sectionId})
                │   e.g., Section A, Section B, Morning, Evening
                ├── Enrolled Students (studentEnrollments/{studentUid} + users/{uid} projection)
                ├── Section CR Appointment (crAssignments/{sectionId} — single active CR per section, dual-role student+cr)
                ├── Section Timetable (schedules/{sectionId} + scheduleOverrides + scheduleHistory)
                ├── Section Attendance (attendanceSessions — scoped by sectionId)
                └── Section Subject Offerings (sectionSubjects/{sectionSubjectId})
                     │   Links optional subjectCatalog/{catalogId} -> sections/{sectionId}
                     ├── Teacher Invitation (subjectInvitations/{invitationId} -> bound to sectionSubjectId)
                     ├── Active Teacher Assignment (subjectTeacherAssignments/{assignmentId} -> 1 UID -> N offerings)
                     ├── Assignments & Submissions (assignments, submissions -> scoped by sectionId + sectionSubjectId)
                     └── Study Materials & Notices (documents, announcements -> scoped by sectionId + sectionSubjectId)
```

### 1.2 Collection Strategy: Reuse vs New Normalized Entities
To prevent duplicate sources of truth:
- **New Normalized Collections (6):** `academicSessions`, `academicClasses`, `sections`, `subjectCatalog`, `sectionSubjects`, `studentEnrollments` (+ `enrollmentTransferHistory` append-only audit collection).
- **Reused & Extended Existing Collections (Zero Duplication):**
  - `users/{uid}` (canonical identity + read-optimized denormalized enrollment/role projection)
  - `crAssignments` (upgraded from `cr_{email_slug}` to section-keyed `sectionId` authority + historical subcollection/audit records — **no separate `sectionCRAppointments` duplicate collection**)
  - `subjectInvitations`, `subjectTeacherAssignments`, `invitationRedemptions` (reused 100%; extended with mandatory `classId`, `sectionId`, `sectionSubjectId`)
  - `teacherProfiles/{uid}` (preserved 100% for zero-PII Cloudinary avatars; extended with `assignedSectionIds[]`, `assignedSectionSubjectIds[]`)
  - `schedules`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory` (extended with immutable `sectionId`, `classId`, and `sectionSubjectId` on schedule entries)
  - `attendanceSessions`, `assignments`, `submissions`, `documents`, `announcements`, `auditLogs`, `roleAuditLogs` (extended with `classId`, `sectionId`, `sectionSubjectId`)
- **Deprecated Compatibility Collections (Read-Only Mirror During Migration):**
  - Legacy `classes` and `subjects` collections remain readable via a temporary compatibility adapter during phased rollout until all screens and historical records are migrated, then retired cleanly.

---

## 2. Entity Relationship Diagram (Mermaid)

```mermaid
erDiagram
    ACADEMIC_SESSIONS ||--o{ ACADEMIC_CLASSES : "organizes (optional)"
    ACADEMIC_CLASSES ||--o{ SECTIONS : "has_many"
    SUBJECT_CATALOG ||--o{ SECTION_SUBJECTS : "instantiates"
    SECTIONS ||--o{ SECTION_SUBJECTS : "offers"
    SECTIONS ||--o{ STUDENT_ENROLLMENTS : "enrolls"
    USERS ||--o| STUDENT_ENROLLMENTS : "active_enrollment"
    USERS ||--o{ ENROLLMENT_TRANSFER_HISTORY : "transfer_audit"
    SECTIONS ||--o| CR_ASSIGNMENTS : "at_most_one_active_cr"
    USERS ||--o{ CR_ASSIGNMENTS : "appointed_cr_student"
    SECTION_SUBJECTS ||--o{ SUBJECT_INVITATIONS : "generates_invites"
    SECTION_SUBJECTS ||--o{ SUBJECT_TEACHER_ASSIGNMENTS : "assigns_teacher"
    USERS ||--o{ SUBJECT_TEACHER_ASSIGNMENTS : "teaches_multiple"
    USERS ||--o| TEACHER_PROFILES : "public_avatar_projection"
    SECTIONS ||--o| SCHEDULES : "publishes_timetable"
    SECTIONS ||--o{ ATTENDANCE_SESSIONS : "tracks_attendance"
    SECTION_SUBJECTS ||--o{ ASSIGNMENTS : "owns_assignments"
    ASSIGNMENTS ||--o{ SUBMISSIONS : "receives_submissions"
    SECTION_SUBJECTS ||--o{ DOCUMENTS : "hosts_materials"
```

---

## 3. Complete Firestore Data Model Specification

### 3.1 `academicSessions/{sessionId}` (Lightweight Term Container)
- **Purpose:** Optional active term anchor (e.g., `fall_2026`) so future semesters do not collide with historical cohorts.
- **Document ID:** Deterministic slug `sess_{term}_{year}` (e.g., `sess_fall_2026`).
- **Required fields:** `id`, `name` (`"Fall 2026"`), `academicYear` (`"2026-2027"`), `startDate`, `endDate`, `isCurrent` (boolean), `status` (`active | inactive | archived`), `createdAt`, `createdBy`, `updatedAt`.
- **Optional fields:** `notes`, `archivedAt`.
- **Relationship fields:** Referenced by `academicClasses.sessionId`, `sections.sessionId`, `studentEnrollments.sessionId`.
- **Status lifecycle:** `active -> inactive -> archived` (only one `isCurrent: true` at a time).
- **Read roles:** Public/pre-auth (active only) & all signed-in roles.
- **Write roles:** Master Admin only (via backend API).
- **Backend-only operations:** Setting `isCurrent` atomically clears `isCurrent` on previous session.
- **Required indexes:** `(status ASC, isCurrent DESC)`.
- **Historical retention:** Never auto-deleted; archived sessions retain read-only historical references.

### 3.2 `academicClasses/{classId}`
- **Purpose:** Parent academic class/program-batch (e.g., `BS Software Engineering — 1st Semester`, `BSCS — 3rd Semester`).
- **Document ID:** Immutable opaque/slug ID `acls_{ulid_or_uuid}` (never renamed if display title changes; uniqueness enforced via normalized `normalizedKey` = `{departmentSlug}__{codeSlug}__{semesterSlug}__{sessionId}`).
- **Required fields:** `id`, `name` (`"BS Software Engineering"`), `code` (`"BSSE-1"`), `department`, `program` (`"BS Software Engineering"`), `semester` (`"1st Semester"`), `normalizedKey`, `status` (`active | inactive | archived`), `registrationOpen` (boolean), `sectionCount` (int), `studentCount` (int), `createdAt`, `createdBy`, `updatedAt`.
- **Optional fields:** `sessionId`, `academicYear`, `description`, `displayOrder`, `deactivatedAt`, `archivedAt`, `legacyClassNames[]`.
- **Relationship fields:** Parent of `sections.classId`, `sectionSubjects.classId`, `studentEnrollments.classId`.
- **Status lifecycle:** `active <-> inactive -> archived`. Deactivating/archiving a class closes student registration and blocks new assignments without deleting historical attendance/grades.
- **Read roles:** Pre-auth registration (`status == 'active' && registrationOpen == true` via public registration view or `/api/academic/registration-options`), all signed-in users (active), Master Admin (all).
- **Write roles:** Backend-only (Master Admin authenticated via Express).
- **Backend-only operations:** Create (duplicate `normalizedKey` check), Update metadata, Status transitions, Cascade-status warnings, Exceptional Permanent Delete (if enabled per ADR-001).
- **Required indexes:** `(status ASC, registrationOpen ASC, displayOrder ASC)`, `(department ASC, status ASC)`, `(normalizedKey ASC)`.
- **Historical retention:** Retained when `inactive`/`archived` so old enrollments, attendance, and schedules resolve class metadata cleanly.

### 3.3 `sections/{sectionId}`
- **Purpose:** Child operational cohort belonging to exactly one `academicClass` (e.g., `Section A`, `Section B`, `Morning`, `Evening`).
- **Document ID:** Immutable `sec_{ulid_or_uuid}` (retains `legacyClassDocId` e.g. `cls_bscs_3a` and `legacyLabel` e.g. `"BSCS 3A"` for migration mapping).
- **Required fields:** `id`, `classId`, `className`, `classCode`, `sectionName` (`"A"` or `"Morning"`), `displayLabel` (`"BSCS 3rd — Section A"`), `normalizedSectionKey` (`{classId}__{sectionSlug}`), `status` (`active | inactive | archived`), `registrationOpen` (boolean), `enrolledCount` (int), `activeSubjectCount` (int), `activeCRUid` (string | null), `activeCRName` (string | null), `activeCREmail` (string | null), `createdAt`, `createdBy`, `updatedAt`.
- **Optional fields:** `sessionId`, `capacity` (int | null), `shift` (`Morning | Evening | Weekend`), `roomDefault`, `legacyClassDocId`, `legacyAssignedClassLabel`, `deactivatedAt`, `archivedAt`.
- **Relationship fields:** `classId -> academicClasses`, `activeCRUid -> users`, parent of `sectionSubjects`, `studentEnrollments`, `crAssignments`, `schedules`, `attendanceSessions`.
- **Status lifecycle:** `active <-> inactive -> archived`. Cannot be `active` for registration if parent `academicClass` is `inactive` or `archived`.
- **Read roles:** Pre-auth registration (only `status == 'active' && registrationOpen == true` via backend endpoint `/api/academic/registration-options`), enrolled students, section CR, teachers assigned to any `sectionSubject` in this section, Master Admin.
- **Write roles:** Backend-only (Master Admin).
- **Backend-only operations:** Create (uniqueness per `classId`), update capacity/registration toggle, atomic `enrolledCount` adjustment inside enrollment/transfer transactions, atomic `activeCRUid` sync inside CR appointment/revocation transactions.
- **Required indexes:** `(classId ASC, status ASC, sectionName ASC)`, `(status ASC, registrationOpen ASC)`, `(legacyAssignedClassLabel ASC)`.
- **Historical retention:** Preserved on deactivation/archival; students retain read access to historical records; CR/Teacher writes locked if archived.

### 3.4 `subjectCatalog/{catalogSubjectId}`
- **Purpose:** Reusable institution-wide course definition (e.g., `CS-102 Programming Fundamentals`, 3 credit hours) so Admin does not re-enter syllabus metadata when offering the same course in Section A, Section B, and Section C.
- **Document ID:** `cat_{codeSlug}_{shortId}` (unique on normalized `code`).
- **Required fields:** `id`, `code` (`"CS-102"`), `name` (`"Programming Fundamentals"`), `creditHours` (number), `department`, `status` (`active | inactive | archived`), `createdAt`, `createdBy`, `updatedAt`.
- **Optional fields:** `description`, `defaultSemester`, `syllabusSummary`.
- **Relationship fields:** Optional parent template for `sectionSubjects.catalogSubjectId`.
- **Status lifecycle:** `active <-> inactive -> archived`. Archiving catalog entry prevents creating *new* offerings from it without breaking existing `sectionSubjects`.
- **Read roles:** Master Admin, Teachers (for linked subjects).
- **Write roles:** Backend-only (Master Admin).
- **Backend-only operations:** Create/update with unique normalized course `code` validation.
- **Required indexes:** `(status ASC, code ASC)`, `(department ASC, status ASC)`.
- **Historical retention:** Retained indefinitely for course code consistency.

### 3.5 `sectionSubjects/{sectionSubjectId}`
- **Purpose:** **Core academic offering unit** — a specific subject offered to a specific Section (e.g., `Programming Fundamentals` for `BSSE 1st — Section A` is completely independent from `Programming Fundamentals` for `BSSE 1st — Section B`).
- **Document ID:** `ssub_{ulid_or_uuid}` (retains `legacySubjectId` for migrated records).
- **Required fields:** `id`, `classId`, `className`, `sectionId`, `sectionName`, `sectionDisplayLabel`, `catalogSubjectId` (string | null), `subjectCode`, `subjectName`, `creditHours`, `normalizedOfferingKey` (`{sectionId}__{subjectCodeSlug}`), `assignmentStatus` (`unassigned | invited | assigned | revoked`), `status` (`active | inactive | archived`), `activeTeacherUid` (string | null), `activeTeacherName` (string | null), `activeTeacherEmail` (string | null), `activeAssignmentId` (string | null), `createdAt`, `createdBy`, `updatedAt`.
- **Optional fields:** `sessionId`, `description`, `legacySubjectId`, `legacyAssignedClass`, `activeInvitationId`, `invitationStatus`, `teacherAssignedAt`, `deactivatedAt`, `archivedAt`.
- **Relationship fields:** `classId -> academicClasses`, `sectionId -> sections`, `catalogSubjectId -> subjectCatalog`, `activeTeacherUid -> users`, `activeAssignmentId -> subjectTeacherAssignments`.
- **Status lifecycle:** `active <-> inactive -> archived`. `assignmentStatus`: `unassigned -> invited -> assigned -> unassigned` (on revocation).
- **Read roles:** Master Admin; Students enrolled in `sectionId` (only `status == 'active'`); Section CR for `sectionId`; Teachers with an `active` `subjectTeacherAssignment` for this `sectionSubjectId`.
- **Write roles:** Backend-only (Master Admin for CRUD & status; Express transaction on invitation claim/revocation).
- **Backend-only operations:** Creation with duplicate `(sectionId, subjectCode)` rejection, status changes, atomic binding/vacating of `activeTeacherUid`.
- **Required indexes:**
  - `(sectionId ASC, status ASC, subjectName ASC)`
  - `(classId ASC, sectionId ASC, status ASC)`
  - `(activeTeacherUid ASC, status ASC)`
  - `(normalizedOfferingKey ASC)`
- **Historical retention:** Deactivating/archiving hides from active student/teacher workspaces while preserving linked assignments, submissions, documents, and attendance references.

### 3.6 `studentEnrollments/{studentUid}` & `enrollmentTransferHistory/{transferId}`
- **Purpose:** Authoritative, immutable-by-student binding between a registered Student UID and their active `classId` + `sectionId`.
- **Document ID:** `studentEnrollments/{studentUid}` (enforces **at most one active primary section enrollment per student** by primary key!). `enrollmentTransferHistory/{autoId}` is append-only.
- **Required fields (`studentEnrollments`):** `studentUid`, `studentEmail`, `studentName`, `studentId` (roll number), `classId`, `className`, `sectionId`, `sectionName`, `sectionDisplayLabel`, `enrollmentStatus` (`active | transferred | suspended | withdrawn | graduated`), `enrolledAt`, `enrolledVia` (`self_registration | admin_assigned | migration`), `updatedAt`.
- **Optional fields:** `sessionId`, `department`, `semester`, `previousSectionId`, `transferredAt`, `transferredBy`, `transferReason`.
- **Required fields (`enrollmentTransferHistory`):** `id`, `studentUid`, `fromClassId`, `fromSectionId`, `toClassId`, `toSectionId`, `performedByUid`, `performedByEmail`, `reason`, `crRevokedDuringTransfer` (boolean), `transferredAt`.
- **Relationship fields:** `studentUid -> users/{uid}`, `classId -> academicClasses`, `sectionId -> sections`.
- **Read roles:** Student (own `studentEnrollments/{uid}` only), Section CR (enrollments where `sectionId == cr.sectionId`), Assigned Teachers (enrollments where `sectionId` is in teacher's active `assignedSectionIds`), Master Admin (all).
- **Write roles:** **Backend-only** (Express `POST /api/student/register-enrollment` and `POST /api/admin/students/transfer`). Students **cannot** create or mutate `studentEnrollments` directly in Firestore.
- **Backend-only operations:**
  - Registration: Validates `class.status == 'active' && class.registrationOpen`, `section.status == 'active' && section.registrationOpen`, `section.capacity` check, writes `studentEnrollments/{uid}` + projects `classId`, `sectionId`, `assignedClass` onto `users/{uid}` + increments `sections.enrolledCount` atomically in a transaction.
  - Transfer: Validates target section active & within capacity, checks if student is currently active CR of old section (if so, revokes CR atomically with audit log or requires explicit confirmation), decrements old `sections.enrolledCount`, increments new `sections.enrolledCount`, updates `studentEnrollments/{uid}` and `users/{uid}`, appends `enrollmentTransferHistory`.
- **Required indexes:** `(sectionId ASC, enrollmentStatus ASC, studentName ASC)`, `(classId ASC, enrollmentStatus ASC)`, `enrollmentTransferHistory: (studentUid ASC, transferredAt DESC)`.
- **Historical retention:** `enrollmentTransferHistory` is append-only immutable. Past submissions and attendance remain tagged with the `sectionId` active when they were recorded.

### 3.7 `crAssignments/{sectionId}` (Authoritative Active Slot) + `crAppointmentHistory/{historyId}`
- **Purpose:** Enforces **at most one active CR per section** structurally via document ID (`crAssignments/{sectionId}`), while preserving dual-role (`roles: ['student', 'cr']`) Student Portal access.
- **Document ID:** `crAssignments/{sectionId}` (replaces `cr_{email_slug}` as authoritative active CR lookup; legacy `cr_{email_slug}` retired after migration). `crAppointmentHistory/{autoId}` stores all past appointments and revocations.
- **Required fields (`crAssignments/{sectionId}`):** `sectionId`, `classId`, `className`, `sectionName`, `sectionDisplayLabel`, `crUid`, `crEmail`, `crName`, `studentId`, `status` (`active | vacant | revoked`), `grantedAt`, `grantedByUid`, `grantedByEmail`, `updatedAt`.
- **Optional fields:** `revokedAt`, `revokedByUid`, `revokedByEmail`, `revocationReason`, `replacedPreviousCrUid`.
- **Relationship fields:** `sectionId -> sections`, `classId -> academicClasses`, `crUid -> users/{uid}` (MUST have active `studentEnrollments/{crUid}.sectionId == sectionId`).
- **Status lifecycle:** `vacant -> active -> revoked/replaced -> vacant/active`.
- **Read roles:** Master Admin; the CR themselves (`crUid == request.auth.uid`); Students enrolled in `sectionId` (name/badge only, no PII); Teachers assigned to `sectionId`.
- **Write roles:** **Backend-only** (`POST /api/admin/cr/appoint`, `POST /api/admin/cr/revoke`).
- **Backend-only operations (Atomic Transaction):**
  1. Verify target user exists, is active student, is NOT teacher/admin, and `studentEnrollments/{targetUid}.sectionId == sectionId` (strict same-section rule!).
  2. Check if target student is already active CR of another section (reject unless explicit transfer/revoke first).
  3. If section already has a different active CR (`prevCrUid`), atomically revert `users/{prevCrUid}` (`roles: ['student']`, `isCR: false`, `crStatus: 'revoked'`, `crSectionId: null`) and append revocation to `crAppointmentHistory`.
  4. Write `crAssignments/{sectionId}` with `status: 'active'`, update `users/{targetUid}` (`roles: ['student', 'cr']`, `isCR: true`, `crStatus: 'active'`, `crSectionId: sectionId`, `crClassId: classId`, `crAcknowledged: false`), update `sections/{sectionId}` (`activeCRUid`, `activeCRName`, `activeCREmail`), append `crAppointmentHistory` and `roleAuditLogs`.
- **Required indexes:** `(crUid ASC, status ASC)`, `(classId ASC, status ASC)`, `crAppointmentHistory: (sectionId ASC, timestamp DESC)`.
- **Historical retention:** Every grant, replacement, and revocation is immutably preserved in `crAppointmentHistory` and `roleAuditLogs`.

### 3.8 `subjectInvitations/{invitationId}` (Reused & Extended)
- **Purpose:** One-time / bounded-use cryptographic teacher invitation tied to a specific `sectionSubjectId`.
- **Document ID:** Existing `inv_{sectionSubjectId}_{random}` (reuses `teacherInvitationHandler.ts`).
- **Required fields:** Existing fields (`id`, `invitationCode`, `invitationCodeHash`, `passwordHash`, `maxUses`, `usedCount`, `status`, `createdAt`, `createdBy`, `expiresAt`, `boundTeacherEmail`) **PLUS mandatory academic scope:** `classId`, `className`, `sectionId`, `sectionName`, `sectionSubjectId`, `subjectId` (aliased to `sectionSubjectId` for backward compatibility), `subjectName`, `subjectCode`, `creditHours`.
- **Status lifecycle:** `active -> claimed | revoked | expired`.
- **Read roles:** Master Admin only (never readable by students or unauthenticated clients; verification happens solely via `POST /api/teacher-invitations/verify` returning non-sensitive `InvitationMetadataPreview`).
- **Write roles:** Backend-only (`teacherInvitationHandler.ts`).
- **Backend-only operations:** CSPRNG code + `scrypt` password generation, rate-limited `/verify` returning class + section + subject preview, atomic transaction `/redeem` supporting both new teacher registration and existing teacher `Add Another Subject` claim.
- **Required indexes:** `(sectionSubjectId ASC, status ASC)`, `(sectionId ASC, status ASC)`, `(invitationCodeHash ASC)`.

### 3.9 `subjectTeacherAssignments/{assignmentId}` (Reused & Extended)
- **Purpose:** Authoritative join entity supporting **One Teacher UID → One Teacher Role → Multiple Independent Section-Subject Assignments** across any combination of classes and sections.
- **Document ID:** Deterministic or unique `sta_{sectionSubjectId}_{teacherUid}_{timestamp}` with uniqueness guard preventing duplicate active assignments for the same `(sectionSubjectId, teacherUid)`.
- **Required fields:** `id`, `teacherUid`, `teacherEmail`, `teacherName`, `classId`, `className`, `sectionId`, `sectionName`, `sectionDisplayLabel`, `sectionSubjectId`, `subjectId` (compat alias), `subjectName`, `subjectCode`, `scopeKey` (`{teacherUid}::{sectionSubjectId}`), `status` (`active | revoked`), `assignedAt`, `assignedBy`, `invitationId`, `updatedAt`.
- **Optional fields:** `revokedAt`, `revokedBy`, `revocationReason`, `teacherWhatsappNumber`.
- **Relationship fields:** `teacherUid -> users/{uid}`, `sectionSubjectId -> sectionSubjects`, `sectionId -> sections`, `classId -> academicClasses`.
- **Read roles:** Master Admin; Teacher (`teacherUid == request.auth.uid`); Students & CR in `sectionId` (to display active instructor identity).
- **Write roles:** Backend-only (`teacherInvitationHandler.ts` transaction).
- **Backend-only operations:**
  - Redemption: Creates `subjectTeacherAssignments`, updates `sectionSubjects/{sectionSubjectId}`, updates `users/{teacherUid}` (`assignedSectionSubjectIds[]`, `assignedSectionIds[]`, `assignedClassIds[]`, `assignedSubjects[]`, `teacherStatus: 'active'`, `subjectAccessStatus: 'active'`), updates `teacherProfiles/{teacherUid}` (`assignedSectionIds[]`, `assignedSectionSubjectIds[]`).
  - Smart Single-Offering Revocation (`POST /api/admin/revoke-subject-assignment`): Marks only target `assignmentId` as `revoked`, vacates `sectionSubjects/{sectionSubjectId}`, recomputes remaining active assignments for `teacherUid`. If `remaining > 0`, teacher stays `teacherStatus: 'active'`, `subjectAccessStatus: 'active'`. If `remaining == 0`, teacher stays `teacherStatus: 'active'` with `subjectAccessStatus: 'revoked'` (can still sign in and claim a new subject via `Add Another Subject`!). Global teacher revocation (`teacherStatus: 'revoked'`) is a separate explicit Admin action that revokes all active assignments and locks the Teacher Portal.
- **Required indexes:**
  - `(teacherUid ASC, status ASC, assignedAt DESC)`
  - `(sectionSubjectId ASC, status ASC)`
  - `(sectionId ASC, status ASC)`
  - `(classId ASC, sectionId ASC, status ASC)`

### 3.10 Operational Academic Collections (Extended with Immutable Scope Keys)
Every operational document carries immutable `classId`, `sectionId`, and (where subject-bound) `sectionSubjectId` alongside legacy `classId`/`assignedClass` display strings during transition:
- **`schedules/{sectionId}`** (and `scheduleDrafts/{sectionId}`, `scheduleOverrides`, `scheduleHistory`): Keyed by `sectionId`; each item in `items[]` references `sectionSubjectId`, `subjectName`, `subjectCode`, `teacherUid`, `teacherName`.
- **`attendanceSessions/{sessionKey}`**: Always stores `classId`, `sectionId`, `sectionDisplayLabel`, optional `sectionSubjectId` (depending on ADR-002 reconciliation), `date`, `recordedByUid`, `finalized`, `records` map (keyed by `studentUid` with `rollNumber` metadata).
- **`assignments/{assignmentId}`**: Always stores `classId`, `sectionId`, `sectionSubjectId`, `subjectId` (compat), `createdByUid`.
- **`submissions/{assignmentId}_{studentUid}`**: Always stores `assignmentId`, `classId`, `sectionId`, `sectionSubjectId`, `studentUid`.
- **`documents/{documentId}`**: Always stores `classId`, `sectionId`, `sectionSubjectId`, `uploadedByUid`.
- **`announcements/{noticeId}`**: Stores explicit `targetScope` (`institution | class | section | section_subject`), `targetClassId`, `targetSectionId`, `targetSectionSubjectId`.

---

## 4. End-to-End Workflows

1. **Admin Academic Setup:** Admin creates `academicClass` (e.g., `BSCS 3rd Semester`) → adds child `sections` (`Section A`, `Section B`) with `registrationOpen: true` and optional capacity → adds subjects either from `subjectCatalog` or directly as `sectionSubjects` per section (independently per section).
2. **Dynamic Cascading Student Registration:**
   - Pre-auth `LoginScreen` fetches `GET /api/academic/registration-options` (returns only `active` classes with `registrationOpen == true` and their `active`, `registrationOpen`, non-full child sections — zero PII exposed).
   - Step 1: Student selects **Class** → Step 2: **Section** dropdown dynamically filters to that class's eligible sections (if none exist, registration clearly displays an empty state and disables submission).
   - Student submits form → Firebase Auth creates user → Client calls `POST /api/student/register-enrollment` with verified Firebase ID Token + `{ classId, sectionId, fullName, fatherName }` → Backend validates class/section status & capacity in a Firestore transaction → creates `studentEnrollments/{uid}`, updates `users/{uid}` with immutable enrollment scope, increments `sections/{sectionId}.enrolledCount`, writes `auditLogs`.
3. **Section-Scoped CR Appointment & Revocation:**
   - Admin selects Class → Section → candidate picker fetches **only active enrolled students in `studentEnrollments` where `sectionId == targetSectionId`** (and excludes teachers/admins).
   - Admin clicks **Appoint CR** → `POST /api/admin/cr/appoint` atomically replaces any existing CR of that section, updates `crAssignments/{sectionId}`, updates `users/{uid}` (`roles: ['student', 'cr']`, `crSectionId: sectionId`), updates `sections/{sectionId}`, logs to `crAppointmentHistory` + `roleAuditLogs`.
   - Student sees CR confirmation banner and switches freely between Student Portal and CR Workspace (`#student` ↔ `#cr`).
   - On **Revoke CR** (`POST /api/admin/cr/revoke`), `crAssignments/{sectionId}` marks `revoked`, `users/{uid}` reverts to `roles: ['student']`, `isCR: false`, `crStatus: 'revoked'`, `crSectionId: null`, and CR Workspace locks immediately while Student Portal remains 100% functional.
4. **Teacher Invitation, Claim & Multi-Subject Switching:**
   - Admin opens `sectionSubject` (e.g., `BSCS 3rd — Section B — Data Structures`) → clicks **Generate Teacher Invitation** → `POST /api/teacher-invitations/create` binds code + salted `scrypt` password hash to `sectionSubjectId` + `classId` + `sectionId`.
   - **New Teacher:** Enters code + password on Login screen → `/verify` shows `"BSCS 3rd — Section B · Data Structures (CS-201)"` → registers/verifies → `/redeem` atomically creates `subjectTeacherAssignments`, activates `users/{uid}` with `roles: ['teacher']`, initializes `teacherProfiles/{uid}`.
   - **Existing Teacher (`Add Another Subject`):** Opens hamburger menu in Teacher Portal → enters second subject's code + password → `/verify` previews `"BSSE 1st — Section A · Programming Fundamentals"` → confirms → `/redeem` appends a second independent `subjectTeacherAssignments` doc without duplicating the user account or altering the first subject.
   - **Context Switching:** `TeacherSubjectContext` detects `activeAssignments.length > 1`, displays the Global Subject Switcher (`Class — Section — Subject`), and dynamically re-scopes roster, assignments, submissions, documents, timetable slots, and attendance views on selection.
5. **Smart Revocation & Profile Image Consistency:**
   - Revoking one `sectionSubjectId` removes only that offering from the teacher's active workspace and `teacherProfiles/{uid}.assignedSectionIds` (if they no longer teach any other subject in that section).
   - `GET /api/profile-image/view/:targetUid` verifies caller authorization using authoritative `sectionId` and `sectionSubjectId` membership (Teacher sees enrolled students in their active sections; Student sees teachers actively assigned to their `sectionId`; CR sees students in `crSectionId`; Admin sees all; Students NEVER see other students' private photos).

---

## 5. RBAC, Firestore Security Rules & Threat Mitigations

### 5.1 Security Rule Architecture (Least-Privilege Enforcement)
Helper predicates in `firestore.rules` (using `get()` lookups cached per request):
- `userDoc()` → `get(/databases/$(database)/documents/users/$(request.auth.uid)).data`
- `isMasterAdmin()` → existing verified UID/email + role check (`users/{uid}.role == 'master_admin'`)
- `isActiveStudentInSection(sectionId)` → `userDoc().enrollmentStatus == 'active' && userDoc().sectionId == sectionId`
- `isActiveCRForSection(sectionId)` → `userDoc().crStatus == 'active' && userDoc().crSectionId == sectionId && get(/databases/$(database)/documents/crAssignments/$(sectionId)).data.crUid == request.auth.uid && get(/databases/$(database)/documents/crAssignments/$(sectionId)).data.status == 'active'`
- `isActiveTeacherForSectionSubject(sectionSubjectId)` → `userDoc().teacherStatus == 'active' && sectionSubjectId in userDoc().assignedSectionSubjectIds`
- `isActiveTeacherForSection(sectionId)` → `userDoc().teacherStatus == 'active' && sectionId in userDoc().assignedSectionIds`

### 5.2 Collection Access Matrix

| Collection | Student | Section CR | Teacher | Master Admin |
| :--- | :--- | :--- | :--- | :--- |
| `academicClasses`, `sections` | Read active own/public | Read active | Read assigned sections | Read all (Write via Backend) |
| `subjectCatalog` | Deny | Deny | Read linked | Read all (Write via Backend) |
| `sectionSubjects` | Read own `sectionId` (`active`) | Read own `sectionId` | Read assigned `sectionSubjectId` | Read all (Write via Backend) |
| `studentEnrollments` | Read own `{uid}` only | Read own `sectionId` | Read assigned `sectionIds` | Read all (Write via Backend) |
| `crAssignments` | Read own `sectionId` | Read own `sectionId` | Read assigned `sectionIds` | Read all (Write via Backend) |
| `subjectInvitations` | **Deny** | **Deny** | **Deny** (Backend API only) | Read all (Write via Backend) |
| `subjectTeacherAssignments` | Read active in own `sectionId` | Read active in own `sectionId` | Read own `teacherUid` | Read all (Write via Backend) |
| `teacherProfiles` | Read teachers in own `sectionId` | Read teachers in own `sectionId` | Read/update own profile | Read/write all |
| `schedules`, `scheduleOverrides`, `scheduleHistory` | Read own `sectionId` | Read/Write own `sectionId` (`drafts`/`schedules`/`overrides`) | Read assigned `sectionIds` | Read/Write all |
| `attendanceSessions` | Read own `sectionId` | Read/Create/Correct own `sectionId` (while active CR) | Read assigned `sectionIds` / `sectionSubjectIds` | Read/Write all |
| `assignments`, `documents` | Read own `sectionId` | Read own `sectionId` | Read/Write own `sectionSubjectId` (while active) | Read/Write all |
| `submissions` | Read/Create/Update own `{assignmentId}_{uid}` (in own `sectionId`) | Own submissions only | Read/Grade for own `sectionSubjectId` | Read all |

### 5.3 Explicit Threat Mitigations (11 Attack Scenarios)
1. **Student registering into inactive/archived/full section:** Blocked server-side in `POST /api/student/register-enrollment` inside a Firestore transaction; client cannot directly set `studentEnrollments` or change `users/{uid}.sectionId`.
2. **Student self-transferring sections via Firestore SDK:** `firestore.rules` locks `classId`, `sectionId`, `assignedClass`, `enrollmentStatus` on `users/{uid}` `allow update`; `studentEnrollments` is `allow write: if false`.
3. **Student reading another section's subjects/assignments/documents/attendance:** Blocked by `isActiveStudentInSection(resource.data.sectionId)` in `firestore.rules` AND section-filtered queries in `App.tsx`.
4. **Student reading another student's submissions:** `submissions` rule restricts student read/write strictly to `resource.data.studentUid == request.auth.uid`.
5. **CR marking attendance or publishing timetable for another section:** `attendanceSessions` and `schedules` rules require `isActiveCRForSection(request.resource.data.sectionId)` AND backend verification checks `crAssignments/{sectionId}`.
6. **Appointing a student from Section A as CR of Section B:** Rejected by `POST /api/admin/cr/appoint` verifying `studentEnrollments/{uid}.sectionId == targetSectionId`.
7. **Revoked CR retaining write access from cached browser tab:** `isActiveCRForSection()` verifies live Firestore `crAssignments/{sectionId}` + `users/{uid}.crStatus == 'active'`; writes fail immediately with `PERMISSION_DENIED`.
8. **Teacher claiming an invitation for an inactive/archived section or replaying a claimed/revoked code:** Blocked atomically inside `teacherInvitationHandler.ts` transaction (checks `section.status == 'active'`, `sectionSubject.status == 'active'`, `invitation.status`, `usedCount < maxUses`, `expiresAt`, `boundTeacherEmail`, `scrypt` + `timingSafeEqual`).
9. **Teacher accessing/modifying assignments or roster of an unassigned section-subject:** Blocked by `isActiveTeacherForSectionSubject(sectionSubjectId)` in `firestore.rules` and server-side middleware.
10. **Revoked single-subject teacher losing unrelated subjects or continuing to write to revoked subject:** Transaction removes only target `sectionSubjectId` from `users/{uid}.assignedSectionSubjectIds[]`; remaining subjects stay intact while Firestore rules immediately reject writes to the revoked `sectionSubjectId`.
11. **Unauthorized Cloudinary profile photo access across sections:** `GET /api/profile-image/view/:targetUid` checks `sectionId` and `sectionSubjectId` membership via backend Firestore lookup before minting short-lived signed Cloudinary URL; student-to-student photo access remains strictly denied.

---

## 6. Lifecycle & Revocation Policy Matrix

| Action | Trigger | Reversible? | Preserves History? | Effect on Active Access |
| :--- | :--- | :--- | :--- | :--- |
| **Deactivate Class / Section / Subject** | Admin toggle | Yes (`inactive -> active`) | **Yes (100%)** | Closes new registrations & invitations; existing users retain read-only visibility or clear inactive notice. |
| **Archive Class / Section / Subject** | Admin semester close | Restricted (Admin restore) | **Yes (100%)** | Moves out of active views; freezes all new writes (attendance, assignments, submissions); preserves full transcripts/audit logs. |
| **Revoke Section CR** | Admin CR panel / Student transfer | Yes (re-appoint) | **Yes (100%)** | Removes `cr` role & `crSectionId`; preserves `student` role and Student Portal completely. |
| **Revoke Single Teacher Subject** | Admin Teacher panel | Yes (new invite) | **Yes (100%)** | Marks target `subjectTeacherAssignments` `revoked`, vacates `sectionSubject`, keeps teacher's other subjects active. |
| **Revoke Global Teacher Role** | Admin Panel Access Mgmt | Yes (Admin reinstate) | **Yes (100%)** | Revokes all active assignments, sets `teacherStatus: 'revoked'`, locks Teacher Portal; preserves Auth account & historical authored work. |
| **Permanent Cascade Deletion** *(Policy ADR-001)* | Admin Danger Gate (Typed Name + Password Re-auth) | **No** | **No (Purges linked docs)** | Existing v2.25.0 behavior (`academicDeletionHandler.ts`). Recommended to restrict strictly to empty/mistakenly-created entities OR keep behind Danger Zone once Deactivate/Archive is active (awaiting institutional confirmation). |

---

## 7. Complete UI/UX Screen Inventory (Preserving AWKUM `design.md` Identity)

All views strictly adhere to `design.md` tokens (`#F8F0E5` canvas, `#FFF9F1` warm ivory cards, `#493222` espresso primary, `#38271C` text, `#668064` sage positive, `#C84B31` terracotta danger/alert, mobile-first ergonomics, zero fake data).

### 7.1 Master Admin Portal Screens (13 Required Views)
1. **Academic Structure Dashboard** (extends `AdminDashboardOverview.tsx`): Live counts of active Classes, Sections, Section Subjects, Unassigned Offerings, Vacant CR Sections, Open Registration Sections, plus quick-create actions. Empty state prompts creating the first Academic Class.
2. **Classes Management Screen** (new hierarchical top level in `ClassesSectionsView.tsx` or `AcademicStructureView.tsx`): List/filter `academicClasses` by department, semester, status (`Active | Inactive | Archived`); Create/Edit modal; Toggle Registration Open; drill into Child Sections.
3. **Class Detail & Sections Screen** (nested view inside selected Class): Displays class metadata + grid/table of child `sections` with capacity bar (`enrolledCount / capacity`), CR badge, subject count, registration toggle, Add Section modal.
4. **Section Workspace / Detail Screen** (tabbed hub for one `sectionId`): Four tabs — *Overview & Capacity*, *Enrolled Students (with Transfer action)*, *Section CR*, *Section Subjects & Timetable*.
5. **Subject Catalog Screen** (tab inside `SubjectsManagementView.tsx`): Reusable master courses (`code`, `name`, `creditHours`, `department`) with Create/Edit/Deactivate and "Assign to Sections" bulk/single action.
6. **Section Subjects Screen** (primary tab in `SubjectsManagementView.tsx`): Filterable by Class → Section → Status (`Unassigned | Invited | Assigned`); add subject to a section (from catalog or custom), view active teacher, generate invitation, deactivate/archive.
7. **Section-Scoped Teacher Invitation Management Screen** (extends `TeacherAssignmentsView.tsx`): Filter by Class → Section → Offering; shows active invitation metadata (`code`, expiry, `usedCount/maxUses`, bound email), one-time password reveal on creation, regenerate/revoke actions.
8. **Teacher Multi-Subject Assignment Directory** (view mode in `TeacherAssignmentsView.tsx`): Teacher-centric table showing each Teacher UID → all assigned `Class — Section — Subject` chips, with per-offering Revoke and Global Revoke separation.
9. **Section CR Management Screen** (extends `CRAssignmentsView.tsx`): Grouped by Class → Section; Appoint CR modal strictly queries `studentEnrollments` for that `sectionId`; shows current CR + replacement warning + Revoke modal + CR appointment history drawer.
10. **Student Roster & Enrollment Transfer Modal** (in `UserManagementView.tsx` & Section Workspace): Filter students by Class → Section; Transfer Student modal selects Target Class → Target Section, validates capacity, warns if student is currently CR of source section, requires reason, and displays transfer history.
11. **Admin Attendance & Schedule Oversight** (extends `AttendanceOverviewView.tsx`): Cascading Class → Section filter over real `attendanceSessions` and published `schedules`.
12. **Academic Migration & Data Integrity Console** (Admin Settings / Tools panel): Dry-run audit summary, unmatched legacy records exception list, manual mapping resolver, and migration checkpoint status.
13. **Academic Audit & Activity Logs** (extends `SystemActivityLogsView.tsx`): Filterable by category (`academic`, `enrollment`, `cr`, `teacher_assignment`, `security`) showing immutable `auditLogs`, `roleAuditLogs`, `enrollmentTransferHistory`, and `crAppointmentHistory`.

### 7.2 Student Portal Experiences (6)
1. **Dynamic Cascading Registration (`LoginScreen.tsx`)**: Class dropdown → dynamic Section dropdown (real-time via `/api/academic/registration-options`), removes hardcoded `"BS Software Engineering (Fall 2026)"` text, displays clear empty/closed states when no sections are open.
2. **Scoped Home Dashboard (`HomeScreen.tsx`)**: Displays real enrolled `Class — Section` badge (no `'BSSE 1A'` / `'BSCS 3A'` fallbacks), today's section timetable, upcoming assignments from `sectionSubjects`, and real attendance summary.
3. **Scoped My Subjects (`ClassesScreen.tsx`)**: Lists only `active` `sectionSubjects` for the student's `sectionId`, showing each subject's assigned teacher name & authenticated Cloudinary avatar via `TeacherIdentityContext`.
4. **Scoped Timetable (`ScheduleScreen.tsx`)**: Reads `schedules/{sectionId}` + `scheduleOverrides` for `sectionId`.
5. **Scoped Assignments & Study Materials (`AssignmentsScreen.tsx` + Document modal)**: Strictly queries `assignments` and `documents` where `sectionId == student.sectionId`, isolating personal `submissions/{assignmentId}_{uid}`.
6. **Student Profile (`ProfileScreen.tsx`)**: Read-only display of `Class`, `Section`, `Academic Session`, `Roll Number`, and private avatar upload/removal.

### 7.3 Teacher Portal Experiences (6)
1. **Invitation Verification & Onboarding (`LoginScreen.tsx`)**: Displays verified `Class — Section — Subject (Code)` card before claiming.
2. **Global Subject Switcher (`TeacherLayout.tsx` header & sidebar)**: Appears when `activeAssignments.length > 1`, showing `Subject Name (Code)` + `Class — Section` pill so teachers teaching the same course in Section A & Section B never confuse sections.
3. **`Add Another Subject` Drawer Flow (`TeacherLayout.tsx`)**: Allows existing authenticated teacher to verify and claim additional `sectionSubject` invitations into the same UID seamlessly.
4. **Scoped Subject Workspace (Overview, Assignments, Submissions, Materials, Roster, Attendance View)**: Strictly filtered to `activeAssignment.sectionSubjectId` and `activeAssignment.sectionId`.
5. **No-Active-Subject State (`subjectAccessStatus == 'revoked'`, `teacherStatus == 'active'`)**: Calm informative state explaining that all individual subject assignments were revoked, with a prominent `Claim New Subject Invitation` action.
6. **Global Revoked Teacher Lockout (`TeacherAccessRevokedScreen.tsx`)**: Preserved unchanged when `teacherStatus == 'revoked'`.

### 7.4 CR Portal Experiences (4)
1. **Dual-Experience Switcher (`#student` ↔ `#cr`)**: Preserved unchanged, now displaying verified `sectionDisplayLabel` from `crAssignments/{sectionId}`.
2. **Section-Scoped Roster (`CRClassRosterView.tsx`)**: Queries `studentEnrollments` where `sectionId == crSectionId` (eliminates full-`users` scan and substring collisions).
3. **Section-Scoped Timetable Publisher (`CRScheduleView.tsx`)**: Reads/writes `scheduleDrafts/{sectionId}` and `schedules/{sectionId}` using only `sectionSubjects` belonging to `crSectionId`.
4. **Section-Scoped Attendance Marking, History & PDF Reports (`CRAttendanceMarkingView.tsx`, `CRAttendanceHistoryView.tsx`, `CRMonthlyReportView.tsx`)**: Writes to `attendanceSessions` tagged with immutable `sectionId` + `classId` (+ `sectionSubjectId` per ADR-002), enforcing backend + Firestore Rule CR authorization.
