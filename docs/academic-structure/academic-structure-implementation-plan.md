# AWKUM ClassHub — Phased Implementation Roadmap (Phases 0–13)

**Document Status:** Planning Deliverable 3 of 6 (Execution Blueprint — Zero Code Modified Yet)  
**Guiding Strategy:** Incremental, zero-downtime rollout using **additive schemas + dual-read compatibility adapters** before switching writes and enforcing strict Firestore Security Rules. Each phase must pass `npm run lint`, `npm run build`, and targeted unit/integration/emulator verification before advancing.

---

## Dependency Overview & Recommended Ordering

```
Phase 0 (Baseline Audit, ADRs & Type Contracts)
  └── Phase 1 (Core Backend: Academic Classes, Sections & Subject Catalog)
        └── Phase 2 (Dual-Read Compatibility Bridge + Legacy Data Dry-Run Audit)
              ├── Phase 3 (Section Subjects + Subject Catalog Offering Management)
              │     └── Phase 4 (Section-Scoped Teacher Invitations & Multi-Subject Extension)
              │           └── Phase 5 (Teacher Portal Multi-Section Switcher & Scoped Queries)
              ├── Phase 6 (Dynamic Cascading Student Registration & Server-Validated Enrollment)
              │     └── Phase 7 (Student Transfers + Section-Enrolled CR Management)
              │           └── Phase 8 (Student Portal & CR Portal Strict Section Isolation)
              └── Phase 9 (Timetable, Attendance, Assignments, Materials & Cloudinary Avatar Re-scoping)
                    └── Phase 10 (Production Data Migration Execution & Reconciliation)
                          └── Phase 11 (Firestore Security Rules & Composite Indexes Hardening)
                                └── Phase 12 (End-to-End Verification, Emulator Suite & Regression QA)
                                      └── Phase 13 (Legacy Adapter Retirement, Documentation Sync & Release)
```

> **Ordering Rationale:** Placing the **Compatibility Bridge & Dry-Run Audit (Phase 2)** early prevents breaking active users during incremental feature rollout, and placing **Strict Firestore Security Rules Hardening (Phase 11)** immediately *after* Production Data Migration (Phase 10) guarantees that migrated documents already possess `classId`, `sectionId`, and `sectionSubjectId` before strict rules reject legacy documents lacking those fields.

---

## Phase 0 — Baseline Lock, Institutional ADRs & Shared Type Contracts
- **Objective:** Resolve open institutional policy decisions (ADR-001 through ADR-006), establish TypeScript interfaces and pure domain policy helpers, and verify baseline test suite passes.
- **Prerequisites:** User sign-off on blocking ADRs (especially ADR-001 Archival vs Permanent Delete and ADR-002 Attendance granularity).
- **Existing files affected:** `src/data/adminData.ts`, `src/data/portalData.ts`, `src/lib/multiSubjectTeachingPolicy.ts`.
- **New files:** `src/lib/academicStructurePolicy.ts` (pure deterministic normalization, key builders, capacity/eligibility validators, zero Firebase imports for fast unit testing).
- **Backend operations:** None yet.
- **Firestore changes:** None.
- **Security Rule changes:** None.
- **UI changes:** None.
- **Tests:** `src/lib/__tests__/academicStructurePolicy.test.ts` (normalization, key collisions, status transition state machine, CR eligibility, capacity validation).
- **Completion criteria:** Blocking ADRs confirmed; policy unit tests 100% green; `npm run lint` & `npm run build` pass.
- **Dependencies:** None.

---

