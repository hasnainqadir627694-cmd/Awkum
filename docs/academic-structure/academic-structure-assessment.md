# AWKUM ClassHub — Existing Academic Structure Assessment

**Document Status:** Planning Deliverable 1 of 6 (Read-Only Codebase Audit)  
**Target System:** AWKUM ClassHub (React 19 + Vite + Tailwind CSS v4 + Express `server.ts` + Firebase Auth + Cloud Firestore + Cloudinary)  
**Audit Basis:** Direct inspection of source files, `firestore.rules`, `firestore.indexes.json`, `firebase.json`, `firebase-blueprint.json`, `server.ts`, `src/server/*`, `src/lib/*`, `src/contexts/*`, `src/components/*`, and project documentation (`AGENTS.md`, `rules.md`, `architecture.md`, `DATA_MODEL.md`, `API_REFERENCE.md`, `SECURITY.md`, `DECISIONS.md`, `design.md`, `TESTING.md`, `CHANGELOG.md`).

---

## 1. Documentation, Environment & Skill Audit Disclosures

Before detailing the system architecture, three factual discrepancies discovered during workspace inspection must be documented transparently:

1. **Agent Skill Inventory Discrepancy (`AGENTS.md` / `docs/agent-skills/installed-skills-manifest.md` vs Disk):**
   - `AGENTS.md` and `docs/agent-skills/installed-skills-manifest.md` list **17 installed project skills** across 5 repositories.
   - Direct inspection of `/.agents/skills/` shows only **4 skill directories currently present on disk**: `code-review-and-quality`, `debugging-and-error-recovery`, `design-system`, and `design-taste-frontend` (alongside 7 shared reference checklists in `/.agents/references/`).
   - The remaining 13 listed project skills (including `firebase-basics`, `firebase-auth-basics`, `firebase-firestore`, `firestore-rules-creation`, `firestore-security-rules-auditor`, `firebase-hosting-basics`, `planning-and-task-breakdown`, `incremental-implementation`, `test-driven-development`, `security-and-hardening`, `impeccable`, `ui-ux-pro-max`, `ui-styling`) are **not present on disk** in `/.agents/skills/`.
   - The system-level Firebase skill (`/skills/system_skills/firebase-integration-rpc/SKILL.md` and `references/firestore-rules-and-blueprint.md`) **is present** and was consulted alongside the 4 on-disk project skills.
2. **Missing Product Specs & Backend Architecture Reality:**
   - No `GEMINI.md`, PRD, SRS, or TRD files exist in the repository. Authoritative project specifications are `AGENTS.md`, `rules.md`, `DECISIONS.md`, `architecture.md`, `DATA_MODEL.md`, `SECURITY.md`, `API_REFERENCE.md`, and `design.md`.
   - **No Firebase Cloud Functions directory (`functions/`) exists.** All trusted backend endpoints run inside the **Express Node.js server (`server.ts`)** (serving Vite middleware in development and `dist/` static assets in production), using Firebase Admin SDK (`adminAuth.verifyIdToken`, optional `adminDb` when service-account credentials are configured) with a Firestore REST API fallback using the caller's verified Firebase ID token.
3. **API Documentation Drift (`API_REFERENCE.md` vs `server.ts`):**
   - `API_REFERENCE.md` still documents legacy endpoints (`/api/auth/validate-cr`, `/api/admin/grant-cr`, `/api/admin/revoke-cr`, `/api/cr/verify-operation`, `/api/admin/cr-assignments`, `/api/admin/delete-auth-user`, `/api/admin/reconcile-auth`, `/api/admin/search-users`) that **do not exist in `server.ts`**.
   - Client code in `src/lib/authService.ts` (lines 356, 1076, 2352) still issues best-effort `fetch()` calls to `/api/admin/search-users` and `/api/admin/grant-cr`, which hit the `/api` 404 fallback in `server.ts` (line 1197).

---

## 2. Complete Current System Inventory (10-Point Codebase Audit)

### 2.1 Existing Firestore Collections (`firestore.rules` & `src/lib/*`)

