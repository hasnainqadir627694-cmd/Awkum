# Changelog — AWKUM ClassHub

All notable changes to the AWKUM ClassHub codebase are documented in this file.  
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

- Required verified admin records for guarded writes and made developer profile diagnostics read-only.
- Restored local live updates over the application HTTP server and separated portal error recovery and student profile mapping.
- Removed placeholder student identifiers and enrollment defaults.

- Restored clean npm installs and added a cross-platform test command.
- Restricted private class and section reads and enforced admin revocation and recovery checks in Firestore rules.
- Prevented outdated reads from replacing fresh cache entries after a refresh.
- Deferred document parser downloads and removed unused AI Studio uploads from public assets.

## [2.54.0] - 2026-12-18

### Removed & Hardened — Complete Removal of Quiz Module, Readers & Firestore Lockdown

- **Removed Client Quiz Readers & UI**:
  - Deleted `src/lib/quizService.ts`, `src/lib/quizPolicy.ts`, `src/lib/quizExportService.ts`, `src/components/teacher/TeacherQuizzesView.tsx`, `src/components/teacher/TeacherQuizWorkspaceView.tsx`, `src/components/screens/StudentQuizTaskScreen.tsx`, and `src/lib/__tests__/quizManagement.test.ts`.
  - Removed student `subscribeToStudentActiveQuizTasks` listener and `Manage Quiz` drawer/sidebar/banner entries from `App.tsx`, `SideDrawer.tsx`, `StudentDesktopSidebar.tsx`, and `PwaNotificationSetupCard.tsx`.
  - Removed the `Quizzes` navigation tab and lazy module loading from `TeacherLayout.tsx` and `TeacherDesktopSidebar.tsx`, plus quiz payload formatters from `src/lib/notificationPolicy.ts`.
- **Removed Server `/api/quizzes` Router & References**:
  - Deleted `src/server/quizHandler.ts` and unmounted `/api/quizzes` from `server.ts`.
  - Removed `quizzes` audit scan from `src/server/academicDeletionHandler.ts` (`SubjectDeletionAuditResponse` in `src/lib/academicDeletionService.ts`) and updated `DATA_MODEL.md`, `API_REFERENCE.md`, `architecture.md`, and `firebase-blueprint.json`.
- **Locked Down Firestore Rules (`firestore.rules`)**:
  - Removed legacy quiz helper functions and read/write grants, and locked `/quizzes/{document=**}` and `/quizMarkEntryTasks/{document=**}` down with `allow read, write: if false;`.
  - Added Group 17 lockdown assertions in `src/lib/__tests__/firestore.rules.test.ts` and regression assertions across client read-reduction and student manual-refresh test suites.

## [2.53.0] - 2026-12-16

### Optimized — Top 3 Student Portal Firestore Read-Reduction Improvements

- **1. Rolling 14-Day Attendance Window + Cached Finalized Archive (`src/lib/attendanceService.ts`, `firestore.indexes.json`, `src/App.tsx`)**:
  - Updated `subscribeToClassAttendance` to scope the real-time `onSnapshot` listener (and off-hours `fetchOnce`) strictly to the trailing 14-day Asia/Karachi calendar window (`where('date', '>=', cutoffDate)`, `orderBy('date', 'desc')`, `limit(60)`), with automatic unindexed fallback if an index is building.
  - Added locally persisted older finalized attendance archive loading (`date < cutoffDate`, 7-day TTL + live invalidation via `sectionContentSync.attendanceHistoryRevisedAtMs`), seamlessly merged with `mergeAttendanceSessionWindows` so personal and subject-wise attendance totals remain 100% full-semester accurate across reloads.
  - Updated `saveDailyAttendanceSession` to bump `attendanceHistory` sync markers whenever corrections or >14-day historical records are saved.
- **2. Cache-First Coursework with Lightweight Section Sync Signals (`src/lib/sectionContentSyncService.ts`, `src/lib/studentContentRefreshService.ts`, `src/lib/teacherService.ts`, `src/lib/instantHydrationCache.ts`, `src/App.tsx`, `firestore.rules`, `firebase-blueprint.json`)**:
  - Added `/sectionContentSync/{syncId}` (`firestore.rules` + `firebase-blueprint.json`) storing non-PII millisecond timestamps (`assignmentsUpdatedAtMs`, `documentsUpdatedAtMs`, `attendanceHistoryRevisedAtMs`).
  - Wired `teacherService.ts` (`createTeacherAssignment`, `toggleTeacherAssignmentStatus`, `deleteTeacherAssignment`, `updateAssignmentSubmissionMode`, `finalizePhysicalAssignmentResults`, `uploadTeacherDocument`) and teacher callers (`TeacherAssignmentsView`, `TeacherSubmissionsView`) to bump section sync signals on creates, edits, mode switches, and hard deletes.
  - Updated `App.tsx` + `InstantStudentPortalSnapshot` + `studentContentRefreshService.ts` to replay cached assignments and documents with 0 Firestore reads when `evaluateSectionContentSyncDecision` matches local sync version, while keeping explicit manual Refresh strictly server-backed (`getDocsFromServer`).
- **3. Lean Student Boot Role Checks (`src/lib/authService.ts`, `src/components/screens/LoginScreen.tsx`)**:
  - Added `shouldRunTeacherRoleQueriesForUserDoc` and `shouldVerifyRepAssignmentOnBoot` to resolve `users/{uid}` first and skip speculative CR/GR, `emailUserDoc`, `subjectTeacherAssignments`, and `subjectInvitations` queries for standard student accounts on boot, while still running full verification for CR, GR, Teacher, revoked, pending-invite, unknown-profile, and explicit teacher invitation claim (`checkTeacherInvite: true`) flows.
- **Verification (`src/lib/__tests__/top3ReadReduction.test.ts`, `src/lib/__tests__/portalDeliveryOptimization.test.ts`)**:
  - Added comprehensive unit & static regression tests covering all 3 read-reduction optimizations and updated `DATA_MODEL.md`.

## [2.52.0] - 2026-12-14

### Added & Upgraded — Universal Multi-Format Document Upload, In-App Preview & Reliable Downloads

- **Unrestricted Safe File Uploads & Magic-Byte Validation (`src/lib/documentFiles.ts`, `src/server/uploadValidation.ts`, `server.ts`, `src/lib/cloudinary.ts`, `src/lib/teacherService.ts`)**:
  - Replaced rigid PDF/PPT/DOC/image-only checks with `validateUploadDataUri` supporting any safe document, presentation (`.pptx`/`.ppt`/`.odp`), spreadsheet (`.xlsx`/`.xls`/`.ods`/`.csv`/`.tsv`), Word/OpenDocument/RTF (`.docx`/`.doc`/`.odt`/`.rtf`), text/source code/JSON/Markdown, image, audio, video, or archive file up to 15 MB (`24mb` JSON envelope in `server.ts`), while strictly rejecting blocked executable extensions (`.exe`, `.bat`, `.ps1`, `.sh`, `.apk`, etc.) and spoofed PE (`MZ`)/ELF/Mach-O binaries.
  - Preserved exact `fileType`, `fileExtension`, and `mimeType` on uploaded documents (`documents` collection) and routed Cloudinary uploads cleanly across `image`, `video`, and `raw` resource types.
- **Real In-App Multi-Format Document Viewer & Cross-Origin Downloader (`src/lib/documentParsers.ts`, `src/components/common/DocumentPreviewModal.tsx`, `src/lib/offlineCacheService.ts`, `public/sw.js`)**:
  - Replaced legacy hardcoded slide/code placeholders in `DocumentPreviewModal` with real lazy-loaded client-side parsing for `.docx` (`mammoth` + strict `DOMPurify` sanitization), `.pptx` (`jszip` real slide XML, titles, bullets, tables, embedded slide media, and speaker notes), `.xlsx` (multi-sheet grid), `.csv`/`.tsv` (RFC-4180 table + raw toggle), `.zip` (archive file tree), `.odt`/`.ods`/`.odp`, text/code/Markdown/JSON, plus native PDF, zoomable images, audio, video, and an optional Microsoft Office Online toggle for `.docx`/`.pptx`/`.xlsx`/`.doc`/`.ppt`/`.xls`.
  - Added `downloadDocumentFile` to fetch via CORS and save blobs with exact original filenames/extensions (offline CacheStorage first, falling back gracefully if CORS restricts fetch) and expanded SW/offline MIME inference so cached files render reliably offline.
- **Teacher & Student Portal Document & Attachment UX (`src/components/teacher/TeacherDocumentsView.tsx`, `src/components/teacher/TeacherAssignmentsView.tsx`, `src/components/screens/SubjectDetailView.tsx`, `src/components/screens/HomeScreen.tsx`, `src/components/screens/AssignmentsScreen.tsx`, `src/components/common/AssignmentDetailModal.tsx`)**:
  - Removed restrictive file-picker `accept` attributes across Teacher course documents, Teacher assignment attachments, and Student assignment submissions (enforcing the 15 MB cap and executable blocklist).
  - Added dynamic format classification badges (`classifyDocumentFormat`), in-app preview triggers (`DocumentPreviewModal`), and direct downloads across Teacher and Student views.

## [2.51.0] - 2026-12-12

### Added & Hardened — Option B Team Showcase ("Meet Our Team") & Master Admin Team Workflow

- **Private Master-Admin Source + Allowlisted Public Projection (`src/lib/developerProfilePolicy.ts`, `src/server/developerTeamHandler.ts`, `server.ts`, `firestore.rules`)**:
  - Separated private editorial team member source records (`developerTeamMembers/{memberId}` readable/writable strictly by verified active Master Admin via `isVerifiedActiveMasterAdmin()`; hard deletes blocked) from the strictly allowlisted public projection on `appConfig/developerProfile.teamMembers` (`id, name, role, bio, photoUrl, altText, displayOrder, socialUrl?`), preserving zero extra student Firestore reads.
  - Added Master-Admin-only Express endpoints (`GET /api/admin/developer-team`, `POST /api/admin/developer-team`, `PATCH /api/admin/developer-team/:memberId`, `POST /api/admin/developer-team/reorder`, `POST /api/admin/developer-team/:memberId/archive`) with atomic/rollback synchronization of `appConfig/developerProfile.teamMembers`, strict Cloudinary `.webp` URL validation, HTTPS public profile link validation, audit logging, and projection preservation during Lead Developer profile saves (`POST /api/admin/developer-profile`).
  - Protected `developerTeamMembers` inside `PROTECTED_COLLECTIONS` (`src/lib/systemResetPolicy.ts`) and removed all hardcoded/fictional default team seeds (`INITIAL_DEVELOPER_PROFILE.teamMembers = []`).
- **Master Admin Team Management UI & Student Showcase (`src/components/admin/DeveloperProfileManager.tsx`, `src/components/common/DeveloperProfileView.tsx`, `src/lib/developerProfileService.ts`, `src/lib/teamMemberImageService.ts`)**:
  - Extended `DeveloperProfileManager` (`#my-team-management`) with status filters (`All Active`, `Published`, `Drafts`, `Archived`), add/edit drawer with square `.webp` portrait crop/upload (`TeamMemberImageModal`), live student card preview before publishing, explicit Save as Draft / Save & Publish / Unpublish / Restore / Reorder / Archive actions, and clear loading/error/confirmation feedback.
  - Updated `DeveloperProfileView` directly beneath the Lead Developer profile to render **"Meet Our Team"** (*"The people behind AWKUM ClassHub"*) in a responsive 2-column grid (1-column on mobile) with square portraits, accessible alt text, missing/broken photo fallback emblems, approved HTTPS links, and an honest empty state when zero members are published.

## [2.50.0] - 2026-12-05

### Added — Shared "About Developer" Portfolio & Master Admin Developer Profile Manager

- **Shared Lazy-Loaded Developer Portfolio View (`src/components/common/DeveloperProfileView.tsx`, `src/lib/developerProfilePolicy.ts`, `src/lib/developerProfileService.ts`)**:
  - Built an AWKUM-themed editorial portfolio view integrated natively across Student (`/about-developer` + hamburger drawer & desktop sidebar), Teacher (hamburger drawer & 0-assignment header), CR, and GR portals (`Code2` icon, lazy-loaded via `React.lazy()` + `Suspense` for zero impact on initial Student Portal bundle).
  - Implemented on-demand-only `getDoc` fetching from `appConfig/developerProfile` (zero `onSnapshot` listeners, zero polling) with shared in-flight request coalescing + 5-minute TTL cache (`getCachedOrFetch`), Cloudinary face-cropped responsive portrait optimization (`c_fill,g_face,w_480,h_480,q_auto,f_auto`), graceful emblem/initials fallback when unconfigured or broken, clean unpublished-unavailable state, and automatic fallback to `INITIAL_DEVELOPER_PROFILE` (`HASNAIN QADIR`) when no Firestore document exists yet.
- **Master Admin Developer Profile Management (`src/components/admin/DeveloperProfileManager.tsx`, `src/components/admin/SettingsSecurityView.tsx`, `src/components/admin/AdminLayout.tsx`)**:
  - Added a dedicated lazy-loaded Developer Profile editor inside Admin Settings & Security (plus quick-jump `"Developer Profile"` item in the top-right Admin Profile dropdown) separated cleanly from the Admin's own personal account card.
  - Supports Cloudinary portrait upload (`awkum_classhub/developer_profile`, JPEG/PNG/WebP <= 5 MB with real upload progress, live preview, replace, remove, orphan cleanup, and error-safe preservation), full field editing, add/edit/reorder/delete for personality traits, interests, achievements, optional metadata & custom links, `published` toggle, Live Preview rendered through the shared `DeveloperProfileView`, dirty-state warnings, discard/reset-to-defaults, and explicit Save confirmation.
- **Security Rules, Upload Hardening & Verification (`firestore.rules`, `server.ts`, `src/lib/systemResetPolicy.ts`, `src/lib/__tests__/developerProfile.test.ts`)**:
  - Added `isActiveMasterAdmin()` and `match /appConfig/{docId}` in `firestore.rules` allowing active signed-in users to read `appConfig/developerProfile` only when missing or `published == true`, while restricting writes/listing/deletes strictly to active Master Admin with HTTPS URL and schema validation.
  - Added `'awkum_classhub/developer_profile'` MIME/size/admin enforcement in `POST /api/upload`, `POST /api/admin/developer-profile/cleanup-image`, and `appConfig` protection in `PROTECTED_COLLECTIONS`.

## [2.49.2] - 2026-11-30

### Fixed & Optimized — Client-Side Firestore Read Reduction, Listener Deduplication & Multi-User Cache Hygiene

- **Root Cause Fix — Eliminated App.tsx Re-Subscription Storm & Global Collection Scans (`src/App.tsx`)**:
  - Split student operational sync into stable, query-scoped, bounded shared listeners (`assignments` `limit(100)`, `documents` `limit(120)`, shared `announcements` `limit(80)`, `announcementAcknowledgements` `limit(200)`) and a pure in-memory derivation effect — removing `curriculumSubjects` and `studentSubmissions` from the subscription dependency array so updates never tear down and re-read full collections.
  - Guarded `subscribeToCurriculumSubjects` in `App.tsx` to active Student/CR sessions only and scoped it by `sectionId` (`limit(60)`), preventing Login, Master Admin, and Teacher sessions from opening global `subjects` listeners.
- **Per-User Listener Reduction & Portal Service Deduplication (`src/lib/authService.ts`, `src/lib/subjectService.ts`, `src/lib/teacherService.ts`, `src/lib/announcementService.ts`, `src/lib/attendanceService.ts`, `src/lib/coordinationService.ts`, `src/lib/academicStructureService.ts`, `src/lib/academicCalendarService.ts`, `src/lib/classService.ts`, `src/lib/scheduleService.ts`, `src/lib/teacherInvitationService.ts`, `src/lib/classCancellationService.ts`, `src/lib/quizService.ts`, `src/lib/attendanceAssistantService.ts`, `src/lib/teacherAlertService.ts`, `src/lib/BrandService.ts`, `src/lib/brandingService.ts`)**:
  - Reduced `subscribeToUserAccount` from 8 simultaneous listeners per user to 1–3 role-targeted document listeners with shallow-diff fingerprint deduplication (`computeUserFingerprint`).
  - Consolidated 3 branding listeners into 1 canonical `config/branding` listener, 3–4 student submission listeners into 1 primary UID-scoped bounded listener, and multiple attendance/announcement/subject/enrollment/question listeners onto shared bounded channels with zero undeployed composite indexes.
- **Admin & CR Portal Double-Scan Removal (`src/components/admin/AdminLayout.tsx`, `src/components/admin/AdminDashboardOverview.tsx`, `src/components/admin/AssignmentsOverviewView.tsx`, `src/components/cr/CRLayout.tsx`)**:
  - Removed redundant mount-time `getAllRegisteredUsersFromFirestore()` and `getAllSubjectsFromFirestore()` double-scans, gated `subscribeToAuditLogs` to Dashboard/Logs tabs only, bounded `AssignmentsOverviewView` (`limit(100)`), and stabilized `CRLayout` roster/attendance effect dependencies to primitive fields.
- **PII-Free Client Instrumentation & Persistent Cache Multi-User Safety (`src/lib/clientFirestoreMetrics.ts`, `src/lib/firestoreSharedCache.ts`, `src/lib/firebase.ts`)**:
  - Added zero-extra-read, strictly PII-free client telemetry (`window.__AWKUM_FIRESTORE_METRICS__()`) distinguishing cache vs server snapshots and marking totals `estimated: true`.
  - Added user-scoped shared-channel teardown (`setSharedCacheUserScope`) and non-reversible UID fingerprint account-switch detection (`evaluateAccountSwitchCacheHygiene`) on login/logout.
- **Automated Regression Tests (`src/lib/__tests__/clientFirestoreReadReduction.test.ts`)**:
  - Added tests covering PII scrubbing, cache vs server read accounting, shared listener deduplication, cross-user cache isolation/logout teardown, account-switch hygiene, and static guardrails prohibiting bare unbounded `onSnapshot(collection(...))` listeners.

## [2.49.1] - 2026-11-30

### Fixed & Hardened — Firebase Admin SDK Firestore Recovery, Honest `/api/health`, `/api/push/*` Diagnostics & Recoverable Index Maintenance

- **Strict Admin SDK Error Surfacing & Explicit Fallback Telemetry (`server.ts`)**:
  - Added `AdminFirestoreAccessError`, bounded Admin Firestore operation timeouts (`withAdminFirestoreTimeout`), sanitized structured logs (`AdminFirestoreStructuredLog` with zero tokens/endpoints/PII), and disabled silent REST fallback in `admin_sdk` mode unless explicitly opted in (`allowCallerRestFallbackOnAdminError: true`), emitting explicit `admin_firestore_fallback_activated` logs when enabled.
  - Updated `GET /api/health` to surface live `cloudRunService`, `cloudRunRevision`, `fallbackActive`, `lastFallbackAt`, and `firestoreHealthy: false` + `status: 'degraded'` on probe failures, unresolved Admin write permission errors, or active fallback.
- **Push Subscription Route Classification & Frontend Diagnostics (`src/server/pushNotificationHandler.ts`, `src/lib/pwaNotificationService.ts`)**:
  - Classified `/api/push/*` failures (`subscription-status`, `subscribe`, `unsubscribe`, `preferences`, `test-self`) cleanly into HTTP `403` (`ADMIN_FIRESTORE_PERMISSION_DENIED` / `FIRESTORE_RULES_PERMISSION_DENIED`), `503` (`ADMIN_FIRESTORE_UNAVAILABLE` / `ADMIN_FIRESTORE_QUOTA_EXCEEDED`), `504` (`ADMIN_FIRESTORE_TIMEOUT`), and `500` with `correlationId` and `durationMs` telemetry, while preserving caller-REST single-doc fallback for legacy non-Admin fallback paths.
  - Propagated `serverErrorCode` and `correlationId` into `PushSubscriptionDiagnostics` and `ensureActivePushSubscription`.
- **Non-Blocking Recoverable `sectionNotificationIndexes` Maintenance (`src/server/notificationPlanEngine.ts`, `src/server/scheduleNotificationHandler.ts`, `server.ts`)**:
  - Added `createPushSectionIndexMaintainer` with per-UID coalescing, exponential-backoff retries, startup & scheduler-tick drain (`drainPendingPushIndexSyncs`), `SIGTERM`/`SIGINT` graceful flush (`flushPendingPushIndexSyncs`), and durable UID-only checkpointing (`notificationSchedulerState/pendingPushIndexSyncs`).
- **Regression Verification (`src/lib/__tests__/pushAdminRecovery.test.ts`)**:
  - Added end-to-end recovery tests covering Student/Admin Admin-SDK flows, multi-device + cross-user isolation, `PERMISSION_DENIED` / `UNAVAILABLE` / `RESOURCE_EXHAUSTED` / timeout handling, explicit fallback telemetry + degraded `/api/health`, and non-blocking coalesced index retries & cross-restart durable recovery.

## [2.49.0] - 2026-11-29

### Added & Optimized — Precomputed Daily Notification Plan Queue & Firestore Spark Read Optimization

