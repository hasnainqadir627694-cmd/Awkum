import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isScopedContentMatch } from '../multiSubjectTeachingPolicy';

const ROOT = process.cwd();

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('TeacherLayout dashboard quick actions synchronously switch tabs and open target modals', () => {
  const layoutSrc = readSource('src/components/teacher/TeacherLayout.tsx');

  // Verify dedicated immediate handlers exist and switch to the owning tab before/with opening the modal
  assert.match(
    layoutSrc,
    /const handleQuickCreateAssignment = \(\) => \{[\s\S]*?setActiveTab\('assignments'\);[\s\S]*?setIsOpenCreateAsgModal\(true\);/
  );
  assert.match(
    layoutSrc,
    /const handleQuickUploadDocument = \(\) => \{[\s\S]*?setActiveTab\('documents'\);[\s\S]*?setIsOpenUploadDocModal\(true\);/
  );
  assert.match(
    layoutSrc,
    /const handleQuickCreateNotice = \(\) => \{[\s\S]*?setActiveTab\('notices'\);[\s\S]*?setIsOpenCreateNoticeModal\(true\);/
  );

  // Verify TeacherDashboardView receives the immediate handlers (not bare modal flag toggles)
  assert.match(layoutSrc, /onOpenCreateAssignment=\{handleQuickCreateAssignment\}/);
  assert.match(layoutSrc, /onOpenUploadDocument=\{handleQuickUploadDocument\}/);
  assert.match(layoutSrc, /onOpenCreateNotice=\{handleQuickCreateNotice\}/);

  // Verify CoordinationHubView receives controlled notice modal props from TeacherLayout
  assert.match(layoutSrc, /isOpenCreateAnnouncementModal=\{isOpenCreateNoticeModal\}/);
  assert.match(layoutSrc, /onOpenCreateAnnouncementModal=\{\(\) => setIsOpenCreateNoticeModal\(true\)\}/);
  assert.match(layoutSrc, /onCloseCreateAnnouncementModal=\{\(\) => setIsOpenCreateNoticeModal\(false\)\}/);
});

test('TeacherDashboardView quick action buttons enforce immediate touch responsiveness', () => {
  const dashSrc = readSource('src/components/teacher/TeacherDashboardView.tsx');

  const quickBarSection = dashSrc.slice(
    dashSrc.indexOf('Quick Action Buttons Bar'),
    dashSrc.indexOf('Compact "My Teaching Subjects"')
  );

  assert.ok(quickBarSection.includes('onClick={onOpenCreateAssignment}'));
  assert.ok(quickBarSection.includes('onClick={onOpenUploadDocument}'));
  assert.ok(quickBarSection.includes('onClick={onOpenCreateNotice}'));

  const touchMatches = quickBarSection.match(/touch-manipulation/g) || [];
  assert.equal(touchMatches.length, 3, 'All three quick action buttons must set touch-manipulation');

  const activeScaleMatches = quickBarSection.match(/active:scale-\[0\.97\]/g) || [];
  assert.equal(activeScaleMatches.length, 3, 'All three quick action buttons must provide immediate active press feedback');
});

test('CoordinationHubView and services synchronize teacher notice scope and modal controls', () => {
  const hubSrc = readSource('src/components/common/CoordinationHubView.tsx');
  const coordSrc = readSource('src/lib/coordinationService.ts');
  const teacherSrc = readSource('src/lib/teacherService.ts');

  // Controlled + uncontrolled modal support in CoordinationHubView
  assert.match(hubSrc, /isOpenCreateAnnouncementModal\?: boolean;/);
  assert.match(hubSrc, /onCloseCreateAnnouncementModal\?: \(\) => void;/);
  assert.match(hubSrc, /targetClass: resolvedTargetClass,/);

  // Announcement persistence maps canonical subjectId/subjectName/urgent fields
  assert.match(coordSrc, /subjectId: record\.targetSubjectId \|\| undefined,/);
  assert.match(coordSrc, /subjectName: record\.targetSubjectName \|\| undefined,/);
  assert.match(coordSrc, /urgent: record\.priority === 'urgent',/);

  // Teacher notice subscription reads targetSubjectId/targetSubjectName and skips withdrawn notices
  assert.match(teacherSrc, /if \(data\.status === 'withdrawn'\) return;/);
  assert.match(teacherSrc, /const resolvedSubjectId = data\.subjectId \|\| data\.targetSubjectId \|\| data\.subject;/);
  assert.match(teacherSrc, /const resolvedSubjectName = data\.subjectName \|\| data\.targetSubjectName \|\| data\.subject;/);
});

test('Scoped content matching aligns teacher notices across single and multi-section assignments', () => {
  const secA = {
    subjectId: 'subj_dsa',
    subjectName: 'Data Structures',
    assignedClass: 'BSCS 3A',
  };
  const secB = {
    subjectId: 'subj_dsa',
    subjectName: 'Data Structures',
    assignedClass: 'BSCS 3B',
  };

  const noticeForSecA = {
    subjectId: 'subj_dsa',
    subjectName: 'Data Structures',
    targetClass: 'BSCS 3A',
  };

  assert.equal(isScopedContentMatch(noticeForSecA, secA, true), true);
  assert.equal(isScopedContentMatch(noticeForSecA, secB, true), false);
});