## Phase 1 — Academic Sessions, Parent Classes & Child Sections (Backend + Admin UI)
- **Objective:** Introduce normalized `academicSessions`, `academicClasses`, and `sections` CRUD via trusted Express routes and upgrade Admin Classes & Sections UI to a true two-level hierarchy.
- **Prerequisites:** Phase 0 complete.
- **Existing files affected:** `server.ts`, `src/components/admin/ClassesSectionsView.tsx`, `src/components/admin/AdminLayout.tsx`, `src/lib/classService.ts`.
- **New files:** `src/server/academicStructureHandler.ts` (Express router mounted at `/api/admin/academic-structure`), `src/lib/academicStructureService.ts` (typed client SDK calling Express + Firestore listeners).
- **Backend operations:**
  - `POST/PATCH /api/admin/academic-structure/sessions`
  - `POST/PATCH /api/admin/academic-structure/classes` (uniqueness on `normalizedKey`, status transitions `active|inactive|archived`)
  - `POST/PATCH /api/admin/academic-structure/sections` (uniqueness per `classId`, `capacity`, `registrationOpen`, optional legacy mirror write to `classes` during transition)
- **Firestore changes:** Introduces `academicSessions`, `academicClasses`, `sections`. Dual-writes legacy mirror to `classes` until Phase 13 so legacy listeners do not break.
- **Security Rule changes:** Add temporary read-only rules for `academicSessions`, `academicClasses`, `sections` (writes denied from client; Admin backend only).
- **UI changes:** Hierarchical Classes list → Class Detail → Child Sections grid with capacity bar, registration toggle, status badges (`Active | Inactive | Archived`), and empty states.
- **Tests:** Express handler unit/integration tests (`src/server/__tests__/academicStructureHandler.test.ts`) covering duplicate keys, invalid parent class, status cascading, unauthorized non-admin rejection (403).
- **Completion criteria:** Admin can create/edit/deactivate/archive Classes and child Sections with zero duplicate keys; `npm run lint` & `build` pass.
- **Dependencies:** Phase 0.

---

## Phase 2 — Compatibility Bridge & Non-Destructive Dry-Run Migration Audit
- **Objective:** Build read-only inspection tooling to scan live/emulator legacy records (`classes`, `subjects`, `users`, `crAssignments`, `subjectTeacherAssignments`, `schedules`, `attendanceSessions`, `assignments`, `documents`) and emit a Migration Readiness & Exception Report before any live schema cutover.
- **Prerequisites:** Phase 1 complete.
- **Existing files affected:** `server.ts`, `src/components/admin/SettingsSecurityView.tsx` (or Admin Tools tab).
- **New files:** `src/server/academicMigrationHandler.ts` (`/api/admin/academic-migration/dry-run`), `src/lib/academicCompatResolver.ts` (pure dual-read resolver mapping legacy `assignedClass` strings to `sectionId` cleanly).
- **Backend operations:** `POST /api/admin/academic-migration/dry-run` (read-only Master Admin endpoint producing JSON/UI exception report: matched records, ambiguous strings, orphaned subjects, multi-CR conflicts, missing UIDs).
- **Firestore changes:** None (strictly read-only).
- **Security Rule changes:** None.
- **UI changes:** Admin "Academic Structure Migration Dry-Run" diagnostic card showing counts and unresolved legacy records requiring manual mapping.
- **Tests:** Dry-run parser tests against messy legacy fixtures (whitespace variations, `"BSCS 3A"` vs `"BSCS-3A"`, duplicate user docs, orphaned CRs).
- **Completion criteria:** Dry-run produces deterministic, repeatable audit report without mutating any document.
- **Dependencies:** Phase 1.

---

## Phase 3 — Subject Catalog & Section-Wise Subject Offerings
- **Objective:** Decouple reusable `subjectCatalog` courses from independent `sectionSubjects` offerings so the same course (e.g., `CS-102`) can be offered independently in `BSCS Section A` and `BSCS Section B` with separate teachers, materials, and assignments.
- **Prerequisites:** Phase 1 complete.
- **Existing files affected:** `src/components/admin/SubjectsManagementView.tsx`, `src/lib/subjectService.ts`, `src/server/academicStructureHandler.ts`.
- **New files:** None (extend `academicStructureHandler.ts` & `academicStructureService.ts`).
- **Backend operations:**
  - `POST/PATCH /api/admin/academic-structure/catalog-subjects`
  - `POST/PATCH /api/admin/academic-structure/section-subjects` (enforces unique `(sectionId, subjectCode)`, verifies `section.status == 'active'`, optionally mirrors to legacy `subjects` during bridge)
  - `POST /api/admin/academic-structure/section-subjects/bulk-assign` (assign one catalog subject across multiple selected sections cleanly in a batch).
