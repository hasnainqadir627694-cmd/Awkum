# AWKUM ClassHub — Data Model & Firestore Schema Specification

**Abdul Wali Khan University Mardan · Garden Campus**  
*Document Version: 2.1 · Status: Authoritative Database Specification*

---

## 1. Overview & Data Architecture

AWKUM ClassHub persists data in **Google Cloud Firestore** (NoSQL document database) augmented by the server-authoritative backend (`server.ts`).

### Core Design Rules
1. **Configurable Academic Data**: Subjects, courses, classes, sections, and teacher assignments are **dynamic entities**. No unchangeable list of six subjects or hardcoded teacher mapping may be embedded as permanent schema defaults.
2. **Deterministic Document IDs**: Where an entity represents a single operational event per day (such as daily whole-class attendance), the document ID is deterministically derived (e.g., `BSCS_3A_2026-10-21`) to guarantee **zero duplicate sessions**.
3. **Audit Trail Immutability**: Role changes, security events, and attendance amendments are stored as append-only audit records.

---

## 2. Firestore Collections Map

| Collection Name | Document ID Pattern | Purpose / Content | Status | Allowed Readers | Allowed Writers |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `users` | Verified Auth UID (canonical) or normalized email | Registered student (`gender: 'male' | 'female'`), CR, GR, teacher, and admin profiles including private `profileImage` metadata | **Implemented** | Owner, Master Admin, Active Teacher, Active CR, Active GR (Firestore rules) | Master Admin; Self (non-privileged registration & profile/login fields + monotonic `profileImage`; `gender` immutable after registration by non-admins; privileged role/revocation fields locked once granted/revoked) |
| `teacherProfiles` | Verified Auth UID (`{teacherUid}`) | Zero-PII canonical faculty display & Cloudinary `profileImage` projection (`uid`, `name`, `department`, `teacherStatus`, `profileImage`, `updatedAt`) | **Implemented** | Signed-In Users (`firestore.rules`) | Master Admin; Active Self Teacher (`getAfter` verified, zero-PII allowlist, monotonic `profileImage`) |
| `academicClasses` | `cls_{slug}_{session}` | Parent academic classes / degree cohorts with status (`Active`/`Inactive`/`Archived`) and registration window (`open`/`closed`) | **Implemented** | Master Admin, Signed-In Users; Public read strictly when `Active` + `open` | Master Admin Only |
| `sections` | `sec_{classId}_{slug}` | Unlimited child sections strictly bound to parent `academicClasses/{classId}` with independent Male CR, Female GR, and registration controls | **Implemented** | Master Admin, Signed-In Users; Public read strictly when `Active` + `open` | Master Admin Only |
| `subjectCatalog` | `cat_{code_or_slug}` | Central institutional reusable subject catalogue (never assigns teachers directly) | **Implemented** | Authenticated Users | Master Admin Only |
| `studentEnrollments` | `enr_{uid}_{sectionId}_{ts}` | Authoritative UID-bound student enrollments (including `gender`) with admin-only section transfer audit trail (`previousEnrollmentId`/`nextEnrollmentId`) | **Implemented** | Owner (`studentUid == uid`), Master Admin, Active Teacher, Active CR, Active GR | Master Admin; Initial self-registration create only (transfers strictly Admin-only) |
| `classes` | Custom Class ID (e.g. `BSSE_1A`) or mirrored `sectionId` | Legacy-compatible section mirror for attendance & schedule interop (permanent cascade via `/api/admin/academic/delete-class`) | **Implemented** | Authenticated Users / Public | Master Admin Only |
| `subjects` | `off_{sectionId}_{catalogId}` or Custom Subject ID | Section-specific subject offerings linking `subjectCatalog` to a section & unique teacher invitations | **Implemented** | Authenticated Users / Public | Master Admin Only (Single-invitation claim binds teacher strictly to target offering) |
| `crAssignments` | `cr_{email_slug}_{timestamp}` | Active & historical Male Class Representative (CR) authorizations bound to UID and Gmail | **Implemented** | Master Admin; Assigned CR | Master Admin Only |
| `grAssignments` | `gr_{email_slug}_{timestamp}` | Active & historical Female Girl Representative (GR) authorizations bound to UID and Gmail | **Implemented** | Master Admin; Assigned GR | Master Admin Only |
| `teacherAssignments` | `teacher_{email_slug}` | Master Admin teacher panel role & revocation records bound to UID | **Implemented** | Master Admin; Assigned Teacher | Master Admin Only |
| `subjectTeacherAssignments` | `sta_{subjectId}_{teacherUid}_{timestamp}_{nonce}` | Multi-subject/multi-section teacher assignments bound to verified UID (`className`, `sectionName`, `assignedClass`, `invitationId`) | **Implemented** | Authenticated Users (Owner / Admin / Scoped) | Trusted Backend API (`/api/teacher-invitations/redeem` & `/claim`, `/api/admin/revoke-subject-assignment`) & Master Admin |
| `subjectInvitations` | `sinv_{subjectId}_{timestamp}_{nonce}` | Secure, configurable multi-use/expiring/email-bound invitation credentials (`scrypt` hashed password; zero plaintext storage) | **Implemented** | Master Admin; Verified Invite Query (`limit <= 1`) | Master Admin (`/create`, `/revoke`); Invited Teacher via atomic backend transaction (`/redeem`, `/claim`) |
| `invitationRedemptions` | Auto-generated UID | Immutable audit records for every teacher subject invitation redemption | **Implemented** | Master Admin; Redeeming Teacher | Trusted Backend / Atomic Redemption Transaction (append-only; update/delete blocked) |
| `subjectRevocationHistory` | Auto-generated UID | Audit trail of teacher appointments revoked per subject | **Implemented** | Authenticated Users | Master Admin Only |
| `attendanceSessions` | `{classId}_{YYYY-MM-DD}` | Single daily whole-class attendance record per section with atomic `maleTrack` (CR) and `femaleTrack` (GR) merging | **Implemented** | Authenticated Students, CRs, GRs, Teachers & Admin | Authorized CR (Male scope), Authorized GR (Female scope) & Master Admin |
| `auditLogs` | Auto-generated UID | Administrative, security, and role change audit logs | **Implemented** | Master Admin Only | Authenticated Applet (append-only) |
| `roleAuditLogs` | Auto-generated UID | Authoritative audit trail for CR/GR grants, revocations, and scope changes | **Implemented** | Master Admin Only | Authenticated Applet (append-only) |
| `branding` | `current` | University logos, bottom graphics, and visual scales | **Implemented** | Public (read-only) | Master Admin Only |
| `documents` | Auto-generated UID | Course documents, lectures, and lab sheets attached to subjectId | **Implemented** | Authenticated Students & Faculty | Authorized Faculty & Admin |
| `assignments` | Auto-generated UID | Course homework & assignments scoped to subjectId & targetClass | **Implemented** | Authenticated Students & Faculty | Authorized Faculty & Admin |
| `submissions` | Auto-generated UID | Student coursework submissions with Cloudinary attachments | **Implemented** | Student owner & Faculty | Student owner |
| `announcements` | Auto-generated UID | Departmental notices, CR/GR section dispatches (with optional Boys/Girls targeting), and urgent university broadcasts | **Implemented** | Authenticated Users | Master Admin, Active Teacher, Active CR, Active GR |
| `schedules` | `schedule_{classId}` | Published recurring weekly schedule with validity range & class entries | **Implemented** | Authenticated Users | Authorized CR, Authorized GR & Master Admin |
| `scheduleDrafts` | `draft_{classId}` | Working timetable draft edited by CR or GR before publishing | **Implemented** | Authorized CR, Authorized GR & Master Admin | Authorized CR, Authorized GR & Master Admin |
| `scheduleOverrides` | `{classId}_{YYYY-MM-DD}_{entryId}` | Date-specific class cancellations or reschedules (exceptions) | **Implemented** | Authenticated Users | Authorized CR, Authorized GR, Active Teacher & Master Admin |
| `scheduleHistory` | `{classId}_v{version}` | Immutable archived versions of published recurring schedules | **Implemented** | Authorized CR, Authorized GR & Master Admin | Authorized CR, Authorized GR & Master Admin |
| `system_pre_reset_backup` | `bkp_{timestamp}_{hex}` | Verified SHA-256 pre-reset snapshots created prior to Danger Zone execution | **Implemented** | Master Admin Only | Master Admin Only (append-only; update/delete blocked) |
| `systemResetOperations` | `rst_{timestamp}_{hex}` | Server-verified 4-gate Danger Zone reset challenges, stages, and execution locks | **Implemented** | Master Admin Only | Master Admin Only (create/update; delete blocked) |
| `appConfig` | `developerProfile` / `bootstrap` | Protected app configuration including Lead Developer Profile and allowlisted published `teamMembers[]` projection | **Implemented** | Signed-in active users (`developerProfile` when `published == true`); Master Admin | Verified Master Admin Only |
| `developerTeamMembers` | `tm_{ts}_{hex}` | Private Master-Admin-only team member source records (`draft` / `published` / `archived`, audit metadata) | **Implemented** | Master Admin Only | Verified Master Admin Only (soft-archive only; hard delete blocked) |

