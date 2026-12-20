import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  calculateLiveScheduleState,
  getKarachiDateTime,
  timeStringToMinutes,
  type LiveScheduleState,
  type RecurringSchedule,
  type ScheduleOverrideItem,
} from '../lib/scheduleEngine';
import type { AcademicCalendarContext } from '../lib/academicCalendarPolicy';

export interface LocalizedClassCountdownSnapshot {
  formatted: string;
  progressPercentage: number;
  boundaryCrossed: boolean;
}

export function computeLocalizedClassCountdown(
  startTime: string,
  endTime: string,
  mode: 'active' | 'starts_in',
  refDate?: Date
): LocalizedClassCountdownSnapshot {
  const karachi = getKarachiDateTime(refDate);
  const currentMinutes = karachi.totalMinutes;
  const startM = timeStringToMinutes(startTime);
  const endM = timeStringToMinutes(endTime);

  if (mode === 'active') {
    const totalDuration = Math.max(1, endM - startM);
    const elapsed = Math.max(0, currentMinutes - startM);
    const remaining = Math.max(0, endM - currentMinutes);
    const hours = Math.floor(remaining / 60);
    const mins = remaining % 60;
    return {
      formatted: hours > 0 ? `${hours}h ${mins}m` : `${mins}m`,
      progressPercentage: Math.min(100, Math.max(0, (elapsed / totalDuration) * 100)),
      boundaryCrossed: currentMinutes >= endM,
    };
  }

  const until = Math.max(0, startM - currentMinutes);
  const hours = Math.floor(until / 60);
  const mins = until % 60;
  return {
    formatted: hours > 0 ? `${hours}h ${mins}m` : `${mins}m`,
    progressPercentage: 0,
    boundaryCrossed: currentMinutes >= startM,
  };
}

function areScheduleStatesStructurallyEqual(
  a: LiveScheduleState | null,
  b: LiveScheduleState | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.status !== b.status ||
    a.state !== b.state ||
    a.hasCancelledToday !== b.hasCancelledToday ||
    a.allCancelledToday !== b.allCancelledToday ||
    a.currentClass?.occurrenceId !== b.currentClass?.occurrenceId ||
    a.currentClass?.startTime !== b.currentClass?.startTime ||
    a.currentClass?.endTime !== b.currentClass?.endTime ||
    a.currentClass?.isCancelled !== b.currentClass?.isCancelled ||
    a.nextClass?.occurrenceId !== b.nextClass?.occurrenceId ||
    a.nextClass?.startTime !== b.nextClass?.startTime ||
    a.nextClass?.endTime !== b.nextClass?.endTime ||
    a.nextClass?.isCancelled !== b.nextClass?.isCancelled ||
    a.todayOccurrences.length !== b.todayOccurrences.length ||
    a.calendarDecision?.eligible !== b.calendarDecision?.eligible ||
    a.calendarDecision?.reasonCode !== b.calendarDecision?.reasonCode
  ) {
    return false;
  }

  for (let i = 0; i < a.todayOccurrences.length; i += 1) {
    const occA = a.todayOccurrences[i];
    const occB = b.todayOccurrences[i];
    if (
      occA.occurrenceId !== occB.occurrenceId ||
      occA.status !== occB.status ||
      occA.startTime !== occB.startTime ||
      occA.endTime !== occB.endTime
    ) {
      return false;
    }
  }

  return true;
}

