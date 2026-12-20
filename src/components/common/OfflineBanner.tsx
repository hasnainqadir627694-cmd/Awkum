import React from 'react';
import { WifiOff } from 'lucide-react';
import { formatCachedTimestamp } from '../../lib/offlineCacheService';

interface OfflineBannerProps {
  isOnline: boolean;
  lastSyncedAt?: number | null;
  message?: string;
}

export const OfflineBanner: React.FC<OfflineBannerProps> = ({
  isOnline,
  lastSyncedAt,
  message = 'Showing saved notes, schedule, classes, pending tasks & attendance.',
}) => {
  if (isOnline) return null;

  const syncedLabel = formatCachedTimestamp(lastSyncedAt);

  return (
    <div
      role="status"
      aria-live="polite"
      className="bg-[#493222] text-[#FFF9F1] border-b border-[#38271C] px-4 py-2 text-xs flex items-center justify-between gap-3"
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="w-6 h-6 rounded-lg bg-[#FFF9F1]/15 flex items-center justify-center shrink-0">
          <WifiOff className="w-3.5 h-3.5 text-[#F8F0E5]" />
        </span>
        <p className="font-medium leading-snug truncate">
          <span className="font-bold">Offline Mode</span>
          <span className="text-[#E6D8C7]"> — {message}</span>
        </p>
      </div>
      {syncedLabel && (
        <span className="text-[10px] font-semibold text-[#E6D8C7] bg-white/10 px-2 py-0.5 rounded-full shrink-0 whitespace-nowrap">
          Saved {syncedLabel}
        </span>
      )}
    </div>
  );
};