| Collection | Current Doc ID Pattern | Primary Writer(s) | Current Role in Academic Structure |
| :--- | :--- | :--- | :--- |
| `users` | Canonical `users/{uid}`; legacy `users/{email_slug}` & `users/master_admin` | Client (`authService.ts`), Express (`teacherInvitationHandler.ts`, `academicDeletionHandler.ts`) | Stores identity, `role`, `roles[]`, `crStatus`, `teacherStatus`, `subjectAccessStatus`, `assignedClass` (string), `assignedSubjects[]`, `assignedClasses[]`, `profileImage`. |
| `classes` | `cls_{program}_{section}` (e.g., `cls_bscs_3a`) | Client (`classService.ts` via Admin), Express (`academicDeletionHandler.ts`) | **Flat combined class + section document** (`class`, `section`, `totalStudents`, `assignedCR`, `assignedCREmail`, `status`). No parent class entity. |
| `subjects` | `subj_{code}_{timestamp}` | Client (`subjectService.ts`), Express (`teacherInvitationHandler.ts`, `academicDeletionHandler.ts`) | **Flat subject document** conflating catalog fields (`name`, `code`, `creditHours`) with a single `assignedClass` string and single-teacher metadata (`teacherUid`, `teacherEmail`, `assignedTeacher`, optional `classId`/`sectionId`). |
| `subjectInvitations` | `inv_{subjectId}_{random}` or `inv_{subjectId}` | Express (`teacherInvitationHandler.ts`), Client fallback | Secure invitation codes + salted `scrypt` password hashes, `maxUses`, `usedCount`, `expiresAt`, `boundTeacherEmail`, `status`, optional `classId`/`className`/`sectionId`/`sectionName`. |
| `subjectTeacherAssignments` | `sta_{subjectId}_{uid}_{ts}` | Express (`teacherInvitationHandler.ts`), Client (`subjectService.ts`) | Authoritative multi-subject teacher link (`teacherUid`, `subjectId`, `assignedClass`, optional `classId`/`sectionId`, `status: active \| revoked`). |
| `invitationRedemptions` | Auto-ID | Express (`teacherInvitationHandler.ts`) | Audit log of invitation claims (`invitationId`, `teacherUid`, `subjectId`, `assignmentId`). |
| `teacherAssignments` | `teacher_{email_slug}` | Client (`authService.ts`) | Legacy per-teacher summary document (overlaps with `subjectTeacherAssignments` and `users/{uid}`). |
| `teacherProfiles` | `{teacherUid}` | Client (`profileImageService.ts`), Express | Zero-PII public/authenticated teacher identity projection (`name`, `department`, `profileImage`, `avatarUrl`, `assignedSubjectIds`, `assignedClasses`) used by `TeacherIdentityContext`. |
| `crAssignments` | `cr_{email_slug}` | Client (`authService.ts`) | Stores `uid`, `email`, `assignedClass` (string), `status: active \| revoked`. **Not keyed by sectionId**; client-written without backend enforcement. |
| `roleAssignments` & `roleAuditLogs` | Auto-ID | Client (`authService.ts`) | Historical role change records & audit trail. |
| `attendanceSessions` | `{classId}_{YYYY-MM-DD}` OR `{classId}_{YYYY-MM-DD}_{subjectId}_{HHmm}` | Client (`attendanceService.ts`) | Stores finalized attendance sessions (`classId` string, optional `subjectId`, `date`, `records` map, `revisions[]`, PDF metadata). |
| `schedules`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory` | `schedule_{cleanClassId}`, `draft_{cleanClassId}`, `{cleanClassId}_{date}_{entryId}`, `{cleanClassId}_v{n}` | Client (`scheduleService.ts`) | Section recurring timetable, drafts, date-specific exceptions, and published version history — keyed by normalized `classId` string. |
| `assignments`, `submissions`, `documents`, `announcements`, `notifications`, `subjectQuestions`, `teacherAlerts` | Auto-ID or deterministic (`{assignmentId}_{studentKey}`) | Client (`teacherService.ts`, `App.tsx`, `crService`) | Academic content & workflows. Most link only by `subjectId` or free-text `targetClass`. |
| `auditLogs`, `aggregates`, `branding`, `systemResetOperations`, `academicDeletionOperations`, `users_backup_archive` | Various | Client & Express | Governance, telemetry, branding, system reset, permanent deletion audits, and user migration archive. |

### 2.2 Existing Role & Authorization Model
- **Four isolated portals** in `src/App.tsx`: `Master Admin` (`AdminLayout`), `Teacher` (`TeacherLayout`), `CR` (`CRLayout` + `Student Portal` toggle), and `Student` (`HomeScreen` / `ClassesScreen` / `ScheduleScreen` / `AssignmentsScreen` / `ProgressScreen`).
- **Dual-Experience CR Model**: Active CRs keep `roles: ['student', 'cr']`, `isCR: true`, `crStatus: 'active'` and toggle between Student Portal (`#student`) and CR Workspace (`#cr`) without re-authenticating.
- **Multi-Subject Teacher Model**: Already supports `One UID -> One Teacher Role -> Multiple Independent SubjectTeacherAssignments`, `TeacherSubjectContext` with `activeAssignments`, Global Subject Switcher (`activeAssignments.length > 1`), `Add Another Subject` hamburger menu flow, and Smart Subject Revocation (`subjectAccessStatus: 'revoked'` distinct from global `teacherStatus: 'revoked'`).
- **Critical Weaknesses Identified in Current Auth/RBAC**:
  1. `verifyCROperationOnServer` (`src/lib/authService.ts`, lines 698–831) runs entirely on the client, does **not** verify that `targetClass` matches the CR's assigned class/section, and **fails open** (`return { authorized: true }` at line 830).
  2. `grantCRAccess` and `revokeCRAccess` (`src/lib/authService.ts`, lines 2180–2480) write directly from the client to Firestore; `grantCRAccess` does **not** actually revoke an existing CR for the same class despite its JSDoc comment (line 2175) claiming it does!
  3. `LoginScreen.tsx` (lines 548–570) contains hardcoded Master Admin email/password branching in frontend code (flagged in Risk Register as a pre-existing security finding; not altered in this planning task).

