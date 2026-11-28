MASTER IMPLEMENTATION TASK

AWKUM CLASSHUB — TEACHER CLASS CANCELLATION & REAL-TIME STUDENT NOTIFICATION SYSTEM

Complete Full-Stack Implementation, Timetable Integration, Individual Class Cancellation, Student Notifications, Dashboard Synchronization and Verification

Act as a senior multidisciplinary engineering team consisting of:

- Principal Software Architect
- Senior Frontend Engineer
- Firebase / Firestore Backend Engineer
- Timetable and Scheduling Engineer
- Authentication and Authorization Engineer
- Notification Systems Engineer
- UI/UX Designer
- Application Security Engineer
- QA and Test Automation Engineer

Implement a complete Teacher Class Cancellation & Student Notification System inside the EXISTING AWKUM ClassHub application.

This system must allow an authorized teacher to view all of their scheduled classes for the current day, independently cancel a specific class occurrence, and automatically notify the students enrolled in that exact class and section.

The cancelled status must immediately appear in the Student Portal's Today's Schedule and relevant class cards.

This is a real implementation task, not a UI-only prototype.

---

PART 1 — PROJECT INSPECTION AND NON-NEGOTIABLE RULES

Before implementation, inspect the actual existing AWKUM ClassHub codebase.

Read applicable project instructions and technical documentation, including:

- AGENTS.md
- GEMINI.md
- README
- PRD / SRS / TRD
- Existing architecture documentation
- Firestore schema documentation
- Firebase Security Rules
- Cloud Functions/backend documentation
- Timetable and scheduling documentation
- Teacher assignment documentation
- Student notification documentation
- Attendance implementation documentation

Discover the actual Agent Skills installed in the project and read relevant SKILL.md files before implementation.

Prioritize Firebase, Firestore, scheduling, backend, notifications, authentication, frontend, UI/UX and testing skills.

Inspect these existing systems

1. Teacher Portal and hamburger navigation.
2. Teacher Authentication and role resolution.
3. Teacher registration and profile records.
4. Teacher subject assignments.
5. Multi-Subject Teaching System.
6. Global Subject Switcher.
7. Academic Classes and Sections.
8. Section Subject Offerings.
9. Published weekly timetable.
10. Scheduled class and teacher relationships.
11. Student enrollment records.
12. Student Portal dashboard.
13. Today's Schedule and Next Class components.
14. Current/Next Class card.
15. In-app notification system.
16. Push notification infrastructure, if available.
17. CR appointments and CR Panel.
18. Live Attendance and Temporary Attendance Assistant.
19. Existing cancellation, archive or schedule exception mechanisms, if any.

Identify reusable components and services.

Extend existing functionality rather than creating duplicate systems.

Non-negotiable constraints

- Work only inside the existing AWKUM ClassHub project.
- Do not create another Firebase project or application.
- Do not redesign unrelated pages.
- Do not break existing Student, Teacher, CR or Master Admin portals.
- Do not introduce fake schedules, classes, students, teachers or notifications.
- Firestore remains the authoritative source of application business data.
- Firebase Authentication UID remains the canonical identity.
- All cancellation permissions must be enforced by trusted backend logic and Firestore Security Rules.
- Do not trust frontend state as proof of teacher ownership.
- Do not mutate recurring weekly timetable records when cancelling one date's class.
- Do not delete historical attendance, academic or timetable records.
- Do not use localStorage as a replacement for Firestore.
- Preserve existing Multi-Subject Teacher Assignments and automatic subject fallback.
- Do not deploy to production or execute destructive migrations without authorization.
- Do not claim successful implementation without actual testing and verification.

---

PART 2 — CORE FUNCTIONAL REQUIREMENT

Implement this architecture:

Teacher → Today's Classes → Select Specific Class → Confirm Cancellation → Backend Records Cancellation → Notify Exact Enrolled Students → Student Dashboard Displays Cancelled Status

The cancellation must apply to:

One specific scheduled class occurrence on one specific academic date.

It must not automatically cancel:

- The entire subject.
- The entire section.
- The entire class.
- The teacher's other classes.
- The same subject in another section.
- The recurring weekly timetable.
- Future classes on subsequent dates.

For example:

A teacher has:

- BSSE — Section A — Programming Fundamentals.
- BSSE — Section B — Artificial Intelligence.
- BSCS — Section A — Mathematics.

If the teacher cancels BSSE Section A Programming Fundamentals today, the other scheduled classes must remain unaffected.

