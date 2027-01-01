import { BookOpen, CalendarDays, ClipboardCheck, ChartNoAxesCombined, UserRound } from 'lucide-react';

const sections = {
  Schedule: [CalendarDays, 'Check for changes to your weekly classes.'],
  Classes: [BookOpen, 'Browse your courses and study materials.'],
  Assignments: [ClipboardCheck, 'Track deadlines and submit your work.'],
  Progress: [ChartNoAxesCombined, 'Daily attendance and semester progress.'],
  Profile: [UserRound, 'Academic details and personal preferences.'],
} as const;

export function StudentHeading({ page, title }: { page: keyof typeof sections; title: string }) {
  const [Icon, subtitle] = sections[page];
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="grid size-11 sm:size-13 shrink-0 place-items-center rounded-2xl bg-linear-to-br from-[#704931] to-[#38271C] text-[#FFE0B8] shadow-sm">
        <Icon aria-hidden="true" size={23} strokeWidth={1.7} />
      </span>
      <div>
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight leading-tight">{title}</h1>
        <p className="mt-1 text-xs sm:text-sm text-[#705B4C]">{subtitle}</p>
      </div>
    </div>
  );
}
