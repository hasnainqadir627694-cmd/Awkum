# AWKUM ClassHub — Technical Architecture & System Map

**Abdul Wali Khan University Mardan · Garden Campus**  
*Document Version: 2.2 · Status: Authoritative System Documentation*

---

## 1. System Overview

AWKUM ClassHub is a multi-role web application designed for the Department of Computer Science & Software Engineering at Abdul Wali Khan University Mardan (AWKUM). It provides authenticated portals for:
1. **Students**: Access to daily schedules, course materials, assignment submissions, personal attendance tracking, and university announcements.
2. **Class Representatives (CRs)**: Operational tools for recording single daily whole-class attendance, generating printable A4 PDF reports, managing rosters, and dispatching faculty alerts.
3. **Faculty / Teachers**: Subject courseware management, assignment publication, student grading, real-time CR alert notifications, and schedule tracking.
4. **Master Administrator**: Complete governance over user roles, CR appointments/revocations, faculty mappings, curriculum subjects, university branding, and security audit logs.

```mermaid
graph TD
    subgraph ClientLayer [Client Layer - React 19 SPA]
        SPA[React 19 Single Page Application]
        AuthHook[Firebase Auth SDK Listener]
        RoleRouter[Role & Hash Router]
        StudentPortal[Student Portal Views]
        CRPortal[CR Workspace Views]
        AdminPortal[Master Admin Layout]
    end

    subgraph ServerLayer [Backend Layer - Express on Node.js]
        Server[Express Server (server.ts)]
        RBACMiddleware[Server-Side RBAC Enforcement]
        CloudinaryProxy[Cloudinary Upload Proxy]
        AdminSDK[Firebase Admin SDK]
    end

    subgraph DataLayer [Cloud Services & Persistence]
        FirebaseAuth[(Firebase Authentication)]
        Firestore[(Cloud Firestore Database)]
        CloudinaryStorage[(Cloudinary Media CDN)]
    end

    SPA --> AuthHook
    AuthHook --> FirebaseAuth
    FirebaseAuth --> RoleRouter
    RoleRouter -->|Role: student| StudentPortal
    RoleRouter -->|Role: student + CR Active| CRPortal
    RoleRouter -->|Role: master_admin| AdminPortal

    SPA -->|RBAC Guarded Calls| Server
    Server --> RBACMiddleware
    RBACMiddleware --> AdminSDK
    AdminSDK --> Firestore
    Server --> CloudinaryProxy
    CloudinaryProxy --> CloudinaryStorage
```

---

## 2. Repository & Directory Structure

```text
/
├── .env.example               # Environment template with safe placeholders
├── architecture.md            # Authoritative technical map and data flows
├── design.md                  # Comprehensive UI/UX tokens and interaction guidelines
├── rules.md                   # Non-negotiable engineering invariants and security rules
├── DATA_MODEL.md              # Database schemas and collection relationships
├── FIREBASE_SETUP.md          # Existing Firebase project setup and diagnostics
├── SECURITY.md                # Threat model, authorization boundaries, and audit rules
├── TESTING.md                 # Verification test matrix and automated test scripts
├── DEPLOYMENT.md              # Build, release, and deployment procedures
├── AGENTS.md                  # Instructions for future AI coding agents
├── CHANGELOG.md               # Chronological record of meaningful system changes
├── API_REFERENCE.md           # Express backend REST endpoints contract
├── DECISIONS.md               # Architectural Decision Records (ADRs)
├── firebase-blueprint.json    # Firestore collection schema definitions
│   ├── storage.rules          # Firebase Storage security rules (private UID-scoped student profile images)
│   └── src/
│       ├── main.tsx           # Client entry point mounting App.tsx
│       ├── App.tsx            # Master state controller, session manager, and role router
│       ├── index.css          # Global styles and Tailwind CSS v4 import
│       ├── components/
│       │   ├── admin/         # Master Admin Control Room components
│       │   ├── common/        # Shared shell components (Header, BottomNav, SideDrawer, StudentDesktopSidebar, UserAvatar, AwkumLogo)
│       │   ├── cr/            # Class Representative views and modals
│       │   │   ├── CRAccessGrantedModal.tsx       # Appointment confirmation dialog (Screen 03)
│       │   │   ├── CRAttendanceCorrectionModal.tsx # Formal amendment workflow
│       │   │   ├── CRAttendanceHistoryView.tsx    # Archived sessions and report list (Screen 12)
│       │   │   ├── CRAttendanceMarkingView.tsx    # Single daily attendance marking (Screen 06-08)
│       │   │   ├── CRClassRosterView.tsx          # Class student directory (Screen 05)
│       │   │   ├── CRDashboardView.tsx            # CR hero metrics & quick actions
│       │   │   ├── CRLayout.tsx                   # CR Workspace layout and navigation
│       │   │   ├── CRNotifyTeacherView.tsx        # Faculty alert dispatcher (Screen 11)
│       │   │   ├── CRPdfModal.tsx                 # Authentic A4 PDF preview modal (Screen 10)
│       │   │   ├── CRProfileView.tsx              # CR appointment and profile details (Screen 13)
│       │   │   └── CRSchedulePlannerView.tsx      # Manual recurring weekly schedule editor & exceptions
│       │   └── screens/       # Student Portal screens
│       │       ├── AssignmentsScreen.tsx          # Assignment list, details, and submissions
│       │       ├── ClassesScreen.tsx              # Enrolled subjects and document library
│       │       ├── HomeScreen.tsx                 # Student dashboard, active class progress bar, and countdown
│       │       ├── LoginScreen.tsx                # Unified login and account creation
│       │       ├── ProfileImageModal.tsx          # Compact 512x512 avatar cropper, validator & Cloudinary uploader (Student & Teacher)
│       │       ├── ProfileScreen.tsx              # Student personal record and settings
│       │       ├── ProgressScreen.tsx             # Attendance progress charts and breakdown
│       │       ├── ScheduleScreen.tsx             # Interactive recurring semester timetable & day view
│       │       ├── SubjectDetailView.tsx          # Subject syllabus and file explorer
│       │       └── UnavailablePortalScreen.tsx    # Fallback for unconfigured roles
│       ├── components/teacher/                    # Teacher Portal views (TeacherLayout, TeacherProfileView, TeacherDashboardView, etc.)
│       ├── contexts/
│       │   ├── TeacherIdentityContext.tsx         # Batched UID-canonical teacherProfiles listener & Student Portal resolver
│       │   └── TeacherSubjectContext.tsx          # Global multi-subject switcher state & UID-scoped selection
│       ├── data/
│       │   ├── adminData.ts   # Admin entities, user types, and RBAC utility functions
│       │   ├── classRosterData.ts # Enrolled students for class sections
│       │   └── portalData.ts  # Prototype academic constants and student profiles
│       └── lib/
│           ├── attendanceService.ts   # Whole-class attendance storage, queries, and listeners
│           ├── authService.ts         # User authentication, role resolution, and CR assignment
│           ├── brandingService.ts     # Dynamic logo and university visual identity
│           ├── firebase.ts            # Client-side Firebase Auth & Firestore SDK initialization
│           ├── pdfReportService.ts    # Client-side A4 attendance PDF generator (jsPDF)
│           ├── profileImagePolicy.ts  # Pure file validation, Cloudinary target validation, & Staff-Only + Owner visibility evaluator
│           ├── profileImageService.ts # Single-pass WebP optimizer, signed FormData Cloudinary uploader, Firestore tx & ObjectURL cache
│           ├── scheduleEngine.ts      # Deterministic Karachi timezone weekly recurrence, validation, & timers
│           ├── scheduleService.ts     # Firestore CRUD, history snapshots, and real-time listeners for timetable
│           └── teacherAlertService.ts # Faculty alert dispatching and cooldown management
```

