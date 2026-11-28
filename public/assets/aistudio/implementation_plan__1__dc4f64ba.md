# Simplified Section-Wise CR Appointment & Platform-Wide Student Section Isolation

Redesign Class Representative (CR) appointment into a streamlined three-level **Class → Section → Registered Students** drill-down mirroring Subjects Management, while enforcing strict section-level student isolation across the entire platform so students registered in one section (e.g., BSSE Section A) are never mixed, counted, or visible in any other section (e.g., BSSE Section B).

---

## User Review & Critical Decisions

> [!IMPORTANT]
> The decisions below reflect your confirmed choices from our alignment questions and govern both the user interface and server-side validation rules.

- **Platform-Wide Student Section Isolation (Confirmed)**: Strict section boundaries will be enforced across every portal and counter — Admin CR Appointment, Academic Structure / Classes & Sections rosters and counts, Admin Dashboard and Attendance Overview counts, CR Workspace roster and attendance marking, Teacher Portal enrolled students view, and backend section endpoints.
- **One Active CR Per Section — Revoke Before Reappointing (Confirmed)**: Each academic section may have at most one active CR at a time. When a section already has an active CR, appointing another student is blocked in both the UI and backend API until the Master Admin explicitly revokes the current CR first.
- **Strictly Section-Only Candidate List (Confirmed)**: Inside a selected section on the CR Appointment screen, the global student directory search is removed. Only students actively registered in that exact class and section are listed and eligible for CR appointment (with an in-section filter for finding students within that section only).

---

## 1. Overview & Core Concept

- **What It Does**: Replaces the current flat card grid and global student-picker modal in CR Management with the same three-step drill-down hierarchy used in Subjects Management:
  1. **Select Class** (e.g., BSSE, BSCS)
  2. **Select Section** inside that class (e.g., Section A, Section B)
  3. **View Registered Students & Manage CR** for that exact section — inspect the current active CR (or revoke them with an audited reason) and select one registered student from that section to grant the CR role.
- **Target Audience / Persona**: Master Administrators managing class representatives, Class Representatives marking attendance and viewing class rosters, Teachers viewing enrolled students for their assigned subject/section, and Students registering into specific sections.
- **Key Value**: Eliminates accidental cross-section CR appointments and eliminates cross-section student leakage caused by loose substring matching (`includes()`), wildcard fallbacks (`'All'`), and unnormalized label checks. Every count, roster, and appointment reflects the exact section a student registered in.

---

## 2. User Experience & Visual Design

### Key User Flows

1. **Level 1 — Select Class**:
   - Displays all active academic classes in a clean responsive card grid matching Subjects Management.
   - Each class card shows the class name, optional program full name/session, unboxed tabular counts for **Sections**, **Enrolled Students** (strictly aggregated across its sections with zero cross-contamination), and **Active CRs** (e.g., `1/2 Sections Covered`), plus a quick preview of section names.
   - Includes a class search bar and an informative empty state with a direct link to Classes & Sections if no classes exist yet.

2. **Level 2 — Select Section**:
   - Contextual breadcrumb bar (`CR Management / BSSE`) lets the admin step back cleanly at any time.
   - Displays every active section belonging strictly to the chosen class (e.g., `BSSE · Section A`, `BSSE · Section B`).
   - Each section card clearly shows:
     - Exact enrolled student count strictly for that section (tabular monospace figures).
     - Current CR status as clean inline metadata: either the active CR's name/email or `No CR Appointed`.
   - Clicking a section opens Level 3 for that exact section.

