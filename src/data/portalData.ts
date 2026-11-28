import type { ProfileImageMetadata } from './adminData';

export interface StudentProfile {
  id: string;
  uid?: string;
  name: string;
  email: string;
  department: string;
  program: string;
  university: string;
  session: string;
  semester: string;
  section: string;
  cgpa: number;
  phone: string;
  emergencyContact: string;
  address: string;
  avatarUrl: string;
  profileImage?: ProfileImageMetadata | null;
  fatherName?: string;
}

export interface SubjectInfo {
  id: string;
  name: string;
  fullName: string;
  code: string;
  creditHours: string;
  teacher: string;
  teacherEmail: string;
  teacherUid?: string;
  assignedClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  room: string;
  iconName: 'code' | 'terminal' | 'monitor' | 'briefcase' | 'book' | 'calculator' | 'atom';
  color: string;
  totalNotes: number;
  totalAssignments: number;
}

export interface ScheduleItem {
  id: string;
  subjectId: string;
  subjectName: string;
  time: string;
  startTime: string; // e.g. "10:30"
  endTime: string;   // e.g. "11:20"
  room: string;
  day: 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri';
  dateNum: number;
  teacher: string;
  teacherUid?: string;
  teacherEmail?: string;
  status: 'upcoming' | 'in-progress' | 'completed';
  startsIn?: string;
}

export interface DailyAttendanceRecord {
  date: string;
  dayOfWeek: string;
  status: 'present' | 'absent';
  finalized: boolean;
  notes?: string;
}

export interface DocumentItem {
  id: string;
  subjectId: string;
  subjectName: string;
  subjectCode?: string;
  assignmentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  targetClass?: string;
  title: string;
  category: 'Lecture Notes' | 'Lab Manual' | 'Slides' | 'Past Papers' | 'Lectures' | 'Lab Work' | 'Others' | string;
  fileType: 'pdf' | 'pptx' | 'docx' | 'zip' | 'ppt' | 'doc' | string;
  fileSize: string;
  uploadDate: string;
  uploader: string;
  uploadedBy?: string;
  fileName?: string;
  fileUrl?: string;
  totalPages?: number;
  description: string;
  previewSnippet: string[];
  date?: string;
}

export type AssignmentSubmissionMode = 'online' | 'physical';

export interface AssignmentItem {
  id: string;
  subjectId: string;
  subjectName: string;
  teacher: string;
  title: string;
  questionPreview: string;
  fullInstructions: string;
  description?: string;
  dueDate: string;
  dueTime: string;
  deadlineAt?: string; // ISO 8601 string for server-level deadline checks
  totalMarks: number;
  attachmentName?: string;
  attachmentSize?: string;
  attachedFileName?: string;
  attachedFileUrl?: string;
  attachedFileSize?: string;
  voiceInstructionUrl?: string;
  voiceInstructionDuration?: number; // duration in seconds
  voiceInstructionDurationFormatted?: string; // e.g. "01:25"
  allowLate?: boolean;
  /** Submission mode: 'online' (students submit in portal) or 'physical' (hardcopy in class, teacher-controlled) */
  submissionMode?: AssignmentSubmissionMode;
  /** Explicit boolean mirror for Firestore security rules & UI checks (defaults to true for legacy assignments) */
  allowOnlineSubmission?: boolean;
  /** Optional classroom hand-in note for physical/hardcopy assignments */
  physicalInstructions?: string;
  /** True once teacher clicks "Finalize & Publish Results" on a physical assignment */
  resultsFinalized?: boolean;
  resultsFinalizedAt?: string;
  resultsFinalizedBy?: string;
  resultsFinalizedByUid?: string;
  status: 'todo' | 'submitted' | 'overdue' | 'graded' | 'active' | 'closed';
  submissionDate?: string;
  submittedContent?: string;
  submittedFileName?: string;
  submittedFileUrl?: string;
  submittedCount?: number;
  totalStudents?: number;
  grade?: string | number;
  teacherFeedback?: string;
  /** Per-student physical submission metadata merged into Student Portal view */
  submissionType?: AssignmentSubmissionMode;
  submittedPhysically?: boolean;
  autoZeroed?: boolean;
  publishedToStudent?: boolean;
  createdDate?: string;
  teacherEmail?: string;
  teacherUid?: string;
  subjectCode?: string;
  assignmentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  targetClass?: string;
  isLate?: boolean;
}

