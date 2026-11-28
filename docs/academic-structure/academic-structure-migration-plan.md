# AWKUM ClassHub — Data Migration & Backward-Compatibility Plan

**Document Status:** Planning Deliverable 4 of 6 (Non-Destructive Migration Specification — Zero Mutations Executed)  
**Core Guarantee:** Never invent fake data, never drop historical academic records, never silently guess ambiguous class/section mappings, and never run destructive cleanup without verified backup + dry-run approval.

---

## 1. Compatibility Analysis — Answers to All 10 Mandatory Migration Questions

Grounded directly in inspected live schemas (`src/data/adminData.ts`, `src/lib/authService.ts`, `src/lib/classService.ts`, `src/lib/subjectService.ts`, `src/lib/attendanceService.ts`, `src/lib/scheduleService.ts`, `src/server/teacherInvitationHandler.ts`):

| # | Migration Question | Exact Codebase Reality & Safe Migration Rule |
| :--- | :--- | :--- |
| **1** | **How do existing flat `classes` documents map to `academicClasses` + `sections`?** | Legacy `classes` docs (`cls_{class}_{section}`) store `{ class: "BSCS", section: "3A", status }`. Parse `section` using `parseClassAndSection` (`multiSubjectTeachingPolicy.ts`): e.g., `class: "BSCS"`, `section: "3A"` → Parent `academicClasses` (`code: "BSCS-3"`, `program: "BSCS"`, `semester: "3rd Semester"` if numeric prefix present, else `"Unassigned Semester — Review"`) + Child `sections` (`sectionName: "A"` or `"3A"`, storing `legacyClassDocId: doc.id` and `legacyAssignedClassLabel: "${class} ${section}"`). Ambiguous patterns (e.g., `"Morning"`, `"Batch 2026"`) are grouped into a Dry-Run Exception Report for explicit Admin confirmation before apply. |
| **2** | **How do existing `users` documents (including duplicate `users/{uid}` vs `users/{email_slug}`) map to `studentEnrollments`?** | First deduplicate by canonical Firebase `uid` (following `userMigrationService.ts` precedence: `users/{uid}` wins over legacy `users/{email_slug}`). For each non-deleted student/CR with an authentic UID: normalize `user.assignedClass` and match against `sections.legacyAssignedClassLabel` (case/whitespace-normalized). On exact match, create `studentEnrollments/{uid}` (`enrolledVia: 'migration'`) and backfill `classId` + `sectionId` onto `users/{uid}`. If `assignedClass` is missing or matches 0 sections, **do NOT guess** — log to the Exception Report with `enrollmentStatus: 'pending_section_assignment'` so Admin maps them explicitly. |
| **3** | **How do existing `subjects` documents map to `subjectCatalog` + `sectionSubjects`?** | Legacy `subjects` docs store `{ id, name, code, creditHours, assignedClass, teacherUid, teacherEmail, assignedTeacher, status }`. Group unique normalized `code` values into `subjectCatalog/{catId}`. For each legacy `subjects/{docId}`: if `assignedClass` resolves cleanly to a migrated `sectionId`, create `sectionSubjects/{ssubId}` storing `legacySubjectId: docId`, `catalogSubjectId`, `classId`, `sectionId`, and existing active teacher link. If `assignedClass` is blank or ambiguous, place in `subjectCatalog` only and flag in Exception Report for Admin to link to the intended section(s). |
| **4** | **How do existing `crAssignments` (`cr_{email_slug}`) map to section-keyed `crAssignments/{sectionId}`?** | Scan all `crAssignments` where `status == 'active'`. Resolve `uid` (from `cr.uid` or canonical `users/{uid}`) and `sectionId` (from `cr.assignedClass` matched to `sections.legacyAssignedClassLabel`). **Integrity checks:** (a) Verify the CR's own `studentEnrollments/{uid}.sectionId == sectionId` (flag mismatch in Exception Report if violated!). (b) Detect if two legacy `crAssignments` are active for the same `sectionId` (flag conflict in Exception Report — Admin picks canonical active CR; the other is recorded as `revoked` in `crAppointmentHistory`). Copy revoked legacy records into `crAppointmentHistory` without losing timestamps. |
| **5** | **How do existing `subjectTeacherAssignments` and `subjectInvitations` retain continuity?** | Both collections already have optional `classId`, `className`, `sectionId`, `sectionName` fields (`adminData.ts`). During migration, look up each record's `subjectId` via `sectionSubjects.legacySubjectId`: backfill `sectionSubjectId`, `classId`, `sectionId`, `className`, `sectionName`, `sectionDisplayLabel`, and `scopeKey: "${teacherUid}::${sectionSubjectId}"`. Preserve active `invitationCodeHash`, `passwordHash`, `usedCount`, `maxUses`, `expiresAt`, and `status` untouched so outstanding teacher invitations remain valid! |
| **6** | **How do existing `teacherProfiles/{uid}` and Cloudinary profile images stay unbroken?** | Zero changes to `profileImage.publicId`, `version`, or Cloudinary assets! During migration, recompute `teacherProfiles/{uid}.assignedSectionIds[]`, `assignedSectionSubjectIds[]`, and `assignedClasses[]` strictly from active migrated `subjectTeacherAssignments`. Legacy `assignedClasses[]` stays populated during dual-read so `/api/profile-image/view/:targetUid` works uninterrupted. |
| **7** | **How do existing `schedules`, `scheduleDrafts`, `scheduleOverrides`, and `scheduleHistory` migrate?** | Resolve each document's legacy `classId` string (e.g., `"BSCS 3A"` or `schedule_bscs_3a`) to canonical `sectionId`. Create/mirror `schedules/{sectionId}` and `scheduleDrafts/{sectionId}` with `classId`, `sectionId`, `legacyScheduleDocId`, and map each period in `items[]` from legacy `subjectId` → `sectionSubjectId` (matching `legacySubjectId`). Backfill `sectionId` and `classId` onto `scheduleOverrides` and `scheduleHistory` documents without altering version numbers or historical dates. |
| **8** | **How do existing `attendanceSessions` migrate without breaking daily or subject-wise history?** | Do **not** change existing document IDs (`{classId}_{date}` or `{classId}_{date}_{subjectId}_{startTime}`) on already-finalized historical sessions so links, PDF references, and audit logs remain stable. Backfill immutable fields `classId` (parent `academicClassId`), `sectionId`, `sectionDisplayLabel`, and `sectionSubjectId` (when `subjectId` is present) onto every historical `attendanceSessions` document, plus resolve `studentUid` inside `records` map entries where email/roll matches canonical `users/{uid}`. |
| **9** | **How do existing `assignments`, `submissions`, `documents`, and `announcements` migrate?** | For `assignments` and `documents`: match `subjectId` → `sectionSubjects.legacySubjectId` to backfill `classId`, `sectionId`, `sectionSubjectId`. For `submissions`: match `assignmentId` → parent migrated assignment to inherit `classId`, `sectionId`, `sectionSubjectId`, and normalize `studentUid` from `users`. For `announcements`: if `targetClass` is empty, set `targetScope: 'institution'`; if `targetClass` matches a `sectionId`, set `targetScope: 'section'`, `targetSectionId`, `targetClassId`. Unmatched records go to the Exception Report (never silently discarded!). |
| **10** | **How are pre-existing archived records (`isArchived: true` / `status: 'Archived'`) handled?** | Per v2.25.0, existing archived `classes` and `subjects` were hidden from UI but may still exist in Firestore. Migration maps them with `status: 'archived'` in `academicClasses`/`sections`/`sectionSubjects` (with `registrationOpen: false`) so historical references resolve cleanly without re-exposing archived items in active dropdowns or registration forms. |