---

## 3. Entity Schemas & Detailed Field Definitions

### 3.1 `users` Collection
**Path**: `/users/{userId}`  
**Purpose**: Stores user identities, contact details, academic program details, and current assigned roles.

```typescript
interface UserDocument {
  id: string;                      // Internal ID (e.g. 'u-admin-master' or 'u-student-01')
  uid: string;                     // Verified Firebase Authentication UID
  name: string;                    // Full legal student/faculty name
  email: string;                   // Verified university or Gmail address
  studentId?: string;              // Academic Roll Number (e.g. '23CS1001', '26SE1001')
  gender?: 'male' | 'female';      // Required on new student registration (legacy students fallback to 'male'); immutable by non-admins after registration
  role: 'master_admin' | 'teacher' | 'cr' | 'gr' | 'student'; // Primary effective role
  roles: ('master_admin' | 'teacher' | 'cr' | 'gr' | 'student')[]; // Dual-experience arrays: ['student', 'cr'] or ['student', 'gr']
  isCR?: boolean;                  // Convenience flag for active Male Class Representative
  crStatus?: 'active' | 'revoked' | 'none'; // Lifecycle status of CR privileges
  isGR?: boolean;                  // Convenience flag for active Female Girl Representative
  grStatus?: 'active' | 'revoked' | 'none'; // Lifecycle status of GR privileges
  status: 'active' | 'pending' | 'suspended'; // Account standing
  emailVerified?: boolean;         // Firebase Authentication email verification status
  verifiedAt?: string;             // Timestamp when email verification succeeded
  registeredDate: string;          // Human-readable date of registration (e.g. 'Oct 01, 2026')
  registeredAt?: string;           // ISO 8601 timestamp of initial registration
  lastLogin?: string;              // Human-readable timestamp of latest login/session
  lastLoginAt?: string;            // ISO 8601 timestamp of latest login/session
  loginCount?: number;             // Total recorded sign-ins / sessions
  lastLoginMethod?: 'email' | 'teacher_invite' | 'session'; // Method used on latest login
  department?: string;             // Academic department (e.g. 'Software Engineering')
  semester?: string;               // Semester standing (e.g. '1st Semester', '3rd Semester')
  assignedClass?: string;          // Assigned class/section (e.g. 'BSCS 3A', 'BSSE 1A')
  assignedSubjects?: string[];     // Scoped subject IDs/names for active invited teachers (cleared on revocation)
  assignedClasses?: string[];      // Scoped classes taught by active teachers (synced for rules enforcement, cleared on revocation)
  teacherStatus?: 'active' | 'registration_pending_verification' | 'revoked' | 'none'; // Faculty global role lifecycle (revoked teachers are locked out of Student Portal)
  subjectAccessStatus?: 'active' | 'revoked' | 'none'; // Per-subject assignment availability (distinguishes zero active subjects from global teacher role revocation)
  pendingInvitationId?: string | null; // Reserved invitation ID while teacher awaits email verification
  pendingSubjectId?: string | null;    // Target subject offering ID locked by pending teacher reservation
  teacherAssignedAt?: string;      // ISO 8601 timestamp of teacher authorization
  teacherAssignedBy?: string;      // Email of authorizing Master Admin
  teacherRevokedAt?: string;       // ISO 8601 timestamp of global teacher role revocation
  teacherRevokedBy?: string;       // Email of revoking Master Admin
  teacherRevocationReason?: string;// Audit reason displayed on TeacherAccessRevokedScreen
  teacherRevocationSubject?: string;// Subject label displayed on TeacherAccessRevokedScreen
  lastSubjectRevokedAt?: string;   // ISO 8601 timestamp of most recent individual subject revocation
  lastSubjectRevokedBy?: string;   // Email of Master Admin who revoked the subject assignment
  lastSubjectRevocationReason?: string; // Audit reason for most recent individual subject revocation
  lastRevokedSubjectName?: string; // Human-readable subject label of most recent subject revocation
  lastReactivatedAssignmentId?: string | null; // Assignment ID most recently reactivated by Master Admin (drives one-time Teacher Portal focus)
  lastReactivatedSubjectId?: string | null;    // Subject ID most recently reactivated by Master Admin
  lastReactivatedSubjectName?: string | null;  // Subject label most recently reactivated by Master Admin
  lastReactivatedAt?: string | null;           // ISO 8601 timestamp of most recent reactivation event
  fatherName?: string;             // Guardian/father name for official university rosters
  phone?: string;                  // Contact phone number
  avatarUrl?: string;              // Legacy field cleared on new private profileImage uploads (no hardcoded external URLs)
  profileImage?: {                 // Private Cloudinary profile image metadata (zero public URLs / tokens)
    publicId: string;              // `awkum_classhub/profile_images/{authUid}/avatar_{version}`
    assetId: string;               // Cloudinary immutable asset ID
    version: number;               // Monotonic upload epoch timestamp
    cloudinaryVersion?: number;    // Raw Cloudinary asset version
    format: 'webp' | 'jpg' | 'jpeg' | 'png';
    bytes: number;                 // Optimized byte size (<= 524288)
    storageProvider: 'cloudinary';
    updatedAt: string;             // ISO 8601 timestamp
  } | null;
  crAcknowledged?: boolean;        // Whether user acknowledged the CR appointment modal
  grAcknowledged?: boolean;        // Whether user acknowledged the GR appointment modal
  createdAt?: FirebaseFirestore.FieldValue; // Server timestamp
}
```

