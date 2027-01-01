import type { AdminUser } from '../data/adminData';
import { INITIAL_STUDENT, type StudentProfile } from '../data/portalData';

export function buildStudentProfileFromUser(user: AdminUser, prev?: StudentProfile): StudentProfile {
  const cleanStudentName =
    user.name && !user.name.includes('@')
      ? user.name
      : user.email
      ? user.email
          .split('@')[0]
          .replace(/[._-]/g, ' ')
          .replace(/\d+/g, '')
          .trim()
          .replace(/\b\w/g, (c) => c.toUpperCase())
      : 'Student';

  const previous = user.uid && prev?.uid === user.uid ? prev : INITIAL_STUDENT;
  const department = user.department || previous.department;
  const assignedSection = user.assignedClass?.trim().split(/\s+/).pop();
  return {
    ...previous,
    id: user.studentId || user.id || previous.id,
    uid: user.uid,
    name: cleanStudentName || 'Student',
    fatherName: user.fatherName || previous.fatherName || 'Not Provided',
    email: user.email,
    department,
    program: department ? `BS ${department.replace(/^BS\s+/i, '')}` : '',
    session: user.academicSession || previous.session,
    semester: user.semester || previous.semester,
    section: user.sectionName || assignedSection || previous.section,
    phone: user.phone ?? previous.phone,
    avatarUrl: user.avatarUrl && !user.avatarUrl.includes('images.unsplash.com')
      ? user.avatarUrl : previous.avatarUrl,
    profileImage: user.profileImage !== undefined ? user.profileImage : previous.profileImage,
  };
}