3. **Level 3 — Section Students & CR Appointment**:
   - Breadcrumb updates to `CR Management / BSSE / BSSE · Section A`.
   - **Current Section CR Banner** (top focal anchor):
     - *When an active CR exists*: Shows the appointed student's avatar, full name, roll number, email, appointment date, and a clear destructive **Revoke CR Role** action. A clear inline governance note explains that the active CR must be revoked before appointing a different student for this section.
     - *When no CR is appointed*: Displays a calm empty state prompting the admin to select one registered student below and click **Grant CR Role**.
   - **Registered Students List (Strictly Section-Scoped)**:
     - Contains an in-section filter input (filtering *only* students already registered in this exact section by name, roll number, or email — zero global directory search).
     - Lists every student enrolled strictly in this section with avatar, full name, roll number, email, and enrollment status.
     - *When no active CR is assigned*: Each student row is selectable (single-select radio/row highlight) with a clear **Grant CR Role** primary CTA button (and concise confirmation dialog showing student identity, target section, and dual-experience preservation of Student Portal access).
     - *When an active CR is already assigned*: The current CR is highlighted at the top and marked as active; appointment controls on other students are visibly disabled with clear helper text (`Revoke current CR first to appoint another student`), preventing accidental overrides.
     - *Empty State*: If no students have registered in this section yet, renders a clear empty state (`No students registered in BSSE · Section A yet`) with zero fabricated records.

4. **Revocation Flow**:
   - Clicking **Revoke CR Role** opens the red-accented confirmation modal displaying the current CR's identity, section badge, immediate CR Workspace revocation guarantee (while preserving Student Portal access 100%), and an audited reason field.
   - Upon server-verified revocation, the active CR slot clears immediately in real time and all registered students in that section become selectable for a new CR appointment.

### Visual Identity & Theme

- **Aesthetic Direction**: Authoritative academic operations console matching AWKUM ClassHub's existing Garden Campus visual identity and mirroring Subjects Management's exact drill-down ergonomics.
- **Color Palette & Mood**: Preserves AWKUM ClassHub's established palette tokens strictly:
  - Canvas & Structural Surfaces: Warm Canvas (`#F8F0E5`), Sand Alt (`#EFE3D3`), Ivory Surface (`#FFF9F1` / `#FFFDF9`), and Beige Hairline Borders (`#E6D8C7`).
  - Typography & Primary Action: Deep Espresso (`#493222`) for primary buttons and active selections, Espresso Dark (`#38271C`) for primary headings/labels, and Muted Earth (`#806A56`) for secondary metadata.
  - Semantic Status: Olive Green (`#668064` on `#EAF2E9`) for active/verified CR states and success banners; Terra Cotta Red (`#C84B31` on `#FDE8E4`) for destructive revocation controls and error alerts.
- **Typography & Hierarchy**: Clean sans-serif interface headings (`text-xl sm:text-2xl font-bold tracking-tight`) with single-line breadcrumbs and action buttons (`whitespace-nowrap shrink-0`), unboxed metadata separated by typographic middots (`·`), and strict `font-mono tabular-nums` alignment for all student counts, roll numbers, and section coverage metrics.
- **Component Styling & Layout**: Single-elevation flat cards (`border border-[#E6D8C7]`, `rounded-2xl`) with zero nested "cards within cards", zero pill sandwiches on card headers, zero thick left accent borders, and $\ge 44\text{px}$ touch targets across mobile and desktop viewports.
- **Interactive Feedback & Motion**: Immediate inline loading spinners on server-backed appoint/revoke mutations, real-time Firestore list updates without stale caches, accessible focus rings, and non-blocking success/error banners that only display after confirmed persistence.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1: Unified Section Membership Policy (Authoritative `sectionId` First, Exact Structured Match Only)**
  - *Chosen Approach*: Introduce a single pure domain membership resolver shared across Admin views, CR Workspace, Teacher Portal, and backend endpoints. Resolution strictly follows a 3-tier hierarchy:
    1. If a student has an active enrollment record, they belong **exclusively** to `enrollment.sectionId` (never any other section).
    2. Otherwise, if the user profile has a `sectionId`, they belong **exclusively** to `user.sectionId` (never falling back to label matching for a different section).
    3. Only for legacy accounts that lack both an active enrollment record and a `sectionId`, fall back to an **exact** normalized `(className, sectionName)` / section-label equality check — completely banning `.includes()` substring checks and banning `'all'` wildcard fallbacks.
  - *Why*: Eliminates the root causes of Section A ↔ Section B student mixing (previously caused by `targetClassKey.includes(userClassKey)`, Teacher Portal defaulting empty scope to `'All'`, and legacy label checks running even when a student had a different `sectionId`).
  - *Alternatives Considered*: Requiring a manual database migration script before legacy students appear. Rejected because exact-only fallback for ID-less legacy records preserves backward compatibility without ever leaking between Section A and Section B.

