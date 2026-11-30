# AWKUM ClassHub — Backend API Reference

**Abdul Wali Khan University Mardan · Garden Campus**  
*Document Version: 2.1 · Status: Active API Contract*

---

## 1. Overview & Base URL

The AWKUM ClassHub backend runs as an Express service on Node.js (`server.ts`).
- **Base URL**: `http://localhost:3000` (development) or the deployed service origin (production).
- **Content Type**: `application/json` (except static asset routes).
- **Authentication**: Role validation evaluated against the user's verified Firebase UID and email.

---

## 2. Authentication & RBAC Endpoints

### 2.1 Validate CR Status
Validates whether a given email address or Firebase UID has an active Class Representative assignment.

- **Route**: `ALL /api/auth/validate-cr` (Supports `GET` with query parameters or `POST` with JSON body)
- **Headers**: `Content-Type: application/json`
- **Parameters**:
  - `email` (string, optional): Target student email.
  - `uid` (string, optional): Target student Firebase Auth UID.
- **Success Response (Active CR)** — `200 OK`:
  ```json
  {
    "isCR": true,
    "assignedClass": "BSCS 3A",
    "status": "active",
    "assignment": {
      "id": "cr_user_awkum_edu_pk_1729500000",
      "uid": "97DtWk8axhfWOyi3hZfOcWgS0n92",
      "email": "user@awkum.edu.pk",
      "name": "Usman Ali Khan",
      "studentId": "23CS1001",
      "assignedClass": "BSCS 3A",
      "status": "active",
      "grantedAt": "2026-10-21T10:00:00.000Z",
      "grantedBy": "hasnainbuilds724656@gmail.com"
    }
  }
  ```
- **Success Response (Normal Student / Not CR)** — `200 OK`:
  ```json
  {
    "isCR": false,
    "assignedClass": null,
    "status": "none"
  }
  ```

---

### 2.2 Grant Class Representative Access
Grants Class Representative privileges to a registered student. Enforces that only the verified Master Administrator (`hasnainbuilds724656@gmail.com`) can authorize the assignment.

- **Route**: `POST /api/admin/grant-cr`
- **Authorization**: Caller must be Master Admin.
- **Request Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com",
    "targetEmail": "student@awkum.edu.pk",
    "targetUid": "uid-optional-123",
    "targetName": "Usman Ali Khan",
    "targetStudentId": "23CS1001",
    "assignedClass": "BSCS 3A"
  }
  ```
  *(Note: Accepts either `assignedClass` or `targetClass`)*
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "assignment": {
      "id": "cr_student_awkum_edu_pk_1729501234",
      "email": "student@awkum.edu.pk",
      "assignedClass": "BSCS 3A",
      "status": "active"
    },
    "message": "CR role successfully granted to student@awkum.edu.pk for BSCS 3A."
  }
  ```
- **Error Responses**:
  - `403 Forbidden`: `Access Denied: Only the verified Master Administrator can grant Class Representative roles.`
  - `400 Bad Request`: `Missing target student Gmail or assigned class/section.`

---

### 2.3 Revoke Class Representative Access
Revokes Class Representative privileges from an account. Inactivates the assignment while preserving the underlying student profile and all historical attendance records.

- **Route**: `POST /api/admin/revoke-cr`
- **Authorization**: Caller must be Master Admin.
- **Request Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com",
    "targetEmail": "student@awkum.edu.pk",
    "targetUid": "uid-optional-123",
    "reason": "End of academic semester term"
  }
  ```
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "message": "CR role revoked. Student account preserved with normal Student Portal permissions.",
    "revokedAt": "2026-10-21T10:15:00.000Z"
  }
  ```
- **Error Responses**:
  - `403 Forbidden`: `Access Denied: Only the verified Master Administrator can revoke Class Representative roles.`
  - `400 Bad Request`: `Target student email or UID required.`

---

### 2.4 Verify CR Operation
Server-side authorization check invoked before sensitive CR actions (attendance saving, PDF exports, roster queries). Validates that the caller has an active CR assignment and is assigned to the target class.

- **Route**: `POST /api/cr/verify-operation`
- **Request Body**:
  ```json
  {
    "email": "student@awkum.edu.pk",
    "uid": "uid-123",
    "targetClass": "BSCS 3A",
    "operation": "mark_attendance"
  }
  ```
- **Success Response** — `200 OK`:
  ```json
  {
    "authorized": true,
    "assignedClass": "BSCS 3A",
    "operation": "mark_attendance"
  }
  ```
- **Forbidden Responses** — `403 Forbidden`:
  - If user is not an active CR:
    ```json
    {
      "authorized": false,
      "error": "Forbidden: You do not have an active Class Representative assignment. CR access has been revoked or expired."
    }
    ```
  - If CR attempts an operation on a different class (e.g. BSCS 3A CR attempts BSSE 1A):
    ```json
    {
      "authorized": false,
      "error": "Forbidden: Your CR authorization is strictly restricted to BSCS 3A. You cannot perform operations on BSSE 1A."
    }
    ```

---

### 2.5 List All CR Assignments
Retrieves all active and historical CR assignments for administrative monitoring.

- **Route**: `GET /api/admin/cr-assignments?adminEmail=hasnainbuilds724656@gmail.com`
- **Success Response** — `200 OK`:
  ```json
  {
    "assignments": [
      {
        "id": "cr_student_awkum_edu_pk_1729501234",
        "email": "student@awkum.edu.pk",
        "assignedClass": "BSCS 3A",
        "status": "active"
      }
    ]
  }
  ```

---

## 3. Media & Storage Endpoints

### 3.1 Cloudinary File Upload Proxy
Handles server-side upload of student assignment submissions and university branding assets to Cloudinary.

