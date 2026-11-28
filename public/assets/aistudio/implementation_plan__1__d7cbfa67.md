# Teacher Subject Reactivation & Active-Conflict Guard

Restore revoked faculty members directly back into a specific subject management portal when no active teacher holds that subject, while strictly preventing duplicate active assignments until any existing active teacher is manually revoked.

---

### User Review & Critical Decisions

> [!IMPORTANT]
> **Confirmed Requirements from Clarification**
> - **Admin Entry Points**: Reactivation controls will appear across **Subject Cards**, **Subject Revocation History**, and **Panel Access Management**.
> - **Active-Teacher Conflict Behavior**: If another active teacher currently manages the target subject, reactivation is **strictly blocked** and displays a clear warning naming the active teacher until the Master Admin revokes them manually.
> - **Multi-Subject & Portal Scope**: If a teacher was revoked from multiple subjects (or globally revoked), reactivating one subject restores **only that selected subject assignment** and unlocks **Teacher Portal access**, automatically directing the teacher into that subject's management portal while leaving other revoked subjects untouched.

---

### 1. Overview & Core Concept

- **What It Does**: Enables the Master Administrator to view previously revoked instructors for any subject or user account and reactivate any revoked instructor with one confirmed action. Before committing, the system checks whether an active teacher is already assigned to that subject; if so, it blocks reactivation with a clear conflict warning naming the active teacher. When no active teacher is assigned, the selected teacher's subject assignment and Teacher Portal access are restored atomically, directing the teacher directly into that subject's workspace on both live active sessions and fresh sign-ins.
- **Target Audience / Persona**:
  - **Master Administrator**: Manages temporary leaves, replacements, accidental revocations, or semester handoffs without generating new invitation passwords or losing historical documents, quizzes, and assignments.
  - **Faculty / Teacher**: Regains immediate, scoped access to the reactivated subject portal without needing to re-register or re-redeem credentials.
- **Key Value**: Eliminates friction when reinstating revoked faculty while preserving strict single-active-subject governance, clean section isolation, and complete auditability.

---

### 2. User Experience & Visual Design

- **Key User Flows**:
  1. **Reactivating from a Subject Card**:
     - When a subject in a section currently has no active teacher (`Unassigned`) and has one or more previously revoked instructors, the card displays a quiet unboxed indicator (`"Previously taught by N revoked instructor(s)"`) alongside a primary **"Reactivate Teacher"** action button.
     - Clicking **Reactivate Teacher** opens a confirmation modal listing every unique revoked teacher from that subject's history (with name, email, and last revocation timestamp/reason), letting the admin choose any revoked teacher, optionally add a reactivation note, and confirm.
  2. **Reactivating from Revocation History**:
     - In both the Subject Revocation History modal and the Subject Faculty & Revocation History panel, each revoked teacher record renders an inline **"Reactivate"** control (or an unboxed `"Currently Active"` status indicator if that teacher is already active on the subject again).
     - Clicking **"Reactivate"** immediately runs the active-teacher check before confirming.
  3. **Reactivating from Panel Access Management**:
     - Selecting any faculty account (whether active with fewer subjects or globally `teacherStatus: 'revoked'`) displays their **Revoked Subject Assignments** list below active authorizations, showing Subject Name/Code, Class/Section, Revoked timestamp, and an individual **"Reactivate"** action button per subject.
     - Reactivating a subject from here restores only that specific subject assignment and turns Teacher Portal access back on (leaving any other revoked subjects in `revoked` state).
  4. **Active-Teacher Conflict Guard (Warning-Only Block)**:
     - If an active teacher already manages the target subject when the admin triggers reactivation, the modal displays a high-contrast Terra Cotta warning banner naming the active instructor (name and email) and instructing the admin to manually revoke the active teacher first. The confirm reactivation action remains blocked/disabled until the active teacher is revoked.
  5. **Direct Teacher Portal Entry**:
     - **Live Session**: If the teacher currently has the app open on the Teacher Access Revoked screen or the `No Active Teaching Assignments` state (or is viewing another subject), real-time listeners immediately unlock the Teacher Portal and focus the newly reactivated subject in the workspace.
     - **Cold Sign-In**: Upon next login, role resolution restores `active` Teacher status and automatically selects the reactivated subject workspace so the instructor lands directly inside that subject's management portal.

