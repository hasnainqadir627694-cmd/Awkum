# AWKUM ClassHub — Master Verification & Test Plan

**Document Status:** Planning Deliverable 5 of 6 (Testing Specification — Zero Tests Executed Yet)  
**Test Architecture:** Four verification tiers — (1) Pure Policy Unit Tests (Vitest), (2) Express API Integration Tests (Vitest + in-memory Firestore adapter / Supertest-style harness matching existing `teacherInvitationHandler.test.ts` & `academicDeletion.test.ts`), (3) Firestore Security Rules Tests (`@firebase/rules-unit-testing` against Firebase Local Emulator Suite), and (4) Manual Multi-Role Browser & Responsive QA across Mobile (375px), Tablet (768px), and Desktop (1440px).

---

## 1. Comprehensive Test Matrix (All 8 Required Domains)

### Domain 1 — Academic Classes & Sections Management
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `CLS-01` | Admin creates valid `academicClass` (`BSCS`, `3rd Semester`, `Fall 2026`) | Persists `academicClasses/{classId}` with unique `normalizedKey`, `status: 'active'`, `sectionCount: 0`, writes `auditLogs`. | API Integration |
| `CLS-02` | Admin attempts duplicate `academicClass` with different casing/spacing (`" bscs "` / `"3rd Semester"`) | Rejected with `409 Conflict` via `normalizedKey` uniqueness check. | Unit + API |
| `CLS-03` | Admin creates child `sections` (`Section A`, `Section B`) under same `classId` | Creates two independent `sections/{sectionId}` docs; increments `academicClasses.sectionCount` to `2`. | API Integration |
| `CLS-04` | Admin attempts duplicate section name (`"Section A"`, `"section a"`) inside same `classId` | Rejected with `409 Conflict`. Same section name `"Section A"` under a *different* `classId` succeeds. | Unit + API |
| `CLS-05` | Admin deactivates or archives a parent `academicClass` | Parent `status` becomes `inactive`/`archived`; child sections immediately stop appearing in `/api/academic/registration-options`; historical records remain intact. | API Integration |
| `CLS-06` | Non-admin (Student/CR/Teacher) calls `/api/admin/academic-structure/*` or writes directly to Firestore `academicClasses`/`sections` | Express returns `403 Forbidden`; Firestore Rules reject with `PERMISSION_DENIED`. | API + Emulator Rules |

### Domain 2 — Dynamic Cascading Student Registration & Transfers
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `REG-01` | Pre-auth registration loads `/api/academic/registration-options` | Returns ONLY `active` + `registrationOpen` classes and their `active` + `registrationOpen` + non-full sections; zero student PII or inactive/archived items leaked. | API Integration |
| `REG-02` | Student selects Class A → Section dropdown updates dynamically | Shows only eligible sections of Class A; changing to Class B clears previous section selection immediately. | Manual Browser |
| `REG-03` | Student registers into active, open section | Firebase Auth user created → `POST /api/student/register-enrollment` atomically creates `studentEnrollments/{uid}`, sets `users/{uid}.classId/sectionId/enrollmentStatus`, increments `sections.enrolledCount` by `1`. | API + Manual |
| `REG-04` | Student attempts registration with tampered `sectionId` belonging to inactive, archived, closed, or full section (or mismatched `classId`) | Backend transaction rejects with `400`/`409`; `enrolledCount` unchanged; no `studentEnrollments` doc written. | API Integration |
| `REG-05` | Concurrent registration race on last remaining seat (`capacity: 30`, `enrolledCount: 29`, 2 simultaneous requests) | Firestore transaction admits exactly 1 student (`enrolledCount: 30`) and rejects the second with `409 Section Full`. | API / Emulator |
| `REG-06` | Student attempts direct Firestore SDK write to `studentEnrollments/{uid}` or `users/{uid}.sectionId` | Firestore Rules reject with `PERMISSION_DENIED`. | Emulator Rules |
| `REG-07` | Admin transfers enrolled student from Section A to Section B | Transaction decrements Section A `enrolledCount`, increments Section B `enrolledCount`, updates `studentEnrollments/{uid}` + `users/{uid}`, appends immutable `enrollmentTransferHistory`. | API Integration |
| `REG-08` | Admin transfers a student who is currently active CR of Section A | Blocked unless `revokeExistingCR: true` confirmed; when confirmed, atomically revokes Section A CR role, clears `sections/{A}.activeCRUid`, moves student to Section B as standard `student`, logs both transfer and CR revocation. | API Integration |

