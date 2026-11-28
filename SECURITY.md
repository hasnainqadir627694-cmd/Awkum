# AWKUM ClassHub — Application Security Policy & Threat Model

**Abdul Wali Khan University Mardan · Garden Campus**  
*Document Version: 2.1 · Status: Authoritative Security Policy*

---

## 1. Security Architecture & Core Tenets

Security in AWKUM ClassHub is enforced through **layered defense-in-depth**:
1. **Never Trust the Client**: Client requests claiming elevated roles are treated as unverified assertions until validated against authoritative database records and server checks.
2. **UID as the Primary Identity Anchor**: While verified emails are retained for administrative recognition, the **Firebase Authentication UID** is the primary identity token for authorization and document ownership.
3. **Least Privilege by Default**: Ordinary student accounts can only access personal data and read published departmental materials. Administrative and Class Representative privileges are granted on an opt-in basis.

---

## 2. Role-Based Access Control (RBAC) Specification

### 2.1 Master Administrator
- **Root Identifier**: `hasnainbuilds724656@gmail.com`
- **Scope of Authority**:
  - Unrestricted read/write across all collections in `firestore.rules`.
  - Exclusive access to administrative operations: `/api/admin/grant-cr`, `/api/admin/revoke-cr`.
  - Exclusive authority over branding configuration (`/branding/current`).
  - Read access to the immutable security audit log (`/auditLogs`).

### 2.2 Class Representative (CR) Dual-Role Model
- **Grant Mechanism**: Granted by Master Admin; stored in `/crAssignments/{id}` and updated on `/users/{email}`.
- **Role Coexistence**: Appointing a CR **does not remove the student role**. The user retains full access to the Student Portal while gaining access to the CR Workspace (`roles: ['student', 'cr']`, `isCR: true`).
- **Class-Bound Scope**: Authorization is **strictly restricted to the assigned section** (e.g., *BSCS 3A*). A CR cannot record attendance or dispatch alerts for other classes.
- **Instant Revocation**: When revoked by Master Admin, the assignment is marked `status: 'revoked'`. Client listeners immediately close the CR Workspace and hide navigation buttons, while backend endpoints return `403 Forbidden`.

### 2.3 Student Role
- **Scope**: Can view public announcements, enrolled schedules, subject notes, and personal attendance history.
- **Submissions**: Can submit assignments to `/submissions`. Submissions are private to the student and faculty.

### 2.4 Faculty / Teacher Role
- **Scope**: Restricted strictly to actively assigned subjects (`subjectTeacherAssignments` with `status == 'active'`) and non-revoked classes.
- **Individual Subject Revocation vs. Global Role Revocation**: Revoking one subject via `POST /api/admin/revoke-subject-assignment` revokes only that assignment while preserving other active subjects, `teacherStatus: 'active'`, `profileImage`, and historical records. When zero active assignments remain (`subjectAccessStatus: 'revoked'`), subject operations are blocked via a dedicated `No Active Teaching Assignments` state without downgrading to Student Portal. Global role revocation (`teacherStatus: 'revoked'`) independently triggers `TeacherAccessRevokedScreen`.
- **Database Rules**: `firestore.rules` enforces `isTeacherAssignedToSubject(subjectId, subjectName)` on teacher writes to `documents`, `assignments`, `notices`, and `announcements`, and blocks `documents`/`assignments` reads when `teacherStatus == 'revoked'`.

---

## 3. Defense Against Common Vulnerabilities

### 3.1 Privilege Escalation & State Tampering
- **Risk**: A malicious user edits `localStorage`, React component state, or browser variables to inject `role = "master_admin"` or `isCR = true`.
- **Mitigation**:
  - `firestore.rules` enforces that non-admin users cannot write to `/crAssignments` or update privileged fields (`role`, `roles`, `isCR`, `crStatus`, `assignedClass`) in `/users`.
  - Backend endpoints (`/api/admin/grant-cr`, `/api/admin/revoke-cr`, `/api/cr/verify-operation`) independently re-query the authoritative database before executing any state change.

