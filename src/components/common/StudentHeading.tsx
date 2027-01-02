import { BookOpen, CalendarDays, ClipboardCheck, ChartNoAxesCombined, UserRound } from 'lucide-react';

const sections = {
  Schedule: CalendarDays,
  Classes: BookOpen,
  Assignments: ClipboardCheck,
  Progress: ChartNoAxesCombined,
  Profile: UserRound,
} as const;

export function StudentHeading({ page, title }: { page: keyof typeof sections; title: string }) {
  const Icon = sections[page];
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="grid size-11 sm:size-13 shrink-0 place-items-center rounded-2xl bg-linear-to-br from-[#704931] to-[#38271C] text-[#FFE0B8] shadow-sm">
        <Icon aria-hidden="true" size={23} strokeWidth={1.7} />
      </span>
      <h1 className="text-xl sm:text-2xl font-bold tracking-tight leading-tight">{title}</h1>
    </div>
  );
}