---

PART 3 — TEACHER PORTAL: TODAY'S CLASSES

Add a dedicated option to the existing Teacher Portal navigation.

Navigation label: Today's Classes

Use an appropriate existing Lucide icon, such as "calendar-days".

Requirements:

- Visible only to authorized Teacher Portal users.
- Work on desktop and mobile.
- Preserve existing hamburger menu items.
- Reuse existing navigation and page components.
- Do not create a separate teacher scheduling application.

3.1 Automatically load today's schedule

When the teacher opens Today's Classes, retrieve all actual scheduled classes for the current academic date.

The list must include every eligible class taught by that teacher across all active assignments.

For example, a teacher may have:

Subject| Class| Section| Time| Room
Programming Fundamentals| BSSE| A| 09:00–10:00| 204
Artificial Intelligence| BSSE| B| 11:00–12:00| 305
Mathematics| BSCS| A| 14:00–15:00| 102

These are illustrative values. The actual list must come from Firestore timetable and teacher assignment records.

Do not make the teacher select a subject through the Global Subject Switcher before seeing the full daily schedule.

Today's Classes should aggregate the teacher's complete authorized schedule across all assignments.

3.2 Exact academic identity

Every scheduled class card must clearly identify:

- Subject name.
- Subject code, where available.
- Class name.
- Section.
- Scheduled start time.
- Scheduled end time.
- Room number.
- Current cancellation/status state.

Never identify a scheduled class using the subject name alone.

Use its exact scheduled occurrence and academic relationships.

3.3 Minimal premium card design

Use a professional, minimal institutional design consistent with the existing AWKUM ClassHub interface.

Each class entry should display:

- Prominent subject name.
- Clearly visible class and section.
- Readable time range.
- Highlighted room information.
- Small, clear status.
- Cancel This Class action, where authorized.

Avoid excessive text, unnecessary cards, neon colours, decorative gradients, emojis and redundant controls.

Keep all information readable on mobile screens.

3.4 Daily schedule status

Each class should have an appropriate state:

- Upcoming.
- Live.
- Completed.
- Cancelled.
- Restored, where applicable.

The status must be derived from the authoritative scheduled occurrence and current backend state.

Do not display fake counts or hardcoded schedule information.

3.5 Ordering

Sort the schedule by actual scheduled start time.

Cancelled classes must remain visible in Today's Classes so the teacher can see the cancellation history for that day.

Completed classes must retain their historical status and must not accidentally expose a normal cancellation action.

---

PART 4 — INDIVIDUAL CLASS CANCELLATION ACTION

Each eligible class card must have:

Cancel This Class

This action must operate only on the selected scheduled occurrence.

4.1 Cancellation eligibility

A teacher may cancel a scheduled occurrence only when:

1. The teacher is authenticated.
2. The teacher has an active assignment for the exact subject offering.
3. The scheduled occurrence belongs to that teacher.
4. The occurrence belongs to the current institution and academic scope.
5. The occurrence is on the applicable academic date.
6. The occurrence is not already cancelled.
7. The occurrence has not been completed.
8. The cancellation is within the permitted institutional cancellation window.

Do not allow a teacher to cancel another teacher's class merely by changing a schedule ID or URL.

The frontend button visibility must reflect these rules, but the backend must independently enforce them.

4.2 Cancellation confirmation dialog

Clicking Cancel This Class must open a clear confirmation interface.

Display:

- Subject name and code.
- Class.
- Section.
- Date.
- Scheduled start and end time.
- Room.
- Teacher identity.
- Number of active enrolled students who will receive notification.

Provide an optional cancellation reason.

Suggested reasons:

- Teacher Unavailable.
- Personal Emergency.
- Academic Activity.
- Institutional Reason.
- Other.

Allow a short optional explanation where appropriate.

Do not force teachers to provide unnecessary long descriptions.

Actions:

- Confirm Cancellation.
- Go Back.

The Cancel action must require explicit confirmation.

Do not execute the cancellation immediately when the teacher first clicks the card action.

4.3 Final cancellation confirmation

Before accepting the operation, the backend must revalidate that the scheduled occurrence is still eligible for cancellation.

Prevent:

- Double-click cancellation.
- Duplicate cancellation records.
- Concurrent cancellation by multiple clients.
- Cancellation of a different section's class.
- Cancellation by a revoked teacher assignment.

Only show success after the authoritative backend operation has completed.

---

PART 5 — CANCELLATION MUST AFFECT ONLY ONE DATE'S OCCURRENCE