function computeMsUntilNextBoundary(
  state: LiveScheduleState | null,
  refDate?: Date
): number {
  const karachi = getKarachiDateTime(refDate);
  const currentTotalSeconds =
    karachi.hour * 3600 + karachi.minute * 60 + karachi.second;

  let targetMinutes = 24 * 60; // Midnight rollover fallback
  if (state?.currentClass) {
    const endM = timeStringToMinutes(state.currentClass.endTime);
    if (endM > karachi.totalMinutes) {
      targetMinutes = Math.min(targetMinutes, endM);
    }
  }
  if (state?.nextClass) {
    const startM = timeStringToMinutes(state.nextClass.startTime);
    if (startM > karachi.totalMinutes) {
      targetMinutes = Math.min(targetMinutes, startM);
    }
  }

  const targetTotalSeconds = targetMinutes * 60;
  const deltaSeconds = Math.max(1, targetTotalSeconds - currentTotalSeconds);
  // Cap single timer at 30 minutes so long sessions stay resilient against device sleep drift
  return Math.min(deltaSeconds * 1000 + 150, 30 * 60 * 1000);
}

export interface UseLiveScheduleStateParams {
  enabled: boolean;
  publishedSchedule: RecurringSchedule | null;
  scheduleOverrides: ScheduleOverrideItem[];
  calendarContext: AcademicCalendarContext;
}

/**
 * Isolated schedule state hook for Student/CR portals.
 * Recomputes only on input changes, window focus/visibility, and exact class-boundary
 * transitions — never ticking a 1-second interval at the App root.
 */
export function useLiveScheduleState({
  enabled,
  publishedSchedule,
  scheduleOverrides,
  calendarContext,
}: UseLiveScheduleStateParams): {
  liveScheduleState: LiveScheduleState | null;
  refreshLiveScheduleState: () => void;
} {
  const [liveScheduleState, setLiveScheduleState] = useState<LiveScheduleState | null>(null);
  const boundaryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stableCalendarContext = useMemo<AcademicCalendarContext>(
    () => ({
      settings: calendarContext.settings ?? null,
      entries: calendarContext.entries ?? [],
      classId: calendarContext.classId ?? null,
      className: calendarContext.className ?? null,
      sectionId: calendarContext.sectionId ?? null,
      sectionName: calendarContext.sectionName ?? null,
      assignedClass: calendarContext.assignedClass ?? null,
    }),
    [
      calendarContext.settings,
      calendarContext.entries,
      calendarContext.classId,
      calendarContext.className,
      calendarContext.sectionId,
      calendarContext.sectionName,
      calendarContext.assignedClass,
    ]
  );

  const scheduleBoundaryTimer = useCallback(
    (latestState: LiveScheduleState | null, recompute: () => void) => {
      if (boundaryTimerRef.current) {
        clearTimeout(boundaryTimerRef.current);
        boundaryTimerRef.current = null;
      }
      if (!enabled) return;
      const delayMs = computeMsUntilNextBoundary(latestState);
      boundaryTimerRef.current = setTimeout(recompute, delayMs);
    },
    [enabled]
  );

  const refreshLiveScheduleState = useCallback(() => {
    if (!enabled) {
      setLiveScheduleState((prev) => (prev === null ? prev : null));
      return;
    }

    const nextState = calculateLiveScheduleState(
      publishedSchedule,
      scheduleOverrides,
      new Date(),
      stableCalendarContext
    );

    setLiveScheduleState((prev) =>
      areScheduleStatesStructurallyEqual(prev, nextState) ? prev : nextState
    );

    scheduleBoundaryTimer(nextState, refreshLiveScheduleState);
  }, [enabled, publishedSchedule, scheduleOverrides, stableCalendarContext, scheduleBoundaryTimer]);

  useEffect(() => {
    if (!enabled) {
      if (boundaryTimerRef.current) {
        clearTimeout(boundaryTimerRef.current);
        boundaryTimerRef.current = null;
      }
      setLiveScheduleState((prev) => (prev === null ? prev : null));
      return;
    }

    refreshLiveScheduleState();

    const handleVisibilityOrFocus = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        refreshLiveScheduleState();
      }
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      if (boundaryTimerRef.current) {
        clearTimeout(boundaryTimerRef.current);
        boundaryTimerRef.current = null;
      }
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [enabled, refreshLiveScheduleState]);

  return { liveScheduleState, refreshLiveScheduleState };
}