- **Visual Identity & Theme** *(Aligned with AWKUM ClassHub Design System & SaaS Dashboard Discipline)*:
  - **Color System**: Warm Canvas (`#F8F0E5`) and Ivory Surface (`#FFF9F1`) cards with 1px Beige Borders (`#E6D8C7`); Deep Espresso (`#493222`) primary CTA buttons; Olive Surface (`#EAF2E9`) / `#2F4F2E` for restored/active confirmation banners; Red Surface (`#FDE8E4`) / Terra Cotta (`#C84B31`) solely for conflict-warning blocks and revocation states.
  - **Metadata & Typography**: Clean unboxed metadata lines separated by `·` (avoiding cluttered pill badge stacks), monospace tabular numbers (`font-mono tabular-nums`) for timestamps, course codes, and counts, single-line (`whitespace-nowrap shrink-0`) action buttons with $\ge 40\text{px}$ height, and zero decorative pulsing dots or cards-within-cards clutter.
  - **Interactive Feedback**: Explicit loading/checking states during submission, duplicate-click prevention while transactions commit, real server-confirmed error surfacing if a conflict occurs mid-flight, and informative success banners confirming both the reactivated teacher and target section.

---

### 3. Key Product Decisions & Trade-Offs

- **Decision 1: Transactional Server-Authoritative Conflict Enforcement**
  - *Chosen Approach*: Enforce the active-teacher check both in the Admin UI (immediate feedback before opening confirmation) and inside an atomic server transaction on the Master Admin reactivation endpoint (`409 Conflict` if an active assignment or assigned instructor exists).
  - *Why*: Prevents race conditions when two actions occur concurrently and guarantees an active teacher is never silently overwritten.
  - *Alternatives Considered*: Client-side Firestore writes only (rejected because partial client writes can desynchronize `subjectTeacherAssignments`, `subjects`, `users`, and `teacherProfiles`).

- **Decision 2: Strict Warning-Only Block (Manual Revocation Required First)**
  - *Chosen Approach*: When an active teacher exists on the target subject, show a warning alert naming the active teacher and keep reactivation blocked until the admin revokes them manually through the existing Revoke action.
  - *Why*: Matches the confirmed admin workflow preference and prevents accidental unconfirmed displacement of an active instructor.
  - *Alternatives Considered*: One-click "Revoke active & reactivate revoked" swap modal (passed over per user preference).

- **Decision 3: Scoped Single-Subject Restoration + Smart Workspace Redirection**
  - *Chosen Approach*: Flip only the targeted subject assignment record back to `active`, recompute the teacher's active `assignedSubjects` and `assignedClasses` arrays from active assignments only, restore `teacherStatus` / `subjectAccessStatus` to `active`, and record a `lastReactivatedAssignmentId` + `lastReactivatedAt` marker on the user profile so the Teacher Portal auto-selects that exact subject workspace once.
  - *Why*: Preserves isolation of any other revoked subjects while fulfilling direct redirection into the newly reactivated subject management portal—without overwriting future manual subject switches.
  - *Alternatives Considered*: Re-activating all previously revoked subjects at once (passed over per user preference) or issuing new invitation codes requiring manual redemption (unnecessary friction since the teacher already verified identity and credentials).

- **Decision 4: Immutable Revocation History + Explicit Reactivation Audit Trail**
  - *Chosen Approach*: Keep past entries in `subjectRevocationHistory` intact as permanent audit evidence, derive reactivable revoked teachers cleanly from historical assignments and revocation history, and append `TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED` events to admin & role audit logs.
  - *Why*: Complies with project data-integrity rules requiring historical academic and security audit records never to be erased or rewritten.
  - *Alternatives Considered*: Deleting entries from `subjectRevocationHistory` on reactivation (rejected because it destroys audit history).

---

### 4. Technical Architecture & Data Strategy *(Technical Reference)*

- **Architecture & Flow Diagram**:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    Master Admin Control Room (3 Entry Points)           │
│                                                                         │
│  ┌───────────────────┐  ┌─────────────────────┐  ┌───────────────────┐  │
│  │ Subject Cards     │  │ Revocation History  │  │ Panel Access View │  │
│  │ (Unassigned card  │  │ (Modal & Subject    │  │ (User's Revoked   │  │
│  │  Reactivate CTA)  │  │  Faculty History)   │  │  Subject List)    │  │
│  └─────────┬─────────┘  └──────────┬──────────┘  └─────────┬─────────┘  │
└────────────┼───────────────────────┼───────────────────────┼────────────┘
             │                       │                       │
             └───────────────────────┼───────────────────────┘
                                     ▼
             ┌───────────────────────────────────────────────┐
             │ Pure Conflict & Candidate Resolver            │
             │ - Checks active assignments & subject holder  │
             │ - Deduplicates revoked teachers for subject   │
             └───────────────────────┬───────────────────────┘
                                     │
         ┌───────────────────────────┴───────────────────────────┐
         │ Active teacher exists?                                │
         ▼ (YES)                                                 ▼ (NO)
