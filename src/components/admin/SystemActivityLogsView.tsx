import { AdminTableScroll } from './AdminTableScroll';
import React, { useState } from 'react';
import { Search, Download, RefreshCw, AlertCircle, Shield } from 'lucide-react';
import { AuditLogItem } from '../../data/adminData';
import type { RoleAuditLogItem } from '../../lib/authService';

interface SystemActivityLogsViewProps {
  logs: AuditLogItem[];
  isLoadingLogs?: boolean;
  logsError?: string | null;
  logsUpdatedAt?: number | null;
  onRefreshLogs?: () => void;
  roleLogs?: RoleAuditLogItem[];
  isLoadingRoleLogs?: boolean;
  roleLogsError?: string | null;
  roleLogsUpdatedAt?: number | null;
  onLoadRoleLogs?: (forceRefresh?: boolean) => void;
}

export const SystemActivityLogsView: React.FC<SystemActivityLogsViewProps> = ({
  logs,
  isLoadingLogs = false,
  logsError = null,
  logsUpdatedAt = null,
  onRefreshLogs,
  roleLogs = [],
  isLoadingRoleLogs = false,
  roleLogsError = null,
  roleLogsUpdatedAt = null,
  onLoadRoleLogs,
}) => {
  const [activeLogTab, setActiveLogTab] = useState<'audit' | 'roles'>('audit');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [searchTerm, setSearchTerm] = useState('');
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const filteredAuditLogs = logs.filter((log) => {
    if (categoryFilter !== 'All' && log.category !== categoryFilter) return false;
    if (
      searchTerm.trim() &&
      !log.action.toLowerCase().includes(searchTerm.toLowerCase()) &&
      !log.details.toLowerCase().includes(searchTerm.toLowerCase()) &&
      !log.performedBy.toLowerCase().includes(searchTerm.toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  const filteredRoleLogs = roleLogs.filter((entry) => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    return (
      entry.action.toLowerCase().includes(q) ||
      entry.performedBy.toLowerCase().includes(q) ||
      entry.targetEmail.toLowerCase().includes(q) ||
      entry.targetName.toLowerCase().includes(q) ||
      entry.targetClass.toLowerCase().includes(q) ||
      entry.reason.toLowerCase().includes(q)
    );
  });

  const handleTabSwitch = (nextTab: 'audit' | 'roles') => {
    setActiveLogTab(nextTab);
    if (nextTab === 'roles' && onLoadRoleLogs && roleLogsUpdatedAt === null && !isLoadingRoleLogs) {
      onLoadRoleLogs(false);
    }
  };

  const handleRefreshActiveTab = () => {
    if (activeLogTab === 'roles') {
      onLoadRoleLogs?.(true);
    } else {
      onRefreshLogs?.();
    }
  };

  const handleExportCsv = () => {
    try {
      const escapeCsv = (val: string) => `"${String(val || '').replace(/"/g, '""')}"`;
      const rows =
        activeLogTab === 'roles'
          ? [
              ['Action', 'Target User', 'Target Scope', 'Performed By', 'Reason', 'Time'],
              ...filteredRoleLogs.map((r) => [
                r.action,
                r.targetName ? `${r.targetName} (${r.targetEmail})` : r.targetEmail,
                r.targetClass,
                r.performedBy,
                r.reason,
                r.timestamp,
              ]),
            ]
          : [
              ['Action', 'Category', 'Performed By', 'Details', 'Status', 'Time'],
              ...filteredAuditLogs.map((l) => [
                l.action,
                l.category,
                l.performedBy,
                l.details,
                l.status,
                l.timestamp,
              ]),
            ];

      const csv = rows.map((row) => row.map(escapeCsv).join(',')).join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download =
        activeLogTab === 'roles' ? 'awkum-role-audit-logs.csv' : 'awkum-system-audit-logs.csv';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setExportNotice(
        `Exported ${activeLogTab === 'roles' ? filteredRoleLogs.length : filteredAuditLogs.length} record(s) to CSV.`
      );
      window.setTimeout(() => setExportNotice(null), 4000);
    } catch {
      setExportNotice('Unable to export CSV in this browser context.');
    }
  };

  const isBusy = activeLogTab === 'roles' ? isLoadingRoleLogs : isLoadingLogs;
  const activeError = activeLogTab === 'roles' ? roleLogsError : logsError;
  const activeUpdatedAt = activeLogTab === 'roles' ? roleLogsUpdatedAt : logsUpdatedAt;
  const activeCount = activeLogTab === 'roles' ? filteredRoleLogs.length : filteredAuditLogs.length;

  return (
    <div className="space-y-5">
      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">System Activity Logs</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Review sign-ins, role changes and security events.
            {activeUpdatedAt
              ? ` · Last fetched ${new Date(activeUpdatedAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}`
              : ''}
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto flex-wrap">
          <button
            type="button"
            onClick={handleRefreshActiveTab}
            disabled={isBusy}
            className="min-h-[40px] px-3.5 py-2 bg-[#493222] hover:bg-[#38271C] disabled:opacity-50 text-xs font-bold text-[#FFF9F1] rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            <span>{isBusy ? 'Refreshing...' : 'Refresh Logs'}</span>
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={activeCount === 0}
            className="min-h-[40px] px-3.5 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] disabled:opacity-50 text-xs font-semibold text-[#493222] rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {exportNotice && (
        <div
          role="status"
          className="px-4 py-2.5 rounded-xl bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-semibold"
        >
          {exportNotice}
        </div>
      )}

      {activeError && (
        <div
          role="alert"
          className="px-4 py-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-[#A73B24] text-xs font-semibold flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{activeError}</span>
        </div>
      )}

      {/* 2. Tabs, Filters & Search */}
      <div className="bg-[#FFF9F1] p-3 rounded-2xl border border-[#E6D8C7] flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex items-center p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7]">
            <button
              type="button"
              onClick={() => handleTabSwitch('audit')}
              className={`min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                activeLogTab === 'audit'
                  ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                  : 'text-[#806A56] hover:text-[#38271C]'
              }`}
            >
              System Audit Logs
            </button>
            <button
              type="button"
              onClick={() => handleTabSwitch('roles')}
              className={`min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                activeLogTab === 'roles'
                  ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                  : 'text-[#806A56] hover:text-[#38271C]'
              }`}
            >
              <Shield className="w-3.5 h-3.5" />
              <span>Role History</span>
            </button>
          </div>

          {activeLogTab === 'audit' && (
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="min-h-[36px] px-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
            >
              <option value="All">All Actions</option>
              <option value="user">Registrations & Logins</option>
              <option value="role">Roles & Permissions</option>
              <option value="branding">Branding Updates</option>
              <option value="academic">Academic & Subjects</option>
              <option value="security">Security & Suspensions</option>
            </select>
          )}

          <span className="text-xs font-semibold text-[#806A56] font-mono tabular-nums">
            {activeCount} {activeCount === 1 ? 'record' : 'records'}
          </span>
        </div>

        {/* Search */}
        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={activeLogTab === 'roles' ? 'Search role history...' : 'Search logs...'}
            className="w-full min-h-[38px] pl-9 pr-3.5 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60"
          />
        </div>
      </div>

      {/* 3. Data Table */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        <AdminTableScroll label="Activity logs">
          {activeLogTab === 'audit' ? (
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
                <tr>
                  <th className="py-3 px-4 w-12">#</th>
                  <th className="py-3 px-4">Action</th>
                  <th className="py-3 px-4">Category</th>
                  <th className="py-3 px-4">Performed By</th>
                  <th className="py-3 px-4">Details</th>
                  <th className="py-3 px-4 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
                {isLoadingLogs && filteredAuditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-xs text-[#806A56]">
                      Fetching system audit logs...
                    </td>
                  </tr>
                ) : filteredAuditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-xs text-[#806A56]">
                      No registrations, logins, or system audit logs match your filter yet.
                    </td>
                  </tr>
                ) : (
                  filteredAuditLogs.map((log, idx) => (
                    <tr key={log.id} className="hover:bg-[#F3E9DD]/40 transition-colors">
                      <td className="py-3.5 px-4 font-mono tabular-nums font-semibold text-[#806A56]">
                        {idx + 1}
                      </td>
                      <td className="py-3.5 px-4 font-bold text-[#38271C]">{log.action}</td>
                      <td className="py-3.5 px-4 text-[11px] font-semibold text-[#493222] uppercase">
                        {log.category === 'user' ? 'Auth & Users' : log.category}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-[11px] text-[#493222]">
                        {log.performedBy}
                      </td>
                      <td className="py-3.5 px-4 font-medium text-[#38271C]">{log.details}</td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#806A56] whitespace-nowrap">
                        {log.timestamp}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
                <tr>
                  <th className="py-3 px-4 w-12">#</th>
                  <th className="py-3 px-4">Role Action</th>
                  <th className="py-3 px-4">Target Account</th>
                  <th className="py-3 px-4">Scope</th>
                  <th className="py-3 px-4">Performed By</th>
                  <th className="py-3 px-4 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
                {isLoadingRoleLogs && filteredRoleLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-xs text-[#806A56]">
                      Fetching immutable role history...
                    </td>
                  </tr>
                ) : filteredRoleLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-xs text-[#806A56]">
                      No role appointments, revocations, or reactivations recorded yet.
                    </td>
                  </tr>
                ) : (
                  filteredRoleLogs.map((entry, idx) => (
                    <tr key={entry.id} className="hover:bg-[#F3E9DD]/40 transition-colors">
                      <td className="py-3.5 px-4 font-mono tabular-nums font-semibold text-[#806A56]">
                        {idx + 1}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="font-bold text-[#38271C]">{entry.action}</div>
                        {entry.reason && (
                          <div className="text-[11px] text-[#806A56] mt-0.5">{entry.reason}</div>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        {entry.targetName && (
                          <div className="font-semibold text-[#38271C]">{entry.targetName}</div>
                        )}
                        <div className="font-mono text-[11px] text-[#493222]">
                          {entry.targetEmail}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-[#493222] font-medium">
                        {entry.targetClass}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-[11px] text-[#493222]">
                        {entry.performedBy}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#806A56] whitespace-nowrap">
                        {entry.timestamp}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </AdminTableScroll>
      </div>
    </div>
  );
};
