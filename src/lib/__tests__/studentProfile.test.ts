import assert from 'node:assert/strict';
import test from 'node:test';
import type { AdminUser } from '../../data/adminData';
import { INITIAL_STUDENT } from '../../data/portalData';
import { buildStudentProfileFromUser } from '../studentProfile';

const student: AdminUser = {
  uid: 'student-1', id: '', role: 'student', status: 'active',
  name: 'Student', email: 'student@example.test', registeredDate: '',
};

test('Missing enrollment data never assigns a default class or student number', () => {
  for (const profile of [INITIAL_STUDENT, buildStudentProfileFromUser(student)]) {
    for (const field of ['id', 'department', 'program', 'semester', 'session', 'section'] as const) {
      assert.equal(profile[field], '');
    }
  }
});

test('Only the same authenticated user may reuse cached profile information', () => {
  const previous = buildStudentProfileFromUser({
    ...student, department: 'Computing', sectionName: 'A', phone: 'fixture', studentId: 's1',
  });
  assert.equal(buildStudentProfileFromUser(student, previous).phone, 'fixture');
  const next = buildStudentProfileFromUser({ ...student, uid: 'student-2' }, previous);
  assert.equal(next.phone, '');
  assert.equal(next.id, '');
  assert.equal(next.section, '');
  assert.equal(next.department, '');
});

test('Representative roles retain real student enrollment data', () => {
  for (const role of ['cr', 'gr'] as const) {
    const profile = buildStudentProfileFromUser({ ...student, role, department: 'Computing',
      assignedClass: 'BSCS 4A', semester: '4th', academicSession: 'Spring', studentId: 's1' });
    assert.equal(profile.section, '4A');
    assert.equal(profile.program, 'BS Computing');
    assert.equal(profile.session, 'Spring');
    assert.equal(profile.id, 's1');
  }
});