---

## 3. Frontend Architecture & Role Routing

### 3.1 Bootstrap & Shell Composition
The application runs as a React 19 Single Page Application. Rendering begins in `src/main.tsx`, mounting `App.tsx` into the DOM.

`App.tsx` acts as the root coordinator:
1. **Authentication Observer**: Tracks Firebase Auth state via `onAuthStateChanged`.
2. **Account Synchronizer**: Listens to real-time changes in `users/{email}` and `crAssignments`.
3. **Session Restoration**: Restores remembered sessions from `localStorage` upon page load.
4. **Conditional Role Router**:
   - `!currentUser`: Renders `LoginScreen`.
   - `userRole === 'master_admin'`: Renders `AdminLayout`.
   - `userRole === 'teacher'`: Renders `UnavailablePortalScreen` (or Teacher panel).
   - `isUserCR(currentUser) && portalMode === 'cr'`: Renders `CRLayout`.
   - Default: Renders the standard **Student Portal** with `Header`, active tab screen, `BottomNav`, and `SideDrawer`.

```mermaid
flowchart TD
    Start([App Mount]) --> CheckAuth{Firebase Auth State}
    CheckAuth -->|No User| Login[LoginScreen.tsx]
    CheckAuth -->|Authenticated| ResolveRole[resolveUserRole in authService.ts]
    
    ResolveRole -->|Role = master_admin| AdminView[AdminLayout.tsx]
    ResolveRole -->|Role = teacher| TeacherView[UnavailablePortalScreen.tsx]
    ResolveRole -->|Role = student or CR| CheckPortalMode{Portal Mode State}
    
    CheckPortalMode -->|portalMode = 'student'| StudentPortalView[Student Portal Shell]
    CheckPortalMode -->|portalMode = 'cr' AND isCR = true| CRWorkspaceView[CRLayout.tsx]
    CheckPortalMode -->|portalMode = 'cr' AND isCR = false| FallbackStudent[Reset to Student Portal]
```

### 3.2 Dual-Experience State Machine
Class Representatives have access to both their personal Student Portal and the CR Control Center. The user switches between them via `setPortalMode('student' | 'cr')` and URL hash synchronization (`#cr` / `#student`). If a student's CR status is revoked in real time, `App.tsx` resets `portalMode` to `'student'` and clears the URL hash.

---

## 4. Backend Architecture (`server.ts`)