This is a critical architectural requirement.

The existing timetable may contain recurring weekly entries.

For example:

Programming Fundamentals is scheduled every Wednesday for BSSE Section A.

If the teacher cancels Wednesday's class:

- Cancel only that Wednesday's occurrence.
- Do not delete the recurring timetable entry.
- Do not change future Wednesdays.
- Do not affect Thursday or other days.
- Do not affect another section's Programming Fundamentals class.
- Do not modify unrelated teacher assignments.

The next scheduled weekly occurrence must continue to display as Upcoming.

Recommended architecture

Use the existing scheduled class occurrence model if it already exists.

If the current architecture stores only recurring timetable definitions, introduce an appropriate occurrence-specific override or cancellation exception.

Conceptual structure:

"classScheduleExceptions/{exceptionId}"

Potential fields:

- institutionId
- scheduledSessionId
- recurrenceId, where applicable
- teacherUid
- classId
- sectionId
- sectionSubjectOfferingId
- occurrenceDate
- originalStartTime
- originalEndTime
- status
- cancellationReason
- cancellationNote
- cancelledBy
- cancelledAt
- restoredAt
- restoredBy

Use the existing application schema where compatible.

Do not duplicate the entire timetable for each cancelled date.

Unique occurrence identity

Every individual scheduled occurrence must have a stable identity.

Use a deterministic occurrence ID or a safe equivalent derived from:

- Recurring schedule ID.
- Actual occurrence date.
- Academic session.
- Other fields required by the existing timetable model.

Prevent two cancellation operations from creating conflicting overrides for the same scheduled occurrence.

---

PART 6 — BACKEND CANCELLATION OPERATION

Implement a trusted backend operation using the existing Firebase architecture.

Conceptual operation:

"cancelScheduledClassOccurrence"

The final name must follow project conventions.

The operation must:

1. Authenticate the teacher.
2. Derive the teacher UID from the authenticated request.
3. Retrieve the exact scheduled occurrence.
4. Verify the teacher's active assignment.
5. Verify exact subject offering, class and section.
6. Verify the occurrence date and status.
7. Check attendance and completion dependencies.
8. Validate the cancellation reason.
9. Retrieve eligible active student enrollments for the exact section.
10. Create the occurrence-specific cancellation exception.
11. Mark the occurrence as Cancelled through the authoritative scheduling service.
12. Preserve the original recurring timetable.
13. Create cancellation notification delivery records.
14. Record the teacher UID and server timestamp.
15. Return the authoritative cancellation result.

Use a Firestore transaction or appropriate atomic state transition.

The operation must be idempotent.

If the same cancellation request is submitted again, do not create another cancellation record or duplicate notification delivery.

6.1 Attendance dependency check

Integrate with the existing attendance system.

If the cancelled occurrence has an existing attendance record or temporary assistant task:

- Do not delete its history.
- Do not mark students Absent automatically.
- Do not create attendance for a cancelled session.
- Do not expose Live Attendance for the cancelled occurrence.
- Revoke or close an active assistant task for that exact occurrence only when appropriate.
- Preserve already saved attendance entries.
- Record the cancellation and any resulting attendance state transition.

If official attendance is already confirmed for that occurrence or the institution's daily attendance record has already been finalized, do not silently overwrite it.

Apply an explicit policy:

- Normal teacher cancellation should be blocked for completed or officially finalized attendance.
- If an in-progress attendance record exists, show a warning and use a controlled backend cancellation/reconciliation process that preserves all entries and audit history.
- Any exceptional change after official confirmation must require the appropriate authorized Admin process.

Important: Under the existing whole-section daily attendance model, cancelling one scheduled subject must not automatically cancel or delete the section's entire daily attendance record if other eligible scheduled classes remain.

Only the affected occurrence's attendance eligibility must be changed.

---

PART 7 — AUTOMATIC STUDENT NOTIFICATIONS

When a cancellation is successfully committed, notify all eligible students enrolled in the exact class and section.

The notification must be generated from authoritative enrollment records.

7.1 Notification recipients

Include:

- Active students enrolled in the exact class and section for the relevant academic session.
- The assigned CR, if not already included as an enrolled student.

Do not notify:

- Students from another section.
- Students from another class.
- Unrelated teachers.
- Students with ended, revoked or ineligible enrollments.
- All users in the institution.

Deduplicate recipients by Firebase UID.

If a CR is also an enrolled student, they must receive only one notification.