### 3.1.1 Private Student & Teacher Profile Images (Cloudinary Authenticated Delivery)
- **Cloudinary Asset Path**: `awkum_classhub/profile_images/{authUid}/avatar_{version}` (`type: 'authenticated'`, 512×512 normalized WebP/JPEG, max 512 KB).
- **Zero-PII Teacher Directory (`teacherProfiles/{teacherUid}`)**: Because `/users` list queries are strictly restricted away from plain students, active teachers' canonical non-PII display projection (`uid`, `name`, `department`, `teacherStatus`, `profileImage`, `updatedAt` — zero emails, phone numbers, or public URLs) is atomically mirrored to `teacherProfiles/{teacherUid}` during profile photo updates, invitation claims, and admin grants/revocations.
- **No Duplication**: Avatar metadata and binary URLs are never duplicated into `schedules`, `assignments`, `submissions`, or `attendanceSessions`; schedules propagate `teacherUid` only and UIs resolve the canonical profile live via `TeacherIdentityContext`.
- **No Public URLs**: Unrestricted public URLs are never stored in Firestore. Authorized views resolve images via `/api/profile-image/view/:targetUid` (verifying Firebase ID token + RBAC policy—Staff-Only + Owner for student targets, and active assigned-scope check for `student_portal` teacher targets—before short-lived signed Cloudinary streaming), cached in memory as `ObjectURL`s (`revokeObjectURL` on eviction, replacement, and logout).

---

### 3.2 `crAssignments` & `grAssignments` Collections
**Paths**: `/crAssignments/{assignmentId}` and `/grAssignments/{assignmentId}`  
**Purpose**: Authoritative records of **Male Class Representative (CR)** and **Female Girl Representative (GR)** privilege grants, binding a verified Firebase Auth UID and Gmail account to an assigned academic section. Sections enforce strict gender segregation: CR appointment accepts only `gender === 'male'` (`409 GENDER_MISMATCH_FOR_CR`), GR appointment accepts only `gender === 'female'` (`409 GENDER_MISMATCH_FOR_GR`), and one CR + one GR may operate concurrently in the same section.

```typescript
interface RepresentativeAssignmentDocument {
  id: string;                      // Document key: `cr_${email_slug}_${timestamp}` or `gr_${email_slug}_${timestamp}`
  uid: string;                     // Verified Firebase Auth UID (primary security anchor)
  email: string;                   // Verified Gmail account (administrative identification)
  name: string;                    // Student full name
  studentId: string;               // Student university roll number
  gender: 'male' | 'female';       // Strictly 'male' in crAssignments, 'female' in grAssignments
  assignedClass: string;           // Academic section (e.g. 'BSCS 3A')
  status: 'active' | 'revoked';    // Authorization status
  grantedAt: string;               // ISO 8601 timestamp of grant
  grantedBy: string;               // Email of Master Admin who authorized the role
  revokedAt?: string | null;       // ISO 8601 timestamp of revocation (if revoked)
  revokedBy?: string | null;       // Email of Master Admin who revoked access
  revocationReason?: string | null;// Audit explanation for revocation
}
```

---

### 3.3 `attendanceSessions` Collection
**Path**: `/attendanceSessions/{sessionId}`  
**Document ID Pattern**: `{classId}_{YYYY-MM-DD}` (e.g., `BSCS_3A_2026-10-21`)  
**Purpose**: Stores the **single daily whole-class attendance record** for an assigned section on a specific date.

```typescript
interface StudentAttendanceRecord {
  studentId: string;               // Student internal record ID
  studentUid?: string;             // Optional Firebase Auth UID for canonical roster joining (no image URLs stored)
  studentName: string;             // Student full name
  rollNumber: string;              // University roll number
  gender?: 'male' | 'female';      // Gender tag enabling Boys (CR) vs Girls (GR) track isolation
  status: 'present' | 'absent';    // Attendance status
  notes?: string;                  // Optional note ('Attended', 'Late', 'Unexcused')
}

interface AttendanceRevision {
  revisionNumber: number;          // Sequential revision number (1, 2, ...)
  revisedAt: string;               // Timestamp of amendment
  revisedBy: string;               // Name of CR or Admin who made amendment
  reason: string;                  // Mandatory explanation for correction
  previousPercentage: number;      // Previous rate before correction
  newPercentage: number;           // New rate after correction
}

interface AttendanceSessionDocument {
  id: string;                      // Deterministic ID: `{classId}_{date}_{cleanSubject}_{cleanStartTime}` or `{classId}_{date}`
  classId: string;                 // Academic class (e.g. 'BSCS 3A')
  subjectId?: string;              // Canonical subject ID (e.g. 'sub_cs101')
  subjectName?: string;            // Subject course name (e.g. 'Programming Fundamentals')
  subjectCode?: string;            // Official course code (e.g. 'CS101')
  startTime?: string;              // Class occurrence start time ('09:00')
  endTime?: string;                // Class occurrence end time ('10:00')
  displayTime?: string;            // Time slot string ('09:00 - 10:00')
  teacherName?: string;            // Assigned teacher name
  teacherEmail?: string;           // Assigned teacher email
  room?: string;                   // Classroom or lab assignment
  occurrenceId?: string;           // Timetable entry ID
  date: string;                    // ISO date string 'YYYY-MM-DD'
  displayDate: string;             // Human-readable date (e.g. 'Oct 29, 2026')
  dayOfWeek: string;               // Day of week ('Mon', 'Tue', 'Wed', 'Thu', 'Fri')
  recordedByUid: string;           // Firebase UID of the CR who finalized the record
  recordedByName: string;          // Name of the Class Representative
  recordedByEmail: string;         // Verified email of the Class Representative
  totalEnrolled: number;           // Total enrolled students in roster
  presentCount: number;            // Number of students present
  absentCount: number;             // Number of students absent
  attendancePercentage: number;    // Calculated percentage: (presentCount / totalEnrolled) * 100
  status?: 'upcoming' | 'pending' | 'done'; // Timetable lifecycle status
  finalized: boolean;              // True once confirmed and locked
  finalizedAt: string;             // Timestamp of finalization
  records: Record<string, StudentAttendanceRecord>; // Map of rollNumber -> student record
  revisions?: AttendanceRevision[];// Audit history of any amendments
  pdfReportStatus?: 'generated' | 'pending'; // PDF generation status
  pdfGeneratedAt?: string;         // ISO timestamp of generated PDF
}
```

---

### 3.4 `auditLogs` Collection
**Path**: `/auditLogs/{logId}`  
**Purpose**: Append-only security audit trail tracking administrative actions, role assignments, revocations, and system modifications.

```typescript
interface AuditLogDocument {
  id: string;                      // Document key
  action: string;                  // Description (e.g. 'Class Representative Access Granted')
  performedBy: string;             // Email of the actor (e.g. Master Admin)
  details: string;                 // Contextual parameters and target user details
  timestamp: FirebaseFirestore.FieldValue; // Server timestamp
  category: 'role' | 'user' | 'branding' | 'academic' | 'security';
  status: 'success' | 'warning' | 'error';
}
```

---

### 3.5 `submissions` & `assignments` Collections
**Paths**: `/assignments/{assignmentId}` and `/submissions/{submissionId}`  
**Purpose**: Stores instructor-published assignments (supporting both online portal submissions and physical/hardcopy teacher-controlled evaluation) along with student online submissions, Cloudinary CDN attachments, and physical grading marks with auto-zero finalization.