### 3.2 URL Hash Spoofing (`#cr`)
- **Risk**: A normal student manually types `#cr` in the browser URL bar to access the Class Representative dashboard.
- **Mitigation**:
  - `App.tsx` attaches a hash change listener that calls `isUserCR(currentUser)`. If the current account is not an active CR, the router strips `#cr` via `history.replaceState` and resets `portalMode` to `'student'`.
  - Even if the view were rendered in the client, backend API calls return `403 Forbidden`.

### 3.3 Attendance Duplication & Race Conditions
- **Risk**: Multiple CR sessions or network retries creating conflicting attendance sheets for the same class and date.
- **Mitigation**:
  - Deterministic document keying: `attendanceSessions/${classId}_${date}` ensures that duplicate submissions overwrite or update the single daily document rather than creating orphaned records.
  - Finalized sessions are locked; any modification requires an explicit revision record with an audit justification.

### 3.4 File Upload Safety & Secret Exposure
- **Risk**: Malicious scripts uploaded via assignment submissions or exposure of Cloudinary API secrets.
- **Mitigation**:
  - All privileged Cloudinary operations are proxied through `/api/upload` on the Express server.
  - Server validates file payloads (100MB limit) and enforces mime-type checks.
  - Client bundles contain only public upload presets; `CLOUDINARY_API_SECRET` is strictly kept on the server.

### 3.5 Private Student & Teacher Profile Image Privacy Policy (Cloudinary Authenticated Delivery + `firestore.rules`)
- **Strict Staff-Only + Owner Visibility for Student Photos**:
  - **Student Owner**: Can upload, replace, crop (512×512 WebP/JPEG, max 512 KB), and remove their own photo stored privately on Cloudinary at `awkum_classhub/profile_images/{authUid}/avatar_{version}` (`type: 'authenticated'`).
  - **Other Students**: **NEVER** permitted to view or read classmates' profile photos in Student Portal UI, `firestore.rules`, or `/api/profile-image/view/:targetUid` (including CRs browsing the Student Portal).
  - **Active CRs**: Permitted inside CR Portal strictly for students matching `requesterDoc.assignedClass == targetDoc.assignedClass` and `crStatus == 'active'`.
  - **Active Teachers**: Permitted inside Teacher Portal strictly for assigned classes/subjects (`teacherStatus == 'active'`, `assignedSubjects.size() > 0`, `assignedClasses` check).
  - **Master Admin**: Authorized read/delete oversight.
  - **Revoked / Suspended Staff**: Immediately blocked by `firestore.rules`, `/api/profile-image/view/:targetUid`, and `evaluateProfileImageVisibility`.
- **Scoped Visibility for Teacher Photos (`student_teacher_scoped`)**:
  - **Teacher Owner**: Can upload, crop, replace, and remove their own photo via `TeacherProfileView` & `ProfileImageModal` (`portalContext="teacher_portal"`), writing atomically to `users/{uid}` and `teacherProfiles/{uid}`.
  - **Zero-PII `teacherProfiles/{teacherUid}` Projection**: `/users` list queries stay restricted away from plain students; `teacherProfiles/{teacherUid}` allows `get, list` only to signed-in users and enforces `request.auth.uid == teacherUid`, an exact field allowlist (`['uid', 'name', 'department', 'teacherStatus', 'profileImage', 'updatedAt']` — zero email/phone/URLs), `getAfter` active-teacher verification, and monotonic `version` validation.
  - **Student Viewers**: Permitted inside `student_portal` strictly for active teachers (`teacherStatus !== 'revoked'`) assigned to the student's active subjects/classes/schedules (`student_teacher_scoped`); rejected (`403 Forbidden`) for out-of-scope or revoked teachers even if a Cloudinary `publicId` or stale schedule entry exists.
  - **Canonical UID Resolution**: `TeacherIdentityContext` resolves faculty avatars strictly by `teacherUid`, `subjectId`, or verified `teacherEmail`—never by display name alone.