- **Route**: `POST /api/upload`
- **Request Body**:
  ```json
  {
    "fileData": "data:application/pdf;base64,...",
    "fileName": "assignment_solution.pdf",
    "folder": "awkum_classhub/submissions"
  }
  ```
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "url": "http://res.cloudinary.com/ehc1fewm/image/upload/...",
    "secureUrl": "https://res.cloudinary.com/ehc1fewm/image/upload/...",
    "publicId": "awkum_classhub/submissions/...",
    "format": "pdf",
    "bytes": 245100
  }
  ```
- **Error Response** — `500 Internal Server Error`:
  ```json
  {
    "error": "Cloudinary upload operation failed."
  }
  ```

### 3.2 Signed Profile Image Upload Parameters
Generates UID-scoped, `authenticated` Cloudinary upload signature parameters after verifying the caller's Firebase ID token and active account status.
- **Route**: `POST /api/profile-image/signature`
- **Headers**: `Authorization: Bearer <firebase_id_token>`, `Content-Type: application/json`
- **Request Body**: `{ "version": 1731500001000, "contentType": "image/webp", "bytes": 142300 }`
- **Success Response** — `200 OK`: `{ "cloudName": "...", "apiKey": "...", "timestamp": 1731500001, "signature": "...", "folder": "awkum_classhub/profile_images/{uid}", "publicId": "avatar_1731500001000", "fullPublicId": "...", "overwrite": "false", "type": "authenticated", "uploadUrl": "https://api.cloudinary.com/v1_1/.../image/upload" }`
- **Unconfigured Cloudinary Response** — `503 Service Unavailable`: `{ "error": "...", "code": "CLOUDINARY_NOT_CONFIGURED" }`

### 3.3 Private Profile Image View Proxy
Streams a protected `authenticated` Cloudinary profile image after verifying Firebase Authentication and evaluating role/scope RBAC rules against Firestore (`users/{targetUid}` with `teacherProfiles/{targetUid}` lookup fallback for faculty targets).
- **Route**: `GET /api/profile-image/view/:targetUid?v=<version>&portal=<portalContext>`
- **Headers**: `Authorization: Bearer <firebase_id_token>`
- **Authorization Matrix**:
  - **Student Target**: Allowed only for Owner, Master Admin, active scoped Teacher (`teacher_portal`), and active same-class CR (`cr_portal`). Strictly denied (`403`) for other students (including CRs browsing `student_portal`).
  - **Teacher Target**: Allowed for Owner, Master Admin, and active students inside `student_portal` (`student_teacher_scoped`) when the target teacher has `teacherStatus !== 'revoked'` and is actively assigned to the student's class/subjects/schedules. Denied (`403`) for out-of-scope or revoked teachers.
- **Success Response** — `200 OK`: Image binary stream (`image/webp` or `image/jpeg`, `Cache-Control: private, max-age=300`)
- **Forbidden Response** — `403 Forbidden`: When viewer is another student viewing a classmate, revoked staff, or outside academic scope.

### 3.4 Profile Image Orphan / Replacement Cleanup
Destroys replaced, removed, or orphaned `authenticated` Cloudinary assets strictly inside the caller's own UID folder (`awkum_classhub/profile_images/{uid}/...`).
- **Route**: `POST /api/profile-image/cleanup`
- **Headers**: `Authorization: Bearer <firebase_id_token>`, `Content-Type: application/json`
- **Request Body**: `{ "publicId": "awkum_classhub/profile_images/{uid}/avatar_...", "reason": "replaced" | "removed" | "orphan_rollback" }`

---

## 4. Subject-Wise Teacher Assignment Endpoints

### 4.1 Assign Subject Teacher
Binds an authenticated faculty account's permanent Firebase UID to a specific curriculum subject. Preserves other account roles (Student/CR) and guarantees learning resource continuity.

- **Route**: `POST /api/admin/assign-subject-teacher`
- **Headers**: `Content-Type: application/json`
- **Request Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com",
    "subjectId": "subj_cs101",
    "teacherUid": "uid_abc123xyz",
    "teacherEmail": "faculty@gmail.com",
    "teacherName": "Engr. Tariq Khan"
  }
  ```
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "assignmentId": "sta_subj_cs101_uid_abc123xyz_1729680000",
    "message": "Teacher Engr. Tariq Khan successfully assigned to subj_cs101."
  }
  ```

### 4.2 Revoke Subject Teacher Access
Revokes a faculty member's active management access from a specific subject. Never deletes or cascades removal to course documents, assignments, or student submissions.

- **Route**: `POST /api/admin/revoke-subject-teacher`
- **Headers**: `Content-Type: application/json`
- **Request Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com",
    "subjectId": "subj_cs101",
    "reason": "Department curriculum reallocation"
  }
  ```
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "message": "Subject teacher access revoked for subj_cs101. All learning resources preserved."
  }
  ```

### 4.3 Keep Subject Teacher Active
Re-confirms active status for the currently assigned teacher without modifying historic IDs or re-uploading documents.

- **Route**: `POST /api/admin/keep-subject-teacher-active`
- **Headers**: `Content-Type: application/json`
- **Request Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com",
    "subjectId": "subj_cs101"
  }
  ```
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "message": "Active teacher status confirmed for subj_cs101."
  }
  ```

---

### 4.4 Multi-Subject Teacher Invitation & Portal Endpoints

- **`POST /api/teacher-invitations/create`** *(Master Admin only, `201 Created`)*: Creates a CSPRNG code & one-time password bound strictly to the exact `sectionSubjectOfferingId` (`subjectId`), `classId`, `sectionId`, and `institutionId`; rejects cross-class/cross-section mismatches (`409 OFFERING_SCOPE_MISMATCH`), stores only SHA-256 code digest and salted `scrypt` password hash (`invitationPasswordHash`), supports `assignedClass`, `maxUses` (`1–50`), `expiresAt`, `boundTeacherEmail`, and `revokePreviousUnused` (supersedes prior unused invitations for the offering without touching active assignments). Plaintext `invitationPassword` is returned once in the response and never persisted.
- **`GET /api/teacher-invitations/list`** *(Master Admin only)* & **`GET /api/teacher-invitations/by-subject?subjectId=...`** *(Master Admin only)*: Returns sanitized invitation metadata with effective computed statuses (`active` / `reserved` / `claimed` / `revoked` / `expired`), `sectionSubjectOfferingId`, and redemption history (`invitationPassword` never present).
- **`POST /api/teacher-invitations/verify`** *(Rate-limited `429 RATE_LIMITED`)*: Performs `timingSafeEqual` `scrypt` check (preserving verbatim password characters), verifies offering ownership (`OFFERING_SCOPE_MISMATCH`), expiry/revocation/remaining-uses/email-binding/duplicate-scope, and returns `InvitationMetadataPreview` (`sectionSubjectOfferingId`, `subjectName`, `subjectCode`, `classId`, `className`, `sectionId`, `sectionName`, `assignedClass`, `creditHours`, `remainingUses`).
- **`POST /api/teacher-invitations/reserve`** *(Authenticated)*: Validates offering ownership and reserves a pending verification slot prior to `/complete-registration` / `/claim`, persisting `whatsappNumber` and a non-privileged `registration_pending_verification` teacher profile (never Student).
- **`POST /api/teacher-invitations/redeem`** *(Authenticated Active Teacher)*, **`POST /api/teacher-invitations/claim`**, & **`POST /api/teacher-invitations/complete-registration`**: Atomic `runTransaction` verifying password/reservation ownership, offering ownership, email verification, role eligibility (blocking students/CRs/revoked teachers), duplicate scope, and `usedCount < maxUses`; binds strictly to `caller.uid`, persists `sectionSubjectOfferingId` and `teacherWhatsappNumber` across `subjectTeacherAssignments`, `subjects`, `users`, `subjectInvitations`, and `invitationRedemptions`, updates user `assignedSubjects`/`assignedClasses`/`lastAssignmentId`, and logs `auditLogs`.
- **`POST /api/teacher-invitations/revoke`** *(Master Admin only)*: Revokes unused/active/reserved invitations (`409 INVITATION_ALREADY_CLAIMED` for exhausted invitations) without ever revoking an already-assigned teacher or historical coursework.
- **`GET /api/teacher/assignments`** *(Authenticated Active Teacher)*: Returns all active `subjectTeacherAssignments` scoped strictly to `caller.uid` / `caller.email` joined with non-archived curriculum subjects, along with `teacherStatus` and `subjectAccessStatus` (returns `403 TEACHER_REVOKED` only for global role revocation or suspension).
- **`POST /api/admin/revoke-subject-assignment`** *(Master Admin only)*: Idempotent atomic `runTransaction` revoking a single `subjectTeacherAssignments/{assignmentId}` record (or resolving an active `{ subjectId, teacherUid }` fallback), recording `revokedAt`, `revokedBy`, and `revokedByUid`, logging a single `subjectRevocationHistory` + `auditLogs` entry on transition, preserving `profileImage`, `role: 'teacher'`, `teacherStatus: 'active'`, and all historical coursework, updating `assignedSubjects`/`assignedClasses`, and setting `subjectAccessStatus: 'revoked'` (distinct from global `teacherStatus: 'revoked'`) when `remainingCount === 0`. Returns `{ success, alreadyRevoked, revokedAssignmentId, remainingCount, remainingAssignments, teacherStatus, subjectAccessStatus }`.

---

## 5. Account Lifecycle & Administrative Deletion Endpoints

### 5.1 Delete User Account Completely
Permanently purges a user account from Firebase Authentication and in-memory caches. Reconciles active assignments.
- **Route**: `POST /api/admin/delete-auth-user`
- **Authorization**: Master Administrator only (`hasnainbuilds724656@gmail.com`).
- **Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com",
    "targetUid": "97DtWk8axhfWOyi3hZfOcWgS0n92",
    "targetEmail": "user@awkum.edu.pk",
    "reason": "Administrative deletion"
  }
  ```