```typescript
interface AssignmentDocument {
  id: string;
  subjectId: string;               // Canonical section-subject offering ID
  subjectName: string;
  subjectCode?: string;
  classId?: string;
  sectionId?: string;
  className?: string;
  title: string;
  description: string;
  dueDate: string;
  dueDateRaw?: string;
  totalMarks: number;
  maxMarks?: number;
  createdBy: string;               // Instructor display name
  createdByUid?: string;           // Instructor Firebase UID
  submissionMode?: 'online' | 'physical'; // Default: 'online' for legacy records
  allowOnlineSubmission?: boolean; // Explicit toggle; false enforces physical/hardcopy-only
  physicalInstructions?: string;   // Optional hardcopy hand-in instructions
  resultsFinalized?: boolean;      // True once teacher clicks Finalize & Publish Results
  resultsFinalizedAt?: FirebaseFirestore.FieldValue | string;
  resultsFinalizedBy?: string;
  resultsFinalizedByUid?: string;
}

interface SubmissionDocument {
  assignmentId: string;            // ID of the target assignment
  studentUid?: string;             // Verified Firebase UID (canonical identifier)
  studentId: string;               // Submitting student roll number / ID
  studentName: string;             // Submitting student name
  studentEmail?: string;           // Verified student email
  submissionType?: 'online' | 'physical'; // Distinguishes student online uploads vs teacher physical marks
  submittedContent: string;        // Textual answer / submission notes
  submittedFileName?: string;      // Original uploaded file name
  fileUrl?: string | null;         // Cloudinary secure URL for attachment
  storageProvider: 'cloudinary' | 'local' | 'physical';
  status?: 'submitted' | 'late' | 'graded' | 'not_submitted_zero';
  grade?: number | null;           // Numeric marks (0..maxMarks)
  maxMarks?: number;
  feedback?: string;
  gradedBy?: string;
  gradedByUid?: string;
  gradedAt?: FirebaseFirestore.FieldValue | string;
  submittedPhysically?: boolean;   // True when teacher enters marks for a physical copy
  autoZeroed?: boolean;            // True when unmarked student automatically received 0 on finalization
  publishedToStudent?: boolean;    // False for unpublished physical drafts; true once finalized
  timestamp: FirebaseFirestore.FieldValue;
}
```

- **Deterministic Physical Doc ID**: Physical assignment mark rows use `phys_{assignmentId}_{studentUidOrRoll}` so repeated draft saves and finalization updates are idempotent and never create duplicates.
- **Security Enforcement (`firestore.rules`)**: Students may only `create`/`update` `/submissions/{submissionId}` when the parent `assignments/{assignmentId}` has `allowOnlineSubmission != false` and `submissionMode != 'physical'`, and may never set or modify grading/finalization fields (`grade`, `gradedBy`, `gradedAt`, `autoZeroed`, `submittedPhysically`, `publishedToStudent`, `submissionType`, `maxMarks`).

---

### 3.6 `branding` Collection
**Path**: `/branding/current`  
**Purpose**: Stores active university seal, logo images, and optional decorative background image configurations.

```typescript
interface BrandingDocument {
  logoUrl: string;                 // Active AWKUM logo image URL
  bottomImageUrl: string;          // Bottom architectural seal URL
  bottomImageEnabled: boolean;     // Toggle display of bottom seal
  bottomImageScale: number;        // Scaling percentage (e.g. 100)
  lastUpdated: string;             // Human date of last update
  updatedBy: string;               // Admin email who performed update
  version: number;                 // Monotonically increasing revision version
}
```

---

### 3.7 `classes` Collection
**Path**: `/classes/{classId}`  
**Purpose**: Stores configured academic classes and sections (programs, shifts, semesters, appointed CR, and enrolled student count).

```typescript
interface ClassSectionDocument {
  id: string;                      // Identifier / Name (e.g. 'BSSE 1A', 'BSCS 3A')
  name: string;                    // Official section name (e.g. 'BSSE 1A')
  department: string;             // Academic department (e.g. 'Software Engineering')
  program: string;                // Degree program (e.g. 'BS Software Engineering')
  semester: string;               // Academic semester (e.g. '1st Semester')
  shift: 'Morning' | 'Evening';    // Academic session shift
  session: string;                // Session years (e.g. '2026 – 2030')
  crEmail?: string;               // Assigned Class Representative email
  crName?: string;                // Assigned Class Representative name
  enrolledCount?: number;         // Real-time enrolled student count
  isActive: boolean;              // Administrative active status
  createdAt?: FirebaseFirestore.FieldValue; // Creation timestamp
}
```

---

### 3.8 `subjects` Collection
**Path**: `/subjects/{subjectId}`  
**Purpose**: Stores curriculum subjects, course codes, credit hours, assigned class scopes, and appointed faculty accounts.

```typescript
interface SubjectDocument {
  id: string;                      // Course code or slug (e.g. 'CS-101', 'SE-204')
  name: string;                    // Course title (e.g. 'Programming Fundamentals')
  code: string;                    // Course code (e.g. 'CS-101')
  creditHours: number;             // Credit hours (e.g. 3, 4)
  assignedClass?: string;          // Class/section scope (e.g. 'BSSE 1A' or all)
  teacherUid?: string;             // Verified Firebase UID of assigned faculty member
  assignedTeacher?: string;        // Display name of assigned teacher
  teacherEmail?: string;           // Verified university email of assigned teacher
  description?: string;            // Course description / syllabus notes
  status: 'active' | 'inactive';   // Course operational status
  isActive: boolean;              // Active visibility flag
  invitationId?: string;          // Currently active invitation ID
  invitationCode?: string;        // Active invitation code (e.g. CS101-X7K9Q2)
  invitationStatus?: 'active' | 'reserved' | 'claimed' | 'revoked' | 'expired';
  createdAt?: FirebaseFirestore.FieldValue; // Creation timestamp
}
```

---

### 3.9 `subjectInvitations` & `invitationRedemptions` Collections
**Paths**: `/subjectInvitations/{invitationId}` and `/invitationRedemptions/{redemptionId}`  
**Purpose**: Stores secure, configurable single- or multi-use invitation credentials for faculty subject & section assignment. Plaintext passwords are displayed once to the Master Admin upon creation and never persisted in Firestore; only salted `scrypt` hashes (`scrypt$salt$derivedHex`) are stored.

```typescript
interface SubjectInvitationDocument {
  id: string;                      // Document key (e.g. 'inv_off_bsse_b_pf100_a1b2c3')
  subjectId: string;               // Canonical section-subject offering doc ID (subjects/{id})
  sectionSubjectOfferingId?: string; // Explicit canonical section-subject offering ID (matches subjectId)
  catalogSubjectId?: string | null;// Canonical subjectCatalog/{id} reference
  subjectName: string;             // Official subject title
  subjectCode: string;             // Subject code (e.g. 'PF100')
  assignedClass: string;           // Target class & section label (e.g. 'BSSE · Section B')
  classId?: string | null;         // Canonical academicClasses/{classId}
  className: string;               // Normalized class name
  sectionId?: string | null;       // Canonical sections/{sectionId}
  sectionName: string;             // Normalized section identifier
  institutionId?: string;          // Institution identifier (e.g. 'awkum')
  institutionName: string;         // Institution display name
  invitationCode: string;          // CSPRNG invitation code (e.g. 'PF10-7M9K2X')
  invitationCodeHash: string;      // SHA-256 hex digest of normalized invitationCode
  invitationPasswordHash: string;  // Salted scrypt hash ('scrypt$salt$derivedHex'; never plaintext invitationPassword)
  status: 'active' | 'reserved' | 'claimed' | 'revoked' | 'expired';
  boundTeacherEmail?: string | null;// Optional normalized email lock
  maxUses: number;                 // Max redemptions allowed (1–50; default 1)
  usedCount: number;               // Atomic redemption counter (usedCount <= maxUses)
  teacherWhatsappNumber?: string | null; // Verified teacher WhatsApp/contact number captured at registration
  claimedByWhatsApp?: string | null;
  redemptions?: Array<{
    teacherUid: string;
    teacherEmail: string;
    teacherName: string;
    teacherWhatsappNumber?: string | null;
    assignmentId: string;
    sectionSubjectOfferingId?: string;
    assignedClass: string;
    redeemedAt: string;
  }>;
  createdAt: string;               // ISO timestamp of generation
  createdBy: string;               // Email of administrator
  expiresAt?: string | null;       // Optional ISO expiration timestamp
  reservedAt?: string | null;      // ISO timestamp when unverified teacher session reserved credentials
  reservedExpiresAt?: string | null; // 30-minute reservation TTL timestamp for stale reservation reclamation
  reservedForUid?: string | null;
  reservedForEmail?: string | null;
  claimedByUid?: string | null;
  claimedByEmail?: string | null;
  revokedAt?: string | null;
  revokedBy?: string | null;
  revocationReason?: string | null;
}
```