7.2 In-app notification

Create a real in-app notification for each eligible recipient.

Example:

Class Cancelled

Programming Fundamentals

BSSE — Section A

Wednesday, 25 November 2026

09:00 AM – 10:00 AM

"Your scheduled class has been cancelled by your teacher."

Include an accurate cancellation time and reason if applicable.

Provide a direct navigation action to the relevant timetable/class details where existing routing permits.

The notification must be linked to the exact scheduled occurrence.

7.3 Push notifications

If the existing Firebase Cloud Messaging infrastructure supports push notifications:

- Send a cancellation push notification to eligible students.
- Respect notification permission settings.
- Use the existing device token architecture.
- Avoid exposing private information in notification payloads.
- Handle invalid or expired device tokens.
- Keep in-app notifications as the authoritative fallback.

Do not introduce an unrelated push notification provider unnecessarily.

7.4 Reliable notification delivery

Notification generation must not fail silently if the student list is large.

Use an appropriate backend notification queue or outbox pattern.

Requirements:

- Store the cancellation successfully before notification fan-out.
- Track notification delivery independently.
- Use idempotent notification identifiers.
- Prevent duplicate notifications during retries.
- Support chunked delivery for large sections.
- Record delivery status where appropriate.
- Retry transient failures safely.
- Do not rollback a valid cancellation just because one push notification fails.

Once the cancellation is authoritative, the Student Portal must show the Cancelled state even if a push notification could not be delivered.

---

PART 8 — STUDENT PORTAL: REAL-TIME CANCELLED STATUS

Integrate the cancellation status into the existing Student Portal timetable and dashboard.

Do not build an unrelated cancellation page.

Update the actual existing components, including where applicable:

- Today's Schedule.
- Next Class Today.
- Current Class card.
- Weekly Timetable.
- Class details.
- Relevant in-app notification views.

8.1 Cancelled class card

Once a teacher cancels the occurrence, all eligible students must see:

Cancelled

Display:

- Subject name.
- Subject code.
- Class.
- Section.
- Original scheduled time.
- Room.
- Teacher profile image.
- Teacher name.
- Cancellation status.
- Optional cancellation reason.

The original schedule information must remain visible.

Do not remove the card from Today's Schedule.

Do not show a confusing countdown.

Do not display "Class in Progress" or "Upcoming" for a cancelled occurrence.

8.2 Immediate status update

After the cancellation is committed, the affected Student Portal views must update through the existing real-time synchronization architecture.

Students should not need to:

- Logout.
- Re-login.
- Manually refresh.
- Re-register.
- Reopen their account.

Use the current Firestore listener architecture or another appropriate authoritative update mechanism.

Avoid introducing a listener per student card.

8.3 Teacher profile image

Preserve the existing Cloudinary-backed teacher profile image functionality.

A cancelled class card must continue to resolve the correct teacher image through the canonical teacher UID.

Do not delete, hide or replace the teacher's profile image because the class was cancelled.

Maintain the existing premium visual design of the Current / Next Class card.

8.4 Cancellation at the actual start time

If the class is cancelled before its scheduled start:

- Immediately display Cancelled.
- Retain the class in Today's Schedule.
- Do not expose Live Attendance.
- Do not trigger attendance marking.

When the original scheduled start time arrives:

- Keep the card visibly Cancelled.
- Do not change it to Live.
- Do not show a countdown.
- Do not send another cancellation notification.
- Do not trigger a class-start event.

If the cancelled class was the current featured class, the card may show the cancellation state until the next scheduled non-cancelled class becomes the appropriate featured class, while keeping the cancelled entry visible in the full daily schedule.

---

PART 9 — SMART NEXT CLASS AND DASHBOARD BEHAVIOUR

The existing Next Class Today component must become cancellation-aware.

When selecting the next class:

1. Retrieve today's scheduled occurrences.
2. Resolve each occurrence's authoritative status.
3. Exclude cancelled occurrences from live/upcoming class selection.
4. Exclude completed occurrences from upcoming selection.
5. Select the next valid, non-cancelled occurrence.
6. Keep cancelled classes visible separately in Today's Schedule.

Expected behaviour:

- If the first class is cancelled, the next valid scheduled class becomes the next upcoming class.
- The cancelled class remains visible with its Cancelled badge.
- A cancelled class must not have an active countdown.
- If every remaining class is cancelled or completed, show a clean "No Upcoming Classes" state.
- Do not hide the complete schedule history.