- **Precomputed Daily Notification Plan Queue (`src/server/notificationPlanEngine.ts`, `src/server/scheduleNotificationHandler.ts`, `firestore.indexes.json`, `firestore.rules`)**:
  - Replaced repeated per-minute timetable/calendar/assignment scans with bounded-horizon (default 10 days, 7–14 allowed) precomputed `notificationDailyPlans` documents indexed by `(status ASC, nextActionAt ASC)`.
  - One-minute `POST /api/notifications/scheduler/tick` executions run a single indexed query (`WHERE status == 'pending' AND nextActionAt <= now ORDER BY nextActionAt ASC LIMIT batchSize`); idle ticks execute 1 query (0 docs returned, 1 estimated billed read) with zero reads of `schedules`, `users`, `studentEnrollments`, `crAssignments`, `grAssignments`, `subjectTeacherAssignments`, `pushSubscriptions`, or `academicCalendar`.
  - Preserved exact `Asia/Karachi` morning (`07:30 AM`), T-30 first-valid-class reminders, combined missed-window coalescing, transient failure exponential backoff, concurrent claim transactions, and Admin-only RBAC on internal collections (`notificationDailyPlans`, `sectionNotificationIndexes`).
  - Added selective regeneration & invalidation hooks across CR `/api/notifications/sync-schedule` (recomputing both section and affected teacher plans while preserving completed statuses), Admin Academic Calendar mutations (`/api/academic/calendar/*`), push subscription changes (`/api/push/*`), and enrollment/CR/GR mutations (`/api/academic/*`), plus Admin endpoints `POST /api/notifications/scheduler/rebuild-plans` and `POST /api/notifications/scheduler/sync-recipient-index`.
- **Authorized Section Recipient Index (`sectionNotificationIndexes`) & Targeted Push Lookups (`src/server/notificationPlanEngine.ts`, `src/server/pushNotificationHandler.ts`)**:
  - Maintained per-section recipient indexes storing only non-sensitive UIDs, roles, and `hasPushSubscription` booleans (zero push endpoints, `p256dh`, or `auth` secrets), while re-checking live `users/{uid}` eligibility and querying `pushSubscriptions` strictly for `pushRecipientUids` (0 reads for unsubscribed/suspended/revoked accounts).
- **Read Instrumentation & Spark Quota Budget Warnings (`src/server/firestoreReadMetrics.ts`)**:
  - Added `createInstrumentedDbAdapter` and `DailyReadBudgetTracker` emitting structured `scheduler_read_budget_warning` logs at 50%, 70%, and 85% of the 50,000 daily Spark read quota with zero additional Firestore reads.
- **Frontend Listener Deduplication & Scoped Queries (`src/lib/firestoreSharedCache.ts`, `src/lib/academicCalendarService.ts`, `src/lib/coordinationService.ts`, `src/lib/attendanceService.ts`)**:
  - Added `createSharedSubscription` & `getCachedOrFetch` to multiplex `academicCalendarSettings`, `academicCalendar`, `announcements`, `notifications`, and section roster listeners with a 3-second idle grace period.
  - Scoped `subscribeToUserNotifications` with `where('recipientUid', 'in', targets)`, `orderBy('timestamp', 'desc')`, `limit(80)` (composite index `(recipientUid ASC, timestamp DESC)` + automatic unordered scoped fallback), bounded `subscribeToCoordinationAnnouncements` to `limit(60)`, and scoped `subscribeToRealClassStudents` by `sectionId` with targeted `getDoc` hydration for legacy enrollments.
- **Automated Verification (`src/lib/__tests__/firestoreReadOptimizationAndPlanQueue.test.ts`, `src/lib/__tests__/deploymentSafetyAuditV249.test.ts`)**:
  - Added 16 end-to-end performance and correctness scenarios plus 11 Deployment Safety Audit tests covering zero-CR-republish initial backfill, bounded batching & partial-failure resumption, transactional `planBuildLease` concurrent cold-start protection, midnight 10-day horizon rollover with minimal functional diffing (`hasPlanContentChanged`), multi-section teacher earliest-class selection, revoked-assignment suppression (`filterSchedulesForTeacherAssignments`), live HTTP router invalidations (`/api/class-cancellations/cancel|restore`, `/api/admin/revoke-subject-assignment|reactivate-subject-assignment`, `/api/admin/academic/delete-section`, and `updateUserAccountStatus` recipient index sync), 10/30/60/100-student section scaling (`IN` chunk size `<= 30`), `410` index self-healing, and exact Firestore write-budget measurements.

## [2.48.2] - 2026-11-29

### Fixed & Hardened — Scheduler `RESOURCE_EXHAUSTED` at `firestore_initial_load` & Safe Server Diagnostics

- **Quota-Hardened Two-Phase Scheduler Loading (`src/server/scheduleNotificationHandler.ts`, `server.ts`)**:
  - Diagnosed repeated production `HTTP 503` (`SCHEDULER_TEMPORARY_UNAVAILABLE`, `stage: "firestore_initial_load"`) via live `/api/health` diagnostics as Firestore `RESOURCE_EXHAUSTED` (gRPC code `8` — daily quota exhaustion caused by 13 unconditional full-collection scans on every 1-minute `cron-job.org` tick, including unbounded historical `notificationSchedulerLog` scans and full `users`/`studentEnrollments` reads on idle/weekend ticks).
  - Replaced full-collection scans of `notificationSchedulerLog`, `scheduleOverrides`, and `classScheduleExceptions` with single-field indexed `queryDocs` lookups (`dateString == today` + `status IN ['pending', 'failed', 'processing', 'claimed']`, `date == today`, `occurrenceDate == today` — requiring zero new composite indexes).
  - Implemented two-phase lazy loading so `users`, `studentEnrollments`, `crAssignments`, `grAssignments`, `subjectTeacherAssignments`, and `teacherAssignments` are skipped completely (0 reads) on idle, off-hours, weekend, holiday, and already-sent ticks, and added targeted single-doc `users/{uid}` checks for due teachers.
  - Added immutable terminal-state fast-skip (`accepted_by_push_service` / `sent`) before opening Firestore claim transactions, production 5-minute read-through caching for static metadata (`sections`, `academicCalendar`, `scheduleNotificationConfigs` — invalidated on `/sync-schedule`), idle write throttling on `notificationSchedulerState/runtime`, and safe limit bounds on Firestore transaction queries in `server.ts`.
- **Safe Server-Side Scheduler Diagnostics (`src/server/scheduleNotificationHandler.ts`, `server.ts`)**:
  - Enriched `sanitizeSchedulerError` and `scheduler_tick_error` structured Cloud Run logs with `operationName`, `firebaseErrorCode`, `rawErrorCode`, `retryable`, `isQuotaOrRateLimitError`, email PII redaction, and safe Cloud Run/Firebase runtime metadata (`projectId`, `databaseId`, `firestoreMode`, `credentialSource`, `serviceName`, `revisionName`), while preserving the safe generic HTTP `503` client response.
- **Regression Tests (`src/lib/__tests__/phase4CronScheduler.test.ts`)**:
  - Added Cases 44–46 covering `RESOURCE_EXHAUSTED` structured diagnostics & PII/secret redaction, zero heavy-collection reads & zero transactions on idle/weekend/already-sent ticks, date/status-scoped log queries, and production metadata cache + runtime-state write throttling.

## [2.48.1] - 2026-11-29

### Fixed & Tested — Missed Scheduler Window Catch-Up & Combined Notification Regression Suite

- **Missed-Window Catch-Up Coalescing (`src/lib/notificationPolicy.ts`, `src/server/scheduleNotificationHandler.ts`)**:
  - Updated `combinedWindowActive` in `evaluateSectionScheduleAlertWindows` and `evaluateTeacherScheduleAlertWindows` to activate whenever both `morningWindowActive` and `pre30WindowActive` overlap in the same tick (including when a missed 7:30 AM morning alert catches up at 8:30 AM for a 9:00 AM first class). When neither alert has been sent yet, the scheduler emits ONE combined notification (`morning_and_pre_30m_combined` / `teacher_morning_and_pre_30m_combined`) and atomically marks `combined`, `morning`, and `pre30` job records as `accepted_by_push_service` via `coveredByCombinedKey`, preventing confusing back-to-back duplicate pushes.
  - Preserved independent T-30m dispatch when `morning_summary` was already `accepted_by_push_service` at 7:30 AM (including after same-day CR timetable edits moving a first class into the morning window) and aligned teacher dry-run companion checks in `runSchedulerSimulation`.
- **Regression Test Suite (`src/lib/__tests__/missedWindowAndCombinedNotifications.test.ts`, `src/lib/__tests__/automatedClassNotificationAudit.test.ts`)**:
  - Added end-to-end regression tests covering missed 7:30 AM catch-up at 8:30 AM, combined-notification deduplication, independent 8:30 AM T-30m after 7:30 AM morning acceptance, same-day CR timetable edits into the morning window, concurrent/retried catch-up ticks, post-class-start ticks, and transient push failure retry recovery.

## [2.48.0] - 2026-11-29

### Audited, Hardened & Added — Automated Class Notification Production Audit, Admin Dry-Run Simulator & Scheduler Diagnostics

- **Same-Day Timetable Update & Combined-Alert Guard (`src/server/scheduleNotificationHandler.ts`)**:
  - Fixed an edge case in `runSchedulerTick` where if a section's 7:30 AM morning summary (`morningJobKey`) or teacher morning summary (`teacherEval.morningJobKey`) had already succeeded and the CR later moved the first class into the `<= 08:00 AM` combined window on the same day, `shouldRunCombined` / `shouldRunTeacherCombined` suppressed queueing the standalone `section_pre30` / `teacher_pre30` job. Added `isSeparateCompanionAlreadySent` so standalone T-30 reminders dispatch reliably without duplicating the morning summary.
- **CR/GR Section Scope Validation on `/api/notifications/sync-schedule` (`src/server/scheduleNotificationHandler.ts`)**:
  - Tightened `POST /api/notifications/sync-schedule` so CR and GR callers can only mirror schedules belonging to their own active assigned class/section (`403 SECTION_SCOPE_MISMATCH` otherwise).