┌─────────────────────────────┐                 ┌───────────────────────────────────┐
│ Warning-Only Conflict Modal │                 │ Confirm Reactivation Action       │
│ Names active teacher &      │                 │ Sends authenticated POST to       │
│ requires manual revoke      │                 │ /api/admin/reactivate-subject-... │
└─────────────────────────────┘                 └─────────────────┬─────────────────┘
                                                                  ▼
                                                ┌───────────────────────────────────┐
                                                │ Atomic Server Transaction         │
                                                │ 1. Re-verify Master Admin +       │
                                                │    409 if active teacher exists   │
                                                │ 2. Set ONLY target assignment     │
                                                │    status -> 'active'             │
                                                │ 3. Re-link subjects/{subjectId}   │
                                                │ 4. Recompute users &              │
                                                │    teacherProfiles to 'active'    │
                                                │    + stamp lastReactivated* ptr   │
                                                │ 5. Update teacherAssignments &    │
                                                │    write audit/role logs          │
                                                └─────────────────┬─────────────────┘
                                                                  ▼
                                                ┌───────────────────────────────────┐
                                                │ Real-Time Teacher Portal Sync     │
                                                │ - Exits Revoked / Empty gate      │
                                                │ - Auto-selects reactivated subj   │
                                                │ - Opens Subject Management Portal │
                                                └───────────────────────────────────┘
```

- **Data Model & State**:
  - **Subject Assignments Store**: Target `subjectTeacherAssignments` record transitions `status: 'revoked'` → `'active'`, recording `reactivatedAt`, `reactivatedBy`, `reactivatedByUid`, and `reactivationReason`, while clearing active revocation fields (`revokedAt`, `revokedBy`, `revocationReason`) on the restored assignment. All other revoked assignments for that teacher remain `'revoked'`.
  - **Canonical User & Faculty Directory**: `users/{uid}` (and email-slug mirror if present), `teacherProfiles/{uid}`, and `teacherAssignments` are updated with `teacherStatus: 'active'`, `subjectAccessStatus: 'active'`, recomputed `assignedSubjects` and `assignedClasses`, cleared global revocation lockout flags, plus `lastReactivatedAssignmentId`, `lastReactivatedSubjectId`, `lastReactivatedSubjectName`, and `lastReactivatedAt`.
  - **Subject Offering Document**: `subjects/{subjectId}` updates `status: 'Assigned'`, `assignedTeacher`, `teacherEmail`, `teacherUid`, and `assignmentId` back to the reactivated instructor.
  - **Audit Records**: `subjectRevocationHistory` remains untouched; new `TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED` entries are appended to `auditLogs` and `roleAuditLogs`.
  - **Legacy Fallback Safety**: If a teacher was revoked prior to `subjectTeacherAssignments` tracking (only present in `subjectRevocationHistory`), the backend transaction deterministically provisions/restores a valid `subjectTeacherAssignments` record bound to that `subjectId` and `teacherUid`.

- **Interactive Component & State Mapping**:
  - **Subject Card & History Modals**: Subscribe live to subject assignments and revocation history; compute `hasActiveTeacher` and `revokedCandidates`; display a Reactivate modal supporting both the candidate selector (when opened from an unassigned Subject Card) and direct target reactivation (when triggered from a specific History or Panel Access row).
  - **Conflict State Handling**: Submitting or opening a target when `hasActiveTeacher` is true renders the warning banner immediately and prevents API mutation until the active teacher is manually revoked; if the server returns `409 ACTIVE_TEACHER_EXISTS` due to a concurrent assignment, the modal renders the returned active teacher's identity cleanly.
  - **Teacher Portal Auto-Focus**: Context tracks the latest processed `lastReactivatedAt` timestamp per teacher UID so newly reactivated teachers are navigated directly onto the reactivated subject dashboard (`activeTab = 'dashboard'`, `selectedAssignmentId = lastReactivatedAssignmentId`) without interfering with subsequent manual subject switching.
  - **Verification Strategy**: Unit and integration tests covering active-teacher `409` rejection, multi-teacher candidate selection when unassigned, single-subject-only scope restoration, global-revocation recovery, live portal routing markers, audit preservation, plus strict `firestore.rules` verification, type check, and production build.