- **Response** — `200 OK`:
  ```json
  {
    "success": true,
    "authDeleted": true,
    "targetUid": "97DtWk8axhfWOyi3hZfOcWgS0n92",
    "targetEmail": "user@awkum.edu.pk",
    "timestamp": "2026-10-26T12:00:00.000Z"
  }
  ```

### 5.2 Reconcile Authentication State
Reconciles server-side memory maps, cleans expired reservations, and synchronizes active invitations.
- **Route**: `POST /api/admin/reconcile-auth`
- **Authorization**: Master Administrator only.
- **Body**:
  ```json
  {
    "adminEmail": "hasnainbuilds724656@gmail.com"
  }
  ```
- **Response** — `200 OK`:
  ```json
  {
    "success": true,
    "releasedReservations": 0,
    "timestamp": "2026-10-26T12:00:00.000Z"
  }
  ```

---

## 6. Diagnostics & Health Endpoint

### 6.1 System Health
Returns overall system status, active CR assignment count, and integration health.

- **Route**: `GET /api/health`
- **Response** — `200 OK`:
  ```json
  {
    "status": "healthy",
    "service": "AWKUM ClassHub Full-Stack API",
    "rbac": {
      "activeCRAssignments": 1,
      "masterAdmin": "hasnainbuilds724656@gmail.com"
    },
    "cloudinary": {
      "cloud_name": "ehc1fewm",
      "status": "connected"
    },
    "timestamp": "2026-10-26T10:00:00.000Z"
  }
  ```

---

## 7. Protected Danger Zone System Reset Endpoints

All routes under `/api/admin/system-reset` require an active Firebase ID Token (`Authorization: Bearer <token>`) belonging to the verified Master Administrator (`hasnainbuilds724656@gmail.com`) with active DB authorization. Protected identity, academic, attendance, coursework, role-history, and Cloudinary metadata collections are hard-blocked (`PROTECTED_COLLECTION_BLOCKED`).

- **`GET /api/admin/system-reset/inspect`**: Gate 1 read-only check returning authorized scope counts and protected category guarantees.
- **`POST /api/admin/system-reset/authorize`**: Gate 2 endpoint enforcing recent `auth_time` (`<= 300s`), issuing a time-bound `operationId` and `challengeNonce` scoped strictly to approved operational scopes (`diagnostic_probes`, `operational_notices`, `timetable_drafts`, `cached_aggregates`).
- **`POST /api/admin/system-reset/backup`**: Creates an append-only backup document in `system_pre_reset_backup/{backupId}` and verifies its SHA-256 read-back checksum before unlocking execution.
- **`POST /api/admin/system-reset/execute`**: Gate 4 endpoint independently re-verifying Master Admin identity, recent `auth_time`, challenge nonce, operation expiry (`410`), idempotency/double-execution lock (`409`), verified backup presence (`412`), and exact confirmation phrase (`RESET AWKUM CLASSHUB`), then clearing only approved operational collections and recalculating `aggregates/userStats`.
- **`GET /api/admin/system-reset/status/:operationId`**: Returns safe execution and partial-failure recovery details (with `challengeNonce` redacted).
- **`POST /api/admin/system-reset/cancel`**: Marks a pending non-executing operation as `cancelled`.

---

## 8. Permanent Academic Unit Cascade Deletion Endpoints

All routes under `/api/admin/academic` require an active verified Firebase ID Token belonging to the Master Administrator (`hasnainbuilds724656@gmail.com`) with non-revoked authorization in `admins`/`users`. Soft-archival of subjects and classes has been removed; deletions execute permanent cascade removal after dual confirmation gates.