- **Firestore changes:** Introduces `subjectCatalog` and `sectionSubjects`.
- **Security Rule changes:** Read rules for `subjectCatalog` (Admin/Teacher) and `sectionSubjects` (Admin + scoped preview during transition); client writes denied.
- **UI changes:** Two tabs in `SubjectsManagementView.tsx`: *Section Offerings* (filtered by Class → Section) and *Subject Catalog* (with "Offer in Sections" action).
- **Tests:** Duplicate `(sectionId, subjectCode)` rejection; same course offered in Section A and Section B creates two distinct `sectionSubjectId`s; inactive section blocks new offerings.
- **Completion criteria:** Admin manages Catalog and independent Section Offerings cleanly; existing subjects continue rendering via compat adapter.
- **Dependencies:** Phases 1 & 2.

---

## Phase 4 — Section-Scoped Teacher Invitations & Multi-Subject Assignment Extension
- **Objective:** Upgrade existing `teacherInvitationHandler.ts` so every teacher invitation and `subjectTeacherAssignment` binds explicitly to `sectionSubjectId`, `sectionId`, and `classId` while preserving CSPRNG + `scrypt`, rate limiting, `maxUses`, `expiresAt`, `boundTeacherEmail`, and Smart Subject Revocation.
- **Prerequisites:** Phase 3 complete.
- **Existing files affected:** `src/server/teacherInvitationHandler.ts`, `src/lib/teacherInvitationService.ts`, `src/lib/multiSubjectTeachingPolicy.ts`, `src/lib/authService.ts` (remove unsafe client-side fallback invitation claim in lines 1711–1795!), `src/components/admin/TeacherAssignmentsView.tsx`.
- **New files:** None (reuse existing invitation engine!).
- **Backend operations:**
  - Extend `/api/teacher-invitations/create` to require `sectionSubjectId` (auto-resolving `classId`, `sectionId`, `className`, `sectionName` from Firestore — never trusting client strings).
  - Extend `/api/teacher-invitations/verify` to return `className`, `sectionName`, `sectionDisplayLabel`, `subjectName`, `subjectCode` and reject if parent class/section/offering is inactive/archived.
  - Extend `/api/teacher-invitations/redeem` transaction to write `classId`, `sectionId`, `sectionSubjectId` onto `subjectTeacherAssignments`, update `sectionSubjects/{sectionSubjectId}`, and sync `assignedSectionIds[]`, `assignedSectionSubjectIds[]` on `users/{uid}` and `teacherProfiles/{uid}`.
  - Extend `/api/admin/revoke-subject-assignment` to revoke by `assignmentId`/`sectionSubjectId`, recompute `assignedSectionIds[]` cleanly, and preserve unrelated subjects.
- **Firestore changes:** Populates `classId`, `sectionId`, `sectionSubjectId` on `subjectInvitations`, `subjectTeacherAssignments`, `users`, and `teacherProfiles`.
- **Security Rule changes:** Keep `subjectInvitations` client-unreadable (`allow read, write: if false` except Admin read).
- **UI changes:** `TeacherAssignmentsView.tsx` gains Class → Section filter and Teacher-Centric Multi-Subject Directory view showing all offerings per Teacher UID.
- **Tests:** Extend `src/server/__tests__/teacherInvitationHandler.test.ts` for same-subject-two-sections claim by one teacher, revoked single section-subject preserving second section-subject, archived section blocking redemption.
- **Completion criteria:** Full multi-section teacher lifecycle verified atomically via Express tests; client-side fallback claim removed.
- **Dependencies:** Phase 3.

---

