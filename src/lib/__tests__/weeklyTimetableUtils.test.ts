import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWeeklyTimetableData,
  formatDisplayTime,
  formatDurationLabel,
} from '../weeklyTimetableUtils';
import type { RecurringSchedule, ScheduleOverrideItem } from '../scheduleEngine';

const REF_WEDNESDAY = new Date('2026-12-16T05:00:00Z'); // 10:00 AM PKT Wednesday

function makePublished(items: RecurringSchedule['items']): RecurringSchedule {
  return {
    id: 'sched_bsse_1a',
    classId: 'BSSE 1A',
    semester: 'Fall 2026',
    publishedVersion: 3,
    items,
  };
}

test('formatDisplayTime and formatDurationLabel format edge cases cleanly', () => {
  assert.equal(formatDisplayTime('09:00'), '09:00 AM');
  assert.equal(formatDisplayTime('13:30'), '01:30 PM');
  assert.equal(formatDisplayTime('00:00'), '12:00 AM');
  assert.equal(formatDisplayTime(''), '—');

  assert.equal(formatDurationLabel(0), '0m');
  assert.equal(formatDurationLabel(45), '45m');
  assert.equal(formatDurationLabel(60), '1h');
  assert.equal(formatDurationLabel(90), '1h 30m');
});

test('buildWeeklyTimetableData detects free days, sorts chronologically, and computes gaps and totals', () => {
  const published = makePublished([
    {
      id: 'mon-2',
      day: 'mon',
      startTime: '11:30',
      endTime: '13:00',
      subjectId: 'pf',
      subjectName: 'Programming Fundamentals',
      room: 'CS-101',
      teacherName: 'Dr. Ali',
    },
    {
      id: 'mon-1',
      day: 'Mon',
      startTime: '09:00',
      endTime: '10:30',
      subjectId: 'calc',
      subjectName: 'Calculus I',
      room: 'Math-2',
      teacherName: 'Prof. Sara',
    },
    {
      id: 'wed-1',
      day: 'wed',
      startTime: '10:00',
      endTime: '11:00',
      subjectId: 'eng',
      subjectName: 'English Composition',
      room: 'Hall-B',
      teacherName: 'Ms. Hina',
    },
  ]);

  const data = buildWeeklyTimetableData({
    publishedSchedule: published,
    referenceDate: REF_WEDNESDAY,
  });

  assert.equal(data.days.length, 7);
  assert.equal(data.todayWeekday, 'wed');

  const mon = data.days[0];
  assert.equal(mon.shortLabel, 'Mon');
  assert.equal(mon.isFreeDay, false);
  assert.equal(mon.entries.length, 2);
  assert.equal(mon.entries[0].id, 'mon-1'); // sorted before mon-2
  assert.equal(mon.entries[1].id, 'mon-2');
  assert.equal(mon.entries[1].gapBeforeMinutes, 60); // 10:30 -> 11:30
  assert.equal(mon.totalMinutes, 180);
  assert.equal(mon.firstStartTime, '09:00 AM');
  assert.equal(mon.lastEndTime, '01:00 PM');

  const tue = data.days[1];
  assert.equal(tue.isFreeDay, true);
  assert.equal(tue.activeClassCount, 0);

  const wed = data.days[2];
  assert.equal(wed.isToday, true);
  assert.equal(wed.activeClassCount, 1);

  assert.equal(data.summary.totalActiveClasses, 3);
  assert.equal(data.summary.totalWeeklyMinutes, 240);
  assert.equal(data.summary.activeDaysCount, 2);
  assert.deepEqual(
    data.summary.freeDays.map((d) => d.shortLabel),
    ['Tue', 'Thu', 'Fri', 'Sat', 'Sun']
  );
  assert.equal(data.summary.busiestDay?.shortLabel, 'Mon');
});

test('buildWeeklyTimetableData applies cancelled and rescheduled overrides accurately', () => {
  const published = makePublished([
    {
      id: 'wed-1',
      day: 'wed',
      startTime: '09:00',
      endTime: '10:30',
      subjectId: 'dsa',
      subjectName: 'Data Structures',
      room: 'CS-201',
      teacherName: 'Dr. Khan',
    },
    {
      id: 'thu-1',
      day: 'thu',
      startTime: '10:00',
      endTime: '11:30',
      subjectId: 'db',
      subjectName: 'Databases',
      room: 'Lab-1',
      teacherName: 'Prof. Noor',
    },
  ]);

  const overrides: ScheduleOverrideItem[] = [
    {
      id: 'ov-1',
      classId: 'BSSE 1A',
      date: '2026-12-16', // Wednesday
      entryId: 'wed-1',
      type: 'cancelled',
      cancellationReason: 'Faculty meeting',
    },
    {
      id: 'ov-2',
      classId: 'BSSE 1A',
      date: '2026-12-17', // Thursday
      entryId: 'thu-1',
      type: 'rescheduled',
      rescheduledStartTime: '12:00',
      rescheduledEndTime: '13:30',
      rescheduledRoom: 'Lab-3',
      reason: 'Room maintenance',
    },
  ];

  const data = buildWeeklyTimetableData({
    publishedSchedule: published,
    scheduleOverrides: overrides,
    referenceDate: REF_WEDNESDAY,
  });

  const wed = data.days[2];
  assert.equal(wed.entries[0].isCancelled, true);
  assert.equal(wed.entries[0].cancelReason, 'Faculty meeting');
  assert.equal(wed.activeClassCount, 0);
  assert.equal(wed.cancelledClassCount, 1);
  assert.equal(wed.totalMinutes, 0);

  const thu = data.days[3];
  assert.equal(thu.entries[0].isRescheduled, true);
  assert.equal(thu.entries[0].displayStartTime, '12:00 PM');
  assert.equal(thu.entries[0].displayEndTime, '01:30 PM');
  assert.equal(thu.entries[0].room, 'Lab-3');

  assert.equal(data.summary.totalActiveClasses, 1);
  assert.equal(data.summary.totalCancelledClasses, 1);
  assert.equal(data.summary.totalRescheduledClasses, 1);
  assert.equal(data.summary.totalWeeklyMinutes, 90);
});

test('buildWeeklyTimetableData never falls back to legacy scheduleItems when publishedSchedule is empty', () => {
  const data = buildWeeklyTimetableData({
    publishedSchedule: makePublished([]),
    scheduleItems: [
      {
        id: 'legacy-1',
        day: 'Mon',
        subjectId: 'old',
        subjectName: 'Legacy Subject',
        time: '09:00 AM - 10:00 AM',
        startTime: '09:00',
        endTime: '10:00',
        room: 'Old Room',
        dateNum: 14,
        teacher: 'Old Teacher',
        status: 'upcoming',
      },
    ],
    referenceDate: REF_WEDNESDAY,
  });

  assert.equal(data.summary.hasAnyEntries, false);
  assert.equal(data.summary.totalActiveClasses, 0);
  assert.equal(data.summary.freeDays.length, 7);
});