---

## 2. Step-by-Step Safe Migration Pipeline

### Step 1 — Pre-Migration Immutable Backup
1. Trigger a full Firestore managed export (`gcloud firestore export gs://<backup-bucket>/academic-migration-<YYYYMMDD-HHmm>`) OR run the Express backup utility writing a versioned snapshot archive (`migrationBackups/{runId}/...`) across all touched collections (`users`, `classes`, `subjects`, `crAssignments`, `subjectTeacherAssignments`, `subjectInvitations`, `teacherProfiles`, `schedules`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory`, `attendanceSessions`, `assignments`, `submissions`, `documents`, `announcements`).
2. Verify document counts per collection in the backup manifest before proceeding.

### Step 2 — Read-Only Dry-Run & Exception Report (`--dry-run` / `POST /api/admin/academic-migration/dry-run`)
Produces a structured JSON + Admin UI report containing:
- **Summary metrics:** Total scanned per collection, exact auto-matched count, duplicate count, conflict count, ambiguous/unmatched count.
- **Duplicate detection:**
  - Duplicate `users` docs sharing the same `uid` or `email` (`users/{uid}` vs `users/{email_slug}`).
  - Duplicate `classes` docs normalizing to the same `(program, section)`.
  - Multiple active `crAssignments` claiming the same `sectionId`.
  - Duplicate active `subjectTeacherAssignments` for the same `(teacherUid, subjectId, sectionId)`.
- **Exception queue (Zero Silent Guessing):** Every ambiguous record includes `{ collection, docId, rawValues, reason, suggestedOptions[] }`.
- **Gate:** Migration `--apply` **refuses to run** if unresolved `blocking` exceptions (e.g., two active CRs on one section) remain unmapped, unless explicitly supplied in an Admin-approved `mappingOverrides.json`.

### Step 3 — Checkpointed, Idempotent Execution (`--apply`)
Execution proceeds in strict topological order with Firestore batch limits (≤ 400 writes/batch) and persistent checkpoint document `migrationRuns/{runId}`:
1. **Stage A:** Create/upsert `academicSessions` (default active session if none exists) + `academicClasses` + `sections` (with deterministic mapping table `legacyClassDocId -> sectionId`).
2. **Stage B:** Create/upsert `subjectCatalog` + `sectionSubjects` (with deterministic mapping table `legacySubjectId -> sectionSubjectId`).
3. **Stage C:** Reconcile `users` (prefer `users/{uid}`) and upsert `studentEnrollments/{uid}` + recompute `sections.enrolledCount` + backfill `users/{uid}.classId`, `sectionId`, `enrollmentStatus`.
4. **Stage D:** Migrate `crAssignments` → `crAssignments/{sectionId}` + `crAppointmentHistory` + sync `sections.activeCRUid` & `users/{uid}.crSectionId`.
5. **Stage E:** Backfill `subjectInvitations`, `subjectTeacherAssignments`, `users/{teacherUid}.assignedSectionIds[]` / `assignedSectionSubjectIds[]`, and `teacherProfiles/{uid}`.
6. **Stage F:** Backfill `schedules`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory`, `attendanceSessions`, `assignments`, `submissions`, `documents`, `announcements`.

**Idempotency Guarantee:** Every stage uses deterministic keys (`legacyClassDocId`, `legacySubjectId`, `studentUid`, `sectionId`) and `merge: true` so re-running `--apply` after an interrupted network call produces the exact same final state with zero duplicate documents.

### Step 4 — Automated Post-Migration Verification (`--verify`)
Executes read-only integrity assertions:
- Every active `section` references an existing `academicClass`.
- Every `sectionSubject` references an existing `section` and `academicClass`.
- Every `sections/{sectionId}.enrolledCount` equals `COUNT(studentEnrollments where sectionId == X && enrollmentStatus == 'active')`.
- Every active `crAssignments/{sectionId}` points to a `crUid` whose `studentEnrollments/{crUid}.sectionId == sectionId` AND `users/{crUid}.crStatus == 'active'`.
- Every active `subjectTeacherAssignments` points to an existing `sectionSubjectId` and `teacherUid`, and `users/{teacherUid}.assignedSectionSubjectIds` matches 1:1.
- Zero active operational documents (`assignments`, `documents`, `schedules`, `attendanceSessions`) missing `sectionId`.

### Step 5 — Dual-Read Transition & Rollback Strategy
- **During Phases 2–10:** `academicCompatResolver.ts` reads normalized collections first and falls back to legacy fields only if a record is pre-migration. Legacy `classes`/`subjects` remain untouched (never deleted by the migration script!).
- **Rollback Procedure (if verification fails or critical regression occurs):**
  1. Keep `firestore.rules` on the pre-Phase-11 ruleset (strict rules are NEVER deployed before `--verify` passes).
  2. Flip feature flag `USE_NORMALIZED_ACADEMIC_STRUCTURE=false` (or revert frontend bundle) — all legacy collections (`classes`, `subjects`, `crAssignments`, `users.assignedClass`) remain intact and immediately operational.
  3. If partial backfill fields caused an issue, run `scripts/migrate-academic-structure.ts --rollback --runId=<id>` which restores modified fields from `migrationBackups/{runId}` (or restores the Firestore managed export) and removes newly created normalized collections from that `runId`.
  4. Never deploy Phase 11 strict Security Rules until Phase 10 `--verify` passes 100% and staging smoke tests pass.