## Phase 5 — Teacher Portal Multi-Section Context Switching & Scoped Workspaces
- **Objective:** Update `TeacherSubjectContext` and all Teacher Portal views so a teacher teaching multiple sections (including the same subject in Section A and Section B) experiences crisp, isolated section-subject switching.
- **Prerequisites:** Phase 4 complete.
- **Existing files affected:** `src/contexts/TeacherSubjectContext.tsx`, `src/components/teacher/TeacherLayout.tsx`, `src/components/teacher/*`, `src/lib/teacherService.ts`.
- **New files:** None.
- **Backend operations:** Extend `GET /api/teacher/assignments` to return full `classId`, `className`, `sectionId`, `sectionName`, `sectionSubjectId`, `sectionDisplayLabel`.
- **Firestore changes:** None (reads extended `subjectTeacherAssignments`).
- **Security Rule changes:** None yet (enforced in Phase 11).
- **UI changes:** Global Subject Switcher displays `Subject Name (Code)` + `Class — Section` badge; switching immediately reloads only that `sectionSubjectId`'s assignments, submissions, materials, and `sectionId`'s enrolled student roster; `Add Another Subject` preview displays full `Class — Section — Subject`.
- **Tests:** Unit tests for `TeacherSubjectContext` selection/revocation fallback and `teacherService` section-subject query scoping.
- **Completion criteria:** Teacher teaching `CS-102` in `BSCS A` and `BSCS B` sees strictly separated students, assignments, and submissions on switch.
- **Dependencies:** Phase 4.

---

## Phase 6 — Dynamic Cascading Student Registration & Server-Validated Enrollment
- **Objective:** Replace flat unvalidated student registration with public active-only Class → Section cascading selection and atomic backend enrollment creation (`studentEnrollments/{uid}`).
- **Prerequisites:** Phase 1 complete.
- **Existing files affected:** `server.ts`, `src/components/screens/LoginScreen.tsx`, `src/lib/authService.ts`.
- **New files:** `src/server/studentEnrollmentHandler.ts` (mounted at `/api/academic/registration-options` and `/api/student/register-enrollment`).
- **Backend operations:**
  - `GET /api/academic/registration-options`: Public, cached/lightweight endpoint returning only `active` + `registrationOpen` classes and their `active` + `registrationOpen` + non-full sections (zero PII).
  - `POST /api/student/register-enrollment`: Requires verified Firebase Auth ID token; atomically validates `classId` + `sectionId` active/open/capacity, prevents duplicate enrollment, writes `studentEnrollments/{uid}` + projects `classId`, `sectionId`, `assignedClass`, `department`, `semester`, `enrollmentStatus: 'active'` onto `users/{uid}`, increments `sections/{sectionId}.enrolledCount`, writes `auditLogs`.
- **Firestore changes:** Populates `studentEnrollments/{uid}` and `sections/{sectionId}.enrolledCount`.
- **Security Rule changes:** Lock `studentEnrollments` against client writes; add `classId`, `sectionId`, `enrollmentStatus` to `users` client-update immutable list.
- **UI changes:** `LoginScreen.tsx` two-step cascading Class → Section selectors; removes hardcoded `"BS Software Engineering (Fall 2026)"` banner; displays clear empty states if no classes/sections are open or selected section is full.
- **Tests:** Backend tests for inactive class rejection, closed section rejection, full capacity rejection, concurrent capacity race in transaction, invalid `sectionId` belonging to different `classId`.
- **Completion criteria:** Zero hardcoded programs/sections in `LoginScreen.tsx`; every new student has a verified `studentEnrollments/{uid}` record.
- **Dependencies:** Phase 1.

---