- **Decision 2: Strict Revoke-Before-Reappoint Governance (Client + Server)**
  - *Chosen Approach*: Enforce the single-active-CR invariant both in the UI (disabling new appointments while an active CR holds the section) and in the server-authoritative appointment endpoint (returning HTTP `409 Conflict` if an active CR already exists for that section).
  - *Why*: Prevents accidental displacement of an active CR and guarantees an explicit, audited revocation record before handing over section attendance authority to another student.
  - *Alternatives Considered*: Silent auto-replacement on appoint. Passed over per your confirmed requirement.

- **Decision 3: Canonical Academic Sections as Source of Truth for CR Management**
  - *Chosen Approach*: Drive CR Management directly from the normalized academic hierarchy (`academicClasses`, `sections`, `studentEnrollments`, and `users`) via the section-scoped CR endpoints (`/cr/appoint` and `/cr/revoke`), while continuing to keep the legacy `classes` mirror and `crAssignments` / `users` fields atomically synchronized inside the backend transaction.
  - *Why*: Ensures 100% alignment between Classes & Sections, Subjects Management, Student Registration, and CR Management while preserving full compatibility with existing CR Portal attendance, schedules, and PDF reporting.

---

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

### Architecture & Data Isolation Diagram

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                   CANONICAL ACADEMIC & IDENTITY LAYER                     │
│                                                                           │
│  academicClasses/{classId} ──▶ sections/{sectionId}                       │
│                                      │                                    │
│                                      ├── active CR (assignedCRUid/Email)  │
│                                      └── studentEnrollments (sectionId)   │
│                                                                           │
│  users/{uid} ── (classId, sectionId, assignedClass, crStatus, roles)      │
│  crAssignments/{id} ── (sectionId, classId, uid, status: active|revoked)  │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │
                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│              UNIFIED STRICT SECTION MEMBERSHIP POLICY                     │
│  1. Active studentEnrollment exists?  ─▶ Match ONLY enrollment.sectionId  │
│  2. Else user.sectionId exists?       ─▶ Match ONLY user.sectionId        │
│  3. Else legacy user (no sectionId)?  ─▶ Exact normalized label ONLY      │
│  ✗ Zero .includes() substring matching  ✗ Zero 'all' wildcard fallbacks   │
│  ✗ Exclude teachers, admins, deleted accounts                             │
└───────────┬───────────────────────┬───────────────────────┬───────────────┘
            │                       │                       │
            ▼                       ▼                       ▼
