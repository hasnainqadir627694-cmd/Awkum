import {
  AdminUser,
  ProfileImageMetadata,
  StudentEnrollment,
  StudentGender,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
} from './adminData';
import { getRegisteredUsers } from '../lib/authService';
import { filterStudentsStrictlyForSection } from '../lib/academicStructurePolicy';

export interface ClassStudentItem {
  id: string;
  uid?: string;
  name: string;
  rollNumber: string;
  fatherName: string;
  email: string;
  class: string; // e.g. 'BSCS 3A'
  gender?: StudentGender;
  status: 'active' | 'suspended';
  avatarUrl?: string;
  profileImage?: ProfileImageMetadata | null;
}

// Clean baseline roster: strictly empty by default.
// All authentic students are loaded from the authoritative Firestore 'users' collection.
export const BASE_CLASS_ROSTERS: Record<string, ClassStudentItem[]> = {};

/**
 * Returns the enrolled students for an assigned section from authoritative registered users
 * and optional active studentEnrollments using the unified strict 3-tier section membership policy.
 * Returns an empty array if no students are enrolled in this section yet (clean empty state).
 */
export function getEnrolledStudentsForClass(
  className: string,
  extraRegisteredUsers?: AdminUser[],
  options?: {
    sectionId?: string;
    className?: string;
    sectionName?: string;
    enrollments?: StudentEnrollment[];
    genderScope?: StudentGender | 'all';
  }
): ClassStudentItem[] {
  const cleanLabel = String(className || '').trim();
  const cleanSecId = String(options?.sectionId || '').trim();
  if (!cleanSecId && (!cleanLabel || cleanLabel.toLowerCase() === 'all')) {
    return [];
  }

  const sourceUsers =
    Array.isArray(extraRegisteredUsers) && extraRegisteredUsers.length > 0
      ? extraRegisteredUsers
      : getRegisteredUsers();

  const strictStudents = filterStudentsStrictlyForSection({
    users: sourceUsers,
    enrollments: options?.enrollments || [],
    targetSection: {
      sectionId: cleanSecId || undefined,
      className: options?.className || undefined,
      sectionName: options?.sectionName || undefined,
      sectionLabel: cleanLabel || undefined,
    },
    includeSuspended: true,
  });

  const mapped: ClassStudentItem[] = strictStudents.map((u) => {
    const repTag = isUserGR(u) ? ' (GR)' : isUserCR(u) ? ' (CR)' : '';
    return {
      id: u.id,
      uid: u.uid,
      name: `${u.name}${repTag}`,
      rollNumber: u.studentId || u.id,
      fatherName: u.fatherName || 'Not Recorded',
      email: u.email,
      class: cleanLabel || u.assignedClass || '',
      gender: normalizeStudentGender(u.gender, 'male'),
      status: u.status === 'suspended' ? ('suspended' as const) : ('active' as const),
      avatarUrl: u.avatarUrl,
      profileImage: u.profileImage ?? null,
    };
  });

  if (options?.genderScope === 'male' || options?.genderScope === 'female') {
    return mapped.filter((student) => student.gender === options.genderScope);
  }
  return mapped;
}