### 2.3 Existing Student Registration Flow (`src/components/screens/LoginScreen.tsx` & `src/lib/authService.ts`)
- Subscribes to `classes` collection via `subscribeToClasses`, filters `c.status !== 'Inactive'`, and renders a **single flat `<select>` dropdown** (`Enrolled Section`) displaying `${c.class} ${c.section}` (e.g., `BSCS 3A`).
- **Missing two-step cascading Class → Section selection.**
- **Hardcoded institutional copy**: Lines 81 and 1017–1020 hardcode `department = 'Software Engineering'` and display `"Automated Enrollment: 1st Semester — New registrations are enrolled in BS Software Engineering (Fall 2026)"` regardless of the selected class/section.
- **Unvalidated client write**: `registerStudentAccount` writes `assignedClass: selectedClass` directly to `users/{uid}` from the client. There is no server-side validation that the class/section exists, is `active`, is open for registration, or is within capacity; no `classId`, `sectionId`, or `studentEnrollments` record is created.
- **No transfer lock**: `firestore.rules` (lines 273–290) does not prevent a student from editing their own `assignedClass` string via a direct Firestore client call.

### 2.4 Existing Class, Section & Subject Management
- `ClassesSectionsView.tsx` + `classService.ts`: Creates flat `ClassSection` documents (`cls_{program}_{section}`) with a hardcoded program selector (`BSCS`, `BSSE`, `OTHER`). Computes student counts and CR names by scanning `users[]` in memory using loose string comparison (`assignedClass.toLowerCase().replace(/\s+/g, '')`).
- `SubjectsManagementView.tsx` + `subjectService.ts`: Creates flat `SubjectConfig` documents (`subj_{code}_{ts}`) with a single optional `assignedClass` string and automatically triggers teacher invitation generation. There is **no separation** between a reusable Subject Catalog entry (e.g., `CS-102 Programming Fundamentals`) and independent Section Subject Offerings (e.g., `CS-102` for `BSCS — Section A` vs `BSCS — Section B`).
- **Recent Policy Divergence (v2.25.0 Permanent Deletion vs History-Preserving Archival):**
  - In v2.25.0, the user requested removing `Archived` tabs/UI for `classes` and `subjects` and implemented dual-gate (typed name + Master Admin password/Google re-auth) permanent cascade deletion via `/api/admin/academic/delete-subject` and `/api/admin/academic/delete-class` (`src/server/academicDeletionHandler.ts`).
  - Conversely, this planning specification (Parts 2.1, 3, 13) calls for `active` / `inactive` / `archived` lifecycle states that preserve historical academic records while reserving permanent deletion for exceptional Admin-confirmed actions.
  - This conflict is explicitly documented as **Decision ADR-001** in the Risk & Decision Register so the institution can confirm whether both `Deactivate/Archive` (default safe lifecycle) and `Permanent Cascade Delete` (exceptional danger-zone action) should coexist.

