import React from 'react';
import { normalizeStudentGender, StudentGender } from '../../data/adminData';

interface StudentGenderIconProps {
  gender?: StudentGender | string | null;
  size?: 'xs' | 'sm' | 'md';
  showLabel?: boolean;
  className?: string;
}

const SIZE_CLASSES: Record<'xs' | 'sm' | 'md', { box: string; icon: string; text: string }> = {
  xs: { box: 'w-4 h-4 rounded-md', icon: 'w-2.5 h-2.5', text: 'text-[10px]' },
  sm: { box: 'w-5 h-5 rounded-md', icon: 'w-3 h-3', text: 'text-[10px]' },
  md: { box: 'w-6 h-6 rounded-lg', icon: 'w-3.5 h-3.5', text: 'text-[11px]' },
};

/**
 * Compact, accessible gender icon badge for Teacher Portal student views.
 * Uses distinct geometric Mars (♂) and Venus (♀) glyphs paired with blue (Male)
 * and pink (Female) accents so identity never depends on hue alone.
 */
export const StudentGenderIcon: React.FC<StudentGenderIconProps> = ({
  gender,
  size = 'sm',
  showLabel = false,
  className = '',
}) => {
  const normalized = normalizeStudentGender(gender);
  const isFemale = normalized === 'female';
  const label = isFemale ? 'Female' : 'Male';
  const sizing = SIZE_CLASSES[size];

  const colorClasses = isFemale
    ? 'bg-pink-50 text-pink-600 border-pink-200'
    : 'bg-blue-50 text-blue-600 border-blue-200';

  const glyph = isFemale ? (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${sizing.icon} shrink-0`}
      aria-hidden="true"
    >
      <circle cx="8" cy="5.75" r="3.5" />
      <path d="M8 9.25V14.25" />
      <path d="M5.75 12H10.25" />
    </svg>
  ) : (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${sizing.icon} shrink-0`}
      aria-hidden="true"
    >
      <circle cx="6.5" cy="9.5" r="3.5" />
      <path d="M9.1 6.9L13.5 2.5" />
      <path d="M10.25 2.5H13.5V5.75" />
    </svg>
  );

  if (showLabel) {
    return (
      <span
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border font-bold leading-none shrink-0 ${colorClasses} ${sizing.text} ${className}`}
        aria-label={label}
        title={label}
      >
        {glyph}
        <span>{label}</span>
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center justify-center border shrink-0 ${sizing.box} ${colorClasses} ${className}`}
      role="img"
      aria-label={label}
      title={label}
    >
      {glyph}
    </span>
  );
};

/**
 * Pure helper to partition a list of student/submission records into strictly
 * non-mixed Boys ('male') and Girls ('female') buckets.
 */
export function partitionRecordsByGender<T>(
  items: ReadonlyArray<T>,
  getGender: (item: T) => StudentGender | string | null | undefined
): { male: T[]; female: T[] } {
  const male: T[] = [];
  const female: T[] = [];
  for (const item of items) {
    if (normalizeStudentGender(getGender(item)) === 'female') {
      female.push(item);
    } else {
      male.push(item);
    }
  }
  return { male, female };
}