- **`POST /api/admin/academic/audit-subject`**: Read-only blast-radius inspection for `subjectId`, returning counts of linked assignments, submissions, documents, notices, announcements, Q&A threads, schedule items/overrides, invitations, active teacher links, affected teachers, and affected students.
- **`POST /api/admin/academic/delete-subject`**: Requires recent Firebase Authentication re-authentication (`auth_time <= 300s`) and exact `confirmName` match against the live subject name. Permanently purges the `subjects/{subjectId}` document along with all linked `subjectInvitations`, `subjectTeacherAssignments`, `invitationRedemptions`, `subjectRevocationHistory`, `assignments`, `submissions`, `documents`, `notices`, `announcements`, `subjectQuestions` (+ nested `replies`), subject-scoped `notifications`, `scheduleOverrides`, and matching schedule/draft slots; deletes orphaned single-subject non-admin teachers/subject-bound users (and their Firebase Auth records via `adminAuth.deleteUser`), while preserving multi-subject teachers' remaining active subjects and unconditionally protecting Master Admin.
- **`POST /api/admin/academic/audit-class`**: Read-only blast-radius inspection for `classId`, returning counts of class-scoped subjects, enrolled students/CRs, attendance sessions, schedules, active CRs, assignments, documents, notices, announcements, Q&A threads, and legacy `students` records.
- **`POST /api/admin/academic/delete-class`**: Requires recent Firebase Authentication re-authentication (`auth_time <= 300s`) and exact `confirmName` match (`"{class} {section}"`). Permanently purges `classes/{classId}`, all class-scoped subjects (triggering full subject cascade), `crAssignments`, `attendanceSessions`, `schedules`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory`, class-scoped `assignments`, `submissions`, `documents`, `notices`, `announcements`, `subjectQuestions` (+ nested `replies`), `notifications`, legacy `students`, and enrolled non-admin student/CR user profiles (plus Auth account cleanup), while preserving unrelated classes, multi-class teachers, and Master Admin.

---

## 9. Hierarchical Academic Structure Management Endpoints (`/api/academic`)

Server-authoritative router (`src/server/academicStructureHandler.ts`) governing the institutional hierarchy (`Academic Classes → Unlimited Sections → Student Enrollments, Section-Wise CRs & Section Subject Offerings`).

### 9.1 Public Registration Discovery
- **`GET /api/academic/registration/classes`**: Returns strictly `Active` + `registrationStatus: 'open'` academic classes for Student Registration.
- **`GET /api/academic/registration/sections?classId=<classId>`**: Returns strictly `Active` + `registrationStatus: 'open'` child sections belonging to the specified open parent class.

### 9.2 Student Enrollment (Authenticated Student)
- **`POST /api/academic/enrollments/register`**: Transactional UID-bound enrollment validating parent `academicClasses/{classId}` and child `sections/{sectionId}` are active, registration-open, and properly linked. Creates `studentEnrollments/{id}` and syncs `users/{uid}` (`classId`, `sectionId`, `enrollmentId`, `assignedClass`). Rejects conflicting re-enrollment attempts (`409`).
- **`GET /api/academic/enrollments/me`**: Returns the authenticated student's active enrollment and historical transfer chain.

### 9.3 Master Admin Academic Structure Governance (Verified Master Admin Bearer Token Required)
- **Classes**: `GET /api/academic/admin/classes`, `POST /api/academic/admin/classes`, `PUT /api/academic/admin/classes/:classId`, `POST /api/academic/admin/classes/:classId/status` (dependency-guarded `Active` / `Inactive` / `Archived`; returns `409` with live dependency counts unless `confirmWithDependencies: true`).
- **Sections**: `GET /api/academic/admin/sections`, `POST /api/academic/admin/sections` (unlimited named sections under parent class, duplicate prevention within class, mirrors to `classes/{sectionId}`), `PUT /api/academic/admin/sections/:sectionId`, `POST /api/academic/admin/sections/:sectionId/status` (dependency-guarded).
- **Central Subject Catalogue**: `GET /api/academic/admin/subject-catalog`, `POST /api/academic/admin/subject-catalog`, `PUT /api/academic/admin/subject-catalog/:catalogId`.
- **Section Subject Offerings**: `GET /api/academic/admin/offerings`, `POST /api/academic/admin/offerings` (links a catalogue subject to a section as a canonical `subjects/{offeringId}` document; prevents duplicates within the same section while allowing reuse across sections), `POST /api/academic/admin/offerings/:offeringId/status` (never deletes central catalogue item).
- **Section Students & Controlled Transfer**: `GET /api/academic/admin/sections/:sectionId/students` (strict 3-tier section isolation: active `studentEnrollments` -> `user.sectionId` -> legacy exact canonical `(className, sectionName)` match; excludes students enrolled in another section, teachers, admins, deleted accounts, and stale email-slug duplicates), `POST /api/academic/admin/enrollments/transfer` (transactional move marking old enrollment `transferred`, creating linked active enrollment with `previousEnrollmentId`, syncing `users/{uid}`, and auto-revoking previous section CR without granting CR in destination).
- **Section-Wise CR Management**: `GET /api/academic/admin/sections/:sectionId/cr`, `POST /api/academic/admin/sections/:sectionId/cr/appoint` (strictly enforces target student is actively enrolled in `:sectionId` and returns `409 Conflict` with `code: 'ACTIVE_CR_ALREADY_EXISTS'` if an active CR already holds the section — requiring explicit revocation first), `POST /api/academic/admin/sections/:sectionId/cr/revoke` (strictly scoped to `:sectionId`, preserving Student Portal access and unrelated sections' CRs).

---

## 10. Quiz & Assessment Management Endpoints (`/api/quizzes`)

Server-authoritative Express router (`src/server/quizHandler.ts`) enforcing active teaching assignment verification, exact-section student snapshots, optimistic concurrency (`version`), temporary student mark-entry task scoping, chunked auto-zero finalization, controlled reopening, and official export retrieval. All endpoints require a verified Firebase ID Token (`Authorization: Bearer <token>`).

- **Teacher Quiz Lifecycle**:
  - `GET /api/quizzes?assignmentId=...&sectionSubjectId=...`: Lists quizzes owned by the authenticated active teacher via a `createdByTeacherUid == caller.uid` filtered query (`:runQuery`) scoped to the selected teaching assignment.
  - `POST /api/quizzes`: Server-verifies the teacher's active assignment and section-subject offering, creates `quizzes/{quizId}`, initializes exact-section enrolled students into `quizzes/{quizId}/students/{studentUid}`, marks `rosterStatus: 'ready'`, and writes an audit event.
  - `GET /api/quizzes/:quizId`: Returns full quiz + roster + summary + active task for owning teacher/admin, or privacy-stripped restricted view (`isOwnRow`, `isTeacherLocked`, zero emails/PII) for the active non-expired student assistant; rejects unauthorized callers (`403`).
  - `PATCH /api/quizzes/:quizId`: Updates pre-finalized quiz metadata (`quizName`, `quizNumber`, `questionCount`, `totalMarks`, `quizDate`); rejects lowering `totalMarks` below existing entered marks (`409`).
  - `POST /api/quizzes/:quizId/refresh-roster`: Appends newly approved enrolled section students pre-finalization without overwriting existing rows.
  - `POST /api/quizzes/:quizId/teacher-marks`: Atomic transactional version-checked `patchDoc` marks save with optional teacher authoritative override (`forceOverwrite: true`), supporting 2-decimal precision and explicit `0` vs blank (`null`).
- **Optional Temporary Student Assistant**:
  - `GET /api/quizzes/:quizId/eligible-assistants?q=...`: Lists eligible active enrolled students of the exact quiz section (both ordinary students and CRs).
  - `POST /api/quizzes/:quizId/assistant`: Atomically assigns or replaces a single active temporary assistant (`quizMarkEntryTasks/{taskId}`) with configurable expiry (`1–168` hours, default `24h`). Never modifies `users/{uid}` permanent roles or CR status.
  - `POST /api/quizzes/:quizId/assistant/revoke`: Atomically revokes active temporary access immediately while preserving saved marks.
  - `GET /api/quizzes/student/active-tasks`: Returns active, non-expired, non-revoked, non-submitted tasks for the authenticated student via a `helperUid == caller.uid` filtered query (`Manage Quiz` visibility source of truth).
  - `POST /api/quizzes/:quizId/assistant-marks`: Atomically updates changed student mark rows using strict field-masked `patchDoc` (`updateMask`), task progress, quiz summary counters, and audit log inside one transaction; enforces helper identity, active task status, server-clock expiry, own-row write block (`403 OWN_RESULT_FORBIDDEN`), teacher-mark protection (`409 TEACHER_MARK_PROTECTED`), and optimistic concurrency (`409 VERSION_CONFLICT`).
  - `POST /api/quizzes/:quizId/assistant-submit`: Saves optional final draft rows, closes task (`submitted`), sets quiz to `awaiting_review`, logs `assistant_submitted`, and ends temporary permission atomically in one `documents:commit` transaction without auto-zeroing blanks or finalizing the quiz.
- **Finalization, Reopening, Official Exports & Audit**:
  - `POST /api/quizzes/:quizId/finalize`: Requires `confirmAutoZero: true` when blanks exist, transitions `finalizing -> finalized`, revokes active assistant tasks, processes in 200-row idempotent chunks, converts blanks to `0` (`entryStatus: 'auto_zero'`, `automaticallyZeroed: true`), preserves explicit zeros (`entryStatus: 'entered'`), increments `resultRevision`, and appends `finalizationHistory`.
  - `POST /api/quizzes/:quizId/reopen`: Owner-only audited reopen returning quiz to `in_progress` while preserving all marks and prior `finalizationHistory`.
  - `GET /api/quizzes/:quizId/finalized-results` & `POST /api/quizzes/:quizId/export-audit`: Authoritative finalized dataset for official A4 PDF (`jspdf` + `jspdf-autotable`) and paginated high-resolution PNG exports, plus export audit logging.
  - `GET /api/quizzes/:quizId/audit-history`: Owner/Admin-only chronological audit trail (`403` for assistants and unauthorized users).

---

## 11. Teacher Subject Reactivation Endpoint (`/api/admin/reactivate-subject-assignment`)

Server-authoritative Master Admin endpoint (`src/server/teacherInvitationHandler.ts`) that reactivates a previously revoked teacher for a specific subject offering while strictly enforcing an active-teacher conflict guard.

- **Route**: `POST /api/admin/reactivate-subject-assignment`
- **Authorization**: Requires a verified Firebase ID Token (`Authorization: Bearer <token>`) belonging to the Master Administrator.
- **Request Body**:
  ```json
  {
    "assignmentId": "sta_revoked_123",
    "subjectId": "subj_cs101",
    "teacherUid": "uid_teacher_1",
    "teacherEmail": "teacher@awkum.edu.pk",
    "reason": "Returning instructor for Fall semester"
  }
  ```
  *(Accepts either `assignmentId` or `(subjectId + teacherUid/teacherEmail)` for legacy history-only revocations.)*
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "reactivatedAssignment": { "id": "sta_revoked_123", "subjectId": "subj_cs101", "status": "active" },
    "activeCount": 1,
    "teacherStatus": "active",
    "subjectAccessStatus": "active"
  }
  ```
  Atomically restores only the target `subjectTeacherAssignments` record, re-links `subjects/{subjectId}`, restores Teacher Portal access on `users/{uid}`, `teacherProfiles/{uid}`, and `teacherAssignments` (stamping `lastReactivated*` one-time focus pointers), leaves other revoked subjects in `revoked` state, preserves `subjectRevocationHistory` immutably, and appends `TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED` to `auditLogs` and `roleAuditLogs`.