### 2.5 Existing Teacher Invitation & Assignment System
- **Strongest existing subsystem.** `src/server/teacherInvitationHandler.ts` + `src/lib/multiSubjectTeachingPolicy.ts` + `src/contexts/TeacherSubjectContext.tsx` already implement:
  - CSPRNG invitation codes (32-char unambiguous alphabet) + 12-char passwords hashed with salted `scrypt` (`timingSafeEqual`).
  - Per-IP/caller rate limiting on `/verify`, `/reserve`, `/redeem`, `/claim`.
  - Configurable `maxUses`, `expiresAt`, `boundTeacherEmail`.
  - Atomic `runTransaction` redemption creating `subjectTeacherAssignments` and `invitationRedemptions`.
  - `POST /api/admin/revoke-subject-assignment` supporting single-subject revocation vs global teacher revocation (`subjectAccessStatus` vs `teacherStatus`).
  - Optional `classId`, `className`, `sectionId`, `sectionName` fields **already defined** in TypeScript interfaces (`src/data/adminData.ts`) and helper `parseClassAndSection` (`src/lib/multiSubjectTeachingPolicy.ts`).
- **Remaining Gaps**: Invitations still bind primarily to legacy `subjects/{subjectId}` rather than an explicit normalized `sectionSubjects/{sectionSubjectId}` (with mandatory immutable `classId` and `sectionId`), and `authService.ts` lines 1711–1795 still retain a legacy client-side fallback claiming `subjectInvitations` on email verification that bypasses the Express transaction if triggered.

### 2.6 Existing CR Assignment & Portal Scoping
- `CRAssignmentsView.tsx` lists flat `classes` and allows appointing any searched student via `grantCRAccess` — **it does not restrict candidates to students enrolled in that exact section** and does not enforce single-active-CR-per-section replacement atomically in the database.
- `CRLayout.tsx` resolves `assignedClass = currentUser.assignedClass || 'BSCS 3A'` (unsafe hardcoded fallback!).
- `subscribeToRealClassStudents` (`src/lib/attendanceService.ts`, lines 759–825) opens a full-collection listener on `collection(db, 'users')` and matches students via **substring `.includes()`** (`targetClassKey.includes(userClassKey) || userClassKey.includes(targetClassKey)`). This causes both unnecessary full-directory reads and cross-section collision risks (e.g., `BSCS 1` matching `BSCS 1A` and `BSCS 10A`).

### 2.7 Existing Timetable, Attendance & Academic Content Scoping
- **Student Portal Leak (Critical Finding in `src/App.tsx`, lines 750–830):**
  - `App.tsx` subscribes to **all** `subjects`, **all** `assignments`, and **all** `documents` across Firestore without filtering by the student's enrolled `sectionId` or `assignedClass`. Only `announcements` applies a client-side `targetClass` string check.
  - Result: In a multi-class/multi-section deployment, a student in `BSSE Section B` currently sees subjects, assignments, and lecture notes belonging to `BSCS Section A`!
- **Attendance Model Discrepancy (`rules.md` vs `src/lib/attendanceService.ts`):**
  - `rules.md` and `DECISIONS.md` specify a *Single Daily Whole-Class Attendance Record* (`{classId}_{YYYY-MM-DD}`).
  - Actual `attendanceService.ts` (lines 45, 135–284, 593–716) and `CRAttendanceMarkingView.tsx` (lines 196–201) evolved to support **both** whole-class daily keys (`getSessionKey`) **and** scheduled per-subject session keys (`getSubjectSessionKey` = `{classId}_{date}_{subjectId}_{startTime}`), feeding `subscribeToStudentSubjectWiseAttendance`.
  - Both modes currently key on mutable `classId` strings (`"BSCS 3A"`) rather than immutable `sectionId` / `sectionSubjectId` IDs.