The Express server handles trusted operations that cannot safely be performed directly by untrusted client browsers:
- **Express + Vite**: In development (`NODE_ENV !== 'production'`), Vite is mounted as Express middleware. In production, static built files in `dist/` are served.
- **Firebase Admin SDK**: Initializes Firestore Admin for server-side role mutations and system audits.
- **Cloudinary Integration**: Handles secure document and image uploads via `/api/upload`.
- **RBAC Endpoints**:
  - `ALL /api/auth/validate-cr`: Validates CR assignment status.
  - `POST /api/admin/grant-cr`: Grants CR status (restricted to `hasnainbuilds724656@gmail.com`).
  - `POST /api/admin/revoke-cr`: Revokes CR status immediately.
  - `POST /api/cr/verify-operation`: Checks class assignment before allowing attendance/alert operations.
  - `GET /api/admin/cr-assignments`: Lists all active/historical CR assignments.
  - `POST /api/admin/academic/{audit-subject, delete-subject, audit-class, delete-class}`: Dual-gate (typed name + recent re-authentication) Master Admin permanent cascade deletion (`src/server/academicDeletionHandler.ts` & `src/lib/academicDeletionService.ts`).
  - `GET/POST/PUT /api/academic/*`: Server-authoritative Academic Structure Hierarchy router (`src/server/academicStructureHandler.ts` & `src/lib/academicStructureService.ts`) governing `academicClasses`, unlimited `sections`, `subjectCatalog`, section-specific `subjects` offerings (with Unicode NFC duplicate/archive-restore conflict checks and `classifyCatalogSubjectConflict`), dynamic registration discovery (`/registration/classes`, `/registration/sections`), transactional student enrollment & admin-controlled section transfer (`/enrollments/register`, `/admin/enrollments/transfer`), strictly isolated section student listings (`/admin/sections/:sectionId/students`), and section-scoped CR appointment/revocation (`/admin/sections/:sectionId/cr/{appoint,revoke}` with `409 ACTIVE_CR_ALREADY_EXISTS` guard).
  - `POST /api/teacher-invitations/{verify,reserve,complete-registration,redeem,claim}`: Transactional teacher invitation lifecycle (`src/server/teacherInvitationHandler.ts`) supporting credential verification, 30-minute TTL reservation during email verification (`teacherStatus: 'registration_pending_verification'`), post-verification atomic Teacher Portal activation (`emailVerified === true`), and idempotent completion.
  - `GET/POST /api/class-cancellations/*`: Server-authoritative Teacher Class Cancellation, Controlled Restoration, Smart Live Attendance reconciliation, and Outbox-backed Student Notification router (`src/server/classCancellationHandler.ts`, `src/lib/classCancellationPolicy.ts`, `src/lib/classCancellationService.ts`, `src/components/teacher/TeacherTodaysClassesView.tsx`). Cancels strictly single occurrences (`classScheduleExceptions` + mirrored `scheduleOverrides`) without mutating recurring `schedules/*`, fans out chunked deduplicated `notifications` + Web Push to active section students, CR, and GR with retryable `notificationOutbox` tracking, and syncs live to Student Dashboard (`HomeScreen.tsx`) and Weekly Timetable (`ScheduleScreen.tsx`).
  - `GET /api/health`: Diagnostics and service status.

---

## 5. Role Granting & Revocation Workflows

### 5.1 Granting & Revoking Section-Wise CR Access (`CRAssignmentsView.tsx`)
Master Admin CR governance uses a 3-level section-scoped drill-down (**Select Class → Select Section → Current CR Banner & Section Roster**, with zero global student directory search):
1. Admin drills into an Academic Class (`academicClasses`) and Child Section (`sections`), viewing the **Current Section CR** banner (`crAssignments` / `sections/{sectionId}`) and strictly section-enrolled eligible students (`filterStudentsStrictlyForSection`).
2. **One Active CR Per Section (Revoke-Before-Reappoint)**: If the section already has an active CR, appointment actions remain disabled until the Master Admin explicitly revokes the existing CR via `POST /api/academic/admin/sections/:sectionId/cr/revoke` (server `POST .../cr/appoint` returns `409 ACTIVE_CR_ALREADY_EXISTS` if an active CR already holds the section).
3. When unassigned, selecting a strictly enrolled student opens confirmation and calls `POST /api/academic/admin/sections/:sectionId/cr/appoint`.
4. Server verifies Master Admin identity, strict section enrollment (`isStudentEligibleForSectionCR`), writes `crAssignments/{id}`, sets `assignedCRUid`/`assignedCREmail` on `sections/{sectionId}`, and updates canonical `users/{uid}` (`role: 'cr'`, `roles: ['student', 'cr']`, `isCR: true`, `crStatus: 'active'`). `CRAssignmentsView.tsx` renders an inline **"CR Successfully Assigned"** confirmation card displaying the appointed Student, Role, Class, Section, and Active status strictly after backend confirmation resolves.
5. Client listener receives the update:
   - Appointment confirmation modal (`CRAccessGrantedModal.tsx`) appears displaying exact Class and Section scope.
   - CR Panel card appears on `HomeScreen.tsx` alongside the authoritative **My Academic Information** summary card (`Class / Program`, `Section`, `Academic Session`, `Enrollment Status`).
   - CR Control Panel button appears in `SideDrawer.tsx`, and `CRLayout.tsx` / `CRDashboardView.tsx` render the appointed Class & Section badge in both header and hero banner.

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Master Admin
    participant AdminUI as CRAssignmentsView (Class → Section → Roster)
    participant Server as Express (academicStructureHandler.ts)
    participant Firestore as Cloud Firestore
    participant StudentApp as Student Applet (Client)

    Admin->>AdminUI: Drills Class → Section, verifies no active CR
    AdminUI->>Server: POST /api/academic/admin/sections/:sectionId/cr/appoint
    Server->>Server: Verify Master Admin, no active CR (409 if exists), & section enrollment
    Server->>Firestore: Write crAssignments/{id} & update sections/{sectionId}
    Server->>Firestore: Update users/{uid} (roles: ['student','cr'], isCR: true)
    Server-->>AdminUI: 201 Created (Section CR Appointed)
    
    Firestore-->>StudentApp: Realtime onSnapshot(users/{uid})
    StudentApp->>StudentApp: Update state: isCR = true
    StudentApp->>StudentApp: Render CRAccessGrantedModal
    StudentApp->>StudentApp: Render CR Panel Card & Drawer Button