- **Conflict Response** — `409 Conflict` (`ACTIVE_TEACHER_EXISTS`):
  ```json
  {
    "success": false,
    "code": "ACTIVE_TEACHER_EXISTS",
    "error": "Cannot reactivate teacher while Dr. Current Teacher (current@awkum.edu.pk) is actively assigned to this subject. Revoke the active teacher manually first.",
    "activeTeacher": {
      "uid": "uid_current",
      "name": "Dr. Current Teacher",
      "email": "current@awkum.edu.pk",
      "assignmentId": "sta_curr"
    }
  }
  ```
- **Other Error Responses**: `401 Unauthenticated`, `403 Forbidden` (non-admin), `404 Not Found` (unknown assignment/subject or no prior revocation history), `409 TEACHER_ACCOUNT_SUSPENDED` (suspended account).

---

## 12. Smart Live Attendance, Temporary Assistant Delegation & WhatsApp Sharing Endpoints (`/api/attendance`)

Server-authoritative Express router (`src/server/smartAttendanceHandler.ts`) enforcing Asia/Karachi live timetable windows, single daily whole-section records, physical presence attestation, temporary assistant scoping, Previous Class Attendance recovery, CR review/confirmation, and trusted server-side teacher WhatsApp resolution. All endpoints require a verified Firebase ID Token (`Authorization: Bearer <token>`).

- **Live Timetable & Previous Pending Recovery**:
  - `GET /api/attendance/live-context?classId=...&sectionId=...&date=YYYY-MM-DD`: Evaluates authoritative `Asia/Karachi` timetable status (`before_class` | `live_class` | `previous_class_pending` | `schedule_conflict` | `completed` | `expired` | `no_classes`), current daily record, and active assistant task.
  - `GET /api/attendance/previous-pending?classId=...&date=YYYY-MM-DD`: Returns ended-class incomplete daily attendance records still eligible for completion before the configured Karachi attendance-day cutoff (`config/attendancePolicy.cutoffTimeKarachi`, default `23:59` PKT).
- **Assistant Eligibility, Delegation, Revocation & Atomic Replacement**:
  - `GET /api/attendance/eligible-assistants?classId=...&sectionId=...&q=...`: Returns active enrolled students of the caller's exact section (ordinary students and co-CRs; excludes cross-section students, non-students, and caller self).
  - `POST /api/attendance/assistants/assign`: Requires `physicalPresenceConfirmed: true` (`400 PHYSICAL_PRESENCE_REQUIRED` otherwise) and `presenceConfirmationMethod`; creates a single active `attendanceAssistantTasks/{taskId}` bound to `{classKey}_{YYYY-MM-DD}` (`409 ACTIVE_ASSISTANT_EXISTS` if another active assistant holds the record). Supports audited `isEmergencyDelegation: true` by an active Teacher assigned to the section or Master Admin. Never modifies permanent `users/{uid}` roles and never auto-marks the assistant Present.
  - `POST /api/attendance/assistants/replace`: Atomically revokes the current assistant and appoints a new physically verified assistant while preserving all saved entries and original `markedByUid` attribution.
  - `POST /api/attendance/assistants/:taskId/revoke`: Immediately revokes active assistant access while preserving all saved draft entries.
  - `GET /api/attendance/assistant/active-task`: Returns the authenticated student's active unexpired attendance task(s), lazily expiring tasks past cutoff without auto-confirming or marking unmarked rows Absent.
  - `POST /api/attendance/tasks/expire`: Expires stale incomplete attendance tasks past cutoff cleanly.
- **Workspace, Draft Marking, Submission & CR Official Confirmation**:
  - `GET /api/attendance/workspace?taskId=...` (or `?classId=...&date=...` for CR): Returns authoritative timetable state, sorted section roster rows (`isOwnRow`, `canEdit`), counts, and share history.
  - `POST /api/attendance/draft`: Validates live or previous-class-pending window (`403 BEFORE_CLASS_START`, `409 SCHEDULE_CONFLICT`), enforces section roster membership (`400 INVALID_ROSTER_STUDENT`), allows active assistants to mark their own row alongside classmates, and preserves `unmarked` rows cleanly.
  - `POST /api/attendance/submit-to-cr`: Idempotent assistant submission that saves final draft edits, sets `workflowStatus: 'awaiting_cr_review'`, marks task `'submitted'`, ends temporary access immediately, and returns `"Attendance submitted successfully to your CR. Your temporary access has ended."`.
  - `GET /api/attendance/cr/review?classId=...&date=...`: Returns section daily record, awaiting-review records, active/recent assistant tasks, and WhatsApp share history for authorized CR/Admin.
  - `POST /api/attendance/cr/confirm`: Official CR confirmation with optional corrections. Rejects with `409 UNMARKED_STUDENTS_EXIST` (listing unmarked students) unless all rows are marked or `unmarkedResolution: 'mark_unmarked_absent'` is explicitly supplied; finalizes the single daily record (`workflowStatus: 'confirmed'`, `finalized: true`, `status: 'done'`, legacy `records` map populated) and completes any active assistant task.