## Phase 7 — Controlled Student Transfers & Section-Enrolled CR Management
- **Objective:** Implement trusted Admin backend workflows for transferring students across sections and appointing/replacing/revoking section CRs strictly from students enrolled in that exact section.
- **Prerequisites:** Phase 6 complete.
- **Existing files affected:** `server.ts`, `src/components/admin/CRAssignmentsView.tsx`, `src/components/admin/UserManagementView.tsx`, `src/lib/authService.ts` (retire client-side `grantCRAccess`/`revokeCRAccess` and fail-open `verifyCROperationOnServer`!).
- **New files:** `src/server/crManagementHandler.ts` (`/api/admin/cr/appoint`, `/api/admin/cr/revoke`, `/api/cr/verify-operation`), extend `studentEnrollmentHandler.ts` with `POST /api/admin/students/transfer`.
- **Backend operations:**
  - `POST /api/admin/students/transfer`: Validates target section active/capacity, checks if student is active CR of source section (requires `revokeExistingCR: true` flag and revokes CR atomically if set), updates `studentEnrollments/{uid}`, `users/{uid}`, decrements/increments `sections.enrolledCount`, appends `enrollmentTransferHistory`.
  - `POST /api/admin/cr/appoint`: Strictly validates `studentEnrollments/{uid}.sectionId == sectionId` and `role != teacher/master_admin`, atomically revokes any prior active CR for `sectionId`, writes `crAssignments/{sectionId}`, updates `users/{uid}` (`roles: ['student', 'cr']`, `crSectionId: sectionId`), updates `sections/{sectionId}`, appends `crAppointmentHistory` & `roleAuditLogs`.
  - `POST /api/admin/cr/revoke`: Atomically revokes `crAssignments/{sectionId}`, reverts `users/{uid}` to `roles: ['student']`, clears `sections/{sectionId}.activeCRUid`, appends history.
- **Firestore changes:** Transitions `crAssignments` to section-keyed `crAssignments/{sectionId}` and introduces `enrollmentTransferHistory` + `crAppointmentHistory`.
- **Security Rule changes:** Lock `crAssignments`, `crAppointmentHistory`, `enrollmentTransferHistory` to backend-only writes.
- **UI changes:** `CRAssignmentsView.tsx` grouped by Class → Section with section-enrolled-only candidate picker + replacement warning + history drawer; `UserManagementView.tsx` & Section Workspace gain "Transfer Section" modal.
- **Tests:** Cross-section CR appointment rejected (400); replacing existing CR atomically revokes prior CR; transferring an active CR revokes CR role cleanly; revoked CR fails `/api/cr/verify-operation` (403, fail-closed!).
- **Completion criteria:** Fail-open client CR check eliminated; one-active-CR-per-section invariant enforced transactionally.
- **Dependencies:** Phase 6.

---

## Phase 8 — Student Portal & CR Portal Strict Section Isolation
- **Objective:** Eliminate the global unscoped Firestore listeners in `App.tsx` and `attendanceService.ts` so every student and CR queries ONLY their own `sectionId`.
- **Prerequisites:** Phases 3, 6, 7 complete.
- **Existing files affected:** `src/App.tsx`, `src/components/screens/HomeScreen.tsx`, `src/components/screens/ClassesScreen.tsx`, `src/components/screens/AssignmentsScreen.tsx`, `src/components/screens/ProfileScreen.tsx`, `src/components/cr/CRLayout.tsx`, `src/components/cr/CRClassRosterView.tsx`, `src/components/cr/CRAttendanceMarkingView.tsx`.
- **New files:** None.
- **Backend operations:** None (uses scoped Firestore queries + existing Express APIs).
- **Firestore changes:** None (queries `sectionId` via compat helper supporting legacy fallback until Phase 10).
- **Security Rule changes:** None yet (enforced in Phase 11).
- **UI changes:**
  - `App.tsx`: Replace unscoped `collection(db, 'subjects')`, `collection(db, 'assignments')`, `collection(db, 'documents')` with `where('sectionId', '==', currentUser.sectionId)` (and `where('status', '==', 'active')` for `sectionSubjects`).
  - Remove all hardcoded `'BSSE 1A'` and `'BSCS 3A'` fallbacks in `HomeScreen.tsx`, `ProfileScreen.tsx`, `CRLayout.tsx`, `App.tsx`, and `attendanceService.ts`; render clear un-enrolled / awaiting-assignment empty states instead.
  - `CRClassRosterView.tsx`: Query `studentEnrollments` where `sectionId == crSectionId` instead of scanning the entire `users` collection with `.includes()`.
- **Tests:** Integration tests verifying Student in Section A receives zero subjects/assignments/documents from Section B; CR in Section A sees only Section A's enrolled students.
- **Completion criteria:** Zero cross-section leakage in Student or CR portals; zero full-collection `users` scans from CR views.
- **Dependencies:** Phases 3, 6, 7.

---