The dashboard must never show an incorrect teacher, subject or room after skipping a cancelled occurrence.

---

PART 10 — LIVE ATTENDANCE INTEGRATION

Integrate cancellation with the existing Smart Live Attendance and Temporary Attendance Assistant system.

If a scheduled class occurrence is cancelled:

- Do not create new Live Attendance for that cancelled occurrence.
- Do not expose a new assistant attendance action for it.
- Do not treat its scheduled time as a live class.
- Do not allow students to mark attendance for the cancelled occurrence.
- Do not create a Previous Class Attendance task for a class that never took place.
- Do not automatically mark enrolled students Absent.
- Preserve existing historical daily attendance records.
- Preserve unrelated attendance sessions in the same section.

If the application uses one whole-section daily attendance record, cancelling one class occurrence must not automatically terminate the entire day's attendance eligibility when other valid scheduled classes remain.

If an active temporary attendance task is associated specifically with the cancelled occurrence:

- Revalidate it on the backend.
- Safely revoke or close that occurrence-specific task.
- Notify the assistant/CR that the scheduled class was cancelled.
- Preserve already recorded entries.
- Do not allow further writes for the cancelled occurrence.
- Keep all audit history.

Do not let stale attendance listeners reactivate a cancelled session.

---

PART 11 — CANCELLATION HISTORY AND RESTORE CLASS

Maintain an authoritative history of cancelled scheduled occurrences.

Teacher must be able to see which classes were cancelled today.

Display:

- Subject.
- Class and section.
- Original time.
- Cancellation date/time.
- Reason.
- Current status.

11.1 Restore Class

Provide a controlled "Restore Class" option for an accidentally cancelled occurrence.

Recommended default policy:

- Teacher may restore an occurrence before its scheduled end time if the institution's cancellation policy allows it.
- After the scheduled end time, restoration should require the appropriate authorized Admin workflow.
- Completed historical occurrences cannot be restored through an ordinary teacher action.

On restoration:

1. Authenticate and authorize the teacher.
2. Verify the exact occurrence.
3. Verify that restoration is permitted.
4. Mark the occurrence as restored through the authoritative backend.
5. Preserve the original cancellation record.
6. Record who restored it and when.
7. Notify the same eligible section students.
8. Remove the Cancelled state from the active schedule.
9. Restore its correct Scheduled or Live status based on server time and timetable.
10. Re-evaluate attendance eligibility only if the original live class is genuinely still in progress and attendance policy allows it.

A restoration must not create another recurring timetable entry.

A restore notification should clearly communicate that the previously cancelled class is scheduled to take place.

11.2 Audit history

Maintain:

- Cancelled by.
- Cancelled at.
- Cancellation reason.
- Previous status.
- Restored by, if applicable.
- Restored at.
- Notification operation ID.

Do not permanently erase cancellation history when restoring a class.

---

PART 12 — MULTI-CLASS AND MULTI-SUBJECT TEACHER COMPATIBILITY

The feature must integrate with the existing Multi-Subject Teaching architecture.

A single teacher may teach:

- BSSE Section A — PF101.
- BSSE Section B — PF101.
- BSCS Section A — Mathematics.
- AI Section B — Artificial Intelligence.

Today's Classes must aggregate all scheduled classes associated with the teacher's authorized assignments.

The teacher must be able to cancel an eligible occurrence regardless of the currently selected Subject Switcher item.

Each occurrence must still be bound to its precise:

- Teacher UID.
- Class ID.
- Section ID.
- Subject ID.
- Section Subject Offering ID.
- Scheduled Session ID.
- Occurrence Date.

Canceling the same subject in BSSE Section A must not affect:

- BSSE Section B.
- BSCS Section A.
- AI Section B.
- Any future recurrence.
- Any unrelated teacher.

Preserve the existing Global Subject Switcher behaviour.

Preserve independent teacher assignment revocation and automatic subject fallback.

A teacher whose assignment is revoked must not continue cancelling occurrences belonging to that revoked assignment.

---

PART 13 — TIME, DATE AND SCHEDULING RELIABILITY

Use the existing authoritative timetable architecture.

Timezone:

Asia/Karachi

Requirements:

- Use server timestamps for cancellation events.
- Use the institution's configured timezone for occurrence dates.
- Do not trust the device clock for cancellation authorization.
- Correctly identify the occurrence date from recurring schedules.
- Respect schedule effective dates.
- Respect schedule exceptions.
- Respect academic holidays and class cancellation records where already supported.
- Avoid duplicate occurrences.
- Handle midnight and date boundaries correctly.
- Prevent old cancellation exceptions from affecting a future occurrence.