- **Trusted Server-Side Teacher WhatsApp Share & Audit History**:
  - `POST /api/attendance/share/resolve-target`: Resolves the scheduled teacher's WhatsApp number strictly server-side from `scheduledSession` → `subjectTeacherAssignments` / `subjects` / `users` / `teacherProfiles` / `subjectInvitations`, normalizing Pakistani mobile numbers (`+923...`) and refusing ambiguous schedule conflicts (`409 SCHEDULE_CONFLICT`) or unauthorized callers (`403 FORBIDDEN_SHARE_TARGET`). Returns `{ available: false, unavailableReason }` cleanly when no verified phone is registered.
  - `POST /api/attendance/share/prepare`: Creates an `attendanceShareHistory` entry (`share_prepared`); for Assistant Path B shares, transitions record to `awaiting_cr_review` with `finalized: false` (never bypassing CR confirmation).
  - `POST /api/attendance/share/status`: Records truthful lifecycle transitions (`whatsapp_opened`, `user_confirmed_sent`, `share_failed`).
  - `GET /api/attendance/history?classId=...`: Returns section attendance audit events (`attendanceAudit`) and share logs (`attendanceShareHistory`).

---

## 13. Safe Dependency-Aware Subject Removal / Archiving (`/api/admin/academic`)

### 13.1 Safe Remove or Archive Subject
Safely archives or deletes an individual subject (including pre-migration legacy subjects without a class/section) without affecting active teacher assignments, historical academic records, or class-wise Section Subject Offerings (`off_*`).

- **Route**: `POST /api/admin/academic/safe-remove-subject`
- **Authorization**: Master Admin only (`Authorization: Bearer <Firebase ID Token>`).
- **Request Body**:
  ```json
  {
    "subjectId": "subj_pf100_1794972358607",
    "mode": "auto",
    "reason": "Removed unwanted legacy subject created before class-wise offerings"
  }
  ```
  - `mode`: `'auto'` (default) | `'archive'` | `'delete'`.
- **Behavior & Safety Rules**:
  1. Re-runs `auditSubjectDependencies` server-side across `subjectTeacherAssignments`, `subjectInvitations`, `subjectRevocationHistory`, `invitationRedemptions`, `assignments`, `submissions`, `documents`, `quizzes`, `notices`, `announcements`, `subjectQuestions`, `schedules`, `scheduleDrafts`, `scheduleOverrides`, and `attendanceSessions`.
  2. Returns `409 ACTIVE_TEACHER_ASSIGNED` if an active teacher is currently assigned to the subject (Master Admin must revoke the teacher first).
  3. Returns `409 DEPENDENCIES_EXIST` if `mode === 'delete'` is requested while any invitation or historical dependency exists.
  4. When archiving (`mode === 'archive'` or `mode === 'auto'` with dependencies/invitations): revokes all non-claimed, non-revoked `subjectInvitations` for `subjectId`, updates `subjects/{subjectId}` with `{ status: 'Archived', offeringStatus: 'archived', isArchived: true, isActive: false, archivedAt, archivedBy, archivedByUid, archiveReason, invitationStatus }`, and writes an `auditLogs` entry.
  5. When deleting (`mode === 'delete'` or `mode === 'auto'` with strictly zero dependencies and zero invitations): deletes only `subjects/{subjectId}` and writes an `auditLogs` entry.
- **Success Response** — `200 OK`:
  ```json
  {
    "success": true,
    "alreadyArchived": false,
    "actionTaken": "archived",
    "isArchived": true,
    "isPermanentlyDeleted": false,
    "subjectId": "subj_pf100_1794972358607",
    "subjectName": "PF",
    "subjectCode": "PF100",
    "revokedInvitationIds": ["inv_subj_pf100_1794972358607_2a8dbb6e6e70"],
    "audit": { "...": "..." }
  }
  ```
- **Error Responses**: `400 MISSING_SUBJECT_ID`, `401 UNAUTHENTICATED`, `403 FORBIDDEN_NON_MASTER_ADMIN`, `404 SUBJECT_NOT_FOUND`, `409 ACTIVE_TEACHER_ASSIGNED`, `409 DEPENDENCIES_EXIST`.

---

## 14. Teacher Class Cancellation, Restoration & Student Notification Endpoints (`/api/class-cancellations`)

Authoritative server-side router (`src/server/classCancellationHandler.ts`) enabling active teachers to cancel (and controlled-restore before scheduled end time) **single scheduled class occurrences** without modifying recurring weekly timetables (`schedules/*`). All lifecycle times are evaluated strictly in `Asia/Karachi`, ownership is validated against active `subjectTeacherAssignments`, and real-time in-app notifications are dispatched via an idempotent outbox (`notificationOutbox/{eventId}`) to active enrolled students and the active section CR.

### 14.1 Get Teacher's Scheduled Classes for Today (or Selected Date)
- **Route**: `GET /api/class-cancellations/teacher/today`
- **Query Params**:
  - `date` (optional, `YYYY-MM-DD`, defaults to today in `Asia/Karachi`)
- **Authorization**: Authenticated active Teacher (`Authorization: Bearer <Firebase ID Token>`).
- **Behavior**:
  1. Loads the caller's active `subjectTeacherAssignments` and resolves published weekly `schedules/*` for the requested weekday.
  2. Strictly matches entries by exact `classId`/`sectionId`/`sectionSubjectOfferingId` (with normalized fallback matching that blocks cross-section collisions for shared subject codes).
  3. Merges existing `classScheduleExceptions/{exceptionId}` and `notificationOutbox/{eventId}` states, attendance dependency flags (finalized / active assistant task), and enrolled active student/CR counts.
- **Success Response** — `200 OK`: `{ success: true, dateStr, dayOfWeek, timezone: 'Asia/Karachi', serverNowIso, summary: { total, upcoming, inProgress, cancelled, completed }, classes: TeacherScheduledClassItem[] }`.

### 14.2 Get Scheduled Occurrence Details
- **Route**: `GET /api/class-cancellations/occurrence/:exceptionId`
- **Authorization**: Authenticated active Teacher owning the exact occurrence (or Master Admin).
- **Behavior**: Refreshes live enrolled recipient count, attendance status, outbox delivery summary, and cancellation/restoration eligibility (`canCancel`, `canRestore`, `disabledReason`) before opening confirmation dialogs.

### 14.3 Cancel Single Scheduled Class Occurrence
- **Route**: `POST /api/class-cancellations/cancel`
- **Authorization**: Authenticated active Teacher assigned to the exact section-subject offering (or Master Admin).
- **Request Body**:
  ```json
  {
    "dateStr": "2026-11-25",
    "scheduleEntryId": "sched_wed_pf101_a",
    "scheduleDocId": "BSSE___Section_A",
    "reason": "Medical emergency",
    "note": "Make-up lecture will be announced tomorrow."
  }
  ```