- **Timetable (`scheduleService.ts`)**: Keyed cleanly per class/section (`schedules/schedule_{cleanClassId}`, `scheduleDrafts/draft_{cleanClassId}`), with versioning (`scheduleHistory`) and date-specific exceptions (`scheduleOverrides`). Needs transition from string slug `cleanClassId` to immutable `sectionId` and `sectionSubjectId` references inside schedule `items[]`.
- **Teacher Profile Images (`profileImageService.ts`, `TeacherIdentityContext.tsx`, `server.ts` lines 816–1114)**:
  - Production-ready private Cloudinary `authenticated` delivery, short-lived signed URLs via `/api/profile-image/view/:targetUid`, zero-PII `teacherProfiles/{uid}`, and batched `onSnapshot` (`in` chunks of 30).
  - Currently authorizes student-to-teacher photo viewing using `normalizeClassKey(assignedClass)` string matching in `server.ts` — should upgrade to authoritative `sectionId` + `sectionSubjectId` verification with legacy string fallback during migration.

### 2.8 Existing Backend Routes (`server.ts` & `src/server/*`)
Verified via direct code scan of `server.ts` and `src/server/*.ts`:
- `GET /api/health`
- `POST /api/profile-image/signature`, `GET /api/profile-image/view/:targetUid`, `POST /api/profile-image/cleanup`
- `POST /api/upload` (Cloudinary academic files)
- `/api/admin/system-reset/*` (`inspect`, `authorize`, `backup`, `execute`, `status/:operationId`, `cancel`)
- `/api/teacher-invitations/*` (`create`, `list`, `by-subject`, `revoke`, `verify`, `reserve`, `redeem`, `claim`)
- `/api/teacher/*` (`assignments`, `resolve-by-subject`)
- `/api/admin/revoke-subject-assignment`
- `/api/admin/academic/*` (`audit-subject`, `delete-subject`, `audit-class`, `delete-class`)

### 2.9 Existing `firestore.rules` & `firestore.indexes.json` Audit
- **Over-Broad Rules Requiring Hardening (`firestore.rules`):**
  - `attendanceSessions` (line 399): `allow read, write: if isSignedIn();` — **any student can currently write or alter any section's attendance!**
  - `submissions` (line 405): `allow read, write: if isSignedIn();` — **any student can read or overwrite another student's submission!**
  - `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory` (lines 518–529): `allow read, write: if isSignedIn();` — **not restricted to section CR / Admin!**
  - `notifications`, `subjectQuestions`, `students` (lines 574–590): `allow read, write: if isSignedIn();` — completely unscoped.
  - `users/{userId}` `allow update` (lines 273–290): Locks `role`, `roles`, `isCR`, `crStatus`, `teacherStatus`, `status`, `emailVerified`, `assignedSubjects`, `assignedClasses` — **but omits `assignedClass`**, allowing a student to self-transfer classes via direct SDK write!
  - `crAssignments` (line 109): `allow read: if isSignedIn()` exposes all CR assignments globally.
- **Indexes (`firestore.indexes.json`):** Currently defines **6 composite indexes** (5 on `subjectTeacherAssignments`, 1 on `subjectInvitations`). Zero indexes exist yet for `sections`, `sectionSubjects`, `studentEnrollments`, `sectionCRAppointments`, `attendanceSessions` by `sectionId`, or `assignments`/`documents` by `sectionSubjectId`.

---

## 3. Feature Status Classification Matrix

