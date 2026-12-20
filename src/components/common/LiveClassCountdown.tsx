import React, { useEffect, useRef, useState } from 'react';
import { computeLocalizedClassCountdown } from '../../hooks/useLiveScheduleState';

interface LiveClassCountdownBadgeProps {
  startTime: string;
  endTime: string;
  mode: 'active' | 'starts_in';
  fallbackFormatted: string;
  onBoundaryCrossed?: () => void;
}

/**
 * Isolated 1-second countdown badge for the active/upcoming hero class card.
 * Only this leaf component ticks locally while mounted; parent screens and App.tsx
 * do not re-render on each tick.
 */
export const LiveClassCountdownBadge: React.FC<LiveClassCountdownBadgeProps> = ({
  startTime,
  endTime,
  mode,
  fallbackFormatted,
  onBoundaryCrossed,
}) => {
  const [formatted, setFormatted] = useState<string>(fallbackFormatted);
  const boundaryTriggeredRef = useRef(false);

  useEffect(() => {
    boundaryTriggeredRef.current = false;
    const sync = () => {
      const next = computeLocalizedClassCountdown(startTime, endTime, mode);
      setFormatted((prev) => (prev === next.formatted ? prev : next.formatted));
      if (next.boundaryCrossed && !boundaryTriggeredRef.current) {
        boundaryTriggeredRef.current = true;
        onBoundaryCrossed?.();
      }
    };

    sync();
    const timer = setInterval(sync, 1000);
    return () => clearInterval(timer);
  }, [startTime, endTime, mode, onBoundaryCrossed]);

  return (
    <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#668064]/80 border border-[#8EA98B]/40 text-xs sm:text-[13px] font-semibold text-[#FFF9F1] tabular-nums shadow-2xs">
      <span
        aria-hidden="true"
        className="w-2 h-2 rounded-full bg-[#C3DBC0] shrink-0"
      />
      <span>{mode === 'active' ? `Ends in ${formatted}` : `Starts in ${formatted}`}</span>
    </span>
  );
};

interface LiveClassProgressBarProps {
  startTime: string;
  endTime: string;
  fallbackProgress: number;
}

export const LiveClassProgressBar: React.FC<LiveClassProgressBarProps> = ({
  startTime,
  endTime,
  fallbackProgress,
}) => {
  const [progress, setProgress] = useState<number>(fallbackProgress);

  useEffect(() => {
    const sync = () => {
      const next = computeLocalizedClassCountdown(startTime, endTime, 'active');
      const rounded = Math.round(next.progressPercentage * 10) / 10;
      setProgress((prev) => (prev === rounded ? prev : rounded));
    };

    sync();
    const timer = setInterval(sync, 1000);
    return () => clearInterval(timer);
  }, [startTime, endTime]);

  return (
    <div className="space-y-1.5 pt-0.5">
      <div className="w-full h-1.5 rounded-full bg-[#FFF9F1]/12 overflow-hidden">
        <div
          className="h-full rounded-full bg-[#668064] transition-all duration-1000 ease-linear"
          style={{
            width: `${Math.min(100, Math.max(2, progress))}%`,
          }}
        />
      </div>
      <div className="flex items-center justify-between text-[11px] font-medium text-[#E6D8C7]/75 tabular-nums">
        <span>In Session</span>
        <span>{Math.round(progress)}% elapsed</span>
      </div>
    </div>
  );
};

interface LiveClassStartsInTagProps {
  startTime: string;
  endTime: string;
  fallbackFormatted: string;
}

export const LiveClassStartsInTag: React.FC<LiveClassStartsInTagProps> = ({
  startTime,
  endTime,
  fallbackFormatted,
}) => {
  const [formatted, setFormatted] = useState<string>(fallbackFormatted);

  useEffect(() => {
    const sync = () => {
      const next = computeLocalizedClassCountdown(startTime, endTime, 'starts_in');
      setFormatted((prev) => (prev === next.formatted ? prev : next.formatted));
    };

    sync();
    const timer = setInterval(sync, 1000);
    return () => clearInterval(timer);
  }, [startTime, endTime]);

  return (
    <span className="px-2 py-0.5 bg-[#668064] text-white text-[10px] font-bold rounded-full tabular-nums">
      Starts in {formatted}
    </span>
  );
};