```

### 5.2 Revoking CR Access
1. Master Admin triggers revocation via `/api/admin/revoke-cr`.
2. Server sets `status: 'revoked'` in `crAssignments` and updates user profile.
3. Student Applet listener immediately detects revocation:
   - Resets `portalMode` from `'cr'` to `'student'`.
   - Closes CR modals and strips URL hash.
   - Hides CR entry points from Home dashboard and SideDrawer.
   - Subsequent calls to `/api/cr/verify-operation` receive `403 Forbidden`.

### 5.3 Multi-Subject Teaching, Class-Wise & Section-Wise Invitations & Global Subject Switcher
AWKUM ClassHub enforces **`One Teacher Account → One Teacher Role → Multiple Subject Assignments → One Global Subject Switcher`** paired with strict **`Class → Section → Section-Subject Offering`** isolation:
1. **Hierarchical Teacher Assignments Workflow & Cryptographic Credentials (`TeacherAssignmentsView.tsx`, `OfferingInvitationPanel.tsx`, `TeacherProfileDrawerModal.tsx`, `POST /api/teacher-invitations/create`)**:
   - Master Admin selects an academic target through three dependent Firestore-backed steps mirroring Subjects Management: **Step 1: Select Class** (`academicClasses`) → **Step 2: Select Section** (`sections` for selected class; clears section & subject whenever class changes) → **Step 3: Select Subject Offering** (`subjects/{id}` strictly bound by canonical `sectionSubjectOfferingId`, never subject name or code alone).
   - Uses `node:crypto` CSPRNG to generate an independent Invitation Code and high-entropy one-time password bound to the exact `sectionSubjectOfferingId` (`BSSE → Section A → PF100` and `BSSE → Section B → PF100` remain fully isolated). Rejects cross-class or cross-section offering mismatches with `409 OFFERING_SCOPE_MISMATCH`.
   - Persists only SHA-256 code digest and salted `scrypt` password hash (`scrypt$salt$derivedHex`) in `subjectInvitations/{id}`. Plaintext `invitationPassword` is displayed **once only** at creation time (with Copy, Native/WhatsApp Share, Regenerate via `revokePreviousUnused: true`, and Revoke Unused Invitation actions) and rejected by `firestore.rules`. Revoking an unused invitation never revokes an active teacher assignment (claimed invitations return `409 INVITATION_ALREADY_CLAIMED`).
   - Deterministic 6-state offering lifecycle tracking (`deriveOfferingAssignmentLifecycleState`: `Invitation Generated`, `Awaiting Registration`, `Teacher Assigned`, `Invitation Expired`, `Invitation Revoked`, `Assignment Revoked`) ensures no teacher appears assigned until authoritative backend redemption commits, after which the Assigned Teacher Information panel surfaces the instructor's real name, verified Gmail, WhatsApp/contact number (`teacherWhatsappNumber`), assignment date, **View Teacher Profile** modal, **Copy Contact Number**, and scoped **Revoke Teacher Assignment**.
2. **Pre-Auth Reservation, Email Verification & In-Portal Redemption (`LoginScreen.tsx`, `EmailVerificationPendingScreen.tsx`, `authService.ts`, `JoinAnotherSubjectView.tsx`)**:
   - During new faculty invitation registration, `LoginScreen.tsx` coordinates `setAuthOnboardingInProgress` while creating the Firebase Auth user and immediately reserves the invitation via `POST /api/teacher-invitations/reserve` (`teacherStatus: 'registration_pending_verification'`, `pendingInvitationId`, 30-minute `reservedExpiresAt` TTL). Unverified Auth creation failures sign out the orphaned session cleanly, and `resolveUserRole()` strictly blocks auto-provisioning a Student record for invited or unresolved faculty sessions.
   - Once email verification completes (`getIdToken(true)` refresh), `checkEmailVerificationStatus()` and `resolveUserRole()` finalize via `POST /api/teacher-invitations/complete-registration` (`emailVerified === true` required), atomically persisting `sectionSubjectOfferingId` and `teacherWhatsappNumber` / `whatsappNumber` across `subjectTeacherAssignments`, `subjects`, `users`, `subjectInvitations`, and `invitationRedemptions` and routing into the Teacher Portal—while existing active Teachers join additional subjects/sections via **Add Another Subject** (`verify` → `redeem`).
   - Atomic `runTransaction` enforces concurrency safety (`usedCount < maxUses` and reservation ownership/TTL), `timingSafeEqual` verification, duplicate-scope rejection, offering ownership validation, and strict server-side UID binding.
3. **Global Subject Switcher & Smart Revocation (`TeacherSubjectContext.tsx`, `TeacherLayout.tsx`, `TeacherDashboardView.tsx`, `PanelAccessManagementView.tsx`)**:
   - Wraps the Teacher Portal in `TeacherSubjectProvider`, restoring the teacher's UID-scoped `localStorage` selection (`awkum_teacher_selected_assignment_${uid}`), auto-selecting when 1 assignment exists, clearing transient section arrays (`assignments`, `documents`, `notices`, `roster`) immediately on subject switch, reconciling on `online` reconnect, and guarding against out-of-order HTTP responses or premature empty `[]` snapshot flashes (`hasSyncedOnce`, `syncError`).
   - Uniformly surfaces `Subject Code — Subject Name` and `Class · Section` (plus `Academic Session`) across the persistent header switcher, switcher dropdown, hamburger drawer, and `TeacherDashboardView` so multi-section teachers managing identically named subjects across different sections always see exact section scope.
   - `Add Another Subject` is placed exclusively inside the Teacher Portal hamburger navigation drawer (removed from the dashboard homepage and header popover). Both the header `Currently Managing / Switch Subject` bar and the dashboard `My Teaching Subjects` switcher section are rendered only when the teacher manages more than one active subject (`activeAssignments.length > 1`).
   - Single-assignment revocation (`POST /api/admin/revoke-subject-assignment`) is exposed per-assignment in Admin `PanelAccessManagementView` and `TeacherAssignmentsView`. When >= 1 active subject remains, the teacher stays logged in and switches seamlessly (preserving current if still active, or auto-selecting the sole/next active assignment) with **zero** revocation warnings/banners/modals. Only after confirmed `0` active assignments (`computeRevocationNoticePolicy === 'all_subjects_revoked'`) does `TeacherLayout` display `No Active Teaching Assignments`, preserving `teacherStatus: 'active'`, `profileImage`, and historical records while keeping global role revocation (`TeacherAccessRevokedScreen`) cleanly separate.
   - **Revoked Teacher Subject Reactivation & Active-Teacher Conflict Guard (`POST /api/admin/reactivate-subject-assignment`, `ReactivateTeacherModal.tsx`)**: Master Admin can reactivate any previously revoked teacher from Subject Cards (`SubjectsManagementView`, `TeacherAssignmentsView`), Subject Revocation History, or `PanelAccessManagementView`. An atomic backend transaction verifies zero active teachers occupy the target subject (returning `409 ACTIVE_TEACHER_EXISTS` with a warning-only block naming the active instructor until manually revoked), restores strictly the selected subject assignment and Teacher Portal access (`teacherStatus: 'active'`, `subjectAccessStatus: 'active'`) while leaving other revoked subjects untouched, preserves immutable `subjectRevocationHistory`, and stamps `lastReactivated*` markers so `TeacherSubjectContext` and `TeacherLayout` immediately direct the instructor to the restored subject dashboard once per reactivation event.

---

## 6. Daily Whole-Class Attendance Architecture

### 6.1 The Single Daily Record Lifecycle
Attendance is recorded strictly **once per calendar day per section**:
1. **Initiation**: The CR selects the date (defaults to today's date).
2. **Roster Population**: System loads the enrolled roster for `currentUser.assignedClass`.
3. **Marking**: CR marks students Present or Absent (defaults to Present for speed).
4. **Validation & Review**: System warns if any student remains unrecorded.
5. **Persistence**: Record is saved to `attendanceSessions/{classId}_{date}`:
   - Sets `finalized: true`.
   - Calculates `presentCount`, `absentCount`, `attendancePercentage`.
   - Stores individual student status map in `records`.
6. **Confirmation & PDF Generation**:
   - Screen 09 modal displays success recap.
   - In-app A4 PDF report preview modal (`CRPdfModal.tsx`) renders verified report.
   - System updates personal attendance for enrolled students in real time.

```mermaid
flowchart TD
    CRUser([Class Representative]) --> OpenAtt[Open Attendance View]
    OpenAtt --> LoadRoster[Fetch Enrolled Roster for Class]
    LoadRoster --> CheckExisting{Session Exists for Date?}
    
    CheckExisting -->|Yes & Finalized| ViewLocked[Display Locked Banner & PDF Actions]
    CheckExisting -->|No / Unfinalized| MarkRoster[Mark Present / Absent]
    
    MarkRoster --> ReviewModal[Open Review & Confirm Dialog]
    ReviewModal --> SaveSession[Save to attendanceSessions/{id}]
    SaveSession --> SuccessModal[Screen 09: Attendance Saved Successfully]
    
    SuccessModal --> ViewPDF[Screen 10: CRPdfModal A4 Preview]
    SuccessModal --> GoHistory[Screen 12: Attendance History View]
    SuccessModal --> BackDash[Return to CR Dashboard]
