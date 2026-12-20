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

  // Verify TeacherDashboardView receives the immediate handlers (not bare modal flag toggles)
  assert.match(layoutSrc, /onOpenCreateAssignment=\{handleQuickCreateAssignment\}/);
  assert.match(layoutSrc, /onOpenUploadDocument=\{handleQuickUploadDocument\}/);

  // Verify announcement quick-create and modal wiring are completely removed
  assert.equal(layoutSrc.includes('handleQuickCreateNotice'), false);
  assert.equal(layoutSrc.includes('onOpenCreateNotice'), false);
  assert.equal(layoutSrc.includes('isOpenCreateAnnouncementModal'), false);
  assert.equal(layoutSrc.includes('AnnouncementReadGateModal'), false);
});

test('TeacherDashboardView quick action buttons enforce immediate touch responsiveness', () => {
  const dashSrc = readSource('src/components/teacher/TeacherDashboardView.tsx');

  const quickBarSection = dashSrc.slice(
    dashSrc.indexOf('Quick Action Buttons Bar'),
    dashSrc.indexOf('Compact "My Teaching Subjects"')
  );

  assert.ok(quickBarSection.includes('onClick={onOpenCreateAssignment}'));
  assert.ok(quickBarSection.includes('onClick={onOpenUploadDocument}'));
  assert.equal(quickBarSection.includes('onOpenCreateNotice'), false);

  const touchMatches = quickBarSection.match(/touch-manipulation/g) || [];
  assert.equal(touchMatches.length, 2, 'Both active quick action buttons must set touch-manipulation');

  const activeScaleMatches = quickBarSection.match(/active:scale-\[0\.97\]/g) || [];
  assert.equal(activeScaleMatches.length, 2, 'Both active quick action buttons must provide immediate active press feedback');
});

test('Coordination Hub UI, service, and Q&A/notification listeners are completely removed across all portals', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'src/components/common/CoordinationHubView.tsx')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'src/lib/coordinationService.ts')), false);

  const teacherSrc = readSource('src/lib/teacherService.ts');
  assert.equal(teacherSrc.includes('subscribeToTeacherNotices'), false);

  for (const relPath of [
    'src/App.tsx',
    'src/components/common/StudentDesktopSidebar.tsx',
    'src/components/common/SideDrawer.tsx',
    'src/components/cr/CRLayout.tsx',
    'src/components/cr/CRSideDrawer.tsx',
    'src/components/cr/CRDashboardView.tsx',
    'src/components/teacher/TeacherLayout.tsx',
    'src/components/teacher/TeacherDashboardView.tsx',
  ]) {
    const src = readSource(relPath);
    for (const token of [
      'CoordinationHubView',
      'coordinationService',
      'Coordination Hub',
      'showCoordinationHub',
      'onOpenCoordinationHub',
      'subscribeToStudentQuestions',
      'subscribeToTeacherSubjectQuestions',
      'subscribeToUserNotifications',
      'subscribeToQuestionReplies',
    ]) {
      assert.equal(src.includes(token), false, `${relPath} must not reference ${token}`);
    }
  }
});

test('Scoped content matching aligns teacher content across single and multi-section assignments', () => {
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

  const contentForSecA = {
    subjectId: 'subj_dsa',
    subjectName: 'Data Structures',
    targetClass: 'BSCS 3A',
  };

  assert.equal(isScopedContentMatch(contentForSecA, secA, true), true);
  assert.equal(isScopedContentMatch(contentForSecA, secB, true), false);
});