---

### 3.10 `subjectRevocationHistory` Collection
**Path**: `/subjectRevocationHistory/{historyId}`  
**Purpose**: Immutable audit log of all faculty appointments revoked from a subject, preserving historical context, administrative reasons, and confirming preservation of all curriculum resources.

```typescript
interface SubjectRevocationHistoryDocument {
  id: string;                      // Document UID
  subjectId: string;               // Target subject ID (e.g. 'CS-101')
  subjectName?: string;            // Course title at time of revocation
  subjectCode?: string;            // Course code at time of revocation
  teacherUid: string;              // UID of the revoked faculty member
  teacherName: string;             // Display name of the revoked teacher
  teacherEmail: string;            // University email of the revoked teacher
  revokedAt: string;               // ISO 8601 timestamp of revocation
  revokedBy: string;               // Email of administrator performing revocation
  reason: string;                  // Operational explanation for the revocation
  operationId: string;             // Unique identifier for the revocation operation
}
```

---

### 3.11 `system_pre_reset_backup` & `systemResetOperations` Collections
**Paths**: `/system_pre_reset_backup/{backupId}` and `/systemResetOperations/{operationId}`  
**Purpose**: Enforces append-only verified backup archival (`checksumSha256`) and stateful 4-gate challenge/idempotency tracking for Master Admin Danger Zone operational resets. Core academic, identity, role-history, attendance, coursework, and Cloudinary collections are hard-blocked (`PROTECTED_COLLECTIONS`).

---

### 3.12 Smart Live Attendance, Temporary Assistant Delegation & WhatsApp Share Collections
- **`/attendanceSessions/{classKey}_{YYYY-MM-DD}`** *(Extended Single Daily Whole-Section Record with Dual-Track CR/GR Merging)*: Preserves the canonical single-daily-record-per-section ID format while adding server-managed fields: `workflowStatus` (`draft` | `in_progress` | `awaiting_cr_review` | `confirmed` | `expired_incomplete`), `entries` (UID-keyed `DailyAttendanceEntry` map preserving `gender`, `unmarked` alongside `present`/`absent`/`late`, plus per-row `markedByUid`, `markedByName`, `markedByRole: 'cr' | 'gr' | 'assistant' | ...`, `markedAt`), independent gender tracks `maleTrack` (CR Boys lifecycle, `finalized`, `confirmedByUid`, `currentAssistantTaskId`, `presentCount`, `absentCount`, `unmarkedCount`) and `femaleTrack` (GR Girls lifecycle, `finalized`, `confirmedByUid`, `currentAssistantTaskId`, `presentCount`, `absentCount`, `unmarkedCount`) merged atomically without cross-gender overwrites, `unmarkedCount`, `lateCount`, `sourceScheduledSessionId`, `sourceSubjectId`, `sourceSubjectName`, `sourceSubjectCode`, `sourceTeacherUid`, `sourceTeacherName`, `sourceRoom`, `sourceTimeLabel`, `currentAssistantTaskId`, `currentAssistantUid`, `currentAssistantName`, `currentAssistantStatus`, `currentAssistantExpiresAtMs`, `cutoffTimeKarachi`, `cutoffAtMs`, `submittedByAssistantUid`, `submittedByAssistantAt`, `confirmedByUid`, `confirmedByName`, `confirmedAt`, and backward-compatible `records` map (keyed by roll number) combining both tracks cleanly.
- **`/attendanceAssistantTasks/{taskId}`**: Gender-scoped temporary attendance delegation per section daily record (`attendanceRecordId`, `assignedClass`, `sectionId`, `attendanceDate`, `genderScope: 'male' | 'female'`, `representativeRole: 'cr' | 'gr'`, `assistantUid`, `assistantName`, `assistantRollNumber`, `assistantGender`, `assistantIsCR`, `assignedByUid`, `assignedByRole`, `crUid`, `crName`, `isEmergencyDelegation`, `emergencyReason`, `physicalPresenceConfirmed: true`, `presenceConfirmationMethod`, `presenceConfirmedAt`, `status: 'active' | 'in_progress' | 'submitted' | 'revoked' | 'completed' | 'expired'`, `cutoffTimeKarachi`, `expiresAtMs`, `replacedByTaskId`, `revokedByUid`, `revokedReason`). Up to one active Male assistant (CR track) and one active Female assistant (GR track) may run concurrently on the same day. Never modifies `users/{uid}` permanent roles, CR status, or GR status.
- **`/attendanceShareHistory/{shareId}`**: Tracks server-resolved WhatsApp report shares (`attendanceRecordId`, `scheduledSessionId`, `teacherUid`, `teacherName`, `subjectName`, `recipientPhoneNormalized`, `sharingActorUid`, `sharingActorRole`, `method: 'web_share' | 'wa_link' | 'download_only'`, `shareStatus: 'not_shared' | 'share_prepared' | 'whatsapp_opened' | 'user_confirmed_sent' | 'share_failed'`, `isConfirmedByCR`, timestamps, and failure diagnostics).
- **`/attendanceAudit/{auditId}`**: Append-only immutable audit trail (`allow update, delete: if false` in `firestore.rules`) logging assistant assignment with physical presence attestation, emergency teacher/admin delegations, revocations, replacements, draft saves, assistant submissions, CR confirmations (including explicit unmarked-student resolution), share preparations/confirmations, and cutoff expirations.
- **`/config/attendancePolicy`**: Optional institutional configuration controlling `cutoffTimeKarachi` (`HH:mm`, default `23:59` PKT).

### 3.14 Developer Portfolio Configuration
- **`/appConfig/developerProfile`**: Single centralized developer portfolio configuration document managed exclusively by active Master Administrators (`appConfig` is protected against full-system reset via `PROTECTED_COLLECTIONS`). Fields: `fullName`, `professionalTitle`, `education`, `semester`, `academicBackground`, `biography`, `philosophy`, `personalityTraits[]`, `interests[]`, `institution?`, `location?`, `customQuote?`, `achievements[]`, `profileImage?` (HTTPS Cloudinary URL only; `data:`/`javascript:` rejected), `profileImagePublicId?` (`awkum_classhub/developer_profile/*`), `socialLinks?` (`github?`, `linkedin?`, `website?`, `customLinks?: [{ id, label, url }]`), `published` (boolean), `updatedAt` (ISO/timestamp), `updatedBy` (admin email). Fetched lazily on demand with in-flight coalescing and 5-minute TTL cache; zero `onSnapshot` listeners.