```

### 6.2 Controlled Revision Workflow
If an error was made on a finalized date:
1. CR or Admin opens the Amendment modal (`CRAttendanceCorrectionModal.tsx`).
2. Changes are made with a mandatory audit reason.
3. System saves a revised session document, adding an item to `revisions[]` (e.g., `Rev #1`).
4. Re-generated PDF reports clearly display the revision banner and justification.

---

## 7. Faculty Notification Architecture

- **Context**: CR dispatches an alert when an upcoming class is about to start.
- **Workflow**:
  1. System checks `todaySchedule` and resolves the assigned instructor.
  2. Rate limit cooldown is evaluated (minimum 60 seconds between alerts for the same subject).
  3. Notification record is written to `notifications` collection and local audit registry.
  4. System confirms dispatch without claiming external delivery unless verified.

---

## 8. Data Storage & Media Architecture (Cloudinary)

- **Purpose**: Storage of assignment attachments, submitted coursework, and university branding logos.
- **Security**: Uploads are proxied through `/api/upload` on the Express server. Server holds `CLOUDINARY_API_SECRET`. Client never receives secret credentials.
- **Client Unsigned Upload**: Configured in `.env.example` as `VITE_CLOUDINARY_UPLOAD_PRESET` for direct student document submissions when proxying is bypassed.

