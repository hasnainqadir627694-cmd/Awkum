import React from 'react';
import { RefreshCw, CheckCircle2, AlertCircle, WifiOff, Clock } from 'lucide-react';
import { formatCachedTimestamp } from '../../lib/offlineCacheService';

export type StudentSyncStatus = 'idle' | 'loading' | 'updated' | 'up_to_date' | 'offline' | 'error';

interface StudentManualSyncBarProps {
  buttonLabel: string;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  isOffline?: boolean;
  syncStatus?: StudentSyncStatus;
  syncMessage?: string | null;
  syncError?: string | null;
  lastRefreshedAt?: number | null;
  fallbackLabel?: string;
  compact?: boolean;
  minimal?: boolean;
}

export const StudentManualSyncBar: React.FC<StudentManualSyncBarProps> = ({
  buttonLabel,
  onRefresh,
  isRefreshing = false,
  isOffline = false,
  syncStatus = 'idle',
  syncMessage = null,
  syncError = null,
  lastRefreshedAt = null,
  fallbackLabel = 'Cached on device · Tap refresh to sync',
  compact = false,
  minimal = false,
}) => {
  const formattedTime = formatCachedTimestamp(lastRefreshedAt);
  const effectiveOffline = isOffline || syncStatus === 'offline';

  return (
    <div
      className={minimal ? "space-y-2" : `bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xs ${
        compact ? 'p-2.5 sm:p-3' : 'p-3 sm:p-3.5'
      } space-y-2`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#806A56]">
            <Clock className="w-3.5 h-3.5 text-[#493222] shrink-0" />
            <span className={minimal ? "leading-snug" : "truncate"}>
              {formattedTime ? `Last refreshed: ${formattedTime}` : fallbackLabel}
            </span>
          </div>

          {isRefreshing ? (
            <p className="text-[11px] font-bold text-[#493222]">
              Checking server for updates...
            </p>
          ) : effectiveOffline ? (
            <p className="inline-flex items-center gap-1 text-[11px] font-bold text-[#806A56]">
              <WifiOff className="w-3 h-3 shrink-0" />
              <span>Offline — showing cached copy</span>
            </p>
          ) : syncStatus === 'updated' && syncMessage ? (
            <p className="inline-flex items-center gap-1 text-[11px] font-bold text-[#446342]">
              <CheckCircle2 className="w-3.5 h-3.5 text-[#668064] shrink-0" />
              <span>{syncMessage}</span>
            </p>
          ) : syncStatus === 'up_to_date' && syncMessage ? (
            <p className="inline-flex items-center gap-1 text-[11px] font-bold text-[#668064]">
              <CheckCircle2 className="w-3.5 h-3.5 text-[#668064] shrink-0" />
              <span>{syncMessage}</span>
            </p>
          ) : null}
        </div>

        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            aria-label={minimal ? buttonLabel : undefined}
            disabled={isRefreshing}
            className={minimal ? "min-h-11 inline-flex items-center gap-2 text-xs font-semibold text-[#493222] cursor-pointer disabled:opacity-60" : "min-h-[44px] px-3.5 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] disabled:opacity-60 text-[#FFF9F1] text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors shadow-2xs cursor-pointer touch-manipulation shrink-0"}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'Refreshing...' : minimal ? 'Refresh' : buttonLabel}</span>
          </button>
        )}
      </div>

      {syncStatus === 'error' && syncError && (
        <div
          role="alert"
          className="px-3 py-2 rounded-xl bg-[#FDE8E4] border border-[#F5C2B8] text-[#A73B24] text-[11px] font-semibold flex items-start gap-2"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{syncError}</span>
        </div>
      )}
    </div>
  );
};