export interface NotificationItem {
  id: string;
  title: string;
  subject?: string;
  category: 'Assignments' | 'Uploads' | 'Schedule' | 'Cancellations' | 'Notices' | 'Marks' | 'Attendance';
  message: string;
  timestamp: string;
  read: boolean;
  actionTarget: {
    tab: 'home' | 'schedule' | 'classes' | 'assignments' | 'progress';
    subjectId?: string;
    documentId?: string;
    assignmentId?: string;
  };
}

export interface NoticeItem {
  id: string;
  title: string;
  subjectId?: string;
  subjectName?: string;
  subjectCode?: string;
  assignmentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  targetClass?: string;
  department: string;
  date: string;
  urgent: boolean;
  content: string;
  postedBy?: string;
  authorUid?: string;
  authorName?: string;
  authorRole?: 'admin' | 'teacher' | 'cr' | 'gr';
  audienceRoles?: Array<'student' | 'cr' | 'gr' | 'teacher'>;
  teacherAudienceMode?: 'enrolled_students' | 'students_and_cr' | 'cr_only' | 'gr_only' | 'cr_and_gr_only';
  targetGender?: 'all' | 'male' | 'female';
  pinPriority?: 'cr_top' | 'normal';
  createdAtMs?: number;
  category?: string;
}

// Clean initial student baseline for new enrollments
export const INITIAL_STUDENT: StudentProfile = {
  id: '26SE1001',
  name: 'Registered Student',
  email: 'student@awkum.edu.pk',
  department: 'Software Engineering',
  program: 'BS Software Engineering',
  university: 'Abdul Wali Khan University Mardan',
  session: '2026 – 2030',
  semester: '1st Semester',
  section: '1A',
  cgpa: 0.0,
  phone: '',
  emergencyContact: '',
  address: 'Garden Campus, Mardan, Khyber Pakhtunkhwa',
  avatarUrl: '',
  profileImage: null,
};

// Dynamic subjects baseline - populated from Master Admin curriculum in Firestore
export const SUBJECTS: SubjectInfo[] = [];

// Dynamic schedule items baseline - populated from official university schedules
export const SCHEDULE_ITEMS: ScheduleItem[] = [];

// Single daily attendance records for the class: initialized clean from initial stage
export const DAILY_ATTENDANCE_RECORDS: DailyAttendanceRecord[] = [];

export const ATTENDANCE_WEEKLY_TREND = [
  { label: 'Mon', percentage: 0, present: 0, total: 0 },
  { label: 'Tue', percentage: 0, present: 0, total: 0 },
  { label: 'Wed', percentage: 0, present: 0, total: 0 },
  { label: 'Thu', percentage: 0, present: 0, total: 0 },
  { label: 'Fri', percentage: 0, present: 0, total: 0 },
  { label: 'Sat', percentage: 0, present: 0, total: 0 },
  { label: 'Sun', percentage: 0, present: 0, total: 0, isWeekend: true },
];

export const ATTENDANCE_MONTHLY_TREND = [
  { label: 'Week 1', percentage: 0, present: 0, total: 0 },
  { label: 'Week 2', percentage: 0, present: 0, total: 0 },
  { label: 'Week 3', percentage: 0, present: 0, total: 0 },
  { label: 'Week 4', percentage: 0, present: 0, total: 0 },
];

// Clean real-time document materials (populated from Firestore documents)
export const DOCUMENTS: DocumentItem[] = [];

// Clean real-time assignments (populated from Firestore assignments)
export const ASSIGNMENTS: AssignmentItem[] = [];

// Clean real-time notifications (generated dynamically per student / Firestore alerts)
export const NOTIFICATIONS: NotificationItem[] = [];

// Clean announcements and notices (populated from Firestore announcements)
export const NOTICES: NoticeItem[] = [];