- **Behavior & Safety Rules**:
  1. Verifies active teacher ownership and rejects past/completed classes (`409 CLASS_ALREADY_COMPLETED`).
  2. Rejects ordinary teacher cancellation when attendance for the exact originating scheduled session is already finalized (`409 ATTENDANCE_ALREADY_FINALIZED`); preserves unrelated section daily attendance.
  3. Executes an atomic Firestore transaction writing `classScheduleExceptions/{exceptionId}` (`status: 'cancelled'`, incremented `cancellationCycle`), mirroring `scheduleOverrides/{exceptionId}` (`type: 'cancelled'`), safely revoking any active occurrence-bound temporary attendance assistant task (preserving saved entries + writing `attendanceAudit`), queuing `notificationOutbox/{eventId}`, and logging `auditLogs`.
  4. Duplicate requests for an already cancelled occurrence return an idempotent `200 OK` (`alreadyCancelled: true`) without duplicating notifications.
  5. Dispatches chunked, UID-deduplicated in-app `notifications/clsnotif_class_cancelled_c{cycle}_{exceptionId}_{uid}` documents after commit; partial/failed delivery never rolls back the cancellation and leaves the outbox retryable (`pushStatus: 'not_configured'`).
- **Success Response** — `200 OK`: `{ success: true, alreadyCancelled, exception, notificationSummary, attendanceReconciliation }`.

### 14.4 Controlled Restore of Cancelled Occurrence
- **Route**: `POST /api/class-cancellations/restore`
- **Authorization**: Authenticated active Teacher owning the occurrence (or Master Admin).
- **Request Body**: `{ "exceptionId": "cse_...", "reason": "Schedule conflict resolved" }` (or `{ dateStr, scheduleEntryId, scheduleDocId, reason }`).
- **Behavior**:
  1. Allowed strictly before the occurrence's scheduled end time in `Asia/Karachi` (returns `409 CLASS_ALREADY_COMPLETED` after end time).
  2. Atomically updates `classScheduleExceptions/{exceptionId}` (`status: 'restored'`), mirrors `scheduleOverrides/{exceptionId}` (`type: 'restored'` so Student Portal and Smart Live Attendance treat the slot as active again without deleting audit history), queues a `class_restored` outbox event, writes `auditLogs`, and dispatches real-time restoration notifications to affected active students and section CR.

### 14.5 Retry Notification Outbox Delivery
- **Route**: `POST /api/class-cancellations/outbox/:eventId/retry`
- **Authorization**: Authenticated active Teacher who owns the outbox's occurrence (or Master Admin).
- **Behavior**: Safely re-dispatches missing deterministic `notifications/{docId}` entries for a `pending` / `partial_failure` / `failed` outbox event without duplicating already-delivered student alerts.

### 14.6 Get Teacher Cancellation & Restoration History
- **Route**: `GET /api/class-cancellations/history`
- **Query Params**: `date` (optional `YYYY-MM-DD`), `limit` (optional, max 100).
- **Authorization**: Authenticated active Teacher (returns only their own occurrence exceptions) or Master Admin.