---

## 9. Security Boundaries & Threat Model

| Boundary | Enforcing Mechanism | Failure Behavior |
| :--- | :--- | :--- |
| **Database Access** | `firestore.rules` | Firestore returns `permission-denied`. Operation fails cleanly. |
| **Privileged APIs** | Express server role validation in `server.ts` | Server returns `403 Forbidden` with descriptive error payload. |
| **Client Navigation** | React state & URL hash observer in `App.tsx` | Unauthorized `#cr` attempts redirect immediately to Student Portal. |
| **File Storage** | Server-side Cloudinary credentials | Server rejects unauthenticated or oversized file payloads ($>100\text{MB}$). |

---

## 10. Four-Portal Coordinated Workspaces & Persistent Role Replacement

1. **Curriculum Subjects Persistence (`src/lib/subjectService.ts`)**:
   - Master Admin can dynamically add, edit, and assign teachers to curriculum subjects.
   - Synchronized in real time with Cloud Firestore `subjects` collection and mirrored across all portals.
2. **Teacher Replacement & Workspace Continuity**:
   - When Master Admin reassigns or appoints a new teacher for a course, the new faculty member automatically inherits the persistent subject workspace.
   - All courseware documents (`documents`), assignments (`assignments`), student submissions (`submissions`), and grades (`grades`) remain intact and attached to the subject.
3. **CR Revocation, Reappointment & Class Attendance Continuity**:
   - Canonical whole-class daily attendance sessions (`attendanceSessions/${classId}_${date}`) and strictly section-isolated student rosters (`filterStudentsStrictlyForSection` / `subscribeToRealClassStudents`) persist without disruption when a Class Representative is revoked and another eligible section student is subsequently appointed.
   - Revoking CR status preserves the underlying student profile, enrollment, and Student Portal access (`roles: ['student']`, `crStatus: 'revoked'`).
4. **Real-Time Faculty Alerts**:
   - CR arrival notifications stream live to the Teacher Portal dashboard via `subscribeToTeacherIncomingAlerts`.
5. **In-Built Document Viewer**:
   - Fully client-side responsive viewer supporting PDF (with iframe embedding and external link fallback), PPT/PPTX presentation mode with slide navigation and concept outlines, and DOC/DOCX reader mode with zoom (70%–150%) and page controls.

---

## 11. Private Student & Teacher Profile Image Architecture (Cloudinary + RBAC)

1. **Client Processing (`ProfileImageModal.tsx`, `profileImageService.ts`)**:
   - Shared across both Student (`ProfileScreen.tsx`, `portalContext="student_portal"`) and Teacher (`TeacherProfileView.tsx`, `portalContext="teacher_portal"`) portals.
   - Accepts JPEG, PNG, or WebP files up to 5 MB, inspects binary magic bytes (`FF D8 FF`, PNG signature, `RIFF....WEBP`) to reject SVG/HTML spoofs, decodes with EXIF orientation support, provides an interactive square crop/pan/zoom preview, and exports a single-pass 512×512 WebP (or opaque-filled JPEG fallback) blob (`<= 512 KB`, ~83% quality) reused across retries without repeated compression.
2. **Signed Cloudinary Upload & Atomic Firestore Persistence (`server.ts`, `awkum_classhub/profile_images/{authUid}/avatar_{version}`)**:
   - Requests short-lived server-signed `authenticated` Cloudinary parameters from `POST /api/profile-image/signature` (verified against Firebase Auth ID token), uploads binary multipart `FormData` directly to Cloudinary via `XMLHttpRequest` with progress and timeout/abort cancellation, validates returned Cloudinary fields (`public_id`, `asset_id`, `version`, `format`, `resource_type`, `bytes`), and atomically updates canonical `users/{uid}.profileImage` (plus zero-PII `teacherProfiles/{uid}` for faculty accounts) with monotonic `version` enforcement (rolling back orphaned Cloudinary assets via `POST /api/profile-image/cleanup` on Firestore failure, and deleting old assets only after Firestore commits).