## 4. Entity Relationships & Foreign Keys

```mermaid
erDiagram
    USERS ||--o{ CR_ASSIGNMENTS : "identified by UID & Email"
    USERS ||--o{ SUBMISSIONS : "submits"
    CR_ASSIGNMENTS ||--o{ ATTENDANCE_SESSIONS : "records and finalizes"
    ATTENDANCE_SESSIONS ||--|{ ATTENDANCE_RECORDS : "contains individual student states"
    ATTENDANCE_SESSIONS ||--o{ ATTENDANCE_REVISIONS : "tracks amendments"
    USERS ||--o{ AUDIT_LOGS : "logs actions on"

    USERS {
        string uid PK
        string email UK
        string name
        string role
        string assignedClass
    }

    CR_ASSIGNMENTS {
        string id PK
        string uid FK
        string email FK
        string assignedClass
        string status
    }

    ATTENDANCE_SESSIONS {
        string id PK
        string classId
        string date
        string recordedByUid FK
        int presentCount
        int absentCount
        int attendancePercentage
    }

    SUBMISSIONS {
        string id PK
        string assignmentId
        string studentId FK
        string fileUrl
    }
```

---

## 5. Data Validation & Integrity Rules

Master Admin writes checked by the shared API guard require a verified account with an active `admins/{uid}` record and the `master_admin` role. A profile or matching email alone cannot grant this access. Missing student enrollment fields stay empty until the account or its own cached profile supplies them.