### 14.7 Get Student/CR Today Schedule with Live Cancellations
- **Route**: `GET /api/class-cancellations/student/today`
- **Query Params**: `date` (optional `YYYY-MM-DD`).
- **Authorization**: Authenticated Student or CR (scoped strictly to the caller's enrolled class/section).
- **Behavior**: Returns today's scheduled classes merged with active `classScheduleExceptions` and computed `nextClass` / `currentClass` state.

---

## 15. PWA Web Push Notification Endpoints (`/api/push`)

### 15.1 Get VAPID Public Key
- **Route**: `GET /api/push/vapid-public-key`
- **Response** — `200 OK`: `{ configured: boolean, publicKey: string }` (reads `VAPID_PUBLIC_KEY` from server environment).

### 15.2 Register / Refresh Push Subscription
- **Route**: `POST /api/push/subscribe`
- **Authorization**: Authenticated active user (`Authorization: Bearer <firebase_id_token>`).
- **Request Body**: `{ subscription, role, roles, gender, isCR, isGR, classId, sectionId, assignedClass, displayMode, preferences }`.
- **Behavior**: Stores/updates owner-scoped `pushSubscriptions/{hash}` in Firestore (including `displayMode: 'standalone' | 'browser'`) and mirrors `notificationPreferences` onto `users/{uid}`. Service Worker `notificationclick` normalizes legacy `/notifications` target URLs to `/home`.

### 15.3 Unsubscribe Push Endpoint
- **Route**: `POST /api/push/unsubscribe`
- **Authorization**: Authenticated user (deletes only subscriptions owned by `caller.uid`).

### 15.4 Update Notification Preferences
- **Route**: `PUT /api/push/preferences`
- **Authorization**: Authenticated user.
- **Request Body**: `{ preferences: { enabled, announcements, cancellations, assignments, marks, scheduleReminders, attendance } }`.

### 15.5 Targeted Push Dispatch
- **Route**: `POST /api/push/dispatch`
- **Authorization**: Strictly restricted to active **Master Admin**, **Teacher**, **CR**, or **GR** (regular Students rejected with `403`).
- **Behavior**: Filters active `pushSubscriptions` by category preference (`announcements`, `cancellations`, `assignments`, `marks`, `scheduleReminders`, `attendance`), `audienceRoles`, `targetGender`, and optional `classId` / `sectionId` / `targetClass` scope, sends Web Push notifications via `web-push`, and automatically deletes expired `404`/`410` subscriptions.

---

## 16. Unified Notification & PKT Schedule Alert Endpoints (`/api/notifications/*` & Manual Cancellation Push)

### 16.1 Sync Published Section Timetable Config
- **Route**: `POST /api/notifications/sync-schedule`
- **Authorization**: Authenticated **CR**, **GR**, **Teacher**, or **Master Admin** (CR/GR callers are strictly scoped to their own authorized class section; cross-section sync requests return `403 SECTION_SCOPE_MISMATCH`).
- **Request Body**: `{ schedule: { id, classId, status, semester?, startDate?, endDate?, items } }`.
- **Behavior**: Mirrors published timetable metadata in memory and `scheduleNotificationConfigs/{classKey}` for PKT daily summary and 30-minute pre-class reminder evaluation.

### 16.2 Read-Only Student PKT Schedule Alert Status Evaluation
- **Route**: `POST /api/notifications/student-sync`
- **Authorization**: Authenticated signed-in user (`Authorization: Bearer <firebase_id_token>`).
- **Request Body**: `{ classId?, assignedClass?, sectionId? }`.
- **Behavior**: **Read-only** status evaluator (never dispatches scheduled Web Push or creates duplicate notifications; authoritative scheduled delivery is executed exclusively by `POST /api/notifications/scheduler/tick`). Evaluates today's `Asia/Karachi` schedule windows + Admin Academic Calendar for the caller's section and returns `hasClassesToday`, `activeCount`, `morningStatus` (`not_due | scheduled_by_server | already_sent | no_classes | calendar_suppressed`), `pre30Status`, `pre30TriggerTime12h`, `authoritativeScheduler: 'external_cron_job'`, `pushDispatchedBySync: false`, and `firstClassSummary`.

### 16.3 Unified RBAC Event Broadcast
- **Route**: `POST /api/notifications/broadcast-event`
- **Authorization**: Authenticated **Master Admin**, **Teacher**, **CR**, or **GR**.
- **Request Body**: `{ category, eventType?, eventId?, title, body, url?, actionTab?, targetClass?, classId?, sectionId?, subjectId?, subjectName?, subjectCode?, audienceRoles?, targetGender?, recipientUids? }`.
- **Behavior**: Resolves target section/institution/explicit recipients, enforces role & gender filters, writes deterministic `notifications/{docId}` records, and dispatches Web Push.

### 16.4 External `cron-job.org` Automated Scheduler Tick (Phase 4)
- **Route**: `POST /api/notifications/scheduler/tick`
- **Authorization**: Strictly `X-Cron-Secret: <NOTIFICATION_CRON_SECRET>` header with `SCHEDULER_AUTH_MODE=secret` (constant-time `crypto.timingSafeEqual`).
  - Rejects URL query-string secrets (`401 QUERY_SECRET_FORBIDDEN`).
  - Rejects Firebase ID tokens alone and `Authorization: Bearer` (`401 UNAUTHORIZED`).
  - Requires HTTPS in production (`403 HTTPS_REQUIRED`).
  - Fails closed when `NOTIFICATION_CRON_SECRET` is missing/placeholder (`503 SCHEDULER_SECRET_NOT_CONFIGURED`) or Admin Firestore is unavailable (`503 ADMIN_DB_UNAVAILABLE`).
  - Route-specific sliding-window rate limiting (`429 RATE_LIMITED` on brute-force floods; never blocks 1 req/min).
- **Behavior**: Paginates authoritative Firestore collections without 500/1000 truncation, evaluates CR-published weekly timetables + Admin Academic Calendar in `Asia/Karachi` PKT (7:30 AM morning summary, first-valid-class-only T-30m reminder, and combined alert when coinciding), enforces atomic Firestore expiring-lease claims and job states (`pending`, `processing`, `accepted_by_push_service`, `failed`, `expired`) in `notificationSchedulerLog`, enforces a **20-second bounded processing budget** (safely within `cron-job.org`'s 30-second timeout) with persistent resumption across ticks (`hasMoreWork`, `pendingCount`), retries failed device deliveries with exponential backoff without resending to already-accepted devices, cleans up `404`/`410` expired subscriptions, and returns a compact (< 64 KB) HTTP `200` JSON summary (or HTTP `503` on temporary database failure).

### 16.5 Teacher Manual Cancellation Alert Push / Resend
- **Route**: `POST /api/class-cancellations/notify-manual`
- **Authorization**: Authenticated **Teacher** assigned to the cancelled subject/section or **Master Admin**.
- **Request Body**: `{ exceptionId, customNote? }`.
- **Behavior**: Verifies active cancellation status (`409` if restored), writes manual alert notifications (`class_cancellation_manual`) to section recipients (`students`, `cr`, `gr`), increments `manualAlertCount` and appends `'manual_alert_sent'` history on `classScheduleExceptions/{exceptionId}`, and returns live Web Push delivery counts.

### 16.6 Read-Only Teacher PKT Schedule Alert Status Evaluation
- **Route**: `POST /api/notifications/teacher-sync`
- **Authorization**: Authenticated active **Teacher** (non-revoked) or **Master Admin** (`403` for students).
- **Behavior**: **Read-only** status evaluator (never dispatches scheduled Web Push directly). Evaluates the caller's live schedules across all active `subjectTeacherAssignments` in PKT + Admin Academic Calendar and returns `hasClassesToday`, `activeCount`, `morningStatus`, `pre30TriggeredCount: 0`, `pre30AlreadySentCount`, `authoritativeScheduler: 'external_cron_job'`, `pushDispatchedBySync: false`, and `classes`.

### 16.7 Instant CR / GR "Notify Teacher" Reminder
- **Route**: `POST /api/notifications/notify-teacher`
- **Authorization**: Authenticated active **CR** or **GR** strictly scoped to the target section (or **Master Admin**; plain students or wrong-section reps rejected with `403`).
- **Request Body**: `{ assignedClass, sectionId?, representativeMode?, entryId?, subjectId?, subjectName, subjectCode?, displayTime?, startTime?, room?, teacherUid?, teacherEmail?, teacherName? }`.
- **Behavior**: Resolves the real assigned teacher UID & email authoritatively from the published schedule, `subjectTeacherAssignments`, `subjects`, and `users` (`422 TEACHER_NOT_ASSIGNED` if unlinked), enforces a **5-minute (300s) cooldown** per `(section, class/subject, PKT date)` (`429 COOLDOWN_ACTIVE` with `retryAfterSeconds`), writes `notifications/{docId}` (`eventType: 'cr_gr_class_reminder'` tagged with `senderRole: 'cr' | 'gr'` and class details), mirrors `teacherAlerts/{alertId}`, and dispatches Web Push.

### 16.8 Health & Non-Sensitive Scheduler Diagnostics
- **Route**: `GET /api/health`
- **Authorization**: Public read-only health check (strictly non-sensitive aggregate metadata — never leaks `NOTIFICATION_CRON_SECRET`, `VAPID_PRIVATE_KEY`, push endpoints, `p256dh`, or `auth` keys).
- **Behavior**: Returns `notifications` diagnostics including `schedulerMode: 'external_cron_job'`, `schedulerAuthMode`, `schedulerAuthConfigured`, `webPushConfigured`, `backgroundTickerEnabled`, `clientPollingAuthoritative: false`, `firebaseAdminFirestoreMode`, `lastSuccessfulSchedulerTickAt`, `lastSchedulerTickStatus`, `pendingSchedulerWorkCount`, and `lastSchedulerProcessingDurationMs`.

### 16.9 Admin-Only Scheduler Diagnostics
- **Route**: `GET /api/notifications/scheduler/diagnostics`
- **Authorization**: Strictly **Master Admin** (`Authorization: Bearer <firebase_id_token>`; returns `401` if unauthenticated, `403 FORBIDDEN` for non-admin users).
- **Behavior**: Returns sanitized scheduler operational diagnostics without exposing secrets, VAPID private keys, push endpoints, or subscription keys: `schedulerMode`, `schedulerAuthMode`, `cronSecretConfigured`, `vapidConfigured`, `hasAdminDb`, `lastSuccessfulSchedulerTickAt`, `lastSchedulerTickStatus`, `pendingSchedulerWorkCount`, `lastSchedulerProcessingDurationMs`, redacted `lastError`, `todayCounts` (`morningNotificationsProcessed`, `pre30RemindersProcessed`, `combinedNotificationsProcessed`, `failedDeliveriesCount`, `failedJobsCount`), `publishedSectionsCount`, and chronologically sorted `upcomingReminders` in `Asia/Karachi`.

### 16.10 Admin-Only Scheduler Dry-Run Simulator
- **Route**: `POST /api/notifications/scheduler/simulate`
- **Authorization**: Strictly **Master Admin** (`Authorization: Bearer <firebase_id_token>`; returns `401` if unauthenticated, `403 FORBIDDEN` for non-admin users).
- **Request Body**: `{ date?: "YYYY-MM-DD", time?: "HH:MM", simulatedNowIso?: string, sectionKey?: string }`.
- **Behavior**: Strict read-only PKT dry-run (`dryRun: true`, `sideEffectsExecuted: false` — dispatches **0** Web Push notifications and writes **0** Firestore documents). Evaluates published and draft timetables against the Admin Academic Calendar, overrides/cancellations, `notificationSchedulerLog`, and active subscribed devices, returning per-section `firstValidClass`, `calculatedPre30Time12h`, `eligibleRecipientCount`, `subscribedDeviceCount`, `decision` (`would_dispatch` | `skipped`), `dueJobTypes`, and explicit `skipReason`.