The user-facing date should be understandable and locally formatted.

Never calculate a future cancellation by using only the current UTC date.

---

PART 14 — FIRESTORE DATA ARCHITECTURE

Inspect the current Firestore schema before creating or changing collections.

Reuse existing scheduled occurrence and notification infrastructure where possible.

The following is conceptual, not a mandatory schema replacement.

14.1 Scheduled Class Cancellation

"classScheduleExceptions/{exceptionId}"

Potential fields:

- institutionId
- scheduledSessionId
- recurringScheduleId
- teacherUid
- classId
- sectionId
- subjectId
- sectionSubjectOfferingId
- occurrenceDate
- originalStartTime
- originalEndTime
- status
- cancellationReason
- cancellationNote
- cancelledBy
- cancelledAt
- restoredBy
- restoredAt
- createdAt
- updatedAt

14.2 Notification Records

Reuse the existing student notification collection if available.

Potential fields:

- notificationId
- recipientUid
- type
- scheduledSessionId
- classId
- sectionId
- subjectId
- title
- message
- createdAt
- readAt
- deliveryStatus

14.3 Notification Outbox

If needed by the current notification architecture, use a backend-controlled notification job/outbox.

Potential fields:

- eventId
- scheduledSessionId
- exceptionId
- eventType
- recipientBatch
- status
- attempts
- createdAt
- processedAt
- lastError

14.4 Data integrity

- Stable occurrence identity.
- Exact teacher ownership.
- Exact subject offering relationship.
- Exact student enrollment scope.
- Unique cancellation exception per occurrence.
- Idempotent cancellation.
- Idempotent restoration.
- Idempotent notification fan-out.
- Server-controlled timestamps.
- Proper audit history.

Do not duplicate complete timetable documents into the cancellation collection unless the current architecture explicitly requires a snapshot.

Preserve original schedule records.

---

PART 15 — BACKEND OPERATIONS AND SECURITY

Inspect existing Cloud Functions and trusted backend operations.

Reuse existing services.

Possible logical operations:

- "getTeacherTodaysClasses"
- "getScheduledOccurrenceDetails"
- "cancelScheduledClassOccurrence"
- "restoreScheduledClassOccurrence"
- "getStudentTodaysSchedule"
- "getCancellationHistory"
- "processClassCancellationNotifications"
- "getCancellationNotificationStatus"

Use existing naming conventions wherever equivalent operations already exist.

Every protected backend operation must:

1. Authenticate the requester.
2. Derive the acting UID from the authenticated context.
3. Verify current role.
4. Verify exact teacher assignment.
5. Verify the scheduled occurrence.
6. Verify class, section and subject relationships.
7. Verify the date and cancellation eligibility.
8. Verify current status.
9. Prevent duplicate state transitions.
10. Record audit metadata.
11. Return authoritative operation results.

Security Rules

Review the existing Firestore Security Rules before modifying them.

Do not use unrestricted authenticated reads or writes.

Teacher:

- May retrieve their authorized daily schedule.
- May cancel only their exact authorized scheduled occurrences.
- May restore only where permitted.
- Cannot modify the recurring timetable through a cancellation request.
- Cannot cancel another teacher's class.

Student:

- May read cancellation information for their own active enrollment.
- May read relevant cancellation notifications.
- Cannot cancel or restore any occurrence.

CR:

- May read cancellation information relevant to their appointed section.
- Must not acquire teacher cancellation authority.

Master Admin:

- May inspect cancellation history and perform authorized administrative override/restore actions according to existing permissions.

The frontend must never be the only enforcement layer.

---

PART 16 — UI/UX DESIGN REQUIREMENTS

Follow the existing AWKUM ClassHub visual design system.

The Today's Classes page must be professional, minimal, premium and information-first.

Use:

- Clear subject titles.
- Readable timings.
- Distinct class and section labels.
- Prominent room number.
- Minimal status indicators.
- Restrained institutional colours.
- Consistent typography.
- Compact spacing.
- Responsive mobile layout.
- Accessible confirmation dialogs.

Cancellation status should be visually noticeable but not excessively decorative.

Avoid:

- Excessive text.
- Neon colours.
- Unnecessary gradients.
- Decorative emojis.
- Oversized cards.
- Redundant information.
- Fake countdowns.
- Inert buttons.
- Unnecessary modals.