## Phase 9 — Timetable, Attendance, Academic Content & Cloudinary Avatar Re-scoping
- **Objective:** Bind `schedules`, `attendanceSessions`, `assignments`, `submissions`, `documents`, `announcements`, and `/api/profile-image/view/:targetUid` to immutable `sectionId` + `sectionSubjectId`.
- **Prerequisites:** Phases 5 & 8 complete.
- **Existing files affected:** `src/lib/scheduleService.ts`, `src/lib/scheduleEngine.ts`, `src/lib/attendanceService.ts`, `src/lib/teacherService.ts`, `src/lib/profileImagePolicy.ts`, `src/contexts/TeacherIdentityContext.tsx`, `server.ts` (profile-image view route lines 899–1060).
- **New files:** None.
- **Backend operations:**
  - Upgrade `GET /api/profile-image/view/:targetUid` in `server.ts` to authorize student↔teacher and CR↔student avatar visibility using authoritative `sectionId` and `assignedSectionIds[]` (with legacy `assignedClass` fallback during Phase 10 transition).
  - Add server-side attendance finalization validation route (optional/recommended: `POST /api/cr/attendance/finalize`) or enforce strict `isActiveCRForSection(sectionId)` in Firestore Rules.
- **Firestore changes:** New `schedules`, `attendanceSessions`, `assignments`, `submissions`, `documents`, `announcements` documents always store `classId`, `sectionId`, and (when applicable) `sectionSubjectId`.
- **Security Rule changes:** Prepare scoped rules for Phase 11.
- **UI changes:** CR Schedule builder populates subject dropdown strictly from active `sectionSubjects` for `crSectionId`; attendance marking binds strictly to `sectionId` (+ `sectionSubjectId` per ADR-002); `TeacherIdentityContext` queries `teacherProfiles` by active `sectionSubject.activeTeacherUid` list.
- **Tests:** Profile-image authorization policy tests (`src/lib/__tests__/profileImagePolicy.test.ts` extended for multi-section isolation); schedule & attendance key generation tests.
- **Completion criteria:** All 5 academic integrations operate natively on `sectionId` / `sectionSubjectId` with zero regression to PDF reports or private Cloudinary avatars.
- **Dependencies:** Phases 5 & 8.

---

## Phase 10 — Controlled Production Data Migration & Reconciliation
- **Objective:** Execute the backup → dry-run → checkpointed backfill → reconciliation → verification pipeline defined in `academic-structure-migration-plan.md`.
- **Prerequisites:** Phases 1–9 complete and verified on staging/emulator; full Firestore export/backup completed; Admin resolves any ambiguous records surfaced by Phase 2 dry-run.
- **Existing files affected:** `src/server/academicMigrationHandler.ts`.
- **New files:** `scripts/migrate-academic-structure.ts` (CLI-invokable idempotent migration runner supporting `--dry-run`, `--apply`, `--checkpoint`, `--verify`, `--rollback`).
- **Backend operations:** Checkpointed batch migration creating `academicClasses`, `sections`, `subjectCatalog`, `sectionSubjects`, `studentEnrollments`, migrated `crAssignments/{sectionId}`, and backfilling `classId`/`sectionId`/`sectionSubjectId` on `users`, `subjectTeacherAssignments`, `subjectInvitations`, `teacherProfiles`, `schedules`, `attendanceSessions`, `assignments`, `submissions`, `documents`.
- **Firestore changes:** Populates all normalized collections & foreign keys while retaining immutable pre-migration backup snapshot.
- **Security Rule changes:** None during migration (strict rules deploy in Phase 11 immediately after verification passes).
- **UI changes:** Migration Status Dashboard confirms 100% mapped / 0 unresolved exceptions.
- **Tests:** Full dry-run + execute + idempotent re-run + rollback drill on seeded Firebase Emulator snapshot.
- **Completion criteria:** Post-migration verification report shows 0 broken references, accurate `sections.enrolledCount`, exact CR parity, exact Teacher assignment parity.
- **Dependencies:** Phases 1–9.

---

