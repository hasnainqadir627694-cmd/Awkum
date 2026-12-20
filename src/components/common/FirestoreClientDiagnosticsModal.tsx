import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Info,
  Layers,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  getClientFirestoreMetricsSnapshot,
  type ClientFirestoreMetricsSnapshot,
  type SanitizedClientRole,
} from '../../lib/clientFirestoreMetrics';

export interface FirestoreClientDiagnosticsModalProps {
  isOpen: boolean;
  onClose: () => void;
  portalLabel?: string;
}

/**
 * Reads the current browser session's PII-free Firestore diagnostics exclusively
 * from the existing `window.__AWKUM_FIRESTORE_METRICS__()` helper without registering
 * any listeners or performing any Firestore reads or writes.
 */
export function readCurrentSessionFirestoreMetrics(): ClientFirestoreMetricsSnapshot {
  if (
    typeof window !== 'undefined' &&
    typeof (window as any).__AWKUM_FIRESTORE_METRICS__ === 'function'
  ) {
    return (window as any).__AWKUM_FIRESTORE_METRICS__() as ClientFirestoreMetricsSnapshot;
  }
  return getClientFirestoreMetricsSnapshot();
}

function formatRoleLabel(role: SanitizedClientRole): string {
  switch (role) {
    case 'master_admin':
      return 'Master Admin';
    case 'teacher':
      return 'Teacher';
    case 'cr':
      return 'Class Representative (CR)';
    case 'gr':
      return 'Girl Representative (GR)';
    case 'student':
      return 'Student';
    default:
      return 'Anonymous';
  }
}

function formatLocalTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '—';
  }
}