1. **Deterministic Session Uniqueness**: Document ID `${classId}_${date}` guarantees at the database level that no more than one attendance session can exist for a section on a given day.
2. **Attendance Range Constraint**: `attendancePercentage` must be an integer between $0$ and $100$.
3. **Audit Log Immutability**: Rules in `firestore.rules` permit `create` on `/auditLogs`, but explicitly forbid `update` and `delete`.
4. **Email Normalization**: All email queries and document IDs are normalized to lowercase (`cleanEmail = email.trim().toLowerCase()`).
5. **Unified 3-Tier Strict Section Membership Isolation (`academicStructurePolicy.ts`)**: Student membership for a target section is resolved strictly in priority order: (1) active `studentEnrollments` record matched by `sectionId` (never falling back to `users.assignedClass` if enrolled elsewhere), (2) non-empty `users.sectionId` matched strictly by ID, and (3) legacy accounts lacking both matched exclusively by exact canonical `(className, sectionName)` / section label equality. Substring `.includes()` matching, `'All'`/`'all'` wildcards, teacher/admin accounts, deleted accounts, and stale email-slug duplicate docs are strictly excluded across CR appointment, CR Attendance, Teacher rosters/submissions, and Admin analytics.
6. **Single-CR Revoke-Before-Reappoint Invariant**: Only one active CR may hold a given `sections/{sectionId}` at a time. `POST /api/academic/admin/sections/:sectionId/cr/appoint` rejects with `409 Conflict` (`ACTIVE_CR_ALREADY_EXISTS`) until the active CR is explicitly revoked via `POST /api/academic/admin/sections/:sectionId/cr/revoke`.
7. **Zero-Fallback Teacher Invitation Reservation & Activation**: Invited teacher sign-ups atomically reserve credentials via `POST /api/teacher-invitations/reserve` (`reservedExpiresAt` 30-minute TTL) and persist `role: 'teacher'`, `teacherStatus: 'registration_pending_verification'` (never Student auto-provisioning). Final activation (`POST /api/teacher-invitations/complete-registration`) requires `emailVerified === true` and binds the teacher strictly to the invited subject/section offering, enforced by proof-backed `firestore.rules`.
10. **Central Subject Catalogue Conflict Guard & Multi-Section Reuse**: Creating an offering with identical `subjectCode` and normalized `subjectName` across multiple sections reuses the single `subjectCatalog` entry seamlessly with independent `subjects` offerings and unique `subjectInvitations`. Mismatched code-to-name (`CATALOG_CODE_CONFLICT`) or name-to-code (`CATALOG_NAME_CONFLICT`) inputs are rejected with `409 Conflict` rather than silently merged.
11. **Multi-Subject Teacher Reconciliation & Strict Class/Section Content Scope**: Every teacher redemption (1st through Nth subject via either Teacher Portal or Registration Screen) atomically writes an active `subjectTeacherAssignments` record, appends scope entries to `users/{uid}` and `teacherAssignments`, and updates the target `subjects/{subjectId}` offering; Admin Panel views reconcile `subjects` live against active `subjectTeacherAssignments` (`reconcileSubjectsWithActiveAssignments`, `buildTeacherWorkloadSummaries`) so all subjects managed by a teacher remain visible with accurate workload counts. Every teacher-created document (`documents`), assignment (`assignments`), and subject announcement/notice (`notices`, `announcements`) is stamped with canonical `subjectId`, `subjectCode`, `subjectName`, `assignmentId`, `classId`, `className`, `sectionId`, `sectionName`, and `targetClass` metadata and strictly filtered across Teacher and Student portals so identical subjects in different classes/sections never leak content.
12. **Teacher Subject Reactivation & Active-Conflict Guard**: Master Admin reactivation (`POST /api/admin/reactivate-subject-assignment`) runs inside an atomic Firestore transaction that verifies zero active teachers hold the target subject (returning `409 Conflict` with `code: 'ACTIVE_TEACHER_EXISTS'` and the occupying instructor's identity until manually revoked). Reactivating a subject restores strictly that single `subjectTeacherAssignments` document (with `reactivatedBy`, `reactivatedByUid`, `reactivatedAt`, `reactivationReason`), re-links `subjects/{subjectId}`, restores Teacher Portal access (`teacherStatus: 'active'`, `subjectAccessStatus: 'active'`, `lastReactivated*` focus markers), leaves other revoked subjects untouched, preserves immutable `subjectRevocationHistory`, and appends `TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED` to `auditLogs` and `roleAuditLogs`.
13. **Smart Live Attendance & Temporary Assistant Delegation Invariants**: Enforces one deterministic daily whole-section record (`{classKey}_{YYYY-MM-DD}`) regardless of how many subjects or free periods occur; requires mandatory physical presence attestation (`physicalPresenceConfirmed == true`) without auto-marking the assistant Present; allows active assistants to mark section students (including their own row) while blocking cross-section entries; preserves `unmarked` rows during drafts, submissions, and expirations (never silently converting to Absent); requires explicit CR confirmation (`409 UNMARKED_STUDENTS_EXIST` until explicitly resolved); resolves scheduled teacher WhatsApp contacts strictly server-side from authoritative records; and ensures Assistant Path B WhatsApp sharing queues `awaiting_cr_review` without bypassing CR official confirmation.
14. **Single-Occurrence Class Cancellation & Outbox Notification Invariants (`classScheduleExceptions`, `notificationOutbox`, `scheduleOverrides`)**: Cancellations are strictly bound to deterministic `{cleanScheduleClassId}_{YYYY-MM-DD}_{entryId}` occurrence records without mutating recurring `schedules/*` templates; active teacher ownership is verified server-side against `subjectTeacherAssignments` and exact section-subject offerings (preventing cross-section leakage for identical subjects); completed/past classes and sessions with finalized daily attendance are rejected (`409`); active occurrence-bound temporary attendance assistants are safely revoked while preserving all saved entries and unrelated section daily attendance; chunked idempotent student/CR notifications (`notifications/clsnotif_{eventType}_c{cycle}_{exceptionId}_{recipientUid}`) are tracked in `notificationOutbox` with safe retry so notification failures never roll back a committed cancellation; and controlled restoration updates `classScheduleExceptions` (`status: 'restored'`, preserving full `history[]`) and `scheduleOverrides` (`type: 'restored'`) before end time (or by Master Admin).
15. **Multi-Portal Live Announcements, Read-Gate Acknowledgements & PWA Push Subscriptions (`announcements`, `announcementAcknowledgements`, `pushSubscriptions`)**:
    - `announcements/{announcementId}` stores `authorRole` (`'admin' | 'teacher' | 'cr' | 'gr'`), `authorUid`, `authorName`, `authorEmail`, `audienceRoles` (`('student' | 'cr' | 'gr' | 'teacher')[]`), `teacherAudienceMode` (`'students_and_cr' | 'cr_and_gr_only' | 'cr_only' | 'gr_only'`), `targetGender` (`'all' | 'male' | 'female'`, defaulting to `'all'` for Whole Section with optional Boys Only / Girls Only filtering for CR/GR dispatches), `pinPriority` (`'cr_top' | 'normal'`), `scope` (`'institution' | 'class' | 'subject'`), optional `classId`/`className`/`sectionId`/`sectionName`/`targetClass`, `subjectId`/`subjectName`/`subjectCode`, `createdAtMs`, and `status` (`'published' | 'withdrawn'`). Firestore rules restrict creation/updates/deletion strictly to Master Admin, Active CRs (`authorRole == 'cr'`), Active GRs (`authorRole == 'gr'`), and Active Teachers assigned to the target subject (`authorRole == 'teacher'`); regular students are read-only.
    - `announcementAcknowledgements/{uid}_{announcementId}` persists cross-device read acknowledgements once a recipient completes the mandatory 7-second read-gate countdown (`uid`, `announcementId`, `acknowledgedAt`, `acknowledgedAtMs`).
    - `pushSubscriptions/{subId}` persists owner-scoped Web Push subscriptions (`uid`, `email`, `role`, `roles`, `gender`, `isCR`, `isGR`, `classId`, `sectionId`, `assignedClass`, `endpoint`, `subscription`, `preferences`) with per-event category toggles (`announcements`, `cancellations`, `assignments`, `marks`) mirrored onto `users/{uid}.notificationPreferences`.
16. **Gender-Segregated CR/GR Governance & Dual-Track Daily Attendance Invariants**:
    - Student registration strictly validates explicit `gender` (`'male' | 'female'`). Existing pre-migration student records lacking `gender` resolve as `'male'` at read time and can be persisted in bulk via Master Admin `POST /api/academic/admin/students/backfill-gender`.
    - `PATCH /api/academic/admin/users/:uid/gender` updates a student's gender atomically across `users` and active `studentEnrollments`, rejecting changes that conflict with an active CR or GR appointment (`409 ACTIVE_ROLE_GENDER_CONFLICT`).
    - Section representatives are strictly gender-isolated: CR (`crAssignments`, `sections.assignedCR*`) accepts only Male students (`409 GENDER_MISMATCH_FOR_CR`), while GR (`grAssignments`, `sections.assignedGR*`) accepts only Female students (`409 GENDER_MISMATCH_FOR_GR`). Both share full portal parity (`roles: ['student', 'cr']` and `roles: ['student', 'gr']`).
    - Daily attendance remains ONE document per section per day (`attendanceSessions/{classKey}_{YYYY-MM-DD}`), with independent `maleTrack` (CR + Male Assistants) and `femaleTrack` (GR + Female Assistants) writes enforced server-side (`403 FORBIDDEN_GENDER_SCOPE`, `403 ASSISTANT_GENDER_MISMATCH`).
17. **Unified Minimal Notification System & PKT Schedule Alert Engine (`scheduleNotificationConfigs`, `notificationSchedulerLog`, `notificationSchedulerState`, `notificationLogs`, `notifications`)**:
    - **`/scheduleNotificationConfigs/{classKey}`**: Mirrored published section timetable metadata (`scheduleId`, `classId`, `status`, `semester`, `startDate`, `endDate`, `items`, `updatedByUid`, `updatedAt`) evaluated per section in `Asia/Karachi` (`PKT`) without leaking cross-section schedules.
    - **`/notificationSchedulerLog/{jobKey}`**: Persistent atomic idempotency & durable job ledger keyed deterministically (`morning_{classKey}_{YYYY-MM-DD}`, `pre30_{classKey}_{YYYY-MM-DD}_{entryId}`, `combined_{classKey}_{YYYY-MM-DD}_{entryId}`, `teacher_morning_{teacherUid}_{YYYY-MM-DD}`, `teacher_pre30_{teacherUid}_{classKey}_{YYYY-MM-DD}_{entryId}`, `teacher_combined_{teacherUid}_{classKey}_{YYYY-MM-DD}_{entryId}`). Tracks `status` (`'pending' | 'processing' | 'accepted_by_push_service' | 'failed' | 'expired'`), expiring worker leases (`leaseOwnerId`, `leaseAcquiredAtMs`, `leaseExpiresAtMs`), and bounded retries (`retryCount`, `nextRetryAtMs`) so external `cron-job.org` ticks safely resume bounded batches and reclaim crashed leases without duplicate delivery.
    - **`/notificationSchedulerState/runtime`**: Master-Admin-only aggregate health snapshot persisted after each scheduler tick (`lastSuccessfulSchedulerTickAt`, `lastSchedulerTickStatus`, `pendingSchedulerWorkCount`, `lastSchedulerProcessingDurationMs`, `updatedAt`) for cold-start hydration of `GET /api/health` without exposing secrets, endpoints, or keys.
    - **`/notificationLogs/{idempotencyKey}`**: Per-device Web Push delivery audit ledger recording `status` (`'accepted_by_push_service' | 'failed' | 'expired_subscription_removed'`), `httpStatusCode`, `attempts`, opaque hashed `deviceId`, and timestamps. Never stores raw subscription endpoints or `p256dh`/`auth` keys.
    - **`/notifications/{notificationId}`**: Extended with unified `category` (`'schedule' | 'cancellation' | 'announcement' | 'assignment' | 'marks' | 'attendance' | 'upload'`), `eventType`, `actionTab`, `actionUrl`, `room`, `teacherName`, `displayTime`, and `occurrenceDate`.
    - **`/pushSubscriptions/{subId}` & `users/{uid}.notificationPreferences`**: Includes `scheduleReminders` and `attendance` preference toggles alongside `announcements`, `cancellations`, `assignments`, and `marks`.
18. **Teacher Schedule Alerts & Instant CR/GR "Notify Teacher" Invariants (`notificationSchedulerLog`, `teacherAlerts`, `teacherReminderCooldowns`, `notifications`)**:
    - **Aligned 7:30 AM PKT & First-Valid-Class-Only T-30m Policy**: Both section schedules (Students/CR/GR) and teacher schedules fire a daily 7:30 AM PKT morning alert on days with ≥1 valid non-cancelled class (respecting CR-owned published timetables and Admin-owned Academic Calendar boundaries/holidays/closures) plus a T-30m reminder strictly before the **first valid class** of the day (or one combined alert when the first valid class is at 08:00 AM PKT).
    - **`/teacherAlerts/{alertId}`**: UID-scoped arrival alert mirror (`teacherUid`, `teacherEmail`, `teacherName`, `classId`, `sectionId`, `entryId`, `subjectId`, `subjectName`, `senderRole: 'cr' | 'gr'`, `sentByCRUid`, `sentByCRName`, `scheduledTime`, `room`, `message`, `occurrenceDate`, `sentAt`, `pushSent`) synchronized with `notifications` (`eventType: 'cr_gr_class_reminder'`).
    - **`/teacherReminderCooldowns/{cooldownKey}`**: Deterministic 5-minute (`300s`) cooldown ledger keyed by `cr_notify_{classKey}_{YYYY-MM-DD}_{entryOrSubjectKey}` (`lastSentAtMs`, `nextAllowedAt`, `senderUid`, `senderRole`, `teacherUid`) enforced server-side (`429 COOLDOWN_ACTIVE`) to prevent duplicate CR/GR reminder spam.
19. **Precomputed Daily Notification Plan Queue & Authorized Section Recipient Indexes (`notificationDailyPlans`, `sectionNotificationIndexes`, `notificationSchedulerState/planMeta`)**:
    - **`/notificationDailyPlans/{planId}`**: Bounded-horizon (default 10 days, configurable 7–14 days) precomputed schedule alert plans keyed deterministically as `section_{classKey}_{YYYY-MM-DD}` or `teacher_{teacherUid}_{YYYY-MM-DD}`. Stores `status` (`'pending' | 'completed' | 'suppressed' | 'no_classes' | 'expired'`), indexed `nextActionAt` (UTC Timestamp corresponding to the next PKT morning, T-30, or backoff instant), `morningStatus`/`pre30Status`/`combinedStatus`, deterministic job keys & payloads, `firstClass`, `timetableVersion`, `calendarVersion`, `retryCount`, and `nextRetryAtMs`. Backed by composite indexes `(status ASC, nextActionAt ASC)`, `(classKey ASC, dateString ASC)`, and `(dateString ASC, status ASC)`. Access restricted strictly to Master Admin / server Admin SDK (`firestore.rules`).
    - **`/sectionNotificationIndexes/{classKey}`**: Server-authoritative section membership index keyed by normalized section key (`classKey`). Stores `eligibleUids[]`, `subscribedUids[]`, `members[]` (`uid`, `role`, `hasPushSubscription`), `eligibleCount`, `subscribedCount`, `sectionId`, and `version`. **Security invariant**: NEVER stores push endpoints, `p256dh`, `auth` secrets, or credentials; live account/role eligibility is still re-checked in `users/{uid}` before dispatch. Access restricted strictly to Master Admin / server Admin SDK (`firestore.rules`).
    - **`/notificationSchedulerState/planMeta`**: Stores `builtForDate`, `complete` (`false` triggers safe resumption without duplicating written plans), `horizonDays`, `horizonEndDate`, `sectionPlanCount`, `teacherPlanCount`, `sectionIndexCount`, `calendarVersion`, and `updatedAt` so Cloud Run cold starts immediately verify horizon coverage in 1 `getDoc` without full-collection rebuilds.
    - **`/notificationSchedulerState/planBuildLease`**: Transactional 45-second distributed lease (`status`, `ownerId`, `builtForDate`, `leaseAcquiredAtMs`, `leaseExpiresAtMs`, `updatedAt`) preventing concurrent Cloud Run cold starts or parallel cron ticks from duplicating 10-day backfill/rollover passes.
    - **`/notificationSchedulerState/pendingPushIndexSyncs`**: Durable retry/shutdown checkpoint (`id`, `pendingUids[]`, `pendingCount`, `updatedAt`) storing strictly opaque user UIDs (zero push endpoints, keys, or PII) for asynchronous `sectionNotificationIndexes` updates that remain pending at Cloud Run shutdown or fail transient retries, drained on startup and scheduler ticks.
20. **Centralized Developer Portfolio & Team Showcase Invariants (`/appConfig/developerProfile`, `/developerTeamMembers/{memberId}`)**:
    - Private source collection `/developerTeamMembers/{memberId}` is strictly Master-Admin-only (`firestore.rules` + `/api/admin/developer-team*`), storing `id`, `name`, `role`, `bio`, approved HTTPS Cloudinary `photoUrl`, `altText`, optional HTTPS `socialUrl`, integer `displayOrder`, `status` (`'draft' | 'published' | 'archived'`), and audit fields (`createdAt`, `updatedAt`, `createdBy`, `updatedBy`, `archivedAt`, `archivedBy`). Hard deletes are disabled (`allow delete: if false`); archiving sets `status: 'archived'`.
    - Student-facing reads remain a single `getDoc(appConfig/developerProfile)` containing an explicit allowlist projection (`teamMembers[]`: `id`, `name`, `role`, `bio`, `photoUrl`, `altText`, `displayOrder`, optional `socialUrl`) built exclusively from `status === 'published'` members sorted by `displayOrder` ascending. Drafts, archived records, private audit fields, emails, and phone numbers are never included.
    - Lead Developer Profile saves validate required identity strings, strip unsafe URLs, normalize `profileImage: null` (Lead Developer renders static `/assets/developer-portrait.jpg`), and preserve the authoritative public `teamMembers[]` projection without inventing hardcoded fallback members (`teamMembers: []` when absent).
    - When `published == false`, `firestore.rules` permits `get` strictly for `isActiveMasterAdmin()` and denies signed-in Students/Teachers/CRs/GRs, while `fetchDeveloperProfile({ mode: 'public' })` maps `permission-denied` or `published === false` to a clean unavailable state.
21. **Universal Course Document Formats & Security Invariants (`documents`)**:
    - `documents/{docId}` preserves the original `fileName`, exact lowercase `fileType` (`'pdf' | 'pptx' | 'docx' | 'xlsx' | 'csv' | 'py' | 'zip' | ...`), canonical `fileExtension`, normalized `mimeType`, `fileSize`, `fileUrl` (Cloudinary `image` / `video` / `raw`), and section/subject scoping fields (`subjectId`, `subjectCode`, `subjectName`, `assignmentId`, `classId`, `className`, `sectionId`, `sectionName`, `targetClass`).
    - `/api/upload` (`src/server/uploadValidation.ts`) allows all safe non-executable academic document, presentation, spreadsheet, text/code, media, and archive types up to 15 MB (`MAX_DOCUMENT_UPLOAD_BYTES`) while strictly blocking dangerous executable extensions and PE (`MZ`)/ELF/Mach-O headers.
22. **Lightweight Section Content Sync Markers & Rolling 14-Day Attendance Window (`sectionContentSync`, `attendanceSessions`)**:
    - **`/sectionContentSync/{syncId}`**: Strictly non-PII per-section change-signal document (`sec_{sectionId}` and/or `cls_{normalizedClassId}`) storing `sectionKey`, optional `sectionId`, optional `classId`, `assignmentsUpdatedAtMs`, `documentsUpdatedAtMs`, `attendanceHistoryRevisedAtMs`, `updatedAtMs`, and `updatedByUid`. Readable by signed-in active students belonging to the matching section/class (plus CR/GR, Active Teachers, and Master Admin); writable strictly by Master Admin, Active Teachers, and authorized Section CR/GR (`firestore.rules`).
    - **Rolling 14-Day Live Window**: Student/CR/Teacher attendance listeners subscribe live only to the trailing 14-day Asia/Karachi window (`classId == target AND date >= cutoffDate`, backed by `firestore.indexes.json` composite index), while older finalized sessions (`date < cutoffDate`) hydrate from bounded local archive cache refreshed only on stale expiration or `attendanceHistoryRevisedAtMs` advancement.