3. **Zero-N+1 Teacher Identity Resolution (`TeacherIdentityContext.tsx`)**:
   - Wraps the Student Portal in `TeacherIdentityProvider`, deriving unique canonical teacher UIDs across enrolled subjects and published schedule entries and opening batched `onSnapshot` listeners on `teacherProfiles` (`where('uid', 'in', chunk)` in chunks of 30) instead of per-avatar Firestore listeners.
   - Resolves faculty identity strictly by `teacherUid` -> `subjectId` -> `teacherEmail` (never by display name alone) and invalidates cached `ObjectURL`s automatically whenever `version` or `publicId` changes.
   - Displays shared `<UserAvatar />` across `TeacherProfileView`, `TeacherLayout`, `HomeScreen`, `ScheduleScreen`, `ClassesScreen`, `SubjectDetailView`, and `AssignmentDetailModal` without storing duplicate image URLs in `schedules` or `assignments`.
4. **Private Retrieval & Reactivity (`UserAvatar.tsx`, `profileImagePolicy.ts`, `/api/profile-image/view/:targetUid`)**:
   - Evaluates `evaluateProfileImageVisibility(...)` on both client and server before fetching:
     - **Student targets**: allows Owner, Master Admin, active scoped Teacher (`teacher_portal`), and active same-class CR (`cr_portal`), while strictly blocking student-to-student views (including CRs browsing `student_portal`) and revoked/suspended staff.
     - **Teacher targets**: allows Owner, Master Admin, and active students inside `student_portal` (`student_teacher_scoped`) strictly for active non-revoked teachers assigned to their scoped classes/subjects, while denying out-of-scope or revoked teachers (`403 Forbidden`).
   - Authorized requests stream protected bytes through `GET /api/profile-image/view/:targetUid` and cache `ObjectURL`s keyed by `${uid}::v${version}::${publicId}`, revoking URLs cleanly on eviction, replacement, and logout.

---

## 12. Quiz & Assessment Management System Architecture

1. **Teacher Portal Quiz Management (`TeacherLayout.tsx`, `TeacherQuizzesView.tsx`, `TeacherQuizWorkspaceView.tsx`)**:
   - Accessible exclusively to authorized Teachers with active assignments via the Teacher Portal hamburger menu (`Quizzes`).
   - Strictly scoped to the active Global Subject Switcher assignment (`selectedAssignment`); quiz creation auto-populates read-only academic context and initializes an exact-section enrolled student roster snapshot (`quizzes/{quizId}/students/{studentUid}`).
   - Teachers default to self-managed marks entry with 2-decimal validation, blank vs. explicit `0` separation, live Firestore sync, optimistic concurrency conflict resolution (with authoritative teacher override), controlled roster refresh, and immutable audit history.
2. **Optional Temporary Student Mark-Entry Assistant (`quizMarkEntryTasks`, `StudentQuizTaskScreen.tsx`, `SideDrawer.tsx`, `StudentDesktopSidebar.tsx`)**:
   - Any active enrolled student of the exact quiz section (ordinary student or CR) may be temporarily delegated mark entry with a 1–168 hour expiry (default 24h).
   - Delegation is governed solely by `quizMarkEntryTasks/{taskId}` (never altering permanent `users/{uid}` roles or CR status) and surfaces a temporary `Manage Quiz` menu option in the Student Portal drawer and desktop sidebar only while active and non-expired.
   - Enforces own-row write blocking (`OWN_RESULT_FORBIDDEN`), teacher-entered mark protection (`TEACHER_MARK_PROTECTED`), privacy-stripped roster fields, and immediate access termination on submission, revocation, expiry, or finalization.
3. **Chunked Auto-Zero Finalization & Official Exports (`quizHandler.ts`, `quizExportService.ts`)**:
   - Dedicated teacher review displays blank students and requires explicit confirmation before converting remaining blanks to `0` (`entryStatus: 'auto_zero'`) in 200-row idempotent chunks while preserving explicit zeros (`entryStatus: 'entered'`) and incrementing `resultRevision`.
   - Controlled reopening preserves scores and `finalizationHistory`.
   - Official A4 multi-page PDFs (`jspdf` + `jspdf-autotable`) and high-resolution paginated PNG sheets (Canvas 2D, 25 rows/page) render strictly from `GET /api/quizzes/:quizId/finalized-results` with consistent revision metadata and export audit logging.

---

## 13. Offline Campus Caching Architecture (Service Worker + IndexedDB)

1. **Service Worker IndexedDB Persistence (`public/sw.js`)**:
   - Owns IndexedDB database `awkum-classhub-offline-db` (v1) with three object stores: `weeklySchedules`, `announcements`, and `offlineMeta` (scoped by normalized `${uid}::${classSlug}`).
   - Exposes `MessageChannel` RPC handlers (`CACHE_WEEKLY_SCHEDULE`, `GET_WEEKLY_SCHEDULE`, `CACHE_ANNOUNCEMENTS`, `GET_ANNOUNCEMENTS`, `CACHE_OFFLINE_SESSION`, `GET_OFFLINE_SESSION`, `CLEAR_OFFLINE_CACHE`) and virtual offline endpoints (`/__sw_cache__/weekly-schedule`, `/__sw_cache__/announcements`).
   - Serves cached `/index.html` and static app assets cleanly on offline page refreshes (`awkum-classhub-cache-v5`).
2. **Client Hydration, Write-Through & Security Boundary (`src/lib/offlineCacheService.ts`, `src/App.tsx`, `src/lib/scheduleService.ts`)**:
   - Live Firestore updates for `schedules`, `scheduleOverrides`, and class-scoped `announcements` write through automatically into the Service Worker IndexedDB cache; Firestore listener errors while `navigator.onLine === false` never wipe hydrated offline state.
   - Offline page refreshes restore only non-privileged read-only Student Portal display metadata (`role: 'student'`, `isCR: false`) matched strictly by UID and automatically re-verify authoritative roles via `resolveUserRole()` once connectivity returns.
   - Signing out (`handleLogout`) immediately purges all three IndexedDB object stores so cached schedules and announcements never leak across accounts on shared campus devices.