| Capability | Status | Concrete Code Evidence & Required Action |
| :--- | :--- | :--- |
| **Multi-Subject Teacher Architecture (1 UID → N Assignments)** | **Implemented — Needs Extension** | `teacherInvitationHandler.ts`, `TeacherSubjectContext.tsx`, `multiSubjectTeachingPolicy.ts` work well. Extend bindings from `subjectId` + `assignedClass` string to canonical `sectionSubjectId` + `classId` + `sectionId`. |
| **Global Subject Switcher & Add Another Subject Flow** | **Implemented — Needs Extension** | Already active in `TeacherLayout.tsx` & `TeacherSubjectContext.tsx`. Update labels and scope keys to show `Class — Section — Subject` distinctly when a teacher teaches the same course across two sections. |
| **Smart Subject Revocation vs Global Teacher Revocation** | **Implemented — Needs Extension** | `/api/admin/revoke-subject-assignment` already preserves teacher account and remaining subjects. Extend to revoke by `sectionSubjectId` and sync `sectionSubjects` + `teacherProfiles` + `schedules`. |
| **Private Cloudinary Profile Images & `teacherProfiles` Projection** | **Fully Implemented (Preserve & Re-scope)** | `server.ts` lines 816–1114, `profileImageService.ts`, `TeacherIdentityContext.tsx`. Keep intact; upgrade `server.ts` authorization check to use `sectionId` + `sectionSubjectId` alongside legacy `assignedClass` fallback. |
| **Dual-Experience CR Portal Switching (`student` + `cr`)** | **Implemented — Needs Extension** | `App.tsx` `#student`/`#cr` switcher & `CRLayout.tsx` work. Remove hardcoded `'BSCS 3A'` fallback; bind CR strictly to authoritative `sectionId` from `sectionCRAppointments`/`crAssignments`. |
| **Parent Academic Classes vs Child Sections Hierarchy** | **Not Implemented** | `classes` is currently flat (`cls_{class}_{section}`). Must introduce normalized `academicClasses` + `sections` collections with dual-read compatibility bridge. |
| **Reusable Subject Catalog vs Independent Section Subject Offerings** | **Not Implemented** | `subjects` conflates course metadata with a single `assignedClass` and single teacher. Must separate `subjectCatalog` (or optional course templates) from `sectionSubjects` offerings. |
| **Dynamic Cascading Class → Section Student Registration** | **Partially Implemented** | `LoginScreen.tsx` reads `classes` dynamically, but only renders a flat single dropdown, hardcodes `"BS Software Engineering (Fall 2026)"` copy, and skips server-side enrollment validation. |
| **Server-Validated Student Enrollment & Controlled Transfers** | **Not Implemented** | No `studentEnrollments` collection, no `enrollmentTransferHistory`, no backend enrollment endpoint, and `users` rules do not lock `assignedClass`/`sectionId`. |
| **Section-Enrolled-Only CR Eligibility & Single-Active-CR Enforcement** | **Partially Implemented** | `CRAssignmentsView.tsx` allows appointing students from any class; `grantCRAccess` writes client-side and does not atomically replace a prior section CR. |
| **Section-Scoped Student Data Isolation (Subjects, Assignments, Docs)** | **Not Implemented (Critical Gap)** | `App.tsx` loads entire `subjects`, `assignments`, and `documents` collections without section filtering, and `firestore.rules` permits broad `isSignedIn()` reads/writes on operational collections. |
| **Timetable Integration per Section** | **Implemented — Needs Extension** | `scheduleService.ts` + `scheduleEngine.ts` already support recurring schedules, versions, and date overrides. Re-key/dual-key by immutable `sectionId` and link entries to `sectionSubjectId`. |
| **Attendance Model (`rules.md` Daily Whole-Class vs `attendanceService.ts` Per-Subject Sessions)** | **Potentially Incompatible (Needs Reconciliation)** | Codebase currently supports both whole-class daily sessions and scheduled subject sessions, both keyed by string `classId`. Reconcile policy decision (ADR-002) and migrate keys to `sectionId` (+ optional `sectionSubjectId`). |
| **Academic Lifecycle (`active`/`inactive`/`archived`) vs Permanent Cascade Delete** | **Potentially Incompatible (Needs Decision)** | v2.25.0 removed Archived UI in favor of permanent dual-gate cascade delete (`academicDeletionHandler.ts`), whereas this master plan prefers non-destructive deactivation/archival to protect academic history. Resolve via ADR-001. |
| **Firestore Security Rules Least-Privilege Scoping** | **Partially Implemented (Critical Gaps)** | `users`, `subjectInvitations`, `subjectTeacherAssignments` have solid rules, but `attendanceSessions`, `submissions`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory`, `notifications`, `subjectQuestions`, `students` are currently open to any signed-in user. |