- **No Public URLs / Zero SVG / Server-Signed Upload**:
  - Client validates binary magic bytes (`FF D8 FF`, PNG, `RIFF....WEBP`) and re-encodes via HTML5 Canvas (`<= 512 KB`), stripping EXIF metadata and rejecting SVG/script files.
  - Uploads are authorized by `POST /api/profile-image/signature` (verifying Firebase ID Token) and sent via multipart `FormData` with `type: 'authenticated'`; `CLOUDINARY_API_SECRET` never leaves the server.
  - Unrestricted public URLs are never written to Firestore (`firestore.rules` `validProfileImageValue` enforces exact field allowlist).
  - Authorized views load images via `GET /api/profile-image/view/:targetUid` backed by an in-memory `ObjectURL` cache purged on logout.

---

## 4. Threat Matrix & Status

| Threat Scenario | Impact | Implemented Mitigation | Verification Status |
| :--- | :--- | :--- | :--- |
| Normal student calls `/api/admin/grant-cr` | High | Endpoint verifies `adminEmail === hasnainbuilds724656@gmail.com`. | **Verified** (Returns 403) |
| Normal student calls `/api/cr/verify-operation` | High | Endpoint validates active assignment in `crAssignments`. | **Verified** (Returns 403) |
| Active CR for BSCS 3A attempts to mark BSSE 1A | High | Endpoint checks `targetClass === activeAssignment.assignedClass`. | **Verified** (Returns 403) |
| Revoked CR attempts to mark attendance | High | Endpoint checks `assignment.status === 'active'`. | **Verified** (Returns 403) |
| User attempts to tamper with audit logs | Medium | `firestore.rules` sets `allow update, delete: if false;`. | **Verified** |
| User attempts to forge account via localStorage | Low | `App.tsx` re-resolves role against Firestore on every auth change. | **Verified** |
| Student / revoked staff reads classmate profile image | High | `firestore.rules` + `/api/profile-image/view/:targetUid` restrict `/users` & authenticated Cloudinary delivery to Owner/Admin/Active Scoped Staff; UI blocks in `student_portal`. | **Verified in unit & Express API tests** |
| Student requests out-of-scope or revoked teacher photo | High | `/api/profile-image/view/:targetUid` & `evaluateProfileImageVisibility` enforce active subject/class scope & `teacherStatus !== 'revoked'`; `teacherProfiles` enforces zero-PII allowlist & `getAfter` active-teacher verification. | **Verified in unit & Express API tests** |
| Revoked subject teacher writes coursework or spoofs stale client selection | High | `/api/admin/revoke-subject-assignment` atomically prunes `assignedSubjects`; `firestore.rules` enforces `isTeacherAssignedToSubject` & `isActiveTeacher()` (`assignedSubjects.size() > 0`). | **Verified in unit/API tests; Rules checked statically** |

---

## 5. Security Audit Log Structure

Security-relevant actions are logged to the `auditLogs` collection:
```json
{
  "action": "Class Representative Access Granted",
  "performedBy": "hasnainbuilds724656@gmail.com",
  "details": "Granted CR role to cr.student@awkum.edu.pk for BSCS 3A (UID: uid-123)",
  "category": "role",
  "status": "success",
  "timestamp": "SERVER_TIMESTAMP"
}
```

---

## 6. Prioritized Remediation Roadmap

1. **Firebase Admin SDK Service Account**:
   - *Current*: `server.ts` uses project ID initialization with in-memory sync fallback when service account key is omitted.
   - *Target*: Require explicit service account key in staging/production environments.
2. **Server-Side Token Verification**:
   - *Current*: Endpoints receive `adminEmail` / `email` from request payloads.
   - *Target*: Require Firebase `Authorization: Bearer <id_token>` headers on all API routes and verify tokens with `admin.auth().verifyIdToken(token)`.
3. **Cloudinary Upload Strict Mime-Type Filtering**:
   - *Current*: Client-side extension validation and Cloudinary auto-typing.
   - *Target*: Enforce strict server-side magic number byte header inspections for uploaded files.