### Domain 3 — Section-Wise CR Management & Dual-Experience Portal
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `CR-01` | Admin opens Appoint CR modal for Section A | Candidate list shows ONLY active enrolled students of Section A (never Section B students, teachers, or admins). | Manual + API |
| `CR-02` | Admin attempts API call to appoint Student enrolled in Section B as CR of Section A | `POST /api/admin/cr/appoint` rejects with `400 Student not enrolled in target section`. | API Integration |
| `CR-03` | Admin appoints Student 1 as CR of Section A | Atomically writes `crAssignments/{secA}`, updates `users/{uid1}` (`roles: ['student', 'cr']`, `crStatus: 'active'`, `crSectionId: secA`), updates `sections/{secA}.activeCRUid`, appends `crAppointmentHistory`. | API Integration |
| `CR-04` | Admin appoints Student 2 as CR of Section A while Student 1 is active CR | Atomically revokes Student 1 (`roles: ['student']`, `crStatus: 'revoked'`, `crSectionId: null`), activates Student 2, preserves both students' Student Portal access, logs replacement in `crAppointmentHistory`. | API Integration |
| `CR-05` | Active CR switches between Student Portal (`#student`) and CR Workspace (`#cr`) | Zero logout, zero portal flash; CR Workspace shows only `secA` roster, timetable, and attendance. | Manual Browser |
| `CR-06` | Active CR of Section A attempts to write attendance or schedule for Section B | Rejected by `/api/cr/verify-operation` (`403`) AND Firestore Rules (`PERMISSION_DENIED`). | API + Emulator Rules |
| `CR-07` | Admin revokes CR of Section A while CR has open browser tab | Live listener kicks CR out of CR Workspace to Student Portal; any stale attendance/schedule write fails immediately with `PERMISSION_DENIED`; Student Portal remains fully functional. | Emulator Rules + Manual |

### Domain 4 — Section-Wise Subject Offerings & Subject Catalog
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `SUB-01` | Admin creates `subjectCatalog` course `CS-102 Programming Fundamentals` and offers it in both `BSCS Sec A` and `BSCS Sec B` | Creates two distinct `sectionSubjects` docs (`ssub_a`, `ssub_b`) with independent `activeTeacherUid` and `assignmentStatus`. | API Integration |
| `SUB-02` | Admin attempts to add duplicate `CS-102` inside `BSCS Sec A` | Rejected with `409 Conflict` (`normalizedOfferingKey` duplicate). | Unit + API |
| `SUB-03` | Student in `BSCS Sec A` opens My Subjects, Assignments, and Materials | Sees ONLY `active` `sectionSubjects`, `assignments`, and `documents` where `sectionId == secA`. Zero records from `BSCS Sec B` appear. | Emulator Rules + Manual |
| `SUB-04` | Admin deactivates/archives `ssub_a` | Hidden from active student/teacher operational views; historical assignments, submissions, and attendance remain preserved in Firestore. | API + Manual |

### Domain 5 — Section-Scoped Teacher Invitations
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `INV-01` | Admin generates invitation for `BSCS Sec A — CS-102` | Returns one-time plaintext password; Firestore stores only `scrypt` hash + `invitationCodeHash` + immutable `classId`, `sectionId`, `sectionSubjectId`. | API Integration |
| `INV-02` | Unauthenticated or Student user reads `subjectInvitations` directly from Firestore | Rejected with `PERMISSION_DENIED`. | Emulator Rules |
| `INV-03` | Teacher verifies code + password via `POST /api/teacher-invitations/verify` | Returns `Class`, `Section`, `Subject`, `Code` preview; wrong password increments rate limiter and fails with generic error via `timingSafeEqual`. | API Integration |
| `INV-04` | New teacher registers and redeems invitation | Atomic transaction creates `subjectTeacherAssignments`, activates `users/{uid}` (`role: 'teacher'`), updates `sectionSubjects/{ssubId}`, updates `teacherProfiles/{uid}`, logs `invitationRedemptions`. | API Integration |
| `INV-05` | Replay of already-claimed, revoked, expired, or email-mismatched invitation (or invitation for archived section) | Transaction rejects atomically (`409`/`403`); zero duplicate assignments created. | API Integration |