The student card must retain the existing teacher image and current class information design where applicable.

Do not redesign unrelated dashboards.

---

PART 17 — ERROR HANDLING AND RECOVERY

Handle the following cases correctly:

- No classes scheduled today.
- Teacher assignment revoked.
- Class already cancelled.
- Class already completed.
- Cancellation attempt outside allowed time.
- Unauthorized teacher.
- Schedule occurrence missing.
- Class schedule changed.
- Section archived.
- Subject offering deactivated.
- Notification delivery failure.
- Network interruption.
- Duplicate cancellation request.
- Duplicate restore request.
- Student enrollment changes.
- Teacher profile or contact information missing.
- Stale frontend timetable state.

Requirements:

- Clear messages.
- No false success.
- No infinite loading.
- No duplicate notifications.
- Safe retry for transient failures.
- Preserve cancellation state if notification delivery is delayed.
- Keep UI synchronized with authoritative Firestore state.

If cancellation succeeds but some notifications fail, the teacher must see that cancellation succeeded and that notification delivery is pending or partially failed.

Do not rollback an authoritative cancellation simply because a push notification could not be delivered.

---

PART 18 — TESTING AND VERIFICATION

Do not stop after implementing the UI.

Use Firebase Emulator and the existing test infrastructure wherever available.

Verify the complete workflow.

Test A — Today's Classes Loading

Teacher with assignments across multiple classes and sections logs in.

Expected:

- All today's eligible scheduled occurrences appear.
- Each has the correct subject, class, section, room and time.
- No unrelated teacher schedule appears.

Test B — Single Class Cancellation

Teacher cancels:

BSSE — Section A — PF101.

Expected:

- Only that scheduled occurrence is cancelled.
- Its cancellation is stored authoritatively.
- Other scheduled classes remain unchanged.

Test C — Recurring Timetable Preservation

Cancel today's Wednesday class.

Expected:

- Next Wednesday's recurring schedule remains active.
- Original timetable is not deleted or permanently modified.

Test D — Student Notifications

Section A has active enrolled students.

Expected:

- All eligible Section A students receive in-app cancellation notifications.
- The CR receives notification.
- Section B students receive nothing.
- Duplicate recipients are removed.

Test E — Student Dashboard

A Section A student opens Student Portal.

Expected:

- Correct class card remains visible.
- Cancelled badge appears immediately.
- Original time and room remain visible.
- Teacher name and profile image remain correct.

Test F — Cancellation at Class Start

Class was cancelled before its scheduled start.

Expected at the scheduled time:

- It remains Cancelled.
- No live-class status.
- No countdown.
- No attendance activation.

Test G — Next Class Resolution

The first class is cancelled.

Expected:

- The next valid non-cancelled occurrence becomes Next Class Today.
- Cancelled class remains visible in the full daily schedule.

Test H — Multi-Subject Teacher

Teacher has the same PF101 subject in BSSE Section A and Section B.

Expected:

- Cancelling Section A does not change Section B.

Test I — Unauthorized Cancellation

Teacher attempts to cancel another teacher's scheduled occurrence by changing an ID.

Expected: Backend rejects.

Test J — Duplicate Request

Send the same cancellation request twice.

Expected:

- One cancellation exception.
- One logical notification event per recipient.
- No duplicate cancellation state.

Test K — Attendance Integration

Cancel a class before attendance begins.

Expected:

- No live attendance for the cancelled occurrence.
- No assistant task is created for it.
- No student is marked Absent automatically.

Test L — Existing Daily Attendance

Section has already started its daily attendance through another valid session.

One different scheduled class is cancelled.

Expected:

- Existing daily attendance is preserved.
- Unrelated attendance opportunities are unaffected.

Test M — Restore Class

Teacher restores a cancelled eligible occurrence before its end time.

Expected:

- Exact occurrence returns to its permitted scheduled/live state.
- Students receive a restoration notification.
- Original cancellation history remains intact.

Test N — Large Section

Simulate a section with a large number of enrolled students.

Expected:

- Cancellation is saved reliably.
- Notification delivery is chunked.
- No duplicate recipients or false success.

Test O — Network Failure

Interrupt notification delivery after successful cancellation.

Expected:

- Cancellation remains authoritative.
- Notification jobs retry safely.
- UI accurately reports pending/failed delivery.

Test P — Past Class

Teacher attempts to cancel an already completed occurrence.

Expected: Normal teacher cancellation is rejected.

Test Q — Existing Application Regression

Verify:

- Student Portal.
- Teacher Portal.
- CR Panel.
- Master Admin.
- Timetable.
- Attendance.
- Temporary Attendance Assistant.
- Multi-Subject Teaching.
- Subject Switcher.
- Teacher profile images.
- Student profile images.
- Notifications.
- Quizzes.
- Assignments.
- Documents.

No unrelated functionality may regress.

Technical verification

Execute:

- TypeScript checks.
- Lint checks.
- Production build.
- Unit tests.
- Backend integration tests.
- Firestore Emulator Security Rules tests.
- Transaction and concurrency tests.
- Notification retry/idempotency tests.
- Timetable/date/time boundary tests.
- Relevant end-to-end tests.

Fix errors introduced by the implementation.

Report pre-existing test failures separately from new failures.

Never invent successful test results.

---

PART 19 — DOCUMENTATION AND DEPLOYMENT

Update the existing project documentation to include:

- Today's Classes workflow.
- Scheduled occurrence identity.
- Cancellation exception architecture.
- Teacher cancellation authorization.
- Student notification fan-out.
- Cancellation-aware dashboard logic.
- Next-class resolution.
- Attendance integration.
- Restore Class workflow.
- Audit history.
- Firestore schema and indexes.
- Backend operations.
- Security Rules.
- Notification delivery and retries.
- Testing and recovery instructions.

Clearly identify whether deployment requires:

- Frontend changes.
- Firestore Security Rules.
- Cloud Functions.
- Firestore indexes.
- Scheduled jobs.
- Firebase Cloud Messaging configuration.

Do not assume Rules deployment also deploys Cloud Functions or scheduled functions.

Do not deploy to production without authorization.

---

PART 20 — FINAL IMPLEMENTATION REPORT

After implementation, provide a factual report containing:

1. Today's Classes page implemented.
2. Timetable aggregation changes.
3. Cancellation confirmation workflow.
4. Individual occurrence cancellation backend operation.
5. Recurring timetable preservation.
6. Student notification delivery.
7. Student Dashboard cancellation status.
8. Next Class Today synchronization.
9. Attendance integration.
10. Restore Class functionality.
11. Firestore changes.
12. Backend functions.
13. Security Rules and indexes.
14. Files modified and created.
15. Tests actually executed and results.
16. Required deployment steps.
17. Any remaining blockers.

Clearly distinguish:

- Implemented locally.
- Tested successfully.
- Requires Firebase deployment.
- Requires configuration.
- Not implemented or blocked.

Do not claim production readiness without appropriate verification.

---

FINAL EXECUTION INSTRUCTION

Implement the complete Teacher Class Cancellation & Student Notification System inside the EXISTING AWKUM ClassHub application.

Do not create a new timetable or notification application.

Extend the existing teacher assignment, timetable, student enrollment, Student Dashboard and Firebase notification architectures.

The teacher must see all of their actual scheduled classes for today, across different authorized classes and sections.

The teacher must be able to cancel one specific scheduled occurrence through explicit confirmation.

The cancellation must be securely recorded against the exact scheduled occurrence, without modifying its recurring weekly timetable.

All eligible students from the exact section must receive a real in-app notification and push notification where supported.

Every affected Student Dashboard must immediately display the class as Cancelled, including when the original scheduled start time arrives.

Cancelled occurrences must never activate attendance or generate automatic Absent marks.

Other scheduled classes, sections, subjects, teachers, future timetable occurrences and historical academic records must remain unaffected.

FINAL ACCEPTANCE CRITERIA:

1. Teacher Portal displays all of the teacher's actual scheduled classes for today.
2. Each class clearly displays subject, class, section, timing and room.
3. Teacher can cancel only an authorized specific class occurrence.
4. Cancellation requires explicit confirmation.
5. Recurring weekly timetable remains unchanged.
6. Cancellation is recorded reliably in Firestore.
7. All eligible students in the exact section receive notification.
8. Student Dashboard immediately displays Cancelled.
9. Cancelled class never appears as Live or activates attendance.
10. Next Class Today skips cancelled occurrences while the full schedule retains them.
11. Cancelling one section does not affect another section with the same subject.
12. Restore Class works within authorized policy and preserves history.
13. Existing attendance and assistant tasks are handled safely.
14. Unauthorized teachers cannot cancel other teachers' classes.
15. All existing AWKUM ClassHub functionality remains intact.

Implement the complete feature, verify the real Firebase operations, run the relevant tests, fix regressions and provide an accurate implementation report.