function formatElapsedDuration(fromMs: number, toMs: number): string {
  const diffSec = Math.max(0, Math.floor((toMs - fromMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return `${mins}m ${secs}s ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m ago`;
}

export const FirestoreClientDiagnosticsModal: React.FC<FirestoreClientDiagnosticsModalProps> = ({
  isOpen,
  onClose,
  portalLabel,
}) => {
  const [snapshot, setSnapshot] = useState<ClientFirestoreMetricsSnapshot | null>(null);
  const [showConsumers, setShowConsumers] = useState(false);

  const handleRefresh = useCallback(() => {
    setSnapshot(readCurrentSessionFirestoreMetrics());
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setSnapshot(readCurrentSessionFirestoreMetrics());

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const data = snapshot || readCurrentSessionFirestoreMetrics();
  const totalQueryOps = data.totalSnapshotCallbacks + data.totalOneShotReads;
  const unboundedCount = data.unboundedQueryWarnings.length;
  const repeatedCount = data.repeatedQueryWarnings.length;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="firestore-diagnostics-title"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-[#38271C]/55 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Mobile-First Bottom Sheet / Desktop Modal */}
      <div className="relative z-10 w-full sm:max-w-lg max-h-[90vh] bg-[#FFF9F1] border border-[#E6D8C7] rounded-t-3xl sm:rounded-3xl shadow-2xl flex flex-col overflow-hidden text-[#38271C]">
        {/* Header */}
        <div className="px-4 py-3.5 sm:px-5 sm:py-4 bg-[#F8F0E5] border-b border-[#E6D8C7] flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-[#493222] text-[#FFF9F1] shrink-0 mt-0.5">
              <Database className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2
                id="firestore-diagnostics-title"
                className="text-base font-bold text-[#38271C] leading-snug"
              >
                Firestore Client Diagnostics
              </h2>
              <p className="text-[11px] font-medium text-[#806A56] mt-0.5">
                Current browser session only · Read-only · 0 Firestore reads
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Firestore Client Diagnostics"
            className="min-w-[44px] min-h-[44px] -mr-2 -mt-1 flex items-center justify-center rounded-xl text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] transition-colors cursor-pointer touch-manipulation shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-5 space-y-3.5">
          {/* Session Identity & Role Bar (strictly PII-free) */}
          <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[#668064] shrink-0" />
                <span className="text-[11px] font-semibold text-[#806A56]">Current Portal Role</span>
              </div>
              <span className="px-2.5 py-0.5 rounded-full bg-[#493222] text-[#FFF9F1] text-[10px] font-bold">
                {formatRoleLabel(data.currentRole)}
                {portalLabel ? ` · ${portalLabel}` : ''}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E6D8C7]/70 text-[11px]">
              <div className="flex items-center gap-1.5 text-[#806A56]">
                <Clock className="w-3.5 h-3.5 shrink-0" />
                <span>Metrics Reset Time:</span>
              </div>
              <span className="font-mono font-bold text-[#38271C] tabular-nums">
                {formatLocalTimestamp(data.lastResetAtMs)} ({formatElapsedDuration(data.lastResetAtMs, data.capturedAtMs)})
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-[#806A56]">Snapshot Captured:</span>
              <span className="font-mono font-semibold text-[#806A56] tabular-nums">
                {formatLocalTimestamp(data.capturedAtMs)}
              </span>
            </div>
          </div>

          {/* Client Estimate vs. Firebase Billed Reads Notice */}
          <div className="bg-[#FFF3CD]/75 border border-[#856404]/30 rounded-2xl p-3 flex items-start gap-2.5">
            <Info className="w-4 h-4 text-[#856404] shrink-0 mt-0.5" />
            <div className="text-[11px] leading-relaxed text-[#38271C]">
              <span className="font-bold text-[#856404] block mb-0.5">
                Client Telemetry Estimate (Not Firebase Billing Total)
              </span>
              Numbers below come from <code className="font-mono text-[10px] bg-white/80 px-1 py-0.5 rounded">window.__AWKUM_FIRESTORE_METRICS__()</code> for this browser tab only. Actual billed document reads are determined by Firebase Console Usage (including minimum 1 read for empty server queries and resume re-reads after &gt;30 min offline).
            </div>
          </div>

          {/* Primary Metrics Grid (2-column mobile friendly) */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Active Listeners
              </span>
              <div className="flex items-baseline gap-2 mt-1">
                <span className="text-2xl font-extrabold text-[#38271C] tabular-nums leading-none">
                  {data.activeListenerCount}
                </span>
                <span className="text-[11px] font-semibold text-[#806A56] tabular-nums">
                  Peak: {data.peakActiveListenerCount}
                </span>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Creations / Removals
              </span>
              <div className="flex items-baseline gap-1.5 mt-1">
                <span className="text-2xl font-extrabold text-[#38271C] tabular-nums leading-none">
                  {data.totalListenerStarts}
                </span>
                <span className="text-xs font-bold text-[#806A56]">/</span>
                <span className="text-lg font-bold text-[#806A56] tabular-nums leading-none">
                  {data.totalListenerEnds}
                </span>
              </div>
              <span className="text-[10px] font-medium text-[#806A56] block mt-1 tabular-nums">
                {data.listenersRemovedCount} listeners removed
              </span>
            </div>

            <div className="bg-[#EAF2E9]/70 border border-[#668064]/30 rounded-2xl p-3">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#4A6148] block">
                Shared Deduplications
              </span>
              <div className="flex items-baseline gap-2 mt-1">
                <span className="text-2xl font-extrabold text-[#38271C] tabular-nums leading-none">
                  {data.deduplicatedListenerHits}
                </span>
                <span className="text-[10px] font-semibold text-[#668064]">reused</span>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Query Operations
              </span>
              <div className="flex items-baseline gap-1.5 mt-1">
                <span className="text-2xl font-extrabold text-[#38271C] tabular-nums leading-none">
                  {totalQueryOps}
                </span>
              </div>
              <span className="text-[10px] font-medium text-[#806A56] block mt-1 tabular-nums">
                {data.totalSnapshotCallbacks} snaps · {data.initialFetchCount} init · {data.manualRefreshCount} manual
              </span>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Documents Returned
              </span>
              <div className="flex items-baseline gap-1.5 mt-1">
                <span className="text-2xl font-extrabold text-[#38271C] tabular-nums leading-none">
                  {data.totalDocsReturned}
                </span>
              </div>
              <span className="text-[10px] font-medium text-[#806A56] block mt-1 tabular-nums">
                Est. server reads: {data.totalEstimatedBilledReads}
              </span>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Cache vs. Server
              </span>
              <div className="flex items-baseline gap-1.5 mt-1 tabular-nums">
                <span className="text-2xl font-extrabold text-[#668064] leading-none">
                  {data.totalCacheSnapshots}
                </span>
                <span className="text-xs font-bold text-[#806A56]">/</span>
                <span className="text-xl font-extrabold text-[#493222] leading-none">
                  {data.totalServerSnapshots}
                </span>
              </div>
              <span className="text-[10px] font-medium text-[#806A56] block mt-1 tabular-nums">
                {data.cacheHitCount} cache hits · {data.serverFetchCount} server fetches
              </span>
            </div>
          </div>

          {/* Warnings Section: Unbounded & Repeated Queries */}
          <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3.5 space-y-3">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-[#493222]" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#38271C]">
                Stability &amp; Query Warnings
              </h3>
            </div>

            {/* Unbounded Query Warnings */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#38271C]">Unbounded Query Warnings</span>
                {unboundedCount === 0 ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EAF2E9] text-[#668064] text-[10px] font-bold">
                    <CheckCircle2 className="w-3 h-3" />0 Detected
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FDE8E4] text-[#C84B31] text-[10px] font-bold tabular-nums">
                    <AlertTriangle className="w-3 h-3" />
                    {unboundedCount} Warning{unboundedCount === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              {unboundedCount > 0 && (
                <ul className="space-y-1 pl-1">
                  {data.unboundedQueryWarnings.map((w, idx) => (
                    <li
                      key={`unbounded-${w.collection}-${w.label}-${idx}`}
                      className="text-[11px] bg-[#FDE8E4]/70 border border-[#C84B31]/25 text-[#38271C] rounded-xl px-2.5 py-1.5"
                    >
                      {w.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Repeated Query Warnings */}
            <div className="space-y-1.5 pt-2 border-t border-[#E6D8C7]/70">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#38271C]">Repeated Query Warnings</span>
                {repeatedCount === 0 ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EAF2E9] text-[#668064] text-[10px] font-bold">
                    <CheckCircle2 className="w-3 h-3" />0 Detected
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FFF3CD] text-[#856404] text-[10px] font-bold tabular-nums">
                    <AlertTriangle className="w-3 h-3" />
                    {repeatedCount} Warning{repeatedCount === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              {repeatedCount > 0 && (
                <ul className="space-y-1 pl-1">
                  {data.repeatedQueryWarnings.map((w, idx) => (
                    <li
                      key={`repeated-${w.collection}-${w.label}-${idx}`}
                      className="text-[11px] bg-[#FFF3CD]/70 border border-[#856404]/25 text-[#38271C] rounded-xl px-2.5 py-1.5"
                    >
                      {w.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* Collapsible Top Tracked Listeners / Sources (Strictly PII-Free) */}
          <div className="bg-white border border-[#E6D8C7] rounded-2xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowConsumers((prev) => !prev)}
              className="w-full min-h-[44px] px-3.5 py-2.5 flex items-center justify-between text-left hover:bg-[#F8F0E5]/70 transition-colors cursor-pointer touch-manipulation"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Layers className="w-4 h-4 text-[#493222] shrink-0" />
                <span className="text-xs font-bold text-[#38271C] truncate">
                  Session Listener Breakdown ({data.topConsumers.length})
                </span>
              </div>
              {showConsumers ? (
                <ChevronUp className="w-4 h-4 text-[#806A56] shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-[#806A56] shrink-0" />
              )}
            </button>

            {showConsumers && (
              <div className="border-t border-[#E6D8C7] divide-y divide-[#E6D8C7]/60 max-h-56 overflow-y-auto">
                {data.topConsumers.length === 0 ? (
                  <p className="p-3.5 text-xs text-[#806A56] text-center">
                    No Firestore listeners or queries recorded yet in this session.
                  </p>
                ) : (
                  data.topConsumers.map((bucket) => (
                    <div key={bucket.key} className="px-3.5 py-2.5 text-[11px] space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-bold text-[#38271C] truncate">
                          {bucket.collection} · {bucket.label}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-[#EFE3D3] text-[#493222] font-mono text-[10px] font-bold shrink-0 tabular-nums">
                          {bucket.activeListeners} active
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-[#806A56] tabular-nums">
                        <span>Starts/Ends: {bucket.listenerStarts}/{bucket.listenerEnds}</span>
                        <span>Dedup: {bucket.deduplicatedHits}</span>
                        <span>Cache/Srv: {bucket.cacheSnapshots}/{bucket.serverSnapshots}</span>
                        <span>Docs: {bucket.docsReturnedTotal}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          <p className="text-[10px] text-[#806A56] text-center leading-relaxed px-2">
            Strictly read-only &amp; PII-free: no emails, UIDs, tokens, push endpoints, or subscription keys are stored or displayed.
          </p>
        </div>

        {/* Sticky Footer Controls */}
        <div className="px-4 py-3 sm:px-5 bg-[#F8F0E5] border-t border-[#E6D8C7] flex items-center gap-2.5">
          <button
            type="button"
            onClick={handleRefresh}
            className="flex-1 min-h-[44px] px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl flex items-center justify-center gap-2 shadow-xs active:scale-[0.98] transition-all cursor-pointer touch-manipulation"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Refresh Metrics</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] px-4 py-2.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer touch-manipulation"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