## Phase 11 — Firestore Security Rules & Composite Indexes Hardening
- **Objective:** Deploy least-privilege `firestore.rules` and all required `firestore.indexes.json` composite indexes, closing every over-broad `isSignedIn()` hole identified in the baseline audit.
- **Prerequisites:** Phase 10 migration verified 100% complete (so no active documents lack `sectionId`/`sectionSubjectId`).
- **Existing files affected:** `firestore.rules`, `firestore.indexes.json`, `firebase-blueprint.json`.
- **New files:** `src/security/__tests__/firestoreRules.test.ts` (Firebase Emulator `@firebase/rules-unit-testing` suite).
- **Backend operations:** None.
- **Firestore changes:** Deploy composite indexes via `firestore.indexes.json` **before** activating queries that require them.
- **Security Rule changes:**
  - Close over-broad `isSignedIn()` rules on `attendanceSessions`, `submissions`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory`, `notifications`, `subjectQuestions`, `students`.
  - Enforce `isActiveStudentInSection`, `isActiveCRForSection`, `isActiveTeacherForSectionSubject`, and immutable enrollment fields on `users/{uid}`.
  - Lock `academicClasses`, `sections`, `subjectCatalog`, `sectionSubjects`, `studentEnrollments`, `crAssignments`, `enrollmentTransferHistory`, `crAppointmentHistory` to backend-only writes.
- **UI changes:** None (verify zero `PERMISSION_DENIED` console errors across all 4 portals).
- **Tests:** Exhaustive allow + deny Emulator Security Rules test suite covering all 11 threat scenarios.
- **Completion criteria:** 100% allow/deny Emulator rules tests pass; zero permission regressions in Admin, Teacher, CR, and Student portals.
- **Dependencies:** Phase 10.

---

## Phase 12 — End-to-End Integration, Responsive UI & Regression QA
- **Objective:** Execute the complete 8-domain test matrix (`academic-structure-test-plan.md`) across desktop, tablet, and mobile viewports plus real Firebase Auth/Firestore flows.
- **Prerequisites:** Phase 11 complete.
- **Existing files affected:** Bug fixes only (no feature additions).
- **New files:** Integration test suites per `academic-structure-test-plan.md`.
- **Backend operations:** Full API contract verification.
- **Firestore changes:** None.
- **Security Rule changes:** None.
- **UI changes:** Visual polish & responsive verification (mobile 375px, tablet 768px, desktop 1440px), checking empty/loading/error states and `design.md` contrast.
- **Tests:** Full Vitest unit + Express HTTP integration + Firebase Emulator Security Rules + manual multi-role browser walkthrough.
- **Completion criteria:** Zero P0/P1 bugs; all automated tests pass; `npm run lint` and `npm run build` pass cleanly.
- **Dependencies:** Phase 11.

---

## Phase 13 — Legacy Adapter Cleanup, Documentation Sync & Production Cutover
- **Objective:** Remove transitional dual-writes to deprecated `classes`/`subjects` collections (retaining read-only archive if needed), clean up dead `/api/admin/search-users` calls in `authService.ts`, and synchronize all project documentation.
- **Prerequisites:** Phase 12 sign-off + stable burn-in period after Phase 10/11.
- **Existing files affected:** `src/lib/academicCompatResolver.ts`, `src/lib/authService.ts`, `src/server/academicDeletionHandler.ts` (align with ADR-001), `DATA_MODEL.md`, `API_REFERENCE.md`, `architecture.md`, `SECURITY.md`, `DECISIONS.md`, `CHANGELOG.md`.
- **New files:** None.
- **Backend operations:** Retire legacy mirror writes; ensure `/api/admin/academic/*` aligns with normalized hierarchy.
- **Firestore changes:** Mark legacy `classes`/`subjects` read-only archive (do not blindly purge until institutional sign-off).
- **Security Rule changes:** Set deprecated legacy collections to Admin read-only (`allow write: if false`).
- **UI changes:** None.
- **Tests:** Final regression pass + `npm run lint` + `npm run build`.
- **Completion criteria:** Documentation 100% aligned with live system; clean production deployment verified.
- **Dependencies:** Phase 12.