---

## 14. Smart Live Attendance, Temporary Assistant Delegation & Trusted WhatsApp Sharing Architecture

1. **Single Daily Record & Live Timetable Engine (`src/lib/smartAttendancePolicy.ts`, `src/server/smartAttendanceHandler.ts`)**:
   - Evaluates the section's published recurring schedule (`schedules/schedule_{cleanClass}`) and date exceptions (`scheduleOverrides`) strictly against authoritative server `Asia/Karachi` time (`nowMs`).
   - Enforces deterministic single-daily-record persistence (`attendanceSessions/{classKey}_{YYYY-MM-DD}`): before class start marking is blocked (`before_class`), live class unlocks marking (`live_class`), ended incomplete classes transition into a distinctly labeled **Previous Class Attendance Pending** recovery window (`previous_class_pending`) on the exact same daily record, free periods never create duplicate sessions, cancelled periods are excluded, overlapping periods trigger `schedule_conflict` blocking marking/sharing, and confirmed daily records remain `completed` across later periods.
2. **Temporary Assistant Delegation & Student Portal Isolation (`CRAssignAssistantModal.tsx`, `StudentAttendanceAssistantView.tsx`, `SideDrawer.tsx`, `StudentDesktopSidebar.tsx`, `App.tsx`)**:
   - Authorized active CRs (plus audited emergency delegation by assigned Teachers/Master Admin) select any active enrolled student of their exact section (ordinary student or co-CR) and must complete mandatory **Physical Presence Confirmation** (`in_person`, `phone_call`, `whatsapp`, or `other`) before creating a single active `attendanceAssistantTasks/{taskId}`. Permanent user roles and CR privileges are never modified, and attestation never auto-marks the assistant Present.
   - `App.tsx` subscribes to `attendanceAssistantTasks` (`subscribeToStudentActiveAttendanceTasks`) and surfaces the exact `Attendance Assistant` navigation entry (`ClipboardCheck`) in both mobile `SideDrawer` and desktop `StudentDesktopSidebar` strictly while an unexpired active task exists, removing it immediately on submission, revocation, completion, or cutoff expiry (`config/attendancePolicy.cutoffTimeKarachi`, default `23:59` PKT).
   - Server handlers and hardened `firestore.rules` enforce cross-section blocking, unmarked preservation, atomic revocation/replacement without losing saved entries, and immediate write revocation once submitted or expired (assistants may mark their own attendance row alongside classmates before CR review/confirmation).
3. **CR Review, Explicit Unmarked Resolution & Paginated Teacher WhatsApp Sharing (`CRSmartAttendanceReviewCard.tsx`, `src/lib/attendanceImageService.ts`, `CRLayout.tsx`)**:
   - `CRSmartAttendanceReviewCard` surfaces live timetable status, Previous Class Attendance Pending recovery, active assistant controls, `Attendance Awaiting CR Review`, roster review/correction, and an explicit unmarked-student resolution modal prior to official CR confirmation (`confirmedByUid`, `finalized: true`, legacy `records` map synced).
   - Both Assistant Path B shares (clearly labeled `Awaiting CR Confirmation`, queuing `awaiting_cr_review` without bypassing CR confirmation) and CR official shares resolve the scheduled teacher's Pakistani WhatsApp number strictly server-side (`/api/attendance/share/resolve-target`), render high-resolution paginated PNG reports (`<= 40` students/page), dispatch via Web Share API or PNG download + safe `wa.me` anchor fallback, and track truthful statuses (`share_prepared` → `whatsapp_opened` → `user_confirmed_sent` / `share_failed`).

---

## 15. OS & Phone Web Push-Only Notification Architecture

1. **Zero In-App Notification Surfaces**:
   - Student, Teacher, CR/GR, and Admin navigation bars/drawers render zero notification bell buttons, unread alert badges, notification inbox screens (`/notifications` redirects cleanly to `/home`), or floating live toast/alarm banners.
   - `PwaNotificationSetupCard` remains exclusively inside Profile Settings (`ProfileScreen.tsx`, `TeacherProfileView.tsx`, `CRProfileView.tsx`), while a non-sticky `PushPermissionBanner` prompts Student, Teacher, and CR/GR users one-tap until notification permission is granted and an active Push subscription exists.
2. **Service Worker OS Delivery (`public/sw.js`, `src/lib/pwaNotificationService.ts`, `src/server/pushNotificationHandler.ts`)**:
   - Whenever a device is online (installed PWA even when closed, or browser website when PWA is not installed), portal alerts route through server Web Push fan-out and the Service Worker `push` event (`renotify: true`, `notificationclick` normalizing legacy `/notifications` paths to `/home`).
   - On every authenticated portal launch, `syncExistingPushSubscription()` silently checks `PushManager.getSubscription()`, compares `applicationServerKey` against `/api/push/vapid-public-key`, repairs key-mismatched subscriptions, and persists `displayMode` (`standalone` vs `browser`).