- **Admin-Only Scheduler Diagnostics & Dry-Run Simulation (`src/server/scheduleNotificationHandler.ts`, `src/lib/pwaNotificationService.ts`, `src/components/admin/SettingsSecurityView.tsx`)**:
  - Added `GET /api/notifications/scheduler/diagnostics` (Master Admin only; returns `schedulerMode`, auth/VAPID readiness booleans, last tick timestamp/status/duration, pending work count, redacted last error stage/code, today's morning/T-30/combined/failed delivery counters, and chronologically sorted upcoming PKT reminder windows with zero secret/endpoint leakage).
  - Added `POST /api/notifications/scheduler/simulate` (Master Admin only; strict read-only PKT dry-run dispatching 0 pushes and writing 0 Firestore documents, evaluating draft isolation, Academic Calendar closures/holidays, cancellations, calculated T-30 times, eligible recipients, subscribed devices, and `notificationSchedulerLog` idempotency).
  - Added the **Automated Class Notification Scheduler Diagnostics** and **Scheduler Dry-Run Simulator** panels to `SettingsSecurityView.tsx` using AWKUM ClassHub warm parchment design tokens.
- **Automated Audit Verification (`src/lib/__tests__/automatedClassNotificationAudit.test.ts`)**:
  - Added end-to-end verification of independent Section A (9:00 AM -> T-30 at 8:30 AM) vs Section B (10:00 AM -> T-30 at 9:30 AM) on the same PKT day, same-day timetable edits, CR sync section isolation, Asia/Karachi weekday boundary transitions, Dry-Run Simulation zero-side-effect guarantees, and Scheduler Diagnostics RBAC & sanitization.

## [2.47.0] - 2026-11-29

### Fixed — Android Push Subscription Creation & Synchronization

- **Firebase Auth Hydration Race & Forced Token Refresh (`src/lib/pwaNotificationService.ts`)**:
  - Updated `resolveCallerIdToken()` to await `auth.authStateReady()` (bounded safely) before reading `auth.currentUser` and added single-retry `getIdToken(true)` recovery on HTTP `401` across `ensureActivePushSubscription`, `inspectPushSubscriptionLifecycle`, and `sendSelfTestPushNotification`.
  - Added `validateAndDecodeVapidPublicKey()` enforcing RFC 8292 65-byte uncompressed P-256 (`0x04`-prefixed) VAPID public keys and exported `ensureActivePushSubscription` with full 16-step lifecycle diagnostics (`PushSyncErrorCode`, `failureStage`, `httpStatus`) and server cleanup of replaced VAPID mismatch endpoints.
  - Corrected `inspectPushSubscriptionLifecycle()` so `hasBrowserSubscription: true` with `serverSynced: false` reports `sync_failed` (`SUBSCRIPTION_NOT_FOUND`) instead of misreporting `granted_no_subscription`, and added `canTriggerSelfTestPush()` to enforce server-confirmed `active_synced` gating.
- **Root-Scoped Service Worker Bootstrap (`src/main.tsx`)**:
  - Updated root `/sw.js` registration to pass explicit `{ scope: '/' }`, eager bootstrap when `document.readyState === 'complete'`, and registered the recovery callback via `setRootServiceWorkerRegistrar`.
- **Backend Push Route Hardening (`src/server/pushNotificationHandler.ts`)**:
  - Enforced 65-byte `0x04` uncompressed P-256 validation on `VAPID_PUBLIC_KEY`.
  - Removed silent `.catch(() => [])` swallowing in `loadCallerActiveSubscriptions` so Firestore read/index failures return `500 SUBSCRIPTION_STATUS_ERROR` rather than false `subscriptionExists: false`.
  - Hardened `POST /api/push/subscribe` with strict `URL` HTTPS parsing (`422 INVALID_SUBSCRIPTION`), structured `500 SUBSCRIPTION_SAVE_FAILED` responses without leaking endpoints/keys, and `200` confirmation fields (`saved: true`, `deviceKeyHash`).
- **UI Diagnostics & Sync Banner (`src/components/common/PwaNotificationSetupCard.tsx`, `src/components/common/PushPermissionBanner.tsx`)**:
  - Switched `PushPermissionBanner` from browser-only `hasActivePushSubscription()` to server-verified `inspectPushSubscriptionLifecycle({ verifyWithServer: true })` so granted-but-unsynced Android devices show **"Sync Phone Notifications"** instead of hiding the banner.
  - Surfaced safe opaque error codes and HTTP statuses in `PwaNotificationSetupCard` while keeping **"Send Test Push to This Device"** disabled until `active_synced` is confirmed.
- **Automated Verification (`src/lib/__tests__/androidPushSyncFlow.test.ts`, `src/lib/__tests__/androidOsPushDelivery.test.ts`, `src/lib/__tests__/phase1PushFoundation.test.ts`)**:
  - Added 18-scenario automated test coverage for Android push subscription creation, auth/token refresh recovery, HTTP 401/403/500 failure reporting, VAPID mismatch repair, multi-device preservation, cross-UID isolation, `active_synced` verification, and Test Push gating.

## [2.46.0] - 2026-11-26

### Changed — OS & Phone Web Push-Only Notifications (Zero In-App Notification UI)

- **Removed All In-App Notification Surfaces (`src/App.tsx`, `src/components/common/Header.tsx`, `src/components/common/SideDrawer.tsx`, `src/components/common/StudentDesktopSidebar.tsx`, `src/components/teacher/TeacherLayout.tsx`, `src/components/admin/AdminLayout.tsx`, `src/lib/routeService.ts`)**:
  - Deleted `NotificationsScreen.tsx` and `TeacherNotificationBellPopover.tsx`; removed Student notification bells, unread inbox links (`/notifications` now redirects cleanly to `/home`), floating `liveAlertToast` banners, Teacher top-bar notification bell & `activeArrivalAlert` banner/chime, and Master Admin's hardcoded bell button.
  - Preserved `AnnouncementReadGateModal` / `AllAnnouncementsScreen` as academic notice boards and kept `PwaNotificationSetupCard` exclusively in Profile Settings (`ProfileScreen.tsx`, `TeacherProfileView.tsx`, `CRProfileView.tsx`).
- **Always-On Phone & Browser Web Push When Online (`public/sw.js`, `src/lib/pwaNotificationService.ts`, `src/server/pushNotificationHandler.ts`, `src/server/scheduleNotificationHandler.ts`)**:
  - Removed foreground `dispatchClientAppNotification` popups in Student, Teacher, and CR portals so alerts deliver strictly via Server Web Push + Service Worker `push` notifications whenever the device has internet access (whether installed PWA is closed or website is open/backgrounded in browser).
  - Added silent `syncExistingPushSubscription()` verification on authenticated portal mount comparing the browser subscription's `applicationServerKey` against `/api/push/vapid-public-key` and auto-re-subscribing on key mismatch while persisting `displayMode` (`standalone` vs `browser`).
  - Bumped Service Worker cache to `awkum-classhub-cache-v5`, enabled `renotify: true`, and normalized `/notifications` click URLs to `/home`.
- **One-Tap Permission Prompt Banner (`src/components/common/PushPermissionBanner.tsx`)**:
  - Added a non-sticky Garden Campus `PushPermissionBanner` across Student, Teacher, and CR portals until `Notification.permission === 'granted'` and a Push subscription is registered (with session-scoped `Later` dismiss).
- **Courseware & Q&A Web Push Wiring (`src/lib/teacherService.ts`, `src/lib/coordinationService.ts`)**:
  - Triggered server Web Push fan-out on teacher courseware uploads (`material_uploaded`) and teacher replies in Coordination Hub (`coordination_reply`).

## [2.45.0] - 2026-11-26

### Added — Teacher Schedule Notifications (7:00 AM PKT & Every-Class T-30m), Top-Bar Bell Popover & One-Click CR/GR "Notify Teacher"

- **Teacher PKT Schedule Alert Engine (`src/lib/notificationPolicy.ts`, `src/server/scheduleNotificationHandler.ts`)**:
  - Added deterministic `evaluateTeacherScheduleAlertWindows` evaluating every published section schedule assigned to a teacher in `Asia/Karachi` (`PKT`): fires a minimal **7:00 AM PKT daily summary** strictly on teaching days (zero alerts on free or fully-cancelled days) and a **30-minute pre-class reminder before every non-cancelled class** (showing subject, section, start time, and room).
  - Extended `POST /api/notifications/scheduler/tick` to evaluate all active teachers alongside student sections idempotently, and added `POST /api/notifications/teacher-sync` for real-time portal sync.
- **Authoritative One-Click CR & GR "Notify Teacher" (`src/server/scheduleNotificationHandler.ts`, `src/lib/pwaNotificationService.ts`, `src/components/cr/CRNotifyTeacherView.tsx`, `src/components/cr/CRLayout.tsx`)**:
  - Added `POST /api/notifications/notify-teacher` enforcing active CR/GR RBAC and section scope, resolving the real assigned teacher UID and email from live schedules and `subjectTeacherAssignments` (eliminating client-side email guessing), enforcing a **5-minute (300s) server + UI countdown cooldown**, tagging `CR` vs `GR` sender attribution with full class details, and delivering unified `notifications` + Web Push + `teacherAlerts` arrival sync.
  - Upgraded CR Workspace and GR Portal "Notify Teacher" flows to one-click instant send with live 5-minute cooldown countdown timers and real delivery logs.
- **Teacher Portal Top-Bar Notification Bell Popover (`src/components/teacher/TeacherNotificationBellPopover.tsx`, `src/components/teacher/TeacherLayout.tsx`, `src/lib/teacherAlertService.ts`, `src/lib/classCancellationService.ts`)**:
  - Added an unread-badged top-bar notification bell popover styled with Garden Campus tokens (`#FFFDF9`, `#F8F0E5`, `#493222`, `#C84B31`, `#668064`), supporting mark-read, mark-all-read, quick jump to Today's Classes, inline Web Push opt-in, and synchronized CR/GR arrival banner + chime without duplicate alerts.
- **Security Rules & Automated Verification (`firestore.rules`, `src/lib/__tests__/teacherScheduleNotifications.test.ts`)**:
  - Expanded `notificationSchedulerLog` job types for `teacher_morning_summary` and `teacher_pre_30m_class` and added least-privilege rules for `teacherAlerts` and `teacherReminderCooldowns`.
  - Added automated unit/integration tests covering 7:00 AM teacher summaries, zero-class day silence, per-class T-30m alerts, cancelled class exclusion, multi-teacher tick idempotency, CR/GR one-click notify RBAC/cooldown/resolution, and Firestore rules contracts.

## [2.44.0] - 2026-11-26

### Added — Unified Minimal Notification System, PKT Schedule Reminders & Manual Cancellation Push

- **Minimal Information-First Notification Templates & PKT Window Engine (`src/lib/notificationPolicy.ts`)**:
  - Added deterministic `Asia/Karachi` (`PKT`) window evaluator (`evaluateSectionScheduleAlertWindows`) and compact templates across all academic events: 7:30 AM PKT daily schedule summary (class days only; sections with zero classes receive zero alerts), 30-minute first-active-class reminder (room & faculty name; skips cancelled slot 1 and promotes next active slot), cancellation/restoration/manual resend alerts, announcements, assignments, individual/quiz/physical marks, timetable updates, and attendance tasks/confirmations.
- **Automated Schedule & Unified Fan-Out Backend (`src/server/scheduleNotificationHandler.ts`, `src/server/pushNotificationHandler.ts`, `server.ts`)**:
  - Mounted `/api/notifications` (`/sync-schedule`, `/student-sync`, `/broadcast-event`, `/scheduler/tick`) plus optional background ticker (`adminDb`) and cron-secret protection (`NOTIFICATION_CRON_SECRET` in `.env.example`).
  - Added unified `fanOutNotificationsAndPush` writing deterministic `notifications/{docId}` records alongside Web Push dispatch and supporting `scheduleReminders` and `attendance` preference categories.
- **Teacher Manual Cancellation Resend & Live Web Push Telemetry (`src/server/classCancellationHandler.ts`, `src/lib/classCancellationPolicy.ts`, `src/lib/classCancellationService.ts`, `src/components/teacher/TeacherTodaysClassesView.tsx`)**:
  - Added `POST /api/class-cancellations/notify-manual` with optional custom note, GR recipient inclusion, live Web Push counts (`pushSentCount`, `pushStatus`, `manualAlertCount`), and a **"Push / Resend Alert"** modal in Teacher Today's Classes.
- **Full Academic Event Integration (`src/server/quizHandler.ts`, `src/server/smartAttendanceHandler.ts`, `src/lib/teacherService.ts`, `src/lib/scheduleService.ts`, `src/lib/announcementService.ts`, `src/lib/coordinationService.ts`)**:
  - Wired notifications for quiz assistant assignments, quiz finalization, attendance assistant delegations, per-student daily attendance confirmations (`present`/`absent`/`late`), assignments (`['student', 'cr', 'gr']`), private individual grades, physical assignment results, timetable updates, and Admin/Teacher/CR/GR announcements.
- **Student Notification Hub & Preferences UI (`src/App.tsx`, `src/components/screens/NotificationsScreen.tsx`, `src/components/common/PwaNotificationSetupCard.tsx`)**:
  - Added segmented category filters (`All`, `Schedule`, `Cancellations`, `Notices`, `Assignments`, `Marks`, `Attendance`, `Uploads`), quiet today PKT schedule status summary banner, real-time toast & foreground Service Worker alerts, and category preference toggles for Schedule Reminders and Attendance.
- **Security Rules & Blueprint (`firestore.rules`, `firebase-blueprint.json`)**:
  - Added least-privilege rules and blueprint schemas for `scheduleNotificationConfigs` and `notificationSchedulerLog`.

## [2.43.0] - 2026-11-26

### Added — Teacher Panel Gender Badges, Separated Boys/Girls Assignment Submissions & Dedicated GR Portal Branding

- **Reusable Gender Icon Badge & Partition Helper (`src/components/common/StudentGenderIcon.tsx`)**:
  - Added compact accessible blue Male (`♂`) and pink Female (`♀`) icon badges plus a pure `partitionRecordsByGender` helper for non-mixed student lists.
- **Teacher Students Directory & Gender-Agnostic Quiz Workspace (`src/components/teacher/TeacherStudentsView.tsx`, `src/components/teacher/TeacherQuizWorkspaceView.tsx`, `src/components/teacher/TeacherQuizzesView.tsx`, `src/components/teacher/TeacherLayout.tsx`, `src/server/quizHandler.ts`, `src/lib/quizPolicy.ts`)**:
  - Displayed all Male and Female students together with blue/pink gender icons and optional `All | Boys | Girls` filters.
  - Preserved full gender-agnostic Quiz Mark-Entry Assistant eligibility (Teachers can assign any enrolled Male or Female student, including CR or GR) and hydrated `gender` and `isGR` metadata across quiz API responses.
- **Strictly Separated Boys & Girls Assignment Submissions (`src/components/teacher/TeacherSubmissionsView.tsx`, `src/components/teacher/PhysicalAssignmentGradingView.tsx`)**:
  - Kept assignment publishing as a single shared assignment for the entire section while separating both online submissions and physical/hardcopy grading into dedicated **Boys** and **Girls** tabs so Male and Female student submissions are never mixed.
- **Dedicated "GR Portal" Branding (`src/components/common/Header.tsx`, `src/components/common/SideDrawer.tsx`, `src/components/common/StudentDesktopSidebar.tsx`, `src/components/screens/HomeScreen.tsx`, `src/components/screens/ProfileScreen.tsx`, `src/components/screens/UnavailablePortalScreen.tsx`, `src/components/cr/CRAccessGrantedModal.tsx`, `src/components/cr/CRLayout.tsx`, `src/components/cr/CRDashboardView.tsx`, `src/components/cr/CRSchedulePlannerView.tsx`, `src/components/cr/CRAssignAssistantModal.tsx`)**:
  - Updated all GR entry points, navigation controls, appointment dialogs, and workspace headers to display **"GR Portal"** exclusively instead of `"CR"` or `"GR Panel"` labels while preserving exact CR capability parity strictly scoped to girls.

## [2.42.0] - 2026-11-26

### Added — Girl Representative (GR) Role, Mandatory Student Gender Selection & Gender-Scoped CR/GR Workflow

- **Mandatory Student Gender Registration & Legacy Backfill (`src/components/screens/LoginScreen.tsx`, `src/lib/authService.ts`, `src/server/academicStructureHandler.ts`, `src/components/admin/UserManagementView.tsx`)**:
  - Added a required **Gender** dropdown strictly limited to **Male** and **Female** on student registration (blank default placeholder, validated client-side and server-side).
  - Preserved all existing registered students without a stored `gender` via deterministic read-time fallback to `'male'` plus a one-click Master Admin **"Assign Legacy Students as Male"** backfill endpoint (`POST /api/academic/admin/students/backfill-gender`) and guarded per-student gender editor (`PATCH /api/academic/admin/users/:uid/gender`, blocking conflicts with active CR/GR appointments via `409 ACTIVE_ROLE_GENDER_CONFLICT`).
  - Added a **Gender Filter** (`All`, `Male`, `Female`) and Male/Female badges to Admin User Management.
- **Gender-Segregated Admin CR & GR Governance (`src/components/admin/AdminLayout.tsx`, `src/components/admin/CRAssignmentsView.tsx`, `src/lib/academicStructurePolicy.ts`, `src/lib/academicStructureService.ts`, `firestore.rules`)**:
  - Added **Girl Representatives** directly beneath **Class Representatives** in the Master Admin sidebar.
  - Enforced zero gender mixing across both views and backend endpoints (`/cr/appoint`, `/cr/revoke`, `/gr/appoint`, `/gr/revoke`): CR management displays and appoints **Male students only** (`409 GENDER_MISMATCH_FOR_CR`), while GR management displays and appoints **Female students only** (`409 GENDER_MISMATCH_FOR_GR`).
  - Supported simultaneous Male CR and Female GR appointments per section, automatic role revocation on admin section transfers, and dedicated `grAssignments` Firestore collection with hardened security rules (`isActiveGR`, non-admin `gender` immutability).
- **Full CR & GR Dual-Experience Portal Parity (`src/App.tsx`, `src/components/cr/*`, `src/components/common/Header.tsx`, `src/components/common/SideDrawer.tsx`, `src/components/common/StudentDesktopSidebar.tsx`, `src/components/screens/HomeScreen.tsx`)**:
  - Active GRs retain full Student Portal access (`roles: ['student', 'gr']`) and switch seamlessly into the **GR Control Panel** without logging out, receiving exact feature parity with CRs (Attendance Marking, Roster, Weekly/Monthly Reports, Correction Modal, PDF Export, Timetable Management, Announcements, Profile, and Attendance Assistants).
- **Dual-Track Single-Daily Attendance & Gender-Scoped Attendance Assistants (`src/server/smartAttendanceHandler.ts`, `src/lib/attendanceService.ts`, `src/lib/smartAttendancePolicy.ts`, `src/lib/attendanceAssistantService.ts`, `src/components/screens/StudentAttendanceAssistantView.tsx`)**:
  - Preserved the single daily attendance document per section (`attendanceSessions/{classKey}_{YYYY-MM-DD}`) while adding atomic `maleTrack` (CR) and `femaleTrack` (GR) merging so CR marks Male students only and GR marks Female students only with zero cross-gender overwrites (`403 FORBIDDEN_GENDER_SCOPE`).
  - Enforced strict gender scoping for temporary Attendance Assistants: CR appoints **Male** assistants only and GR appoints **Female** assistants only (`403 ASSISTANT_GENDER_MISMATCH`), allowing both tracks to run concurrently on the same day.
- **Gender-Targeted Announcements & Push Notifications (`src/lib/announcementPolicy.ts`, `src/lib/announcementService.ts`, `src/server/pushNotificationHandler.ts`, `src/components/cr/CRAnnouncementsView.tsx`, `src/components/teacher/TeacherNoticesView.tsx`, `src/components/admin/AnnouncementsView.tsx`, `src/components/common/AnnouncementReadGateModal.tsx`, `src/components/screens/AllAnnouncementsScreen.tsx`)**:
  - Added Whole Section (default), **Boys Only**, and **Girls Only** audience targeting (`targetGender: 'all' | 'male' | 'female'`) for CR & GR announcements and Web Push fan-out.
  - Updated Teacher and Master Admin announcement composers and read-gate banners to support **CR & GR Only**, **CR Only**, and **GR Only** directives.
- **Automated Verification (`src/lib/__tests__/grGenderWorkflow.test.ts`)**:
  - Added end-to-end tests covering explicit gender validation & legacy-male backfill, Male-only CR / Female-only GR enforcement, active-role gender-change conflict protection, dual-track single-daily attendance merging, gender-scoped concurrent Attendance Assistants, gender-targeted announcements, and `firestore.rules` invariants.

## [2.41.0] - 2026-11-25

### Security, Reliability & Performance — Full 0–100 Pre-Launch Hardening

- **Authentication & Secret Hygiene (`src/components/screens/LoginScreen.tsx`, `.gitignore`)**:
  - Removed the hardcoded Master Admin password and fallback UID from client login code; Master Admin now authenticates strictly fail-closed via Firebase Authentication.
  - Permanently deleted the exposed unused `server-teacher-invitations.json` artifact and added `.gitignore` safeguards for private keys, service accounts, and local server JSON exports.
- **Firestore Security Rules Hardening (`firestore.rules`, `src/server/pushNotificationHandler.ts`)**:
  - Closed teacher self-escalation paths in both `users/{userId}` `create` and `update` rules by requiring proof-backed `subjectTeacherAssignments` verification for active teacher transitions.
  - Aligned `pushSubscriptions` payload (`endpoint` + `subscription.endpoint`) with Firestore rules so Student, CR, and Teacher push subscriptions save reliably.
  - Restricted overly broad permissions across `students`, `scheduleDrafts`, `scheduleHistory`, `subjectQuestions`/`replies`, `announcements`, `notices`, `documents`, `roleAuditLogs`, and `_health_checks`.
- **Backend API Hardening (`server.ts`, `src/lib/cloudinary.ts`, `src/lib/brandingService.ts`)**:
  - Added Firebase Bearer authentication, active-account verification, and strict MIME allowlisting to `POST /api/upload`; removed silent client `blob:` URL fallback on upload failure.
  - Added global iframe-compatible security headers (`X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`), scoped the `20mb` JSON limit exclusively to `/api/upload` (`1mb` default), added sliding-window rate limiting, removed noisy 404 `/api/branding` calls, and upgraded `express` to `4.22.3` + `body-parser` to `1.20.9`.
- **Bundle Splitting & Accessibility (`src/App.tsx`, `vite.config.ts`, `index.html`, `src/components/screens/AssignmentsScreen.tsx`)**:
  - Lazy-loaded `AdminLayout`, `TeacherLayout`, `CRLayout`, and secondary student views via `React.lazy`/`Suspense` with Vite vendor chunk splitting—reducing the main initial entry bundle from **5.8 MB** down to **643 KB** (~89% reduction).
  - Enabled accessible mobile pinch-to-zoom in `index.html` and replaced raw `window.open` with protocol-validated safe anchor links in `AssignmentsScreen.tsx`.
- **Verification (`src/lib/__tests__/preLaunchSecurityHardening.test.ts`)**:
  - Added regression tests covering auth hygiene, upload auth/MIME rejection, Firestore rule hardening, and accessibility constraints.

## [2.40.0] - 2026-11-25

### Added — Multi-Portal Live Announcements, Mandatory 7-Second Read-Gate Popup, Student Broadsheet Hub & PWA App Notification System

- **Strict Multi-Portal Authoring & Audience Targeting (`src/lib/announcementPolicy.ts`, `src/lib/announcementService.ts`, `src/lib/coordinationService.ts`, `src/lib/teacherService.ts`, `firestore.rules`)**:
  - Live announcements can only be created by **Master Admin**, **Teacher**, or **CR** (enforced across UI, policy, and hardened `firestore.rules`; regular students are strictly read-only).
  - **CR Portal (`src/components/cr/CRAnnouncementsView.tsx`, `src/components/cr/CRDashboardView.tsx`, `src/components/cr/CRLayout.tsx`)**: CRs publish live announcements pinned at the **TOP** (`pinPriority: 'cr_top'`) for their assigned class/section and view incoming Teacher/Admin CR directives.
  - **Teacher Portal (`src/components/teacher/TeacherNoticesView.tsx`, `src/components/common/CoordinationHubView.tsx`, `src/components/teacher/TeacherLayout.tsx`)**: Teachers select whether an announcement reaches **All Students (including CR)** (`students_and_cr`) or **CR Only** (`cr_only`, strictly hidden from regular non-CR students).
  - **Master Admin Portal (`src/components/admin/AnnouncementsView.tsx`, `src/components/admin/AdminLayout.tsx`)**: Multi-select target roles (**Students**, **CRs**, **Teachers**) combined with optional live-Firestore **Class** and dependent **Section** filters.
- **Mandatory 7-Second Read-Gate Live Popup (`src/components/common/AnnouncementReadGateModal.tsx`)**:
  - Mounted across Student Portal (`src/App.tsx`), CR Workspace (`src/components/cr/CRLayout.tsx`), and Teacher Portal (`src/components/teacher/TeacherLayout.tsx`) for all targeted live announcements.
  - Enforces a 7-second countdown timer below/on the OK button (locking OK, backdrop dismissal, and `Escape` until `0s`), delivers offline unread announcements **one by one in sequence, newest first**, and persists acknowledgements in Firestore `announcementAcknowledgements/{uid}_{announcementId}` plus `localStorage`.
- **Unique Student "All Announcements" Academic Broadsheet & CR Top Spotlight (`src/components/screens/AllAnnouncementsScreen.tsx`, `src/components/screens/HomeScreen.tsx`, `src/components/common/SideDrawer.tsx`, `src/components/common/StudentDesktopSidebar.tsx`, `src/lib/routeService.ts`)**:
  - Added dedicated **All Announcements** menu entry in the Student Hamburger Menu (`SideDrawer`) and Desktop Sidebar (`/announcements`), separate from **Notifications & Alerts** and **Coordination Hub & Q&A**.
  - Designed an academic broadsheet view (`design.md` parchment/ink tokens, `Cinzel` serif masthead) with CR Pinned Top Spotlight, **Recent (7 Days) vs All**, source origin filters (`All`, `From CR`, `From Teachers`, `From Admin`, `Unread`), search, and clear attribution (`Announced by <Name> · <Role> · <Subject/Section>`).
  - Elevated CR announcements to the top of `HomeScreen.tsx` Latest Announcements with a direct link to All Announcements.
- **PWA Install & App Notification System (`src/lib/pwaNotificationService.ts`, `src/server/pushNotificationHandler.ts`, `server.ts`, `public/sw.js`, `src/components/common/PwaNotificationSetupCard.tsx`, `src/components/screens/NotificationsScreen.tsx`, `src/components/screens/ProfileScreen.tsx`, `src/components/teacher/TeacherProfileView.tsx`, `src/components/cr/CRProfileView.tsx`)**:
  - Added `/api/push/*` Web Push endpoints (`web-push`), Service Worker `push` & `notificationclick` handlers (`awkum-classhub-cache-v4`), and foreground SW notifications for **Announcements**, **Class Cancellations / Restorations**, **New Assignments**, and **Published Marks** (physical finalization, online grading, and quiz finalization).
  - Placed PWA install and OS notification controls **exclusively inside the Notifications tab and Profile Settings** (removed standalone PWA install button from `SideDrawer.tsx`).
- **Automated Verification (`src/lib/__tests__/announcementsAndPwaNotifications.test.ts`)**:
  - Added unit tests covering authoring RBAC, CR top pinning, offline newest-first sequential queue, 7-second read-gate countdown math, Teacher CR-only isolation, Admin multi-role + section scoping, PWA category filtering, and exclusive UI placement enforcement.

## [2.39.0] - 2026-11-24

### Added — Teacher Assignment Submission Control, Physical Copy Grading with Auto-Zero Finalization & Official PDF/PNG Exports

- **Submission Mode Control & Guarded Switching (`src/lib/assignmentSubmissionPolicy.ts`, `src/lib/teacherService.ts`, `src/components/teacher/TeacherAssignmentsView.tsx`, `src/components/teacher/TeacherSubmissionsView.tsx`, `src/components/teacher/TeacherLayout.tsx`)**:
  - Teachers can now choose between **Allow Online Submissions** (`submissionMode: 'online'`, `allowOnlineSubmission: true`) and **Physical / Hardcopy Only** (`submissionMode: 'physical'`, `allowOnlineSubmission: false`, with optional hand-in instructions) when creating an assignment, synced with a live Student View preview.
  - Added guarded post-creation mode switching (`updateAssignmentSubmissionMode`) that allows switching between Online and Physical mode only while zero online submissions exist and before physical results are finalized, verified against live Firestore records.
  - Kept `TeacherSubmissionsView` synchronized with live Firestore updates via `liveSelectedAssignment` in `TeacherLayout.tsx`.
- **Teacher Physical Copy Grading Sheet & Auto-Zero Finalization (`src/components/teacher/PhysicalAssignmentGradingView.tsx`, `src/lib/teacherService.ts`)**:
  - Added a dedicated keyboard-friendly marks-only grading sheet (`Enter` advances to the next student) with real-time KPI summary cards (`Enrolled`, `Submitted`, `Unmarked / Auto-Zero`, `Class Avg`), student search, `All / Marked / Unmarked` filter tabs, and honest empty states when no students are enrolled.
  - Entering valid numeric marks (`0` to `totalMarks`) records a student as Physically Submitted & Graded; teachers can save draft progress (`publishedToStudent: false`) without triggering auto-zeroes.
  - Clicking **Finalize & Publish Results** opens a confirmation summary and atomically marks all remaining unmarked eligible students with `0 / totalMarks` (`status: 'not_submitted_zero'`, `autoZeroed: true`, `submittedPhysically: false`), publishes all marks (`publishedToStudent: true`) to the Student Portal, and preserves post-finalization mark edits.
- **Official PDF & High-DPI PNG Results Exports (`src/lib/pdfReportService.ts`, `src/lib/assignmentPngExportService.ts`, `src/components/teacher/TeacherSubmissionsView.tsx`)**:
  - Enhanced A4 PDF export (`generateAssignmentReportPDF`) for physical assignments with mode/status metadata, `ELIGIBLE / SUBMITTED / AUTO-ZERO (0) / PENDING / AVG SCORE / HIGHEST` metrics, and Roll-Number sorted roster tables.
  - Added zero-dependency 2x high-DPI Canvas 2D PNG results sheet generator (`generateAssignmentReportPNG`, `downloadAssignmentReportPNG`) with an in-app Preview modal and direct download in AWKUM ClassHub styling.
- **Student Portal Enforcement, Marks Visibility & Hardened Security Rules (`src/components/common/AssignmentDetailModal.tsx`, `src/components/screens/AssignmentsScreen.tsx`, `src/components/screens/SubjectDetailView.tsx`, `src/App.tsx`, `firestore.rules`)**:
  - Completely disabled online submission forms, file uploads, and submit buttons on physical assignments across the Student Portal and `App.tsx`, displaying hardcopy hand-in instructions and an awaiting-evaluation notice before finalization.
  - Kept draft teacher marks hidden until finalization; once published, students view their finalized marks (`X / Total` or `0 / Total · Not Submitted`) and receive an in-app notification.
  - Hardened `firestore.rules` `/submissions/{submissionId}` with `assignmentAllowsOnlineSubmission(assignmentId)` so unauthorized student online submissions to physical assignments and client-side grade tampering are rejected at the database layer.
- **Automated Verification (`src/lib/__tests__/physicalAssignmentWorkflow.test.ts`)**:
  - Added 7 unit tests covering legacy online defaults, mode-switch lock enforcement, marks validation, draft non-zeroing, auto-zero vs explicit `0` on finalization, Student Portal draft hiding vs published visibility, and deterministic physical submission document IDs.

## [2.38.0] - 2026-11-24

### Added — Teacher Class Cancellation, Controlled Restoration & Real-Time Student Notification System

- **Shared Policy & Server-Authoritative Backend (`src/lib/classCancellationPolicy.ts`, `src/server/classCancellationHandler.ts`, `server.ts`, `src/lib/classCancellationService.ts`)**:
  - Mounted `/api/class-cancellations/*` (`teacher/today`, `occurrence/:exceptionId`, `cancel`, `restore`, `outbox/:eventId/retry`, `history`, `student/today`) with `Asia/Karachi` server-authoritative lifecycle evaluation, strict active `subjectTeacherAssignments` ownership checks, and section-subject isolation.
  - Implemented transactional, idempotent single-occurrence cancellations stored in `classScheduleExceptions/{exceptionId}` and mirrored into `scheduleOverrides/{exceptionId}` without mutating recurring `schedules/*` templates.
  - Implemented outbox-backed (`notificationOutbox/{eventId}`), chunked, UID-deduplicated in-app student/CR notification fan-out (`notifications/{clsnotif_...}`) with retry support so notification failures never roll back a committed cancellation.
  - Reconciled Smart Live Attendance (`src/server/smartAttendanceHandler.ts`, `src/lib/scheduleEngine.ts`): cancelled classes never open live attendance or `previous_class_pending`, finalized session attendance blocks ordinary teacher cancellation (`409 ATTENDANCE_ALREADY_FINALIZED`), unrelated section daily attendance is preserved untouched, active occurrence-bound temporary assistant tasks are safely revoked while preserving saved entries, and restored overrides (`type: 'restored'`) cleanly resume active scheduling.
- **Teacher Portal "Today's Classes" & Real-Time Student Sync (`src/components/teacher/TeacherTodaysClassesView.tsx`, `src/components/teacher/TeacherLayout.tsx`, `src/components/teacher/TeacherDashboardView.tsx`, `src/App.tsx`, `src/components/screens/HomeScreen.tsx`, `src/components/screens/ScheduleScreen.tsx`, `src/components/screens/NotificationsScreen.tsx`)**:
  - Added **Today's Classes** to the Teacher Portal navigation drawer and Dashboard header showing all of the teacher's scheduled occurrences across every active class/section assignment with explicit confirmation dialog (enrolled student count, optional reason/note, attendance warning), controlled **Restore Class** before scheduled end time, outbox retry button, and today's audit trail.
  - Added real-time Firestore `notifications` listener in `App.tsx` with live toast alerts and persistent read-state sync, updated `HomeScreen.tsx` & `ScheduleScreen.tsx` to display `Cancelled` status cleanly while preserving teacher avatar/identity, hide reminders on cancelled slots, promote the next valid class via Smart Next Class, and show accurate `No Upcoming Classes` messaging when all classes are cancelled.
- **Hardened Firestore Security Rules & Blueprint (`firestore.rules`, `firebase-blueprint.json`)**:
  - Hardened `scheduleOverrides` (restricting writes to Admin/Active CR/Active Teacher) and `notifications` (least-privilege recipient read/read-state updates) and added least-privilege rules and blueprint schemas for `classScheduleExceptions` and `notificationOutbox`.
- **Automated Verification (`src/lib/__tests__/classCancellation.test.ts`)**:
  - Added 12 end-to-end tests covering Tests A–P (multi-class/section aggregation, single-occurrence cancellation, recurring timetable preservation, UID-deduplicated section notifications, Student live/next-class transitions, multi-section identical subject isolation, RBAC rejection, idempotency, Smart Live Attendance & assistant task reconciliation, restore before/after end time, 130-student chunked fan-out, failure/retry recovery, and completed/past occurrence guards).

## [2.37.0] - 2026-11-24

### Added & Hardened — Class-Wise & Section-Wise Teacher Assignment Workflow

- **Hierarchical Admin Workflow (`src/components/admin/TeacherAssignmentsView.tsx`, `src/components/admin/OfferingInvitationPanel.tsx`, `src/components/admin/TeacherProfileDrawerModal.tsx`)**:
  - Replaced the flat subject list with three dependent live-Firestore selection fields matching Subjects Management: **Step 1: Select Class → Step 2: Select Section → Step 3: Select Subject** bound strictly by canonical `sectionSubjectOfferingId` (auto-clearing dependent selections on parent change and supporting zero hardcoded entities).
  - Added academic context breadcrumbs (`Class → Section → Subject`), a section offerings quick-scan strip, and deterministic badges across all 6 required lifecycle states (`Invitation Generated`, `Awaiting Registration`, `Teacher Assigned`, `Invitation Expired`, `Invitation Revoked`, `Assignment Revoked`).
  - Added authoritative post-redemption Assigned Teacher Information cards showing full name, registered Gmail, WhatsApp/contact number, assignment status, assigned date, and academic binding, alongside **View Teacher Profile**, **Copy Contact Number**, **Copy / Share Credentials** (Web Share API + WhatsApp share link), **Regenerate / Revoke Unused Invitation**, and scoped **Revoke Teacher Assignment**.
- **Backend Offering Ownership, WhatsApp Persistence & Lifecycle Integrity (`src/server/teacherInvitationHandler.ts`, `src/lib/teacherInvitationService.ts`, `src/lib/multiSubjectTeachingPolicy.ts`, `src/data/adminData.ts`, `firestore.rules`)**:
  - Persisted canonical `sectionSubjectOfferingId` and `teacherWhatsappNumber` / `whatsappNumber` across `subjectInvitations`, `subjectTeacherAssignments`, `subjects`, `users`, and `invitationRedemptions`.
  - Enforced offering-ownership validation (`409 OFFERING_SCOPE_MISMATCH`) across `/create`, `/verify`, `/reserve`, and transactional redemption endpoints, added `revokePreviousUnused` support for credential regeneration, and protected claimed invitations (`409 INVITATION_ALREADY_CLAIMED`) so revoking an invitation never revokes an active assignment.
  - Tightened `firestore.rules` on `subjectTeacherAssignments` creation to verify `sectionSubjectOfferingId == subjectId` when supplied.
- **Automated Verification (`src/lib/__tests__/classSectionTeacherAssignment.test.ts`)**:
  - Added end-to-end backend, policy, and rules tests verifying BSSE Section A vs Section B independent `PF100` credentials, WhatsApp persistence, cross-section spoofing rejection, reservation-to-verification activation, 6-state lifecycle derivation, and single-offering revocation isolation.

## [2.36.0] - 2026-11-24

### Fixed & Added — Safe Dependency-Aware Legacy Subject Removal & Archiving in Faculty Subject Invitations
- **Root-Cause Trace & Safe Removal Backend (`src/server/academicDeletionHandler.ts`, `src/lib/academicDeletionService.ts`)**:
  - Traced the two pre-migration legacy subject records (`subjects/subj_pf100_1794972358607` — `PF (PF100)` and `subjects/subj_eng1000_1794809922869` — `ENGLISH (ENG1000)`, both with `assignedClass: null` and active unclaimed invitations `PF10-5AW8WZ` / `ENG1-EK6FK9`) that were hidden from class-wise Subjects Management but remained visible in Faculty Subject Invitations with no removal control.
  - Added Master Admin-only endpoint `POST /api/admin/academic/safe-remove-subject` and expanded `POST /api/admin/academic/audit-subject` to inspect active teacher assignments, claimed/unclaimed invitations, historical assignments, revocations, redemptions, quizzes, attendance sessions, materials, tasks, notices, announcements, and schedules without cross-matching class-scoped Section Subject Offerings (`off_*`).
  - Enforced server-side safety invariants: blocks with `409 ACTIVE_TEACHER_ASSIGNED` while an active teacher is assigned, enforces non-destructive archiving (revoking active unclaimed invitations and stamping `status: 'Archived'`, `offeringStatus: 'archived'`, `isArchived: true`, `isActive: false`) whenever any invitation or historical dependency exists (`409 DEPENDENCIES_EXIST` if destructive delete is requested), and permits single-document deletion only when zero dependencies and zero invitations exist.
- **Firestore Security Rules & Archive Filtering (`firestore.rules`, `src/lib/subjectService.ts`, `src/lib/teacherInvitationService.ts`, `src/server/teacherInvitationHandler.ts`)**:
  - Tightened non-admin write rules on `subjects`, `subjectInvitations`, and `subjectTeacherAssignments` in `firestore.rules` to reject claims or mutations targeting any archived subject (`isArchived == true`, `offeringStatus == 'archived'`, or `status == 'Archived'`).
  - Unified `isArchivedSubjectRecord` across client and server listeners so archived subjects are immediately excluded from active Faculty Subject Invitations and selectable subject lists.
- **Admin Portal UI (`src/components/admin/TeacherAssignmentsView.tsx`)**:
  - Added individual **Delete / Archive** subject controls on both Step 1 subject cards and the Step 2 subject header banner, clear `Legacy · No Class` identification badges for pre-migration records, and a live Firestore dependency-audit confirmation modal.
- **Automated Verification (`src/lib/__tests__/academicDeletion.test.ts`)**:
  - Added end-to-end integration and RBAC tests covering legacy `PF (PF100)` and `ENGLISH (ENG1000)` auditing, invitation revocation, non-destructive archiving, active-teacher blocking, zero-dependency clean deletion, and complete isolation of class-wise Section Subject Offerings (`off_bsse_fall_2026_1a_pf100`, `off_bsse_fall_2026_2b_pf1`).

## [2.35.0] - 2026-11-23

### Added — Smart Live Attendance, Temporary Assistant Delegation & Trusted Teacher WhatsApp Sharing
- **Shared Domain Policy & Asia/Karachi Timetable Evaluator (`src/lib/smartAttendancePolicy.ts`)**:
  - Implemented deterministic daily whole-section IDs, `Asia/Karachi` live timetable window evaluation (`before_class`, `live_class`, `previous_class_pending`, `schedule_conflict`, `completed`, `expired`, `no_classes`), configurable daily cutoff (`default 23:59 PKT`), Pakistani WhatsApp number normalization (`03XX` / `+92` / `0092` -> `+923XXXXXXXXX`), unmarked-preserving counts, and dynamic institutional WhatsApp message formatting.
- **Authoritative Backend Router & Hardened Security Rules (`src/server/smartAttendanceHandler.ts`, `server.ts`, `firestore.rules`, `firestore.indexes.json`)**:
  - Mounted `/api/attendance/*` with 16 authenticated endpoints covering live context, section-scoped eligible assistants (normal students and co-CRs), mandatory physical presence attestation, single-active-assistant assignment/atomic replacement/revocation preserving saved entries, draft saving with own-row lock (`SELF_MARKING_FORBIDDEN`) and unmarked preservation, idempotent submit-to-CR, CR review & explicit unmarked resolution before official confirmation, Previous Class Attendance recovery, server-side scheduled teacher WhatsApp target resolution, truthful share lifecycle logging, and cutoff expiration.
  - Tightened `attendanceSessions` rules in `firestore.rules` (removing open `isSignedIn()` writes) and added least-privilege rules + composite indexes for `attendanceAssistantTasks`, `attendanceShareHistory`, and append-only `attendanceAudit`.
- **CR, Student Portal & Paginated PNG/WhatsApp UI (`src/components/cr/CRAssignAssistantModal.tsx`, `src/components/cr/CRSmartAttendanceReviewCard.tsx`, `src/components/cr/CRLayout.tsx`, `src/components/cr/CRSideDrawer.tsx`, `src/components/screens/StudentAttendanceAssistantView.tsx`, `src/components/common/SideDrawer.tsx`, `src/components/common/StudentDesktopSidebar.tsx`, `src/App.tsx`, `src/lib/attendanceAssistantService.ts`, `src/lib/attendanceImageService.ts`)**:
  - Wired temporary `Attendance Assistant` navigation item (`ClipboardCheck`) into both mobile `SideDrawer` and desktop `StudentDesktopSidebar`, strictly visible only while an unexpired active task exists.
  - Replaced legacy modal/alert dialogs with AWKUM-styled in-app physical presence confirmation, revoke/replace dialogs, explicit unmarked-student resolution modals, and paginated PNG reports (`<= 40` students/page) with Web Share API + `wa.me` fallback and truthful `"Confirm Sent on WhatsApp"` status tracking.
- **Automated Verification (`src/lib/__tests__/attendanceAssistant.test.ts`)**:
  - Added 10 comprehensive unit, HTTP end-to-end backend, authorization, revocation/replacement, cutoff expiry, and static `firestore.rules` audit tests (10/10 passing alongside 26/26 existing regression tests).

## [2.34.0] - 2026-11-22

### Added — Revoked Teacher Subject Reactivation & Active-Teacher Conflict Guard
- **Atomic Master Admin Reactivation Endpoint & Security Rules (`src/server/teacherInvitationHandler.ts`, `src/lib/subjectService.ts`, `src/data/adminData.ts`, `firestore.rules`)**:
  - Added `POST /api/admin/reactivate-subject-assignment` executing an atomic Firestore transaction that enforces an active-teacher conflict guard (`409 ACTIVE_TEACHER_EXISTS` naming the occupying instructor until manually revoked), restores **only** the selected `subjectTeacherAssignments` record (supporting legacy history-only revocations too), re-links `subjects/{subjectId}`, restores Teacher Portal access (`teacherStatus: 'active'`, `subjectAccessStatus: 'active'`) across `users`, `teacherProfiles`, and `teacherAssignments` while leaving other revoked subjects untouched, stamps `lastReactivated*` focus pointers, preserves immutable `subjectRevocationHistory`, and logs `TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED` in `auditLogs` and `roleAuditLogs`.
  - Protected `lastReactivatedAssignmentId`, `lastReactivatedSubjectId`, `lastReactivatedSubjectName`, and `lastReactivatedAt` on `users/{userId}` against non-admin self-modification in `firestore.rules`.
- **Admin Portal Entry Points & Shared Conflict-Guarded Modal (`src/components/admin/ReactivateTeacherModal.tsx`, `src/components/admin/SubjectsManagementView.tsx`, `src/components/admin/TeacherAssignmentsView.tsx`, `src/components/admin/PanelAccessManagementView.tsx`, `src/lib/multiSubjectTeachingPolicy.ts`)**:
  - Exposed teacher reactivation across all three Master Admin surfaces: **Subject Cards** (both Subjects Management and Faculty Subject Invitations), **Subject Revocation History** (Assignment History modal & Step 2 Subject Faculty & Revocation History), and **Panel Access Management** (per-user Revoked Subject Assignments list).
  - Enforced warning-only blocking in `ReactivateTeacherModal` whenever an active teacher already manages the target subject, clearly naming the active instructor until manually revoked, and allowing selection of any previously revoked teacher when vacant.
- **Immediate Teacher Portal Redirection (`src/App.tsx`, `src/lib/authService.ts`, `src/contexts/TeacherSubjectContext.tsx`, `src/components/teacher/TeacherLayout.tsx`)**:
  - Cleared `TeacherAccessRevokedScreen` live upon reactivation and applied one-time `lastReactivatedAt`-gated subject focus in `TeacherSubjectContext` + dashboard redirect in `TeacherLayout` for both active sessions and fresh logins without overriding future manual subject switches.
- **Automated Verification (`src/lib/__tests__/teacherReactivation.test.ts`)**:
  - Added unit and end-to-end transactional tests covering pure conflict/candidate/focus policies, `409 ACTIVE_TEACHER_EXISTS` blocking, manual-revoke-then-reactivate of any revoked teacher, single-subject restoration for multi-subject revoked teachers, legacy history-only reactivation, suspended-account & non-admin RBAC rejections, and `firestore.rules` field protection.

## [2.33.0] - 2026-11-22

### Fixed — Quiz Portal 403 Permission Errors (Teacher Quiz List & Assistant Mark Submission)
- **Scoped Firestore `:runQuery` Queries Instead of Unfiltered Collection Lists (`server.ts`, `src/server/teacherInvitationHandler.ts`, `src/server/quizHandler.ts`)**:
  - Added `queryDocs` (Firestore REST `:runQuery` & Admin SDK `.where()`) to `TeacherInvitationDbAdapter` / `TeacherInvitationTxContext` so `GET /api/quizzes` queries `quizzes` filtered by `createdByTeacherUid == caller.uid`, `GET /api/quizzes/student/active-tasks` queries `quizMarkEntryTasks` filtered by `helperUid == caller.uid`, and `resolveActiveTeacherAssignments` queries `subjectTeacherAssignments` filtered by `teacherUid == caller.uid` instead of issuing unfiltered `listDocs` calls that violated least-privilege `firestore.rules` (`403 PERMISSION_DENIED`).
  - Updated `quizzes` and `quizMarkEntryTasks` `allow list:` rules in `firestore.rules` to use direct field comparisons (`resource.data.createdByTeacherUid == request.auth.uid`, `resource.data.teacherUid == request.auth.uid`, `resource.data.helperUid == request.auth.uid`) for strict Firestore static query analyzer compatibility while keeping RBAC unchanged.
  - Bound client real-time subscriptions (`subscribeToTeacherQuizzes`, `subscribeToStudentActiveQuizTasks` in `src/lib/quizService.ts`) to `auth?.currentUser?.uid` when signed in and added non-destructive `onError` handling in `TeacherQuizzesView.tsx`.
- **Atomic REST `documents:commit` Transactions & Field-Masked `patchDoc` Writes (`server.ts`, `src/server/quizHandler.ts`)**:
  - Upgraded the Firestore REST `runTransaction` implementation in `server.ts` from immediate sequential HTTP writes to staged, coalesced atomic `POST .../documents:commit` batches (chunked safely at 480 writes for massive rosters so tail state-transition writes always land atomically).
  - Stripped synthetic `decodeFirestoreDoc`-injected `id` fields from hydrated `QuizStudentResult` rows and switched `assistant-marks`, `assistant-submit`, `teacher-marks`, `assistant` assign/revoke, and `expireStaleTaskIfNeeded` to use field-masked `patchDoc` (`updateMask.fieldPaths`) containing only rule-permitted keys, eliminating `affectedKeys().hasOnly(...)` 403 rejections and solving the `assistant-submit` sequence bug where marking `quizMarkEntryTasks` `'submitted'` prior to `quizzes` update invalidated `isActiveQuizHelperForQuiz(quizId)`.
  - Added sanitized server error mapping (`respondQuizRouteError`) preserving HTTP `403` codes and structured safe diagnostics without leaking credentials or tokens.
- **Automated Verification (`src/lib/__tests__/quizManagement.test.ts`)**:
  - Added **Test T** exercising `createServerApp()` with NO `quizDbOverride` against the real REST adapter and an in-process `firestore.rules` simulator blocking unfiltered `list` queries, extraneous `id` keys, and post-commit `isActiveQuizHelperForQuiz` violations.

## [2.32.0] - 2026-11-22

### Fixed & Enhanced — Multi-Subject Teacher Admin Panel Visibility & Strict Class/Section Isolation
- **Reliable 1st/2nd/3rd+ Subject Registration & Security Rules (`src/lib/teacherInvitationService.ts`, `src/server/teacherInvitationHandler.ts`, `src/components/screens/LoginScreen.tsx`, `firestore.rules`)**:
  - Hardened both repeat subject registration paths—inside the Teacher Portal ("Join Another Subject") and via the Login/Registration screen for already-verified faculty—to atomically create `subjectTeacherAssignments`, append scope arrays on `users/{uid}` and `teacherAssignments`, and update the target `subjects/{subjectId}` offering without silently swallowing fallback write errors.
  - Updated `firestore.rules` with case-insensitive `.lower()` email comparisons on `teacherAssignments`, `subjectTeacherAssignments`, and `subjects`, and proof-backed `getAfter(.../subjectTeacherAssignments/...)` repeat-assignment checks under strict least-privilege RBAC.
- **Reconciled Admin Panel Multi-Subject Visibility & Faculty Summary (`src/lib/subjectService.ts`, `src/lib/multiSubjectTeachingPolicy.ts`, `src/components/admin/SubjectsManagementView.tsx`, `src/components/admin/TeacherAssignmentsView.tsx`, `src/components/admin/UserManagementView.tsx`)**:
  - Added `subscribeToAllActiveSubjectAssignments`, `reconcileSubjectsWithActiveAssignments`, and `buildTeacherWorkloadSummaries` so every subject card always displays its managing teacher's details and multi-subject load indicator (self-healing even if a denormalized subject field was out of sync).
  - Added **Faculty Summary** / **By Teacher** overview modes across Subject Management and Faculty Subject Invitations plus readable multi-subject class/section badges in User Management.
- **Strict Class/Section Content Isolation & Active Publishing Badges (`src/lib/teacherService.ts`, `src/lib/coordinationService.ts`, `src/components/teacher/TeacherLayout.tsx`, `src/components/teacher/TeacherDocumentsView.tsx`, `src/components/teacher/TeacherAssignmentsView.tsx`, `src/components/teacher/TeacherNoticesView.tsx`, `src/components/common/CoordinationHubView.tsx`, `src/App.tsx`, `src/components/screens/ClassesScreen.tsx`, `src/components/screens/SubjectDetailView.tsx`, `src/components/screens/AssignmentsScreen.tsx`)**:
  - Removed the hardcoded `'BSSE 1A'` assignment fallback, eliminated `undefined` Firestore write fields, and stamped canonical `classId`, `className`, `sectionId`, `sectionName`, `subjectCode`, and `assignmentId` metadata on every teacher document, assignment, and announcement.
  - Added explicit active Class & Section target badges to every teacher publishing form before submission.
  - Enforced strict offering/section matching (`isScopedContentMatch`, `doesStudentContentBelongToSection`, `doesStudentContentMatchSubject`) across Teacher Portal and Student Portal so identical course codes/names across different sections never leak content.
- **Automated Verification (`src/lib/__tests__/multiSubjectTeaching.test.ts`)**:
  - Added end-to-end regression tests for 1st/2nd/3rd subject claiming via both registration and in-portal flows, self-healing Admin Panel reconciliation and teacher workload aggregation, and strict Section A vs Section B isolation for identical subjects.

## [2.31.0] - 2026-11-21

### Fixed & Enhanced — CR Weekly Schedule Permanent Deletion, Immediate Student Sync & Clear Day
- **Authoritative Schedule Deletion & Live Student Sync (`src/lib/scheduleService.ts`)**:
  - Added `deleteScheduleEntries` (with testable `buildScheduleEntriesDeletionExecutor`, `applyScheduleEntriesDeletion`, and `resolveInitialWorkingSchedule`) to permanently remove deleted period(s) from `scheduleDrafts`, selectively prune those deleted entry IDs from the live published `schedules` document (without leaking unrelated unpublished draft classes), archive a new `scheduleHistory` version, automatically delete linked date exceptions in `scheduleOverrides`, and record an audit log.
  - Fixed `publishSchedule` to mirror `items` and `activeDays` back into `scheduleDrafts` and normalized weekday codes across all schedule reads/writes.
  - Preserved intentionally empty existing drafts (`items: []`) so deleting the last class never reactivates classes from an older published schedule on reload.
- **CR Schedule Planner Confirmation & Clear Day UX (`src/components/cr/CRSchedulePlannerView.tsx`)**:
  - Added confirmation-gated single-class deletion and **Clear Day** removal modals with live-sync & linked-exception impact summaries, in-flight loading locks, and inline error reporting (never showing false success toasts before Firestore confirmation).
  - Normalized weekday selection and comparisons (`selectedDay` initialized to canonical `'mon'`), enabled publishing when unpublished changes exist (including emptied schedules), and replaced `window.confirm` on version restore with an in-app confirmation modal.
- **Student Schedule Synchronization (`src/components/screens/ScheduleScreen.tsx`, `src/App.tsx`)**:
  - Treated any present `publishedSchedule` (including `items: []`) as authoritative rather than falling back to stale legacy items, normalized weekday matching, and cleared `publishedScheduleItems` when a published schedule clears online.
- **Automated Verification (`src/lib/__tests__/scheduleDeletion.test.ts`)**:
  - Added regression tests covering empty-draft non-reactivation, selective live-schedule pruning without leaking unpublished drafts, last-class deletion, Clear Day, linked override cleanup, Firestore permission failure handling, and UI/student sync contracts.

## [2.30.0] - 2026-11-21

### Added — Service Worker IndexedDB Offline Layer (Weekly Schedule & Latest Announcements)
- **Service Worker IndexedDB Persistence (`public/sw.js`, `public/manifest.json`)**:
  - Added `awkum-classhub-offline-db` (v1) inside `public/sw.js` with `weeklySchedules`, `announcements`, and `offlineMeta` object stores, `MessageChannel` RPC handlers, and `/__sw_cache__/weekly-schedule` & `/__sw_cache__/announcements` offline fetch endpoints.
  - Fixed offline navigation fallback (`caches.match('/index.html')` fallback chain) and set `"purpose": "maskable"` on `pwa-maskable-512x512.png`.
- **Client Cache Bridge, Connectivity Hook & Offline UI (`src/lib/offlineCacheService.ts`, `src/hooks/useOnlineStatus.ts`, `src/components/common/OfflineBanner.tsx`, `src/lib/scheduleService.ts`, `src/App.tsx`, `src/components/screens/HomeScreen.tsx`, `src/components/screens/ScheduleScreen.tsx`)**:
  - Hydrates cached Weekly Schedule (including date overrides) and Latest Announcements immediately on load/refresh and writes through live Firestore updates to the Service Worker IndexedDB layer.
  - Prevents offline Firestore listener errors from clearing hydrated schedule state, restores read-only Student display continuity on offline page refresh (re-verifying live on reconnect without elevating privileges), and purges all IndexedDB stores on logout.
  - Enhanced HomeScreen **Latest Announcements** card (up to 3 notices) and ScheduleScreen validity badge with subtle offline saved timestamps shown only while offline.
- **Automated Verification (`src/lib/__tests__/offlineSwCache.test.ts`)**:
  - Added sandboxed `public/sw.js` + IndexedDB persistence, offline refresh, virtual fetch endpoint, student/section scope isolation, and logout cleanup tests.

## [2.29.0] - 2026-11-21

### Fixed & Enhanced — Teacher Invitation Onboarding, Duplicate & Conflict Guards, Section-Subject Offerings & Authoritative Academic Identity
- **Teacher Invitation Registration & Zero-Student-Fallback Activation (`teacherInvitationHandler.ts`, `teacherInvitationService.ts`, `authService.ts`, `LoginScreen.tsx`, `EmailVerificationPendingScreen.tsx`, `App.tsx`, `firestore.rules`, `adminData.ts`)**:
  - Replaced premature unverified direct claiming and broken Student auto-provisioning (`26SE####`) with transactional `POST /api/teacher-invitations/reserve` (`teacherStatus: 'registration_pending_verification'`, `pendingInvitationId`, 30-minute `reservedExpiresAt` TTL) followed by verified `POST /api/teacher-invitations/complete-registration` (`emailVerified === true` + forced `getIdToken(true)` refresh).
  - Guarded `App.tsx` `onAuthStateChanged` with `setAuthOnboardingInProgress` / `isAuthOnboardingInProgress` to prevent login/registration listener races, surfaced pending teacher context on `EmailVerificationPendingScreen.tsx`, displayed full verified Target Offering Card (`Class`, `Section`, `Institution`, `Subject Code — Name`) on `LoginScreen.tsx`, and added proof-backed `firestore.rules` activation bounds.
- **Duplicate Class/Section Prevention & Central Subject Catalogue Conflict Guard (`academicStructurePolicy.ts`, `academicStructureHandler.ts`, `AcademicStructureView.tsx`)**:
  - Added Unicode NFC normalization (`normalizeAcademicText`), canonical ID transaction locks, archived-restore duplicate validation on `POST /admin/classes/:classId/status` and `POST /admin/sections/:sectionId/status`, and visible inline `classModalError` / `sectionModalError` validation banners inside Create/Edit modals.
  - Added `classifyCatalogSubjectConflict` in `POST /admin/offerings`: creating the same `subjectCode` + normalized `subjectName` across multiple sections (`BSSE A`, `BSSE B`, `BSCS A`) seamlessly reuses the Central Catalogue entry with independent offerings and unique invitations, while rejecting code/name mismatches (`409 CATALOG_CODE_CONFLICT` / `409 CATALOG_NAME_CONFLICT`) rather than silently merging.
- **Authoritative Academic Identity Across Student, CR & Teacher Portals (`HomeScreen.tsx`, `CRAssignmentsView.tsx`, `CRAccessGrantedModal.tsx`, `CRLayout.tsx`, `CRDashboardView.tsx`, `TeacherLayout.tsx`, `TeacherDashboardView.tsx`, `App.tsx`)**:
  - Added **My Academic Information** card on `HomeScreen.tsx` rendering authoritative `Class / Program`, `Section`, `Academic Session`, and `Enrollment Status` while removing hardcoded `'Fall 2026'`, `'BSCS 3A'`, and `'BSSE 1A'` fallbacks.
  - Added backend-confirmed **"CR Successfully Assigned"** card in `CRAssignmentsView.tsx` and explicit `Class` + `Section` scope badges in `CRAccessGrantedModal.tsx`, `CRLayout.tsx`, and `CRDashboardView.tsx`.
  - Standardized `Subject Code — Subject Name` and `Class · Section` (+ `Academic Session`) formatting across `TeacherLayout.tsx` and `TeacherDashboardView.tsx`, clearing transient section arrays (`assignments`, `documents`, `notices`, `roster`) immediately on subject switch.
- **Automated Verification (`src/lib/__tests__/task5AcademicIdentityAndTeacherOnboarding.test.ts`)**:
  - Added integration, policy, UI contract, and `firestore.rules` tests covering Scenarios A–G.

## [2.28.0] - 2026-11-20

### Added — Quiz & Assessment Management System (Teacher Portal + Temporary Student Assistant + Official PDF & Paginated PNG Exports)
- **Domain Policy & Data Model (`src/lib/quizPolicy.ts`, `firebase-blueprint.json`, `firestore.indexes.json`)**:
  - Defined canonical schemas and pure validation policies for `quizzes/{quizId}`, `quizzes/{quizId}/students/{studentUid}`, `quizzes/{quizId}/auditEvents/{eventId}`, and `quizMarkEntryTasks/{taskId}` with 2-decimal mark precision, explicit `0` vs blank vs `auto_zero` distinction, monotonic row `version` conflict evaluation, and 1–168 hour assistant expiry bounds.
- **Trusted Express Backend (`src/server/quizHandler.ts`, `server.ts`)**:
  - Mounted `/api/quizzes` with 16 authenticated endpoints enforcing server-verified teaching assignments, exact-section roster snapshots, controlled roster refresh, teacher self-managed & concurrent marks saving with `forceOverwrite`, optional temporary student assistant delegation/replacement/revocation/expiry (zero permanent role/CR mutation), own-row block (`403 OWN_RESULT_FORBIDDEN`), teacher-mark protection (`409 TEACHER_MARK_PROTECTED`), assistant submission without auto-zeroing, 200-row chunked auto-zero finalization, controlled reopening (`resultRevision` & `finalizationHistory`), authoritative finalized results retrieval, and immutable audit logging.
  - Fixed `fetchDocOptionalToken` in `server.ts` to encode subcollection paths segment-by-segment via `encodeFirestorePathSegments`.
- **Least-Privilege Firestore Security Rules (`firestore.rules`)**:
  - Added Section 9 rules for `quizzes`, `students`, immutable `auditEvents`, and `quizMarkEntryTasks` with server-clock expiry checks (`get('expiresAtMs', 0) > request.time.toMillis()`), own-row write prevention, and teacher-mark protection. *(Requires Firebase rules and index deployment before production use.)*
- **Teacher Portal & Temporary Student Assistant UI (`TeacherLayout.tsx`, `TeacherQuizzesView.tsx`, `TeacherQuizWorkspaceView.tsx`, `StudentQuizTaskScreen.tsx`, `SideDrawer.tsx`, `StudentDesktopSidebar.tsx`, `App.tsx`, `src/lib/quizService.ts`)**:
  - Added `Quizzes` to the Teacher Portal hamburger menu (`My Quizzes` dashboard, `Create New Quiz` modal with read-only active subject context preview, and 4-panel Quiz Workspace: Marks Entry, Student Assistant, Review & Finalize, Audit History).
  - Added real-time temporary `Manage Quiz` menu entry to Student Portal (`SideDrawer` and `StudentDesktopSidebar`) visible solely while an active, non-expired task exists, with automatic removal on submission, revocation, expiry, or finalization.
- **Official Institutional Exports (`src/lib/quizExportService.ts`)**:
  - Added A4 multi-page PDF (`QUIZ RESULT SHEET` via `jspdf` + `jspdf-autotable`) and high-resolution paginated PNG sheet export (Canvas 2D, 25 rows/page with repeating headers & page numbers) driven strictly by authoritative finalized results.
- **Automated Verification (`src/lib/__tests__/quizManagement.test.ts`)**:
  - Added end-to-end integration, security, conflict, revocation, time-travel expiry, 213-student chunked finalization, reopening, real multi-page PDF binary generation, PNG pagination, and static regression tests covering Tests A–S.

## [2.27.0] - 2026-11-20

### Changed & Hardened — Simplified Section-Wise CR Appointment & Platform-Wide Student Section Isolation
- **Unified 3-Tier Strict Section Membership Policy (`src/lib/academicStructurePolicy.ts`, `src/data/classRosterData.ts`, `src/lib/attendanceService.ts`)**:
  - Added `doesStudentBelongToSection`, `filterStudentsStrictlyForSection`, `isActiveStudentAccount`, `buildActiveEnrollmentByUidMap`, `deduplicateCanonicalUserRecords`, and `doCanonicalSectionLabelsMatch` enforcing strict 3-tier precedence: (1) active `studentEnrollments` (`sectionId` authoritative; never falls back to stale `user.assignedClass`), (2) non-empty `user.sectionId` (never falls back to label matching), and (3) legacy exact canonical `(className, sectionName)` / section label equality.
  - Eliminated `.includes()` substring checks (`BSSE 1` matching `BSSE 10`), `'All'`/`'all'` wildcards, teacher/admin leakage, deleted accounts, and stale email-slug duplicate records.
  - Updated `subscribeToRealClassStudents` to accept optional `sectionScope` (`sectionId`, `classId`, `className`, `sectionName`), subscribe to both `users` and `studentEnrollments`, and filter strictly via `filterStudentsStrictlyForSection`.
- **Single-CR Revoke-Before-Reappoint & Isolated Section Students API (`src/server/academicStructureHandler.ts`, `src/lib/academicStructureService.ts`)**:
  - Updated `POST /api/academic/admin/sections/:sectionId/cr/appoint` to return `409 Conflict` (`code: 'ACTIVE_CR_ALREADY_EXISTS'`) when an active CR already holds the section, requiring explicit revocation via `POST /cr/revoke` before appointing a new CR.
  - Updated `GET /api/academic/admin/sections/:sectionId/students` to evaluate fallback strictly via `doesStudentBelongToSection` while ignoring users actively enrolled in another section, teachers, admins, and deleted accounts.
- **3-Level Drill-Down Section-Wise CR Appointment UI (`src/components/admin/CRAssignmentsView.tsx`)**:
  - Rebuilt CR Management as a clean 3-level drill-down (**Select Class → Select Section → Current Section CR Banner + Section Roster**) with an in-section search filter only; removed global student directory search (`searchUsersInFirestoreOrServer`) and `#3A7BD5` blues in favor of AWKUM Garden Campus design tokens (`#F8F0E5`, `#FFF9F1`, `#493222`, `#38271C`, `#668064`, `#C84B31`).
  - Enforced explicit `Revoke CR Role` confirmation before unlocking appointment actions for another section student.
- **Platform-Wide Section Isolation Rollout (`CRLayout.tsx`, `TeacherLayout.tsx`, `TeacherSubmissionsView.tsx`, `AcademicStructureView.tsx`, `ClassesSectionsView.tsx`, `AdminDashboardOverview.tsx`, `AttendanceOverviewView.tsx`)**:
  - Removed hardcoded `'BSCS 3A'` and `'All'` fallbacks across CR and Teacher portals; routed `TeacherSubmissionsView` through strict `subscribeToRealClassStudents` scoped to `selectedSubject.sectionId`.
  - Updated Admin Structure, Classes & Sections, Dashboard Overview, and Attendance Overview views to compute section student rosters, counts, and CR attribution via `filterStudentsStrictlyForSection` and `studentEnrollments` (plus a read-only Section Student Roster modal in `AcademicStructureView`).
- **Automated Verification (`src/lib/__tests__/sectionIsolation.test.ts`, `src/lib/__tests__/academicStructure.test.ts`)**:
  - Added unit and static regression tests covering Tiers 1–3, role/deleted exclusions, canonical deduplication, revoke-before-reappoint `409` enforcement, and static checks preventing reintroduction of global CR search or wildcard/substring filters.

## [2.26.0] - 2026-11-19

### Added — Hierarchical Academic Structure Management System (Classes → Sections → Enrollments, Section CRs & Subject Offerings)
- **Domain Data Model & Pure Policy (`src/data/adminData.ts`, `src/lib/academicStructurePolicy.ts`, `firebase-blueprint.json`)**:
  - Added canonical types and schemas for `AcademicClass` (`academicClasses`), `AcademicSection` (`sections`), `SubjectCatalogItem` (`subjectCatalog`), and `StudentEnrollment` (`studentEnrollments`), enriching `AdminUser`, `SubjectConfig`, `SubjectInvitation`, and `SubjectTeacherAssignment` with `classId`, `sectionId`, `catalogSubjectId`, `offeringStatus`, `academicSession`, and `enrollmentId`.
  - Implemented deterministic ID builders, duplicate prevention rules, registration visibility checks (`Active` + `open`), section-scoped CR eligibility validators, dependency evaluators for safe deactivation/archival, and student offering scoping (`doesOfferingMatchStudentSection`).
- **Trusted Express Backend (`src/server/academicStructureHandler.ts`, `src/server/teacherInvitationHandler.ts`, `server.ts`)**:
  - Mounted `/api/academic/*` with public registration discovery (`GET /registration/classes`, `/registration/sections?classId=...`), transactional UID-bound student enrollment (`POST /enrollments/register`), Master Admin CRUD & dependency-checked status transitions for Classes, unlimited Sections, Central Subject Catalogue, and Section Subject Offerings, Admin-only Student Transfer (`POST /admin/enrollments/transfer` auto-revoking previous section CR without granting CR in destination), and Section-Wise CR Management (`POST /admin/sections/:sectionId/cr/{appoint,revoke}`).
  - Hardened `teacherInvitationHandler.ts` to propagate `catalogSubjectId` & `academicSession` and reject invitation creation/verification/redemption on inactive or archived offerings, sections, or classes.
- **Master Admin Hierarchical UI & Dynamic Registration (`AcademicStructureView.tsx`, `AdminLayout.tsx`, `LoginScreen.tsx`, `App.tsx`, `JoinAnotherSubjectView.tsx`, `TeacherLayout.tsx`)**:
  - Created `AcademicStructureView` providing Class → Section → Section Workspace (`Overview`, `Enrolled Students & Transfers`, `Section CR`, `Subject Offerings & Unique Teacher Invitations`) plus a `Central Subject Catalogue` tab, wired into `AdminLayout` with an optional toggle to legacy flat deletion tools.
  - Replaced hardcoded class/section registration fallbacks in `LoginScreen.tsx` with dynamic two-step Class → dependent Section loading (with stale-response sequence guard and explicit empty-section registration blocking).
  - Subscribed `App.tsx` to authoritative `studentEnrollments` (`subscribeToStudentActiveEnrollment`) and scoped Student Portal curriculum subjects strictly to the student's enrolled section.
  - Surfaced `academicSession` alongside Class & Section in Teacher invitation previews (`JoinAnotherSubjectView.tsx`) and Global Subject Switcher (`TeacherLayout.tsx`).
- **Firestore Security Rules, Indexes & Automated Tests (`firestore.rules`, `firestore.indexes.json`, `src/lib/__tests__/academicStructure.test.ts`)**:
  - Added least-privilege RBAC rules for `academicClasses`, `sections`, `subjectCatalog`, and `studentEnrollments`, and locked enrolled students from self-modifying `classId`, `sectionId`, `enrollmentId`, or `assignedClass` on `users/{userId}`.
  - Added composite indexes in `firestore.indexes.json` and end-to-end integration + policy tests covering Scenarios A–R.

## [2.25.0] - 2026-11-18

### Changed & Hardened — Permanent Subject & Class/Section Cascade Deletion & Archived Logic Removal
- **Server-Authoritative Cascade Endpoints (`src/server/academicDeletionHandler.ts`, `server.ts`, `src/lib/academicDeletionService.ts`)**:
  - Mounted `/api/admin/academic` (`POST /audit-subject`, `/delete-subject`, `/audit-class`, `/delete-class`) gated by Master Admin identity verification, recent Firebase Auth password/Google re-authentication (`auth_time <= 300s`), and exact typed name confirmation.
  - Subject deletion permanently deletes the subject and purges all linked `subjectInvitations`, `subjectTeacherAssignments`, `invitationRedemptions`, `subjectRevocationHistory`, `assignments`, `submissions`, `documents`, `notices`, `announcements`, `subjectQuestions` (+ nested `replies`), `notifications`, `scheduleOverrides`, and matching slots inside `schedules`/`scheduleDrafts`. Removes single-subject non-admin teachers and subject-bound accounts (including best-effort `adminAuth.deleteUser`), while preserving multi-subject teachers' remaining active subjects and unconditionally protecting Master Admin.
  - Class/Section deletion permanently deletes `classes/{classId}`, all class-scoped subjects, `crAssignments`, `attendanceSessions`, `schedules`, `scheduleDrafts`, `scheduleOverrides`, `scheduleHistory`, class-scoped `assignments`/`submissions`/`documents`/`notices`/`announcements`/`subjectQuestions`/`notifications`, legacy `students`, and enrolled non-admin student/CR accounts, while preserving unrelated classes, multi-class teachers, and Master Admin.
  - Fixed `encodeFirestorePathSegments` in `server.ts` so nested subcollection paths (`subjectQuestions/{qId}/replies`) encode segment-by-segment in REST queries.
- **Removed Archived UI & Excluded Pre-Existing Archived Records (`subjectService.ts`, `classService.ts`, `authService.ts`, `SubjectsManagementView.tsx`, `ClassesSectionsView.tsx`)**:
  - Removed all `Archived` filter tabs, badges, `Restore` buttons, and `restoreCurriculumSubject`/`restoreClassSection` soft-archive workflows.
  - Added `isArchivedSubjectRecord` / `isArchivedClassRecord` guards in `subjectService.ts`, `classService.ts`, and `authService.ts` so any pre-existing archived records in Firestore are completely excluded from caches, subscriptions, and CR validation.
  - Replaced admin deletion dialogs with dual security gate modals (live blast-radius counters, exact name confirmation input, and live Master Admin password re-authentication).
- **Automated Verification (`src/lib/__tests__/academicDeletion.test.ts`)**:
  - Added end-to-end HTTP + isolated DB test coverage for security gates, audit counts, full subject/class cascades, multi-subject teacher & Master Admin protection, and archive exclusion.

## [2.24.3] - 2026-11-17

### Fixed — Multi-Subject Claiming 403 Permission Errors & Firestore Security Rules
- **Firestore Security Rules Hardening (`firestore.rules`, `firebase-blueprint.json`)**:
  - Added an `allow update` rule for `teacherAssignments/{assignmentId}` allowing active, non-revoked teachers to append new subjects/classes only when backed by an existing active `subjectTeacherAssignments/{lastAssignmentId}` record owned by `request.auth.uid`, preserving admin-only global revocation/panel control.
  - Updated `users/{userId}` to permit restoring `subjectAccessStatus: 'active'` strictly inside the verified `lastAssignmentId` teacher-assignment branch while keeping `subjectAccessStatus` protected against unauthorized updates elsewhere.
  - Updated `teacherProfiles/{teacherUid}` so updates that do not modify `profileImage` bypass the strict `version > previousVersion` bump (preventing 403 failures when teachers with existing profile photos claim a 2nd subject), and allowed `subjectAccessStatus` in `keys().hasOnly(...)` for legacy admin-synced documents.
  - Added `'invitationId'` to the allowed `affectedKeys` list on initial `'Unassigned' -> 'Assigned'` updates in `subjects/{subjectId}`.
- **Transactional Redemption Alignment (`teacherInvitationHandler.ts`, `teacherInvitationService.ts`, `multiSubjectTeaching.test.ts`)**:
  - Updated `handleTransactionalRedeem` to read `teacherProfiles/{uid}`, omit non-schema fields from `teacherProfiles` writes, preserve existing `users/{uid}` and `teacherAssignments` fields (`panelType`, `isCR`, `crStatus`, `profileImage`) without triggering immutable-field rule violations, strip `_methodName` sentinels on `subjects`, and include `lastAssignmentId` on `teacherAssignments`.
  - Aligned `redeemOrClaimInvitationViaFirestoreFallback` write ordering (`subjectInvitations` before `subjectTeacherAssignments`) and `subjectAccessStatus: 'active'` on `users/{uid}`.
  - Added regression test in `multiSubjectTeaching.test.ts` verifying 2nd-subject redemption with existing avatar, legacy `users` fields, and `teacherAssignments` panel preservation.

## [2.24.2] - 2026-11-17

### Fixed — Subject Creation & Teacher Invitation Credential Generation Reliability
- **Firestore Sentinel & Empty Array Serialization (`subjectService.ts`, `server.ts`, `teacherInvitationHandler.ts`)**:
  - Updated `cleanPayloadForFirestore` in `subjectService.ts` to preserve Firestore `FieldValue` / `serverTimestamp()` sentinel objects instead of recursing into `{ _methodName: "serverTimestamp" }` plain maps.
  - Updated `encodeFirestoreValue` in `server.ts` to encode empty arrays as `{ arrayValue: {} }` per Firestore REST v1 schema.
  - Hardened `POST /api/teacher-invitations/create` in `teacherInvitationHandler.ts` with a 200ms retry on initial `subjects/{id}` read lag, structured `try/catch` error propagation, stripping of any legacy `_methodName` sentinel objects before patching `subjects/{id}`, and alignment of Master Admin `isMasterAdminAuthorized` with `authService.ts` (`MASTER_ADMIN_EMAIL` does not get blocked on `emailVerified: false`).
- **SPA Fallback & Diagnostic Resilience (`teacherInvitationService.ts`)**:
  - Added `parseApiResponse` across `/api/teacher-invitations/*` and `/api/teacher/*` calls to distinguish real backend JSON errors from HTML SPA rewrites or unavailable routes (`404`/`405`/`502`/`503`), surfacing explicit HTTP/content-type diagnostics when backend & DB are unavailable and using WebCrypto CSPRNG + SHA-256 (`passwordHash`) Firestore fallback when static hosting serves no `/api` backend (preserving all `firestore.rules` and never storing plaintext `invitationPassword`).
- **Admin UI Single-Pass Creation & Explicit Error Surfacing (`SubjectsManagementView.tsx`, `subjectService.ts`, `multiSubjectTeaching.test.ts`)**:
  - Removed duplicate `generateOrGetSubjectInvitation` calls in `handleAddSubject`, propagated `invitationError` from `saveCurriculumSubject`, prevented false success toasts when invitation generation fails, avoided overwriting existing active credentials on `Credentials` modal open, and added a `Generate Fresh Credentials` action with inline error feedback.
  - Added automated unit and static contract regression tests in `multiSubjectTeaching.test.ts`.

## [2.24.1] - 2026-11-17

### Changed — Teacher Portal Homepage & Conditional Subject Switcher Cleanup
- **Hamburger-Only Add Subject Placement (`TeacherDashboardView.tsx`, `TeacherLayout.tsx`)**:
  - Removed both homepage subject-joining buttons (`Join Another Subject` in the greeting card and `Add Subject` in the subjects card) from `TeacherDashboardView.tsx` and removed the duplicate `Add Another Subject` action from the header switcher popover so `Add Another Subject` resides exclusively in the Teacher Portal hamburger menu.
- **2+ Subjects Threshold for Subject Switching UI (`TeacherLayout.tsx`, `TeacherDashboardView.tsx`, `multiSubjectTeaching.test.ts`)**:
  - Gated both the top `Currently Managing / Switch Subject` bar and the dashboard `My Teaching Subjects` switcher card behind managing more than one active subject (`activeAssignments.length > 1` / `totalSubjectsCount > 1`), keeping single-subject teachers' dashboards uncluttered until a second subject is assigned.

## [2.24.0] - 2026-11-16

### Added & Hardened — Smart Subject Revocation with Automatic Subject Switching & Conditional Revocation Notice
- **Individual Subject vs. Global Role Separation (`adminData.ts`, `teacherInvitationHandler.ts`, `authService.ts`, `subjectService.ts`)**:
  - Added `subjectAccessStatus` (`'active' | 'revoked' | 'none'`) and `lastSubjectRevoked*` audit fields on `AdminUser`, keeping `teacherStatus: 'active'` when a teacher's last subject assignment is revoked so only explicit global role revocation (`revokeTeacherAccess`) triggers `TeacherAccessRevokedScreen`.
  - Made `POST /api/admin/revoke-subject-assignment` transactional and idempotent (`alreadyRevoked`, `revokedByUid`, server-side `{ subjectId, teacherUid }` fallback lookup, `remainingAssignments`, `remainingCount`, `subjectAccessStatus`) while preserving `profileImage`, `teacherProfiles`, and historical academic records.
  - Fixed `subscribeToTeacherSubjectAssignments` (`gotUidAssignments && gotEmailAssignments && gotSubjects` readiness gate + `onError` propagation) and `authService.ts` sync (`assignedSubjects` no longer retained from stale cache when server returns `[]`).
- **Silent Automatic Subject Switching & Conditional Zero-Assignment Screen (`multiSubjectTeachingPolicy.ts`, `TeacherSubjectContext.tsx`, `TeacherLayout.tsx`)**:
  - Removed partial-revocation alerts/banners completely: when >= 1 active assignment remains, `TeacherSubjectContext` keeps the current valid selection or deterministically switches to a remaining active subject, clearing transient modals/tabs and stale `preferredId` without interrupting the teacher session.
  - Added `computeRevocationNoticePolicy`, `hasSyncedOnce`, `syncError`, `snapshotEpochRef`/`refreshSeqRef` race protection, and `online` reconciliation so `No Active Teaching Assignments` renders strictly after authoritative sync confirms 0 active subjects after prior/revoked access.
- **Admin Per-Assignment Revocation & Firestore Rules Hardening (`PanelAccessManagementView.tsx`, `TeacherAssignmentsView.tsx`, `AdminLayout.tsx`, `UserManagementView.tsx`, `firestore.rules`)**:
  - Rendered each teacher's active subject assignments independently with per-assignment revocation in `PanelAccessManagementView` alongside the separate `Revoke Entire Teacher Role` control, and fixed error propagation in `AdminLayout` / `UserManagementView` / `TeacherAssignmentsView`.
  - Added `isTeacherAssignedToSubject` in `firestore.rules` protecting `documents`, `assignments`, `notices`, and `announcements`, and expanded `multiSubjectTeaching.test.ts` covering N-subject scenarios, conditional notice policy, idempotency, and RBAC checks.

## [2.23.1] - 2026-11-16

### Fixed — Teacher Profile Image Save & Remove Transaction Decoupling
- **Decoupled `teacherProfiles` Directory Sync (`src/lib/profileImageService.ts`)**:
  - Separated `teacherProfiles/{authUid}` directory writes out of the canonical `users/{authUid}` `runTransaction` in both `uploadProfileImage` and `removeProfileImage` into a post-commit `syncTeacherProfileDirectory` helper.
  - Prevents live Firestore rules propagation delays on `teacherProfiles` from aborting canonical `users/{authUid}` metadata commits or rolling back valid Cloudinary uploads, returning a non-blocking `cleanupWarning` when `teacherProfiles` rules are not yet deployed.
  - Added complete faculty fields (`name`, `roles`, `teacherStatus`, `department`) when initializing a missing `users/{authUid}` document in `teacher_portal` context and improved error logging/permission diagnostics.
- **Rules & Cache Key Hardening (`firestore.rules`, `src/contexts/TeacherIdentityContext.tsx`, `src/lib/__tests__/teacherProfileImage.test.ts`)**:
  - Guarded `getAfter(users/{uid})` with `existsAfter(users/{uid})` in `match /teacherProfiles/{teacherUid}` inside `firestore.rules`.
  - Aligned `TeacherIdentityContext.tsx` `invalidateProfileImageCacheForUid` preserveKey delimiter (`::v`) with `profileImageService.ts`.

## [2.23.0] - 2026-11-16

### Added & Extended — Teacher Profile Photo & Student-Facing Teacher Identity System
- **Teacher Portal Photo Management (`TeacherProfileView.tsx`, `TeacherLayout.tsx`, `ProfileImageModal.tsx`, `profileImageService.ts`)**:
  - Generalized `ProfileImageModal` (`portalContext?: 'student_portal' | 'teacher_portal'`) and `profileImageService` (`uploadProfileImage`, `removeProfileImage`) so teachers upload, square-crop/zoom, replace, and remove their 512×512 WebP/JPEG profile photo via the existing signed Cloudinary `authenticated` pipeline.
  - Added compact `Change Photo` / `Remove Photo` controls, camera trigger, and `UserAvatar` preview to `TeacherProfileView.tsx`, syncing header avatar state cleanly across `TeacherLayout.tsx`.
  - Atomic Firestore transactions update `users/{uid}` and the zero-PII `teacherProfiles/{uid}` projection (no emails, phone numbers, or public URLs), rolling back orphaned Cloudinary assets on Firestore failure and deleting previous assets only after commit.
- **Canonical Zero-N+1 Teacher Identity Context (`TeacherIdentityContext.tsx`, `scheduleEngine.ts`, `portalData.ts`, `CRSchedulePlannerView.tsx`, `App.tsx`)**:
  - Propagated `teacherUid` onto `RecurringScheduleEntry`, `ScheduledClassOccurrence`, `SubjectInfo`, and `ScheduleItem` without duplicating image URLs in schedules.
  - Created `TeacherIdentityProvider` batching `teacherProfiles` `onSnapshot` listeners (`where('uid', 'in', chunk)` in chunks of 30) and resolving faculty strictly by `teacherUid` -> `subjectId` -> `teacherEmail` (never by display name alone), automatically invalidating cached `ObjectURL`s on version/publicId updates.
- **Student Portal Faculty Avatars (`UserAvatar.tsx`, `HomeScreen.tsx`, `ScheduleScreen.tsx`, `ClassesScreen.tsx`, `SubjectDetailView.tsx`, `AssignmentDetailModal.tsx`)**:
  - Integrated shared `<UserAvatar portalContext="student_portal" />` beside teacher names in `HomeScreen`, `ScheduleScreen`, `ClassesScreen`, `SubjectDetailView`, and `AssignmentDetailModal` while preserving existing layouts and mobile responsiveness.
- **Scoped Privacy, Rules & Automated Tests (`profileImagePolicy.ts`, `server.ts`, `firestore.rules`, `firebase-blueprint.json`, `systemResetPolicy.ts`, `src/lib/__tests__/teacherProfileImage.test.ts`)**:
  - Enforced `student_teacher_scoped` authorization across client policy and `GET /api/profile-image/view/:targetUid` while preserving `denied_student_to_student`, `denied_out_of_scope`, and `denied_revoked_staff`.
  - Secured `teacherProfiles/{teacherUid}` in `firestore.rules` (signed-in read, canonical UID write, zero-PII field allowlist, `getAfter` active-teacher verification, monotonic `profileImage.version`), protected `'teacherProfiles'` in `systemResetPolicy.ts`, and added Tests A–J in `teacherProfileImage.test.ts`.

## [2.22.0] - 2026-11-16

### Added & Hardened — Multi-Subject Teaching System, CSPRNG + Scrypt Invitations & Global Subject Switcher
- **Server-Side Cryptographic Invitation Lifecycle (`teacherInvitationHandler.ts`, `server.ts`, `multiSubjectTeachingPolicy.ts`)**:
  - Replaced client-side `Math.random()` invitation generation with server-side `node:crypto` CSPRNG credentials, SHA-256 code digests, and salted `scrypt` password hashing verified with `crypto.timingSafeEqual` (zero password character mutation and zero plaintext persistence).
  - Implemented `/api/teacher-invitations/{create, list, by-subject, revoke, verify, reserve, redeem, claim}`, `/api/teacher/{assignments, resolve-by-subject}`, and `/api/admin/revoke-subject-assignment` with IP+code brute-force rate limiting (`429`), strict Firebase UID binding (ignoring client UID spoofing), role eligibility checks blocking students/CRs/revoked teachers, and atomic `runTransaction` concurrency protection.
- **Global Subject Switcher & Join Another Subject Flow (`TeacherSubjectContext.tsx`, `JoinAnotherSubjectView.tsx`, `TeacherLayout.tsx`, `TeacherDashboardView.tsx`, `TeacherProfileView.tsx`, `TeacherStudentsView.tsx`, `CoordinationHubView.tsx`)**:
  - Added `TeacherSubjectProvider` with auto-select, UID-scoped `localStorage` restoration, rapid-switch staleness guards (`switchVersionRef`), and mid-session revocation auto-switch notices.
  - Added persistent **"Currently Managing"** header bar with **"Switch Subject"** popover, responsive drawer with **"Add Another Subject"**, compact dashboard **"My Teaching Subjects"** cards, 2-step **Join Another Subject** preview & atomic confirmation, and section-scoped subscriptions (`targetClass` / `isScopedContentMatch`).
- **Master Admin Multi-Use & Section Governance (`admin/TeacherAssignmentsView.tsx`, `admin/SubjectsManagementView.tsx`, `firestore.rules`, `firestore.indexes.json`, `firebase-blueprint.json`)**:
  - Added configurable `assignedClass` scope, `maxUses` (1–50), optional `expiresAt`, optional `boundTeacherEmail`, explicit one-time password disclosures, active section assignment listings, and single-assignment revocation preserving unrelated active assignments and historical coursework.
- **Automated Tests (`src/lib/__tests__/multiSubjectTeaching.test.ts`)**:
  - Added full end-to-end HTTP + transactional concurrency race tests, crypto/rate-limit/RBAC spoofing checks, section scoping isolation tests, single-assignment revocation checks, and UI/rules structural assertions.

## [2.21.0] - 2026-11-15

### Security & UX — Master Admin Danger Zone Redesign & 4-Gate Protected Data Reset
- **Hero & Settings Cleanup (`AdminDashboardOverview.tsx`, `SettingsSecurityView.tsx`)**:
  - Removed all reset/wipe banners, overview quick-action buttons, and inline wipe modals from the Master Admin Dashboard Overview and Settings & Security pages.
- **Pinned Sidebar Danger Zone Entry (`AdminLayout.tsx`, `DangerZoneResetView.tsx`)**:
  - Added a visually separated `Danger Zone — Data Reset` entry with crimson danger accent and `ShieldAlert` icon at the absolute bottom of both Desktop and Mobile Admin sidebars (gated to Master Admin, outside scrollable navigation, above Logout).
  - Opening the Danger Zone displays explicit affected vs. protected scope disclosures, reversibility, mandatory backup guarantee, and a visible `Cancel / Return to Dashboard` control without executing anything.
- **4-Gate Security Architecture (`systemResetPolicy.ts`, `systemResetHandler.ts`, `server.ts`, `systemResetService.ts`, `firestore.rules`)**:
  - **Gate 1**: Verifies Firebase ID token, `emailVerified`, and authoritative DB Master Admin standing; hard-blocks all 25 core identity/academic/attendance/coursework/audit/media collections (`PROTECTED_COLLECTIONS`).
  - **Gate 2**: Requires fresh Firebase Authentication re-authentication (`reauthenticateWithCredential` / `EmailAuthProvider` or `reauthenticateWithPopup` / `GoogleAuthProvider`) verified server-side via `decoded.auth_time` (`REAUTH_MAX_AGE_SECONDS = 300`); zero Firestore password comparisons and zero password persistence.
  - **Gate 3**: Three deliberate sequential confirmations: (1) Scope Review + mandatory SHA-256 read-back verified backup in `system_pre_reset_backup`, (2) Explicit Red Warning Dialog (`"Are you absolutely sure..."`) with default focus on `Cancel Reset`, (3) Manual case-sensitive typed phrase `"RESET AWKUM CLASSHUB"` (paste disabled) unlocking `PERMANENTLY RESET SELECTED DATA`.
  - **Gate 4**: Server-enforced challenge nonce validation, operation expiry (`410`), atomic execution lock & idempotency (`409`), real `aggregates/userStats` recalculation, partial-failure status recovery endpoint, and immutable `auditLogs` recording.

## [2.20.0] - 2026-11-15

### Security & Governance — Master-Admin-Only Role Control, Strict Invitation Scoping & Revoked Teacher Lockout
- **Master-Admin-Only Grant & Revocation (`firestore.rules`, `authService.ts`, `subjectService.ts`, `teacherInvitationService.ts`)**:
  - Locked `crAssignments`, `teacherAssignments`, `subjectTeacherAssignments`, `roleAssignments`, `subjectRevocationHistory`, and privileged/revocation fields on `users/{userId}` (`role`, `roles`, `isCR`, `crStatus`, `teacherStatus`, `assignedSubjects`, `assignedClasses`, revocation metadata) strictly to Master Admin (`hasnainbuilds724656@gmail.com`) in Firestore Security Rules, while preserving self-updates for non-privileged fields (`profileImage`, `lastLogin`) for active CRs and students.
  - Enforced `isAuthorizedMasterAdminActor` / `isMasterAdminActor` checks across all role, subject, invitation, and deletion service mutations.
- **Strict Single-Invitation Teacher Subject Scoping (`teacherInvitationService.ts`, `subjectService.ts`, `TeacherLayout.tsx`, `LoginScreen.tsx`)**:
  - Removed the `subjects` course-code lookup/creation fallback and bulk multi-subject code updates so invitation-registered teachers only receive access to the exact `subjectId` and `assignedClass` bound to the invitation they claimed.
  - Restricted `validateInvitationCredentials` to `limit(1)` queries with exact password verification, removed client-side ad-hoc repair writes (`repairTeacherSubjectAssignments` reduced to strict UID-bound read-only verification), and removed the self-service subject-claim modal from `TeacherLayout.tsx`.
- **Revoked Teacher Portal Lockout (`authService.ts`, `subjectService.ts`, `App.tsx`, `AdminLayout.tsx`, `UserManagementView.tsx`, `TeacherAccessRevokedScreen.tsx`)**:
  - Preserved `role: 'teacher'` (`roles: ['teacher']`, `isCR: false`, `crStatus: 'none'`, `teacherStatus: 'revoked'`) upon revocation instead of downgrading to `'student'`, blocking revoked teachers from accessing the Student Portal or being misclassified in the Students directory.
  - Propagated `teacherRevocationSubject`, `teacherRevokedBy`, `teacherRevokedAt`, and `teacherRevocationReason` directly into `<TeacherAccessRevokedScreen />` stating both Faculty and Student Portal access are disabled until re-authorized by the Master Admin.
- **Active Teacher Student Profile Image Visibility (`profileImagePolicy.ts`, `server.ts`, `attendanceService.ts`, `TeacherLayout.tsx`, `TeacherSubmissionsView.tsx`, `teacherInvitationService.ts`, `authService.ts`)**:
  - Synced `assignedSubjects` and `assignedClasses` onto teacher user documents during invitation claim, verification finalization, and Master Admin grants so Firestore Security Rules and server RBAC authorize active teachers reliably.
  - Enhanced `normalizeClassKey` (ignoring `"section"` and punctuation) and filtered out `'Unassigned'`/`'Archived'` subjects across policy, server lookup, roster subscriptions, and submission views.
  - Defaulted `TeacherLayout` roster target class to `'All'` when a teacher's assigned subject has no section tag so student avatars render properly.
- **Automated Verification (`src/lib/__tests__/roleGovernance.test.ts`)**:
  - Added unit and static security-rule tests for Master-Admin-only guards, revoked teacher lockout, Dual-Experience CR preservation, single-invitation scoping, and teacher student-avatar visibility.

## [2.19.0] - 2026-11-13

### Fixed & Changed — Profile Image Upload Performance Optimization & Cloudinary Migration
- **Eliminated Firebase Storage Hang (`firebase.ts`, `profileImageService.ts`, `profileImagePolicy.ts`, `adminData.ts`)**:
  - Removed `firebase/storage` SDK uploads (`uploadBytesResumable` / `getBlob`) that stalled indefinitely on unprovisioned Storage buckets/CORS, switching profile image storage and delivery 100% to **Cloudinary** (`storageProvider: 'cloudinary'`).
  - Updated canonical `users/{uid}.profileImage` metadata schema to store `{ publicId, assetId, version, cloudinaryVersion, format, bytes, storageProvider: 'cloudinary', updatedAt }` with zero unrestricted public URLs in Firestore.
- **Restored Express + Vite Full-Stack Server (`server.ts`, `package.json`, `.env.example`)**:
  - Created `server.ts` mounting Vite dev middleware (or static `dist/` in production) and exposing `/api/health`, `/api/upload`, `POST /api/profile-image/signature`, `GET /api/profile-image/view/:targetUid`, and `POST /api/profile-image/cleanup` with Firebase ID token verification and server-side Staff-Only + Owner RBAC checks.
- **Single-Pass Image Optimization & Multipart FormData Pipeline (`profileImageService.ts`, `ProfileImageModal.tsx`)**:
  - Optimized 512×512 square export to perform a single primary 83% WebP encode (preserving PNG alpha transparency, with `#FFF9F1`-backed JPEG fallback) and cached prepared blobs per crop to prevent redundant re-encoding on retry.
  - Replaced Base64 JSON uploads with direct binary multipart `FormData` uploads via `XMLHttpRequest` with real upload progress, 10s/25s/15s request timeouts, `AbortController` cancellation, and strict validation of Cloudinary response fields.
  - Replaced boolean `isSaving` with a finite state machine (`idle` | `preparing` | `uploading` | `savingMetadata` | `success` | `error`), synchronous `operationLockRef` duplicate-click guard, guaranteed `finally` cleanup, immediate `avatarBlobCache` priming, and orphan Cloudinary rollback on Firestore failure.
- **Firestore Security Rules & Tests (`firestore.rules`, `src/lib/__tests__/profileImage.test.ts`)**:
  - Updated `validProfileImageValue` / `validProfileImageUpdate` in `firestore.rules` for the Cloudinary metadata schema and verified 10/10 unit & Express API RBAC integration tests.

## [2.18.0] - 2026-11-13

### Added — Global Private Student Profile Image System (Staff-Only + Owner Visibility)
- **Private Storage Architecture & Strict RBAC Rules (`storage.rules`, `firestore.rules`, `firebase.json`)**:
  - Stored student profile images privately at `profile-images/{authUid}/avatar_{version}.{webp|jpg}` with zero public download URLs or unauthenticated tokens.
  - Added strict `storage.rules` enforcing owner-only writes (`<= 512 KB`, `image/webp` or `image/jpeg`, `ownerUid == request.auth.uid`) and reads limited exclusively to Owner, Master Admin, active scoped Teachers (`teacherStatus == 'active'`, `assignedSubjects.size() > 0`, `assignedClasses` match), and active same-class CRs (`crStatus == 'active'`, `assignedClass` match).
  - Hardened `firestore.rules` `/users/{userId}` read rules (`isOwner || isAdmin || isActiveTeacher || isActiveCR`) and monotonic `profileImage.version` validation (`validProfileImageUpdate`).
  - Synced `assignedClasses` onto teacher user documents across `subjectService.ts`, `teacherInvitationService.ts`, and `authService.ts`.
- **Policy, Validation, Crop/Optimize & Private Retrieval (`profileImagePolicy.ts`, `profileImageService.ts`)**:
  - Built pure validation & RBAC policy module enforcing magic-byte header verification (JPEG/PNG/WebP), 5 MB source cap, SVG/HTML spoof rejection, path-traversal protection, version monotonicity, and the full Staff-Only + Owner visibility matrix.
  - Built EXIF-aware square canvas cropper normalizing avatars to 512×512 WebP/JPEG (`<= 512 KB`), atomic upload + Firestore transaction + orphan rollback cleanup, and in-memory `ObjectURL` cache fetched via Firebase Storage `getBlob()` and cleared on logout.
- **Compact Student Avatar Editor & Global Cross-Portal `UserAvatar` (`ProfileImageModal.tsx`, `UserAvatar.tsx`)**:
  - Integrated drag-to-pan/zoom square avatar editor with progress bar, Replace/Save/Remove controls, and secondary removal confirmation in `ProfileScreen.tsx` while keeping mobile layout unchanged.
  - Replaced static initial circles and removed all hardcoded Unsplash avatar fallbacks across Student Portal (`Header`, `SideDrawer`, `StudentDesktopSidebar`, `ProfileScreen`), Teacher Portal (`TeacherLayout`, `TeacherProfileView`, `TeacherStudentsView`, `TeacherSubmissionsView`), CR Portal (`CRLayout`, `CRProfileView`, `CRAttendanceMarkingView`, `CRClassRosterView`, `CRAttendanceHistoryView`), and Master Admin Portal (`AdminLayout`, `UserManagementView`, `CRAssignmentsView`, `PanelAccessManagementView`).
- **Automated Verification (`src/lib/__tests__/profileImage.test.ts`)**:
  - Added unit tests for magic-byte file validation, storage path safety, version monotonicity, the complete Staff-Only + Owner RBAC matrix, rule assertions, and zero-Unsplash enforcement.

## [2.17.0] - 2026-11-02

### Added & Fixed — Admin Deletion Controls, Safe Archival, CR Role Management & Database Authorization
- **Safe Subject & Class Deletion Controls (`SubjectsManagementView.tsx`, `ClassesSectionsView.tsx`, `subjectService.ts`, `classService.ts`)**:
  - Implemented high-visibility Red Danger Confirmation Dialogs for subjects and classes requiring deliberate exact-name typed verification before confirmation.
  - Integrated live dependency auditing inspecting enrolled students, attendance sessions, schedules, documents, and teacher/CR assignments (`checkSubjectDependencies` and `checkClassDependencies`).
  - Strict Safe Archival Policy: entities with historical dependencies are safely transitioned to `status: 'Archived'` (`isArchived: true`), deactivating them from active operational use while preserving 100% of student attendance records, profiles, documents, and submissions.
  - Entities with zero dependencies can be cleanly and permanently deleted.
  - Added "Restore" buttons and filter tabs ("All", "Active", "Archived") for restoring archived subjects and classes back to active status.
- **Authoritative CR Role Granting & Conflict Governance (`CRAssignmentsView.tsx`, `authService.ts`)**:
  - Built searchable registered user directory supporting search by Name, Email, Student Roll ID, and verified Firebase Authentication UID.
  - Integrated candidate verification card displaying full name, registered email, roll ID, verified Firebase UID, and enrollment status.
  - Built Conflict Detection: alerts admin if target class already has an appointed CR or if the selected student currently holds a CR role for another section.
  - Added pre-grant Authoritative Assignment Review panel displaying target account, verified UID, assigned class, delegated whole-class attendance authority, and authorizing admin.
  - Enforced single authoritative database write binding verified UID, logging to `roleAssignments` and `roleAuditLogs`.
- **Reliable CR Role Revocation Workflow (`CRAssignmentsView.tsx`, `authService.ts`)**:
  - Built Red Danger Revocation Confirmation Dialog displaying target CR name, email, verified UID, assigned class, and clear explanation of consequences.
  - Enforced atomic revocation in `crAssignments` (`status: 'revoked'`) and downgrade in `users` (`role: 'student'`, `crStatus: 'revoked'`), invalidating session privileges immediately.
  - Captured audited revocation reasons into immutable `roleAuditLogs`.
- **Permanent Resolution of Fake CR Modal Bug (`App.tsx`, `authService.ts`, `adminData.ts`)**:
  - Hardened `isUserCR`: now strictly verifies `user.crStatus === 'active'` in addition to role checks. Ordinary students or users with undefined/revoked CR status are never evaluated as CR.
  - Replaced un-scoped global boolean state with user UID-scoped acknowledgment checking (`hasUserAcknowledgedCR(user)`).
  - Ordinary students registering or logging in never see the CR access granted dialog.

## [2.16.0] - 2026-11-02

### Enhanced — Student Portal Desktop Responsive Redesign (Zero Mobile Regression)
- **Structured Desktop University Layout (`App.tsx`, `StudentDesktopSidebar.tsx`, `Header.tsx`)**:
  - Replaced the narrow `max-w-2xl` centering container on desktop viewports (`lg:` >= 1024px) with a structured, professional full-width desktop portal layout (`max-w-7xl`).
  - Added dedicated, sticky `StudentDesktopSidebar` (260px–288px width) featuring:
    - University Emblem & official ClassHub branding with semester badge.
    - Verified Student Profile Identity Tile (avatar, full name, Roll Number / ID, section).
    - Clear navigation links for Dashboard, Weekly Timetable, My Classes, Assignments & Tasks (with live pending count badge), and Attendance & Progress.
    - Coordination Hub & Notices entry with unread alert counter.
    - One-click Class Representative Workspace Switcher tile (when student holds active CR role), strictly maintaining the dual-experience invariant without logging out.
    - Student Profile shortcut and secure Sign Out action.
  - Added desktop top header bar featuring active section breadcrumbs, semester and departmental status badge, "Phone View" emulator toggle, notification bell, and student avatar.
- **Strict Mobile UI Protection (Zero Visual or Functional Regressions)**:
  - Preserved the exact mobile UI, layout, card dimensions, typography, and vertical spacing on viewports `< 1024px` and in device frame emulation mode.
  - Docked mobile `BottomNav` is hidden on desktop (`lg:hidden`) and fully active on mobile devices or phone view.
  - Mobile hamburger drawer (`SideDrawer`) and mobile header bar remain 100% intact for smartphones and small tablets.
- **Responsive Dashboard Grid & Screen Redesigns (`HomeScreen.tsx`, `ScheduleScreen.tsx`, `ClassesScreen.tsx`, `AssignmentsScreen.tsx`, `ProgressScreen.tsx`, `ProfileScreen.tsx`)**:
  - **HomeScreen**: Metrics grid dynamically expands to 4 balanced columns (`grid-cols-2 lg:grid-cols-4 gap-4`). Content sections organize into an intelligent 12-column split (7 cols for live schedule & study materials, 5 cols for CR panel, due soon assignments & official notices).
  - **ScheduleScreen**: Class entries formatted in a responsive 2-column grid (`grid-cols-1 md:grid-cols-2 gap-4`) on larger screens with clear timetable time slots, instructor tags, and reminder actions.
  - **ClassesScreen**: Subject cards scale from mobile list into a responsive 2-3 column grid (`grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4`).
  - **AssignmentsScreen**: Assignment cards wrap into a balanced 2-column layout (`grid-cols-1 md:grid-cols-2 gap-4`), preventing stretched cards across wide monitors while preserving detailed submission controls.
  - **ProgressScreen**: Top row features side-by-side Overall Attendance Gauge and Weekly/Monthly Attendance Trend Chart (`grid-cols-1 lg:grid-cols-2 gap-5`). Subject-wise breakdown expands to 3 columns (`grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4`).
  - **ProfileScreen**: 2-column desktop split separating student identity credentials from enrollment records and account security settings.
  - **Modals & Dialogs**: Enhanced max-widths (`sm:max-w-2xl` and `lg:max-w-4xl`) with viewport-safe centering and smooth internal scroll.

## [2.15.0] - 2026-10-31

### Enhanced & Fixed — Direct Teacher Routing, Revocation Screen & Active Faculty Counter
- **Strict Active Assigned Faculty Counter (`AdminDashboardOverview.tsx`)**:
  - Implemented 6-condition governance verification: accounts are only counted as active faculty if they have a valid Firestore record, active role, are not revoked/suspended/pending verification, and hold at least one active subject assignment in the live `subjects` collection.
  - Distinct faculty counting prevents multiple assignments from duplicating the metric.
- **Direct Faculty Routing & Zero Flashing (`App.tsx`, `TeacherLayout.tsx`, `LoginScreen.tsx`)**:
  - Introduced unified authorization state (`isAuthResolving`) with branded AWKUM loading animation during session restoration and credential verification.
  - Removed artificial delays (`setTimeout`), directing verified faculty immediately to `TeacherLayout` without flashing the Student Portal or triggering student redirection logic.
  - Primed assigned subjects cache on mount in `TeacherLayout` to eliminate the generic "No Active Subject Assigned" screen flash.
  - Disabled the automatic mount-time `repairTeacherSubjectAssignments` trigger.
- **Strict Revocation Isolation & Dedicated Revocation Screen (`TeacherAccessRevokedScreen.tsx`, `authService.ts`, `App.tsx`)**:
  - Built dedicated, branded `TeacherAccessRevokedScreen` displaying confirmed teacher email, official revocation date, previous subject, preserved course materials assurance, "Sign Out", and "Contact Administration" actions.
  - Enforced that revoked faculty retain `role: 'teacher'` with `teacherStatus: 'revoked'` and are never downgraded to student in Firestore.
  - `isUserCR` in `adminData.ts` and CR modals strictly ignore teachers to prevent CR dialog leaks.
- **Login Query Optimization (`authService.ts`)**:
  - Replaced non-existent backend API `fetch` calls with direct indexed Firestore queries.
  - Replaced full collection scans on `subjectInvitations` and `subjectTeacherAssignments` with targeted queries filtered by user UID and normalized email.

## [2.14.0] - 2026-10-31

### Enhanced — Real-Data Dashboard Metrics & Gmail Account Counters Sync (`AdminDashboardOverview.tsx`)
- **100% Real-Data Dashboard Metrics**:
  - Validated and verified that all master admin dashboard counters (`AdminDashboardOverview.tsx`) reflect genuine Firestore database records and real Firebase Auth user documents without any hardcoded offsets or mock estimates.
  - **Real Active Teachers Counter**: Accurately counts verified faculty accounts where `role === 'teacher'`, `roles` includes `'teacher'`, or `teacherStatus === 'active'` (excluding revoked and suspended instructors).
  - **Real Gmail & Verified Accounts Counter**: Synchronized real-time aggregate verification stats (`verifiedAccounts` vs `unverifiedAccounts`) reflecting actual Gmail and university email accounts registered in the database.
  - **Real Students & Active CR Counters**: Dynamically computes student totals and active Class Representative appointments bound to authenticated Gmail credentials.
  - **Real Curriculum & Class Totals**: Synchronizes real-time counts of configured subjects and academic sections from Firestore.

---

## [2.13.0] - 2026-10-31

### Fixed & Enhanced — Permanent Teacher Revocation, CR Attendance Verification & Subject Faculty Audit Trail
- **Teacher Revocation Reactivation Root Cause Resolution (`subjectService.ts`, `TeacherAssignmentsView.tsx`)**:
  - Identified and eliminated the 3–5 second automatic reactivation loop where `subscribeToTeacherAssignedSubjects` and `TeacherAssignmentsView` detected 0 assigned subjects upon revocation and executed `repairTeacherSubjectAssignments`, which resurrected revoked teachers from claimed invitation records.
  - Added strict revocation guards: `repairTeacherSubjectAssignments` now immediately exits without mutating state if a user or assignment document has `teacherStatus === 'revoked'`.
  - Updated `revokeSubjectTeacher` and `vacateSubjectsForTeacher` to atomically:
    1. Mark all active documents in `subjectTeacherAssignments` and `teacherAssignments` as `status: 'revoked'`.
    2. Revoke all corresponding invitation codes in `subjectInvitations`.
    3. Update user profile documents in both `users/{uid}` and `users/{email}` with `teacherStatus: 'revoked'`, `role: 'student'`, `roles: ['student']`, and `assignedSubjects: []`.
    4. Write an immutable audit entry to `subjectRevocationHistory`.
  - Removed proactive `repairTeacherSubjectAssignments` triggers on empty assignment sets and user change `useEffect` listeners.
- **CR Attendance Saving Authorization Verification (`authService.ts`)**:
  - Resolved `⚠️ Operation forbidden: CR access revoked or expired` error when CRs finalize subject attendance.
  - Broadened `verifyCROperationOnServer` to evaluate active CR authorization across both `crAssignments` (querying by normalized email and checking active status) and user profile document flags (`uData.isCR === true`, `crStatus !== 'revoked'`).
  - Guaranteed that active Class Representatives can consistently save and review subject attendance without false permission rejections.
- **Subject Faculty & Revocation History Audit Trail (`TeacherAssignmentsView.tsx`, `subjectService.ts`, `firestore.rules`)**:
  - Implemented real-time listener `subscribeToSubjectRevocationHistory` and rendered an audit trail card in the Subject Teacher Administration view.
  - Displays high-level metrics (Total Revocations, Preserved Materials status) and chronological records showing teacher name, email, UID, revocation timestamp, acting administrator, and audit reason.
  - Maintained complete preservation of course materials, lectures, lab assignments, student submissions, and attendance records.
  - Updated `firestore.rules` and `DATA_MODEL.md` to authorize and document `/subjectRevocationHistory/{historyId}`.

---

## [2.12.0] - 2026-10-29

### Added & Enhanced — Subject-Wise Attendance, Schedule-Based Activation & Individual Class PDF Reports
- **Subject-Wise Independent Attendance Architecture (`attendanceService.ts`)**:
  - Transformed attendance recording from a single whole-class daily record into independent, subject-specific session records tied to scheduled timetable occurrences.
  - Implemented `getSubjectSessionKey(classId, date, subjectId, startTime)` providing deterministic, collision-free Firestore session keys (e.g. `BSCS_3A_2026-10-29_sub_pf_0900`), supporting multiple sessions of the same subject on the same day.
  - Added `resolveScheduledSubjectSessions(...)` using `Asia/Karachi` timezone authority to determine real-time status (`Done`, `Pending`, `Upcoming`) for every scheduled class.
  - Implemented `subscribeToStudentSubjectWiseAttendance(...)` calculating per-subject attendance percentages, present/absent tallies, and overall semester attendance progress.
- **CR Subject Attendance Marking & Unmarked Protection (`CRAttendanceMarkingView.tsx`)**:
  - Added top scheduled classes switcher showing all today's timetable sessions with live status chips.
  - Fixed student toggle state: students are completely unselected by default (neither Present nor Absent selected).
  - Added warning confirmation dialog notifying the CR of unmarked students before recording them as Absent upon session finalization.
  - Added direct "Download Subject PDF" action immediately upon saving.
- **CR Dashboard Subject Timeline (`CRDashboardView.tsx`)**:
  - Replaced whole-day hero card with chronological "Today's Subject Classes & Attendance" cards.
  - Displays real-time status badges (`Finalized`, `Attendance Pending`, `Upcoming`), teacher name, room, and direct contextual actions ("Mark Attendance", "View Record", "Subject PDF").
- **Attendance History & Subject Filtering (`CRAttendanceHistoryView.tsx`)**:
  - Added dynamic subject filter dropdown allowing CRs to view all sessions or filter by a specific subject.
  - Added course code, time slot, and teacher metadata to every session card with individual PDF export.
- **Official Subject Attendance PDF Reports (`pdfReportService.ts`)**:
  - Updated `generateAttendancePDF`: generates subject-specific headers (`OFFICIAL SUBJECT ATTENDANCE REPORT — [SUBJECT]`), report IDs (`REP-[CLASS]-[CODE]-[DATE]-[TIME]`), course slot, teacher, and clean filename (`[SUBJECT]_Attendance_[CLASS]_[DATE]_[TIME].pdf`).
- **Student Subject-Wise Progress & Eligibility (`ProgressScreen.tsx`, `App.tsx`)**:
  - Added Subject-Wise Attendance Breakdown cards displaying course code, course title, teacher name, attendance percentage bar, present/absent tallies, and exam eligibility badges (>= 75% threshold).
  - Synchronized overall attendance gauge with live subject-wise attendance aggregation.

---

## [2.11.0] - 2026-10-26

### Added & Redesigned
- **Complete Redesign & Implementation of CR Schedule Planner (`CRSchedulePlannerView.tsx`)**:
  - Replaced the complicated, fragmented interface with an organized 4-section layout:
    1. **Current Weekly Schedule**: Overview card with live publication status, validity window (`startDate` to `endDate`), semester, total configured classes, and active weekdays.
    2. **Edit Timetable**: Intuitive weekday segmented strip (`Mon` to `Sun`) with per-day class tallies, quick "+ Add Class", and "Copy Day" schedule duplication.
    3. **Weekly Preview**: 7-day recurring overview chart displaying class sequences and teaching hours.
    4. **Review & Publish**: Pre-publication checklist modal with atomic Firestore persistence, version archiving, and audit log generation.
  - **Eliminated Manual Course Code & Title Entry**:
    - Completely removed manual text fields for Course Code and Subject Title.
    - Added an authoritative dropdown populated directly from Firebase `subjects` collection, scoped to the CR's authorized section with real-time search filtering.
    - Guaranteed that CRs cannot create duplicate or unregistered subjects.
  - **Automatic Active Teacher Resolution**:
    - Selecting a curriculum subject automatically resolves its authoritative teacher assignment from Firebase (`assignedTeacher`, `teacherUid`, `teacherEmail`).
    - Rendered as a read-only information badge with verified status; unassigned courses display clear "No Active Teacher Assigned" warnings.
  - **Tactile Vertical Scrolling Wheel Time Picker (`WheelTimePicker.tsx`)**:
    - Replaced static time presets with independent interactive vertical wheel pickers for Class Start Time and Class End Time (Hour, Minute, AM/PM).
    - Features centered selection lenses, optical gradient masks, touch drag with snap, mouse wheel scrolling, keyboard navigation, and micro-steppers.
  - **Robust Time Engine Upgrades (`scheduleEngine.ts`)**:
    - Upgraded `timeStringToMinutes` to seamlessly handle both 12-hour AM/PM and 24-hour formats with exact midnight/noon handling.
    - Added `formatMinutesTo12Hour` and `parse12HourTime` helpers.
  - **Secondary Utilities Segregation**:
    - Single-day cancellations and reschedules (`Schedule Overrides`) preserved in dedicated exceptions panel without altering future recurring weeks.
    - Validity period and historical version rollbacks maintained in clean secondary tabs.

---

## [2.10.0] - 2026-10-26

### Added & Fixed
- **Complete Firebase Account Lifecycle & Deletion Architecture**:
  - Implemented backend endpoint `POST /api/admin/delete-auth-user` authorizing Master Admin (`hasnainbuilds724656@gmail.com`) to delete accounts from Firebase Authentication, clean server memory maps, and invalidate sessions.
  - Implemented `deleteUserAccountCompletely` in `src/lib/authService.ts`:
    - Atomically revokes all active roles (`crAssignments`, `teacherAssignments`, `roleAssignments`).
    - Releases and vacates all assigned curriculum subjects via `vacateSubjectsForTeacher`, setting status to `Unassigned` while **preserving 100% of syllabus documents, assignments, student submissions, and attendance history**.
    - Invalidates active reservations and claimed invitations in `subjectInvitations`.
    - Backs up full record to `users_backup_archive` with audit metadata and purges from active `users` collection.
    - Recalculates `aggregates/userStats` without the deleted account and syncs in real time.
    - Emits `classhub_user_deleted` custom event and writes an immutable entry to `audit_logs`.
- **Distinct Operation Model in Admin Panel (`UserManagementView.tsx`)**:
  - **Operation A (Role Revocation)**: Revokes Faculty or CR role while preserving the user's Firebase Auth account and Student role. Vacates subjects safely.
  - **Operation B (Permanent Account Deletion)**: Explicit, art-directed confirmation modal displaying account name, email, verified Firebase UID, current role, and assigned subjects, with detailed impact warnings and academic preservation invariants.
- **Automated Multi-Layer Auth Reconciliation**:
  - Added endpoint `POST /api/admin/reconcile-auth` to clean expired reservations and stale states.
  - Added `reconcileAllAccountsWithAuth` in `src/lib/authService.ts` and toolbar "Reconcile Auth" button in `UserManagementView.tsx`.
  - Reconciles Firestore user profiles against active identities, archives orphaned documents, vacates orphaned teacher courses, and recomputes exact aggregates.
- **New UID Immunity**:
  - If a deleted email re-registers, Firebase issues a new UID. Hardened `resolveUserRole` and `normalizeUserRecord` so new UIDs start with a clean slate (student) and never inherit past roles or subject assignments based on email alone.
- **Strict Metric Calculations & Real-Time Aggregates**:
  - Fixed hardcoded `+ 238` offset in user table footer.
  - Updated `computeLocalStats` and `AdminDashboardOverview.tsx` to strictly filter out accounts with `status: 'deleted'` and maintain zero-overlap separation between teachers and students.

---

## [2.9.0] - 2026-10-25

### Added
- **Cryptographic Subject Teacher Invitation Credentials System**:
  - Replaced the retired Gmail-based teacher search & assignment dropdown with an automated subject-specific invitation credential workflow.
  - Automatically generates a unique, human-readable Subject Invitation Code (e.g., `CS101-7M9K2X`) and a 12-character high-entropy invitation password whenever Master Admin creates an unassigned subject.
  - Plaintext passwords are never stored in persistent storage: only SHA-256 cryptographic hex hashes are saved in the `subjectInvitations` collection.
  - Single-use and concurrency protection: invitations transition through `active` -> `reserved` -> `claimed` / `revoked`, permanently preventing duplicate claims or race conditions.
  - **Universal Login Integration**: Added a prominent mode toggle (`Existing Account Login | Join as Subject Teacher`) directly on the universal login screen (`LoginScreen.tsx`). No separate login page or detached portal URL was created.
  - **3-Step Invitation Claim & Faculty Onboarding Flow**:
    1. Credentials verification with live subject details confirmation from Firestore.
    2. Faculty registration with Firebase Authentication account creation / existing account linking.
    3. Mandatory Firebase email verification before atomic claim completion and Teacher Workspace routing.
  - **Master Admin Dashboard Controls**:
    - `SubjectsManagementView.tsx`: Automatic invitation modal popup upon subject creation with 1-click copy buttons; dynamic "Awaiting Teacher" status badge with invitation code in the curriculum list.
    - `TeacherAssignmentsView.tsx`: Real-time credentials inspection and regeneration for unassigned courses; verified teacher email, name, and assignment date display for active courses; explicit "Revoke Teacher Access" modal preserving all course documents and student submissions.
  - **Backend Endpoints (`server.ts`)**:
    - `POST /api/teacher-invitations/generate`: Cryptographic code & password generation with SHA-256 hashing.
    - `GET /api/teacher-invitations/by-subject`: Secure status retrieval.
    - `POST /api/teacher-invitations/verify`: Verification against stored SHA-256 hash.
    - `POST /api/teacher-invitations/reserve`: Email verification reservation.
    - `POST /api/teacher-invitations/claim`: Atomic assignment and role profile upgrade.
    - `POST /api/teacher-invitations/revoke`: Administrative revocation.

---

## [2.8.0] - 2026-10-25

### Fixed
- **Permanent CR Role Retention & Zero Auto-Revocation Enforcement**:
  - Removed all automatic revocation cascades when appointing new Class Representatives (`src/lib/authService.ts` and `server.ts`). An appointed CR remains active until the Master Administrator explicitly and manually invokes the Revocation workflow.
  - Resolved the Firestore ghost-revocation bug in real-time listeners: query snapshots in `unsubCRQuery` now only promote active CR assignments and never downgrade an account due to historical `status: 'revoked'` records.
  - Implemented timestamp precedence checking (`crAssignedAt >= crRevokedAt`) across `normalizeUserRecord`, `validateCRAssignmentOnServer`, and `/api/auth/validate-cr`, ensuring re-appointed CRs are never rejected by stale revocation flags.
  - Enforced canonical deterministic document IDs (`cr_${cleanEmail}`) in `server.ts` and pruned obsolete timestamped historical revocation records on assignment creation.
  - Updated `CRAssignmentsView.tsx` to display all active CRs per class section with individual health/acknowledgment badges and dedicated per-user manual revocation controls.

---

## [2.7.0] - 2026-10-24

### Added
- **Dedicated PWA Mobile App Branding Section in Master Admin (`BrandingAppearanceView.tsx`)**:
  - Separated branding into two independent controls:
    1. **Website & Portal Logo (ویب سائٹ و پورٹل لوگو)**: Governs web portal headers, login/register cards, side drawers, student/teacher/CR/admin layouts, and browser tab favicons.
    2. **Mobile App / PWA Icon (موبائل ایپ و پی ڈبلیو اے ہوم اسکرین آئیکن)**: Governs installed mobile phone application launcher icons on Android and iOS, splash launch screens, and dynamic `/manifest.json`.
  - Added dedicated preview widgets for both controls with 1:1 aspect ratio, `object-contain`, and transparent backgrounds with zero artificial borders, caging, or edge clipping.

### Fixed
- **Zero-Cropping PWA Launcher Icon Display**:
  - Replaced `"purpose": "maskable"` with `"purpose": "any"` across all manifest icon definitions (`/manifest.json` on Express server and `public/manifest.json`). This permanently prevents Android Chrome and mobile OS adaptive icon engines from zooming in by 20-40% and clipping the outer edges/sides of custom logos.
  - Provided direct raw image buffer writes to static launcher assets (`icon-192.png`, `icon-512.png`, `pwa-192x192.png`, `pwa-512x512.png`, `apple-touch-icon.png`) preserving original alpha channels and dimensions without forced canvas padding.

---

## [2.6.0] - 2026-10-24

### Fixed
- **Root-Cause Diagnostic Fix — Global Logo Sync & Dynamic Branding Parity**:
  - Eliminated the dual-branding inconsistency between login screens, top navigation bars, and app shells.
  - Established the uploaded custom logo as the authoritative single source of truth across all application layers (Login, Register, Header, Teacher Portal, Admin Room, CR Workspace, Mobile Drawer, Modals, and Browser Tab/PWA icons).
  - Permanently removed the hardcoded AWKUM minaret archway SVG from `AwkumLogo.tsx` and `public/icon.svg`. In its place, implemented a clean, neutral academic placeholder that only appears if no logo has been configured.
  - Synchronized static PWA icons (`favicon.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `pwa-192x192.png`, `pwa-512x512.png`, `pwa-maskable-512x512.png`, `og-image.png`) directly from the uploaded logo buffer.
  - Updated `index.html` to link to `/favicon.png` with dynamic timestamp cache-busting and synchronized OpenGraph and Twitter cards.
  - Enhanced Express `GET /api/branding` and server initialization to automatically load disk icons as fallback when Firestore documents are freshly provisioned.

---

## [2.5.0] - 2026-10-23

### Fixed
- **Firebase Authentication Registered Accounts Login ("Not Found" Bug)**:
  - Fixed `resolveUserRole` (`src/lib/authService.ts`) to query Firestore via multiple paths: primary UID document `users/{verifiedUid}`, email slug document `users/{email_slug}`, and collection queries by email and UID.
  - Implemented automatic, idempotent profile initialization: any authentic Firebase Auth user (`auth.currentUser` or verified UID) missing a Firestore document is immediately initialized with their student profile rather than being falsely rejected as "not found" / "not registered".
  - Fixed error handling in `LoginScreen.tsx` to stop swallowing Firebase Auth errors and accurately distinguish wrong password (`auth/wrong-password`, `auth/invalid-credential`), unverified email, rate limits, and non-existent accounts.
- **Admin Panel Live Search & Synchronization Communication**:
  - Eliminated the destructive background `deleteDoc` purge in `getAllRegisteredUsersFromFirestore` that was inadvertently removing valid Firestore user records.
  - Added backend search endpoint `GET /api/admin/search-users` in `server.ts` to bridge Cloud Firestore and Firebase Auth users via `admin.auth()`, auto-syncing any missing Auth accounts into Firestore.
  - Added live debounced search querying Firestore and the backend endpoint in `UserManagementView.tsx`, `TeacherAssignmentsView.tsx`, and `RoleAssignmentView.tsx`, so newly registered Firebase Auth accounts are immediately discoverable and selectable without requiring page reloads.
- **Firestore Security Rules**:
  - Enhanced `isOwner(userId)` helper in `firestore.rules` to correctly validate document ownership via `resource.data.email == request.auth.token.email` or `resource.data.uid == request.auth.uid`.

---

## [2.4.0] - 2026-10-23

### Added
- **Subject-Wise Teacher Assignment (4-Step Sequential Workflow)**:
  - *Step 1*: Filter, search, and select any genuine configured subject from Firestore.
  - *Step 2*: Scoped subject management workspace displaying subject code, name, credit hours, and active teacher status.
  - *Step 3*: Search teacher by exact registered Gmail from Firebase Auth user registry; validates verified UID and `emailVerified === true`.
  - *Step 4*: Binds permanent Firebase UID to subject (`subjectTeacherAssignments`), updates canonical `subjects/{subjectId}`, and keeps non-faculty roles intact.
- **Dynamic Multi-Subject Management in Teacher Portal (`TeacherLayout.tsx`)**:
  - Dynamically subscribes to all assigned subjects via `subscribeToTeacherAssignedSubjects({ uid, email })`.
  - Added dedicated Subject Switcher dropdown allowing teachers assigned to multiple courses to seamlessly toggle between workspaces.
  - Informative zero-fake-data empty state for verified faculty accounts awaiting subject allocation from Master Admin.
- **Student Document & Assignment Isolation (`App.tsx` & `teacherService.ts`)**:
  - Enforced `targetClass` tagging on published assignments, course documents, and notices.
  - Isolated student live feeds in `App.tsx` so students only receive materials relevant to their enrolled class/section.
- **Backend Endpoints (`server.ts`)**:
  - `POST /api/admin/assign-subject-teacher`
  - `POST /api/admin/revoke-subject-teacher`
  - `POST /api/admin/keep-subject-teacher-active`
- **Preserved Learning Resources Guarantee**: Revoking or reassigning teachers maintains all course documents, assignments, and student submissions attached to the canonical `subjectId`.

## [2.3.0] - 2026-10-22

### Added
- **Full Master Admin Academic Setup & Classes Management (`classService.ts` & `ClassesSectionsView.tsx`)**: Complete administrative workflow to create, inspect, deactivate, and safely manage university degree programs, classes, and sections in Cloud Firestore (`classes`).
- **Custom Curriculum Subject Authoring (`subjectService.ts` & `SubjectsManagementView.tsx`)**: Master Admin can define courses with custom titles, course codes, credit hours, program scopes, and descriptions.
- **Explicit Teacher Assignment Modal**: Assign verified registered faculty accounts to specific subjects with real-time Firestore sync and teacher profile reflection.
- **Dynamic Enrolled Student Class Selection on Registration**: Student registration (`LoginScreen.tsx` & `authService.ts`) now pulls from genuine active classes configured in Firestore; prevents hardcoded class assignments.
- **Enrolled Student Roster Modal**: Administrators can inspect real-time student rosters for any configured class section.
- **Safety Dependency Checks**: Classes with enrolled students and subjects with active curriculum cannot be accidentally deleted.

### Removed
- **Auto-Generated Default Academic Data**: Stripped all hardcoded baseline subjects (`INITIAL_SUBJECTS = []`, `OFFICIAL_SUBJECTS = []`, `SUBJECTS = []`), classes (`INITIAL_CLASSES = []`), static schedule items (`SCHEDULE_ITEMS = []`), and pre-assigned fake teachers.
- **Hardcoded Fallbacks**: Removed static `'BSSE 1A'` and `'BSCS 3A'` strings from student registration, attendance listeners, and role models.

### Changed
- **Zero-Fake Data & Empty States**: Clean, informative empty states across Classes & Sections, Subjects Management, Teacher Assignments, CR Assignments, Student Portal Classes screen, and Admin Overview cards.

---

## [2.2.0] - 2026-10-22

### Added
- **Four-Portal Unified Coordination System**: Master Admin, Teacher, Class Representative (CR), and Student Portals coordinate in real-time over persistent Cloud Firestore workspace records (`subjects`, `assignments`, `submissions`, `grades`, `attendanceSessions`, `documents`, `alerts`).
- **Teacher Replacement Continuity**: When a teacher is reassigned or replaced by Master Admin, all subject documents, published assignments, student submissions, and grades remain persistent and securely attached to the subject workspace.
- **CR Replacement Continuity**: When a CR is replaced, the incoming CR inherits the canonical whole-class daily attendance history (`attendanceSessions/${classId}_${date}`) and class roster without data loss.
- **Real-Time CR-to-Teacher Alert Notifications**: Added `subscribeToTeacherIncomingAlerts` to stream reminders in real time to the Teacher Portal dashboard banner.
- **Multi-Format In-Built Document Viewer (`DocumentPreviewModal.tsx`)**: In-built viewer supporting PDF documents (with responsive iframe), PPT/PPTX slide deck presentation mode with slide navigation and concept summaries, DOC/DOCX reader mode with zoom controls (70%–150%) and pagination, plus direct download.
- **Real-Time Curriculum Subject Management (`subjectService.ts`)**: Master Admin subject additions, edits, and teacher assignments synchronize directly to the Firestore `subjects` collection and reflect dynamically across all portals.
- **Student Submission & Grade Synchronization (`teacherService.ts` & `App.tsx`)**: Real-time tracking of student assignments, submitted work, grades, and teacher feedback.

### Changed
- **Account Status Persistence (`updateUserAccountStatus`)**: Master Admin suspensions and reactivations persist directly to Firestore `users/{email}` and `users/{uid}` with full audit logging.

---

## [2.1.0] - 2026-10-21

### Added
- **Interactive A4 Attendance PDF Preview Modal (`CRPdfModal.tsx`)**: Displays an authentic in-app preview of the official Abdul Wali Khan University Mardan attendance report with university headers, summary statistics, verified student roster table, and direct PDF download action.
- **Attendance Finalized & Saved Confirmation Dialog (Screen 09)**: Success dialog featuring three dedicated actions: *View PDF Report*, *Go to History*, and *Back to Dashboard*.
- **Class Representative Profile Screen (`CRProfileView.tsx`)**: Profile view displaying student details, active section badge, Master Admin governance notice, portal switching action, and sign-out control.
- **Dynamic Method Support on `/api/auth/validate-cr`**: Server endpoint now accepts both `GET` and `POST` requests, reading `email` and `uid` from request query parameters or request body.
- **Comprehensive Documentation Suite**: Created `README.md`, `DATA_MODEL.md`, `FIREBASE_SETUP.md`, `SECURITY.md`, `TESTING.md`, `DEPLOYMENT.md`, `AGENTS.md`, `API_REFERENCE.md`, and `DECISIONS.md`. Upgraded `design.md`, `rules.md`, and `architecture.md`.

### Changed
- **Removed Hardcoded Subjects from `design.md`**: Stripped the static six-subject catalog from design documentation in compliance with the Configurable Academic Data architecture.
- **Repositioned CR Panel Dashboard Banner**: Moved the inline CR Panel launch card on `HomeScreen.tsx` directly below the Next Class card, matching Screen 04 of the reference storyboard.
- **Enforced Strict No-Fake-Data in Rosters**: Stripped all randomized fallback generators (`Math.random()`) from `classRosterData.ts`. If an assigned section has no enrolled students, views now render the required empty state: *"No students are assigned to this class yet."*
- **Empty State Enforcement in Attendance History**: Configured `CRAttendanceHistoryView.tsx` to render *"No attendance reports available."* when no records are present.

### Fixed
- **CR Panel Button Visibility After Role Grant**: Fixed the real-time role listener and elevation flow in `authService.ts` and `App.tsx` ensuring that granting CR access in Master Admin immediately reveals the CR Control Panel button in the hamburger menu (`SideDrawer.tsx`) and the inline card on `HomeScreen.tsx`.
- **Parameter Normalization on `/api/admin/grant-cr`**: Server now accepts either `assignedClass` or `targetClass` parameters interchangeably.

---

## [2.0.0] - 2026-10-20

### Added
- **Full-Stack Class Representative (CR) Panel**: Integrated the complete CR Workspace (`CRLayout.tsx`) with dashboard, student roster, single daily attendance marking, and faculty notifications.
- **Dual-Experience State Architecture**: Allows Class Representatives to toggle between the Student Portal and the CR Control Center seamlessly without logging out.
- **Server-Authoritative RBAC Endpoints**: Added `/api/auth/validate-cr`, `/api/admin/grant-cr`, `/api/admin/revoke-cr`, and `/api/cr/verify-operation` to `server.ts`.
- **Cloud Firestore RBAC Rules**: Deployed `firestore.rules` enforcing Master Admin exclusivity on `/crAssignments` and user role mutation guards.

---

## [1.0.0] - 2026-10-15

### Added
- **Initial Student Portal Baseline**: Core portal featuring Home dashboard, Next Class hero card, interactive semester timetable, enrolled classes document explorer, assignment submissions, personal attendance progress charts, and announcements.
- **Master Admin Control Room**: Initial administrative layout for user management and branding customization.
- **Cloudinary Integration**: Document and submission uploads proxied via server endpoint `/api/upload`.