┌───────────────────────┐ ┌─────────────────────┐ ┌─────────────────────────┐
│ MASTER ADMIN PORTAL   │ │ CR WORKSPACE        │ │ TEACHER PORTAL          │
│                       │ │                     │ │                         │
│ • CR Management       │ │ • Class Roster      │ │ • Enrolled Students     │
│   Class → Section →   │ │ • Daily Attendance  │ │   Scoped strictly to    │
│   Section Students    │ │   Scoped strictly   │ │   selected subject's    │
│   (Single CR, Revoke  │ │   to CR's exact     │ │   sectionId / exact     │
│    First, No Global   │ │   sectionId + label │ │   section scope (never  │
│    Search)            │ │                     │ │   fallback to 'All')    │
│ • Classes & Sections  │ └─────────────────────┘ └─────────────────────────┘
│ • Dashboard Counts    │
│ • Attendance Overview │
└───────────────────────┘
```

### Data Model & State

- **Academic Classes (`academicClasses`)**: Parent degree/program cohorts (e.g., `BSSE`, `BSCS`). Filtered to non-archived classes in Level 1.
- **Sections (`sections`)**: Child sections strictly bound to `classId` (e.g., `sec_bsse_a`, `sec_bsse_b`), holding authoritative `assignedCRUid`, `assignedCRName`, `assignedCREmail`, and canonical display label.
- **Student Enrollments (`studentEnrollments`)**: Authoritative UID-bound enrollment linking each student to exactly one active `classId` + `sectionId` at registration (with admin-only transfer history).
- **User Profiles (`users`)**: Stores student identity (`uid`, `name`, `email`, `studentId`), synced `classId` / `sectionId` / `assignedClass`, and dual-experience CR role fields (`roles: ['student', 'cr']`, `isCR`, `crStatus`).
- **CR Assignments (`crAssignments`)**: Authoritative section-bound CR authorization records (`sectionId`, `classId`, `assignedClass`, `uid`, `email`, `status: 'active' | 'revoked'`).

### Interactive Component & State Mapping

| Interactive Flow | State & Handler Behavior | Validation & Error Recovery |
| :--- | :--- | :--- |
| **3-Level Drill-Down Navigation** | `selectedClassId` → `selectedSectionId` state with contextual breadcrumb buttons and per-level search query reset; safely resets if a class/section is deleted or archived in real time. | Handles deep-linking from other Admin screens if an initial class/section is passed; renders clean empty states at all three levels. |
| **Section Student Roster Resolution** | Combines real-time `studentEnrollments` and `users` through the shared Strict Section Membership Policy; filters strictly inside the selected section with zero cross-section leakage. | Excludes teachers, admins, and deleted accounts; never matches Section A students into Section B even if class names share prefixes. |
| **Grant CR Role (Single-CR Guard)** | Clicking a student selects them as candidate; clicking **Grant CR Role** opens a concise review modal and invokes the transactional section CR appoint endpoint. | Disabled in UI when an active CR already exists; backend also verifies active enrollment in exact `sectionId` (`403` if mismatched) and rejects if section already has an active CR (`409 Conflict`). |
| **Revoke CR Role** | Clicking **Revoke CR Role** opens the red danger confirmation dialog with audited reason input; submits to the transactional section CR revoke endpoint. | Atomically marks `crAssignments` revoked, clears `sections` + legacy `classes` mirror CR fields, resets user to `role: 'student'` / `isCR: false` while preserving Student Portal access, and writes `roleAuditLogs` + `auditLogs`. |
| **CR & Teacher Portal Rosters** | CR Workspace passes both `currentUser.sectionId` and `assignedClass`; Teacher Portal passes `selectedSubject.sectionId` / `selectedAssignment.sectionId` and exact section label (never `'All'`). | Real-time subscription filters strictly by exact section identity, preventing cross-section students from appearing in CR attendance marking, PDF reports, or Teacher student rosters. |
| **Admin Counts & Analytics** | Dashboard subject student counts, Academic Structure/Classes counts, and Attendance Overview counts all delegate to the shared Strict Section Membership Policy. | Guarantees identical, accurate student counts across every screen for every section. |

### Verification Strategy

- Add automated unit and integration tests covering:
  - Strict Section A vs Section B student isolation (same class prefix `BSSE A` vs `BSSE B`, active enrollment precedence over stale labels, zero substring leakage, zero `'All'` wildcard leakage, exclusion of teachers/admins/deleted users).
  - Single-CR revoke-before-reappoint server enforcement (`409 Conflict` when appointing while an active CR exists; successful appointment after revoking; `403` rejection when attempting to appoint a Section B student as Section A CR).
- Verify zero TypeScript errors (`lint_applet`) and clean production build (`compile_applet`).