### Domain 6 — Multi-Subject Teacher Experience & Switching
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `TCH-01` | Existing Teacher (already teaching `BSCS Sec A — CS-102`) uses `Add Another Subject` to claim `BSCS Sec B — CS-102` | Same `teacherUid` now holds 2 active `subjectTeacherAssignments` docs; `users/{uid}` preserves single `teacher` role and appends `secB` / `ssub_b` to `assignedSectionIds` / `assignedSectionSubjectIds`. | API + Manual |
| `TCH-02` | Teacher switches between `BSCS Sec A — CS-102` and `BSCS Sec B — CS-102` in Global Subject Switcher | Header shows clear `Class — Section — Subject` context; Roster, Assignments, Submissions, and Materials immediately scope strictly to the selected `sectionSubjectId` and `sectionId`. | Manual Browser |
| `TCH-03` | Teacher attempts direct Firestore write to an assignment/document in `BSSE Sec A` (not assigned) | Rejected by Firestore Rules (`PERMISSION_DENIED`). | Emulator Rules |

### Domain 7 — Smart Subject Revocation vs Global Teacher Revocation
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `REV-01` | Teacher teaches `ssub_a` and `ssub_b`; Admin revokes ONLY `ssub_a` | `ssub_a` assignment becomes `revoked` and offering vacates; `ssub_b` stays `active`; teacher remains `teacherStatus: 'active'`, `subjectAccessStatus: 'active'`; Teacher Switcher auto-selects `ssub_b`; writes to `ssub_a` fail with `PERMISSION_DENIED`. | API + Emulator Rules |
| `REV-02` | Admin then revokes `ssub_b` (last remaining active subject) | Teacher keeps `teacherStatus: 'active'` and receives `subjectAccessStatus: 'revoked'`; can still sign in to No-Active-Subject state and claim a new subject via `Add Another Subject`; Firebase Auth account & historical authored assignments/docs remain intact. | API + Manual |
| `REV-03` | Admin triggers **Global Teacher Role Revocation** | All active assignments revoked, `teacherStatus: 'revoked'`, Teacher Portal locked to `TeacherAccessRevokedScreen`, cannot redeem new invitations until Admin reinstates, Auth account & history preserved. | API + Emulator Rules |

### Domain 8 — Existing Academic Feature Integrations & Privacy
| Test ID | Scenario | Expected Result | Tier |
| :--- | :--- | :--- | :--- |
| `INT-01` | CR publishes recurring timetable for `secA` using active `sectionSubjects` | Persists `schedules/{secA}` + `scheduleHistory`; Students in `secA` see live schedule immediately; Students in `secB` see only `schedules/{secB}`. | API + Emulator + Manual |
| `INT-02` | CR marks attendance for `secA` and exports A4 PDF report | Saves `attendanceSessions` tagged with `sectionId: secA`; prevents duplicate non-correction saves; logs corrections in `revisions[]`; Student sees only personal attendance from `secA`. | Unit + Manual |
| `INT-03` | Private Cloudinary profile image visibility across sections | Student in `secA` can view Teacher of `secA` (`200` signed URL), gets `403` for Teacher of `secB`, gets `403` for another Student in `secA`; Teacher of `secA` sees enrolled Students of `secA` (`200`) and gets `403` for Students of `secB`. | API Integration |
| `INT-04` | Student submits assignment for `ssub_a`; Teacher grades submission | Student reads/writes only own `submissions/{asgId}_{uid}`; Student B gets `PERMISSION_DENIED` reading Student A's submission; Teacher of `ssub_a` reads & grades; Teacher of `ssub_b` gets `PERMISSION_DENIED`. | Emulator Rules |
| `INT-05` | Migration Dry-Run, Apply, Idempotent Re-Run & Rollback on seeded Emulator snapshot | Dry-run flags ambiguous docs accurately; Apply migrates 100% clean docs; Re-run creates 0 duplicates; Post-migration verifier passes 100%; Rollback cleanly restores prior state. | Emulator Script |

---

## 2. Verification Execution & Honest Reporting Policy

- **Automated Unit & Express Tests:** Executed via `npx vitest run` (all pure policy tests, Express handler tests, migration parser tests).
- **Firestore Security Rules Tests:** Require Firebase Local Emulator Suite (`firebase emulators:exec --only firestore "npx vitest run src/security/__tests__/firestoreRules.test.ts"`). If Java/Firebase Emulator binary is absent in a given CI/runtime container, this limitation MUST be disclosed honestly — never mark unexecuted Emulator rules tests as Passed.
- **Type & Build Gates (Mandatory after every phase):** `npm run lint` (`tsc --noEmit`) + `npm run build` (`vite build`).
- **Responsive Browser Verification:** Verify at `375×812` (mobile), `768×1024` (tablet), and `1440×900` (desktop) across all 4 portals with zero console errors, zero horizontal overflow, and verified `design.md` contrast.
