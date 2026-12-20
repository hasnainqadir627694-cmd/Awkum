import React, { useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Database,
  Download,
  FileCheck2,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { AdminUser } from '../../data/adminData';
import {
  PreResetBackupResponse,
  RESET_CONFIRMATION_PHRASE,
  ResettableScopeId,
  SystemResetApiError,
  SystemResetAuthorizationResponse,
  SystemResetExecutionResult,
  SystemResetInspectionResponse,
  SystemResetOperationStatus,
  authorizeSystemReset,
  cancelSystemResetOperation,
  createAndVerifyPreResetBackup,
  downloadBackupJsonFile,
  executeProtectedSystemReset,
  getAdminReauthCapabilities,
  getSystemResetOperationStatus,
  inspectSystemReset,
  reauthenticateMasterAdminWithGoogle,
  reauthenticateMasterAdminWithPassword,
} from '../../lib/systemResetService';

interface DangerZoneResetViewProps {
  viewer: AdminUser;
  onReturnToDashboard: () => void;
}

type ResetWorkflowStep =
  | 'overview'
  | 'confirm_1_scope_backup'
  | 'confirm_2_warning_dialog'
  | 'confirm_3_typed_phrase'
  | 'executing'
  | 'completed'
  | 'failed';

export const DangerZoneResetView: React.FC<DangerZoneResetViewProps> = ({
  viewer,
  onReturnToDashboard,
}) => {
  // Gate 0: Immediate Entry Gate — Master Admin password verification required on entry
  const [isEntryUnlocked, setIsEntryUnlocked] = useState<boolean>(false);
  const [entryPassword, setEntryPassword] = useState<string>('');
  const [isVerifyingEntry, setIsVerifyingEntry] = useState<boolean>(false);
  const [entryError, setEntryError] = useState<string | null>(null);

  // Gate 1: Inspection & Backend Authorization (loaded only after entry is verified)
  const [isInspecting, setIsInspecting] = useState<boolean>(false);
  const [inspection, setInspection] = useState<SystemResetInspectionResponse | null>(null);
  const [authDeniedError, setAuthDeniedError] = useState<string | null>(null);

  // Selected operational scopes (never pre-selected destructively)
  const [selectedScopes, setSelectedScopes] = useState<ResettableScopeId[]>([]);

  // Gate 2: Re-Authentication Modal
  const [showReauthModal, setShowReauthModal] = useState<boolean>(false);
  const [reauthPassword, setReauthPassword] = useState<string>('');
  const [isReauthenticating, setIsReauthenticating] = useState<boolean>(false);
  const [reauthError, setReauthError] = useState<string | null>(null);

  // Gate 3 & 4: Workflow Operation State
  const [workflowStep, setWorkflowStep] = useState<ResetWorkflowStep>('overview');
  const [authorization, setAuthorization] = useState<SystemResetAuthorizationResponse | null>(null);
  const [isCreatingBackup, setIsCreatingBackup] = useState<boolean>(false);
  const [backupData, setBackupData] = useState<PreResetBackupResponse | null>(null);
  const [stepError, setStepError] = useState<string | null>(null);

  // Confirmation 3: Exact typed phrase
  const [typedPhrase, setTypedPhrase] = useState<string>('');
  const [executionResult, setExecutionResult] = useState<SystemResetExecutionResult | null>(null);
  const [failedStatus, setFailedStatus] = useState<SystemResetOperationStatus | null>(null);

  // Synchronous duplicate-submission lock + default-safe cancel focus ref
  const executionLockRef = useRef<boolean>(false);
  const cancelWarningBtnRef = useRef<HTMLButtonElement | null>(null);

  const authCapabilities = getAdminReauthCapabilities();

  const loadInspection = async () => {
    setIsInspecting(true);
    setAuthDeniedError(null);
    try {
      const data = await inspectSystemReset();
      setInspection(data);
    } catch (err: any) {
      setInspection(null);
      setAuthDeniedError(
        err?.message || 'Unable to verify Master Admin authorization for Danger Zone access.'
      );
    } finally {
      setIsInspecting(false);
    }
  };

  const handleEntryPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isVerifyingEntry) return;

    setIsVerifyingEntry(true);
    setEntryError(null);
    const passwordSnapshot = entryPassword;
    setEntryPassword('');

    try {
      await reauthenticateMasterAdminWithPassword(passwordSnapshot);
      setIsEntryUnlocked(true);
      await loadInspection();
    } catch (err: any) {
      setEntryError(
        err?.message || 'Master Admin password verification failed. Access to Danger Zone denied.'
      );
    } finally {
      setIsVerifyingEntry(false);
    }
  };

  const handleEntryGoogleSubmit = async () => {
    if (isVerifyingEntry) return;

    setIsVerifyingEntry(true);
    setEntryError(null);
    setEntryPassword('');

    try {
      await reauthenticateMasterAdminWithGoogle();
      setIsEntryUnlocked(true);
      await loadInspection();
    } catch (err: any) {
      setEntryError(
        err?.message || 'Google account verification failed. Access to Danger Zone denied.'
      );
    } finally {
      setIsVerifyingEntry(false);
    }
  };

  // Ensure "Cancel Reset" holds default keyboard focus in Confirmation 2
  useEffect(() => {
    if (workflowStep === 'confirm_2_warning_dialog') {
      const timer = setTimeout(() => {
        cancelWarningBtnRef.current?.focus();
      }, 40);
      return () => clearTimeout(timer);
    }
  }, [workflowStep]);

  const toggleScope = (scopeId: ResettableScopeId) => {
    setSelectedScopes((prev) =>
      prev.includes(scopeId) ? prev.filter((id) => id !== scopeId) : [...prev, scopeId]
    );
    setStepError(null);
  };

  const selectedScopeDetails = (inspection?.resettableScopes || []).filter((s) =>
    selectedScopes.includes(s.id)
  );
  const totalSelectedDocs = selectedScopeDetails.reduce((sum, s) => sum + s.totalDocuments, 0);

  const closeAndClearReauthModal = () => {
    if (isReauthenticating) return;
    setShowReauthModal(false);
    setReauthPassword('');
    setReauthError(null);
  };

  const handleOpenGate2Reauth = () => {
    if (selectedScopes.length === 0) {
      setStepError('Select at least one operational data scope to review before proceeding.');
      return;
    }
    setStepError(null);
    setReauthPassword('');
    setReauthError(null);
    setShowReauthModal(true);
  };

  const handlePasswordReauthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReauthenticating) return;

    setIsReauthenticating(true);
    setReauthError(null);
    const passwordSnapshot = reauthPassword;
    // Immediately clear controlled password state once submitted
    setReauthPassword('');

    try {
      await reauthenticateMasterAdminWithPassword(passwordSnapshot);
      const authChallenge = await authorizeSystemReset(selectedScopes);
      setAuthorization(authChallenge);
      setBackupData(null);
      setTypedPhrase('');
      setStepError(null);
      setShowReauthModal(false);
      setWorkflowStep('confirm_1_scope_backup');
    } catch (err: any) {
      setReauthError(err?.message || 'Password re-authentication failed.');
    } finally {
      setIsReauthenticating(false);
    }
  };

  const handleGoogleReauthSubmit = async () => {
    if (isReauthenticating) return;

    setIsReauthenticating(true);
    setReauthError(null);
    setReauthPassword('');

    try {
      await reauthenticateMasterAdminWithGoogle();
      const authChallenge = await authorizeSystemReset(selectedScopes);
      setAuthorization(authChallenge);
      setBackupData(null);
      setTypedPhrase('');
      setStepError(null);
      setShowReauthModal(false);
      setWorkflowStep('confirm_1_scope_backup');
    } catch (err: any) {
      setReauthError(err?.message || 'Google provider re-authentication failed.');
    } finally {
      setIsReauthenticating(false);
    }
  };

  const handleCreateVerifiedBackup = async () => {
    if (!authorization || isCreatingBackup) return;
    setIsCreatingBackup(true);
    setStepError(null);
    try {
      const result = await createAndVerifyPreResetBackup(
        authorization.operationId,
        authorization.challengeNonce
      );
      setBackupData(result);
    } catch (err: any) {
      setStepError(err?.message || 'Failed to create verified pre-reset backup.');
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const handleCancelActiveWorkflow = async () => {
    if (workflowStep === 'executing') return;
    const opId = authorization?.operationId;
    setWorkflowStep('overview');
    setAuthorization(null);
    setBackupData(null);
    setTypedPhrase('');
    setReauthPassword('');
    setStepError(null);
    if (opId) {
      cancelSystemResetOperation(opId).catch(() => {});
    }
  };

  const handleExecuteReset = async () => {
    if (executionLockRef.current) return;
    if (!authorization || !backupData) {
      setStepError('Verified authorization and pre-reset backup are required.');
      return;
    }
    if (typedPhrase !== RESET_CONFIRMATION_PHRASE) {
      setStepError(`Confirmation phrase must match "${RESET_CONFIRMATION_PHRASE}" exactly.`);
      return;
    }

    executionLockRef.current = true;
    setStepError(null);
    setWorkflowStep('executing');

    try {
      const result = await executeProtectedSystemReset({
        operationId: authorization.operationId,
        challengeNonce: authorization.challengeNonce,
        backupId: backupData.backupId,
        confirmationPhrase: typedPhrase,
      });
      setExecutionResult(result);
      setWorkflowStep('completed');
    } catch (err: any) {
      const apiErr = err instanceof SystemResetApiError ? err : null;
      setStepError(err?.message || 'System data reset failed during execution.');
      if (authorization?.operationId) {
        try {
          const opStatus = await getSystemResetOperationStatus(authorization.operationId);
          setFailedStatus(opStatus);
        } catch {
          if (apiErr?.details) {
            setFailedStatus({
              operationId: authorization.operationId,
              adminUid: inspection?.adminUid || '',
              adminEmail: inspection?.adminEmail || viewer.email,
              selectedScopes: authorization.selectedScopes,
              targetCollections: authorization.targetCollections,
              reauthVerifiedAt: authorization.reauthVerifiedAt,
              createdAt: authorization.reauthVerifiedAt,
              expiresAt: authorization.expiresAt,
              status: (apiErr.details.status as any) || 'failed',
              executed: false,
              backupId: apiErr.details.backupId || backupData.backupId,
              backupVerified: true,
              backupTimestamp: backupData.backupTimestamp,
              backupChecksum: backupData.checksumSha256,
              backupDocumentCount: backupData.documentCount,
              startedAt: null,
              completedAt: null,
              deletedCount: Number(apiErr.details.deletedCount || 0),
              collectionsCleared: Array.isArray(apiErr.details.collectionsCleared)
                ? apiErr.details.collectionsCleared
                : [],
              collectionsFailed: Array.isArray(apiErr.details.collectionsFailed)
                ? apiErr.details.collectionsFailed
                : [],
              stages: [],
              errorDetails: err?.message || 'Execution error.',
            });
          }
        }
      }
      setWorkflowStep('failed');
    } finally {
      executionLockRef.current = false;
    }
  };

  // Immediate Security Entry Gate — Master Admin password required before viewing scopes or controls
  if (!isEntryUnlocked) {
    return (
      <div className="max-w-2xl mx-auto space-y-6 py-4">
        {/* Top Action Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <button
            type="button"
            onClick={onReturnToDashboard}
            className="inline-flex items-center gap-2 px-3.5 py-2 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl transition-colors cursor-pointer self-start"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Cancel / Return to Dashboard</span>
          </button>
          <div className="flex items-center gap-2 text-[11px] font-semibold text-[#806A56]">
            <Lock className="w-3.5 h-3.5 text-[#C84B31]" />
            <span>Entry Protected · Master Admin Verification Required</span>
          </div>
        </div>

        {/* Security Lockout Card */}
        <div className="bg-[#FFF9F1] border-2 border-[#C84B31]/40 rounded-3xl p-6 sm:p-8 shadow-sm space-y-5">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-2xl bg-[#FDE8E4] border border-[#C84B31]/30 text-[#C84B31] flex items-center justify-center shrink-0">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="px-2.5 py-0.5 bg-[#C84B31] text-white text-[10px] font-extrabold tracking-widest uppercase rounded-md">
                  DANGER ZONE
                </span>
                <span className="text-[11px] font-mono text-[#806A56]">
                  Authorized Admin: {viewer.email}
                </span>
              </div>
              <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] tracking-tight">
                System Data Reset
              </h1>
              <p className="text-xs sm:text-sm text-[#9B2C1B] font-medium leading-relaxed">
                This operation can permanently remove application data and academic records. Proceed
                only if you fully understand the consequences.
              </p>
            </div>
          </div>

          <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-2">
            <div className="flex items-center gap-2 text-xs font-bold text-[#38271C]">
              <Lock className="w-4 h-4 text-[#C84B31]" />
              <span>Gate 0: Immediate Master Admin Authentication Required</span>
            </div>
            <p className="text-xs text-[#806A56] leading-relaxed">
              To safeguard university data against accidental resets or unauthorized access, the
              Danger Zone requires immediate Master Admin verification upon entry. No scopes, reset
              options, or records can be viewed or wiped without entering your password.
            </p>
          </div>

          {entryError && (
            <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-2xl text-xs text-[#9B2C1B] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{entryError}</span>
            </div>
          )}

          {authCapabilities.supportsPassword ? (
            <form onSubmit={handleEntryPasswordSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="danger-zone-entry-password"
                  className="block text-xs font-bold text-[#38271C]"
                >
                  Master Admin Password
                </label>
                <input
                  id="danger-zone-entry-password"
                  type="password"
                  value={entryPassword}
                  onChange={(e) => setEntryPassword(e.target.value)}
                  autoComplete="current-password"
                  required
                  disabled={isVerifyingEntry}
                  placeholder="Enter your current Master Admin password"
                  className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#C84B31]"
                />
                <p className="text-[10px] text-[#806A56]">
                  Verified directly with Firebase Authentication. Never stored or sent to Firestore.
                </p>
              </div>

              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={onReturnToDashboard}
                  disabled={isVerifyingEntry}
                  className="px-4 py-2.5 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-xs font-bold text-[#493222] rounded-xl cursor-pointer disabled:opacity-50"
                >
                  Cancel / Return to Dashboard
                </button>
                <button
                  type="submit"
                  disabled={isVerifyingEntry || !entryPassword.trim()}
                  className="px-5 py-2.5 bg-[#C84B31] hover:bg-[#A63A24] disabled:opacity-40 text-xs font-bold text-white rounded-xl cursor-pointer flex items-center justify-center gap-2 shadow-xs transition-colors"
                >
                  {isVerifyingEntry ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Verifying Credentials...</span>
                    </>
                  ) : (
                    <>
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>Verify &amp; Enter Danger Zone</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          ) : authCapabilities.supportsGoogle ? (
            <div className="space-y-4">
              <p className="text-xs text-[#806A56]">
                Your Master Admin account authenticates via Google. Re-verify your identity to enter
                the Danger Zone.
              </p>
              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={onReturnToDashboard}
                  disabled={isVerifyingEntry}
                  className="px-4 py-2.5 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-xs font-bold text-[#493222] rounded-xl cursor-pointer disabled:opacity-50"
                >
                  Cancel / Return to Dashboard
                </button>
                <button
                  type="button"
                  onClick={handleEntryGoogleSubmit}
                  disabled={isVerifyingEntry}
                  className="px-5 py-2.5 bg-[#C84B31] hover:bg-[#A63A24] disabled:opacity-40 text-xs font-bold text-white rounded-xl cursor-pointer flex items-center justify-center gap-2 shadow-xs transition-colors"
                >
                  {isVerifyingEntry ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Verifying Google Account...</span>
                    </>
                  ) : (
                    <>
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>Verify with Google &amp; Enter</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      {/* Top Action Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <button
          type="button"
          onClick={workflowStep === 'overview' ? onReturnToDashboard : handleCancelActiveWorkflow}
          disabled={workflowStep === 'executing'}
          className="inline-flex items-center gap-2 px-3.5 py-2 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed self-start"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Cancel / Return to Dashboard</span>
        </button>

        <div className="flex items-center gap-2 text-[11px] font-semibold text-[#806A56]">
          <Lock className="w-3.5 h-3.5 text-[#C84B31]" />
          <span>4-Gate Master Admin Protection · Protected Records Locked</span>
        </div>
      </div>

      {/* Warning Header Banner */}
      <section className="bg-[#FFF9F1] border-2 border-[#C84B31]/40 rounded-3xl p-6 shadow-sm space-y-3">
        <div className="flex items-start gap-4">
          <div className="w-12 h-12 rounded-2xl bg-[#FDE8E4] border border-[#C84B31]/30 text-[#C84B31] flex items-center justify-center shrink-0">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="px-2.5 py-0.5 bg-[#C84B31] text-white text-[10px] font-extrabold tracking-widest uppercase rounded-md">
                DANGER ZONE
              </span>
              <span className="text-[11px] font-mono text-[#806A56]">
                Authorized Admin: {viewer.email}
              </span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] tracking-tight">
              System Data Reset
            </h1>
            <p className="text-xs sm:text-sm text-[#9B2C1B] font-medium leading-relaxed">
              This operation can permanently remove application data and academic records. Proceed
              only if you fully understand the consequences.
            </p>
          </div>
        </div>
      </section>

      {/* Gate 1 Loading */}
      {isInspecting && (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-10 text-center space-y-3">
          <RefreshCw className="w-6 h-6 text-[#493222] animate-spin mx-auto" />
          <p className="text-xs font-semibold text-[#38271C]">
            Verifying Master Admin authorization and auditing Firestore scopes...
          </p>
        </div>
      )}

      {/* Gate 1 Authorization Rejected */}
      {!isInspecting && authDeniedError && (
        <div className="bg-[#FDE8E4] border border-[#C84B31]/40 rounded-3xl p-6 space-y-4">
          <div className="flex items-start gap-3">
            <XCircle className="w-6 h-6 text-[#C84B31] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h2 className="text-sm font-bold text-[#7F1D1D]">
                Security Gate 1 Rejected Access
              </h2>
              <p className="text-xs text-[#991B1B] leading-relaxed">{authDeniedError}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onReturnToDashboard}
              className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
            >
              Return to Dashboard
            </button>
            <button
              type="button"
              onClick={loadInspection}
              className="px-4 py-2 bg-white hover:bg-[#F8F0E5] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl cursor-pointer"
            >
              Retry Authorization Check
            </button>
          </div>
        </div>
      )}

      {/* Authorized View — Step: Overview / Gate 1 Scope & Policy Review */}
      {!isInspecting && inspection && workflowStep === 'overview' && (
        <div className="space-y-6">
          {/* Operational Policy Grid: Reversibility, Backup, Exact Scope */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-bold text-[#38271C]">
                <AlertTriangle className="w-4 h-4 text-[#C84B31]" />
                <span>Reversibility</span>
              </div>
              <p className="text-[11px] text-[#806A56] leading-relaxed">
                <strong className="text-[#38271C]">Permanent once executed.</strong> Cleared
                operational documents are deleted directly from Firestore and require backup
                restoration if needed later.
              </p>
            </div>

            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-bold text-[#38271C]">
                <FileCheck2 className="w-4 h-4 text-[#668064]" />
                <span>Mandatory Pre-Reset Backup</span>
              </div>
              <p className="text-[11px] text-[#806A56] leading-relaxed">
                <strong className="text-[#38271C]">Verified automatically.</strong> Before final
                reset is unlocked, selected collections are archived in{' '}
                <code className="font-mono text-[#493222]">system_pre_reset_backup</code> with
                SHA-256 read-back validation.
              </p>
            </div>

            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-bold text-[#38271C]">
                <ShieldCheck className="w-4 h-4 text-[#668064]" />
                <span>Core University Records Protected</span>
              </div>
              <p className="text-[11px] text-[#806A56] leading-relaxed">
                <strong className="text-[#38271C]">Hard-blocked on backend.</strong> Auth accounts,
                user profiles, role history, attendance, coursework, and Cloudinary photos cannot
                be wiped here.
              </p>
            </div>
          </div>

          {stepError && (
            <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-2xl text-xs text-[#9B2C1B] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{stepError}</span>
            </div>
          )}

          {/* Two-Column Breakdown: Resettable Scope Selection vs Protected Data */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left 7 cols: Approved Resettable Operational Scopes */}
            <div className="lg:col-span-7 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E6D8C7]">
                <div>
                  <h2 className="text-sm font-bold text-[#38271C]">
                    1. Select Exact Operational Reset Scope
                  </h2>
                  <p className="text-[11px] text-[#806A56]">
                    No categories are pre-selected. Choose only the operational data you intend to
                    clear.
                  </p>
                </div>
                <span className="text-xs font-bold text-[#C84B31] tabular-nums shrink-0">
                  {totalSelectedDocs} docs selected
                </span>
              </div>

              <div className="space-y-2.5">
                {inspection.resettableScopes.map((scope) => {
                  const isChecked = selectedScopes.includes(scope.id);
                  return (
                    <label
                      key={scope.id}
                      className={`block p-3.5 rounded-2xl border transition-colors cursor-pointer ${
                        isChecked
                          ? 'bg-[#FDE8E4]/50 border-[#C84B31]'
                          : 'bg-white border-[#E6D8C7] hover:border-[#D8C7B4]'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleScope(scope.id)}
                          className="mt-1 h-4 w-4 accent-[#C84B31] cursor-pointer"
                        />
                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-xs font-bold text-[#38271C]">{scope.label}</span>
                            <span className="px-2 py-0.5 rounded-md bg-[#F8F0E5] text-[#493222] text-[10px] font-bold tabular-nums">
                              {scope.totalDocuments} docs
                            </span>
                          </div>
                          <p className="text-[11px] text-[#806A56] leading-relaxed">
                            {scope.description}
                          </p>
                          <div className="flex items-center gap-2 flex-wrap pt-1">
                            {scope.collections.map((c) => (
                              <span
                                key={c.collection}
                                className="px-2 py-0.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded text-[10px] font-mono text-[#493222] tabular-nums"
                              >
                                {c.collection}: {c.count}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div className="pt-3 border-t border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={onReturnToDashboard}
                  className="px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Cancel / Return to Dashboard
                </button>
                <button
                  type="button"
                  onClick={handleOpenGate2Reauth}
                  disabled={selectedScopes.length === 0}
                  className="px-5 py-2.5 bg-[#C84B31] hover:bg-[#A63A24] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl shadow-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <KeyRound className="w-4 h-4" />
                  <span>
                    Proceed to Re-Authentication ({selectedScopes.length}{' '}
                    {selectedScopes.length === 1 ? 'Scope' : 'Scopes'})
                  </span>
                </button>
              </div>
            </div>

            {/* Right 5 cols: Protected Data Categories */}
            <div className="lg:col-span-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 space-y-3">
              <div className="flex items-center gap-2 pb-2 border-b border-[#E6D8C7]">
                <ShieldCheck className="w-4 h-4 text-[#668064]" />
                <div>
                  <h2 className="text-sm font-bold text-[#38271C]">
                    Protected Data (Never Reset)
                  </h2>
                  <p className="text-[11px] text-[#806A56]">
                    Enforced by backend allowlist &amp; Firestore Security Rules
                  </p>
                </div>
              </div>

              <div className="space-y-2 max-h-[460px] overflow-y-auto pr-1">
                {inspection.protectedCategories.map((cat) => (
                  <div
                    key={cat.id}
                    className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl space-y-0.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#38271C]">{cat.label}</span>
                      <span className="text-[10px] font-bold text-[#668064] bg-[#EAF2E9] px-2 py-0.5 rounded">
                        Protected
                      </span>
                    </div>
                    <div className="text-[10px] font-mono text-[#493222] break-words">
                      {cat.backingStore}
                    </div>
                    <p className="text-[10px] text-[#806A56]">{cat.reason}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation 1: Scope Review & Mandatory Pre-Reset Backup */}
      {inspection && authorization && workflowStep === 'confirm_1_scope_backup' && (
        <div className="bg-[#FFF9F1] border-2 border-[#C84B31]/40 rounded-3xl p-6 space-y-5 shadow-sm">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-[#E6D8C7]">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#C84B31]">
                Confirmation 1 of 3 · Scope Review &amp; Mandatory Backup
              </span>
              <h2 className="text-lg font-bold text-[#38271C]">
                Review Authorized Scope &amp; Verify Pre-Reset Backup
              </h2>
            </div>
            <span className="px-2.5 py-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-lg text-[10px] font-mono text-[#493222] self-start">
              Op ID: {authorization.operationId}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-2">
              <div className="text-xs font-bold text-[#38271C]">
                Data Categories Scheduled for Clearing
              </div>
              <ul className="space-y-1.5 text-xs">
                {selectedScopeDetails.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between py-1 border-b border-[#E6D8C7]/50 last:border-0"
                  >
                    <span className="font-medium text-[#38271C]">{s.label}</span>
                    <span className="font-mono font-bold text-[#C84B31] tabular-nums">
                      {s.totalDocuments} docs
                    </span>
                  </li>
                ))}
              </ul>
              <div className="pt-1 text-[11px] text-[#806A56]">
                Target collections:{' '}
                <code className="font-mono text-[#493222]">
                  {authorization.targetCollections.join(', ')}
                </code>
              </div>
            </div>

            <div className="p-4 bg-[#EAF2E9]/60 border border-[#668064]/30 rounded-2xl space-y-2">
              <div className="text-xs font-bold text-[#38271C] flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[#668064]" />
                <span>Preserved &amp; Unaffected</span>
              </div>
              <p className="text-[11px] text-[#4A5B49] leading-relaxed">
                All student, teacher, CR, and Master Admin accounts, Firebase Auth credentials,
                attendance records, assignments, submissions, uploaded documents, published
                timetables, role audit logs, and Cloudinary profile images remain untouched.
              </p>
              <div className="text-[10px] font-mono text-[#4A5B49] flex items-center gap-1.5 pt-1">
                <Clock className="w-3.5 h-3.5" />
                <span>
                  Authorization expires: {new Date(authorization.expiresAt).toLocaleTimeString()}
                </span>
              </div>
            </div>
          </div>

          {stepError && (
            <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-2xl text-xs text-[#9B2C1B] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{stepError}</span>
            </div>
          )}

          {/* Mandatory Server Backup Step */}
          <div className="p-4 bg-white border border-[#D8C7B4] rounded-2xl space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-bold text-[#38271C]">
                  Mandatory Verified Pre-Reset Backup
                </h3>
                <p className="text-[11px] text-[#806A56]">
                  Execution cannot proceed until Firestore archives and verifies checksum integrity.
                </p>
              </div>
              {!backupData ? (
                <button
                  type="button"
                  onClick={handleCreateVerifiedBackup}
                  disabled={isCreatingBackup}
                  className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl flex items-center gap-2 cursor-pointer disabled:opacity-60 shrink-0"
                >
                  {isCreatingBackup ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Creating &amp; Verifying Backup...</span>
                    </>
                  ) : (
                    <>
                      <Database className="w-3.5 h-3.5" />
                      <span>Create &amp; Verify Backup</span>
                    </>
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => downloadBackupJsonFile(backupData.backupPayload)}
                  className="px-3.5 py-2 bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download JSON Copy</span>
                </button>
              )}
            </div>

            {backupData && (
              <div className="p-3 bg-[#EAF2E9] border border-[#668064]/30 rounded-xl text-[11px] text-[#38271C] grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <span className="text-[#4A5B49] block">Backup Reference ID</span>
                  <strong className="font-mono">{backupData.backupId}</strong>
                </div>
                <div>
                  <span className="text-[#4A5B49] block">Documents Archived</span>
                  <strong className="tabular-nums">{backupData.documentCount} documents</strong>
                </div>
                <div>
                  <span className="text-[#4A5B49] block">SHA-256 Checksum Verified</span>
                  <strong className="font-mono">{backupData.checksumSha256.slice(0, 16)}…</strong>
                </div>
              </div>
            )}
          </div>

          <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleCancelActiveWorkflow}
              className="px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl cursor-pointer"
            >
              Cancel Reset
            </button>
            <button
              type="button"
              onClick={() => {
                setStepError(null);
                setWorkflowStep('confirm_2_warning_dialog');
              }}
              disabled={!backupData}
              className="px-5 py-2.5 bg-[#C84B31] hover:bg-[#A63A24] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl cursor-pointer"
            >
              I Confirm the Reset Scope — Continue to Warning
            </button>
          </div>
        </div>
      )}

      {/* Confirmation 2: Explicit Red Warning Acknowledgment Modal */}
      {workflowStep === 'confirm_2_warning_dialog' && authorization && backupData && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-warning-dialog-title"
        >
          <div className="bg-[#FFF9F1] border-2 border-[#C84B31] rounded-3xl max-w-lg w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center shrink-0">
                <AlertOctagon className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#C84B31]">
                  Confirmation 2 of 3 · Explicit Warning
                </span>
                <h3 id="reset-warning-dialog-title" className="text-base font-bold text-[#38271C]">
                  Are you absolutely sure you want to proceed with this data reset?
                </h3>
              </div>
            </div>

            <div className="p-3.5 bg-[#FDE8E4]/70 border border-[#C84B31]/30 rounded-2xl text-xs text-[#7F1D1D] space-y-1.5">
              <p className="font-semibold">
                {totalSelectedDocs} operational document(s) across{' '}
                {authorization.targetCollections.join(', ')} will be permanently deleted.
              </p>
              <p>
                Verified Backup Reference:{' '}
                <code className="font-mono font-bold">{backupData.backupId}</code>
              </p>
            </div>

            <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2 pt-2">
              <button
                ref={cancelWarningBtnRef}
                type="button"
                onClick={handleCancelActiveWorkflow}
                className="px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#493222] focus:ring-offset-2"
              >
                Cancel Reset
              </button>
              <button
                type="button"
                onClick={() => {
                  setStepError(null);
                  setTypedPhrase('');
                  setWorkflowStep('confirm_3_typed_phrase');
                }}
                className="px-4 py-2.5 bg-[#C84B31] hover:bg-[#A63A24] text-white text-xs font-bold rounded-xl cursor-pointer"
              >
                Continue to Final Confirmation
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation 3: Manual Typed Confirmation Phrase */}
      {workflowStep === 'confirm_3_typed_phrase' && authorization && backupData && (
        <div className="bg-[#FFF9F1] border-2 border-[#C84B31] rounded-3xl p-6 space-y-5 shadow-md">
          <div className="space-y-1 border-b border-[#E6D8C7] pb-3">
            <span className="text-[10px] font-bold uppercase tracking-wider text-[#C84B31]">
              Confirmation 3 of 3 · Final Typed Verification
            </span>
            <h2 className="text-lg font-bold text-[#38271C]">
              Authorize Permanent Execution of Selected Scope
            </h2>
            <p className="text-xs text-[#806A56]">
              Verified Backup <code className="font-mono font-bold">{backupData.backupId}</code> is
              ready. Type the exact confirmation phrase manually below to unlock execution.
            </p>
          </div>

          {stepError && (
            <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-2xl text-xs text-[#9B2C1B] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{stepError}</span>
            </div>
          )}

          <div className="p-4 bg-white border border-[#C84B31]/40 rounded-2xl space-y-2.5">
            <label htmlFor="danger-zone-confirm-phrase" className="block text-xs font-bold text-[#38271C]">
              Type <span className="font-mono text-[#C84B31]">{RESET_CONFIRMATION_PHRASE}</span>{' '}
              exactly (case-sensitive):
            </label>
            <input
              id="danger-zone-confirm-phrase"
              type="text"
              value={typedPhrase}
              onChange={(e) => setTypedPhrase(e.target.value)}
              onPaste={(e) => e.preventDefault()}
              autoComplete="off"
              spellCheck={false}
              placeholder="Type confirmation phrase manually"
              className="w-full px-3.5 py-2.5 bg-[#FFFDF9] border border-[#D8C7B4] rounded-xl font-mono text-xs font-bold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#C84B31]"
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleCancelActiveWorkflow}
              className="px-4 py-2.5 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl cursor-pointer"
            >
              Cancel Reset
            </button>
            <button
              type="button"
              onClick={handleExecuteReset}
              disabled={typedPhrase !== RESET_CONFIRMATION_PHRASE || executionLockRef.current}
              className="px-5 py-2.5 bg-[#C84B31] hover:bg-[#A63A24] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-extrabold tracking-wide rounded-xl shadow-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
              <span>PERMANENTLY RESET SELECTED DATA</span>
            </button>
          </div>
        </div>
      )}

      {/* Gate 4: Execution In Progress */}
      {workflowStep === 'executing' && (
        <div className="bg-[#FFF9F1] border-2 border-[#C84B31]/50 rounded-3xl p-8 text-center space-y-4">
          <RefreshCw className="w-8 h-8 text-[#C84B31] animate-spin mx-auto" />
          <div className="space-y-1">
            <h2 className="text-base font-bold text-[#38271C]">
              Executing Protected System Data Reset...
            </h2>
            <p className="text-xs text-[#806A56]">
              Backend Gate 4 is verifying your re-authentication token, backup checksum, and clearing
              only the authorized operational collections. Do not reload or resubmit.
            </p>
          </div>
        </div>
      )}

      {/* Gate 4: Completed Summary */}
      {workflowStep === 'completed' && executionResult && (
        <div className="bg-[#FFF9F1] border border-[#668064]/40 rounded-3xl p-6 space-y-5 shadow-sm">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#EAF2E9] text-[#668064] flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-[#38271C]">
                Selected Operational Data Reset Completed
              </h2>
              <p className="text-xs text-[#806A56]">
                All protected identity, academic, attendance, assignment, and Cloudinary records
                remain intact.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
              <span className="text-[#806A56] block text-[11px]">Operation ID</span>
              <strong className="font-mono text-[#38271C]">{executionResult.operationId}</strong>
            </div>
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
              <span className="text-[#806A56] block text-[11px]">Verified Backup ID</span>
              <strong className="font-mono text-[#38271C]">
                {executionResult.backupId || 'N/A'}
              </strong>
            </div>
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
              <span className="text-[#806A56] block text-[11px]">Documents Cleared</span>
              <strong className="text-[#C84B31] tabular-nums">
                {executionResult.deletedCount} documents
              </strong>
            </div>
          </div>

          <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl text-xs space-y-1.5">
            <div>
              <span className="text-[#806A56]">Collections Cleared:</span>{' '}
              <span className="font-mono font-bold text-[#38271C]">
                {executionResult.collectionsCleared.join(', ') || 'None'}
              </span>
            </div>
            <div>
              <span className="text-[#806A56]">Completed At:</span>{' '}
              <span className="font-mono text-[#38271C]">
                {executionResult.completedAt || new Date().toISOString()}
              </span>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={onReturnToDashboard}
              className="px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
            >
              Return to Dashboard
            </button>
          </div>
        </div>
      )}

      {/* Gate 4: Failed / Partial Failure Recovery Panel */}
      {workflowStep === 'failed' && (
        <div className="bg-[#FDE8E4] border-2 border-[#C84B31] rounded-3xl p-6 space-y-4">
          <div className="flex items-start gap-3">
            <XCircle className="w-6 h-6 text-[#C84B31] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#7F1D1D]">
                System Reset Interrupted ({failedStatus?.status || 'failed'})
              </h2>
              <p className="text-xs text-[#991B1B]">
                {stepError || failedStatus?.errorDetails || 'Reset execution encountered an error.'}
              </p>
            </div>
          </div>

          {failedStatus && (
            <div className="p-4 bg-white border border-[#C84B31]/30 rounded-2xl text-xs space-y-1.5 text-[#38271C]">
              <div>
                Operation ID: <strong className="font-mono">{failedStatus.operationId}</strong>
              </div>
              <div>
                Verified Backup ID:{' '}
                <strong className="font-mono">{failedStatus.backupId || 'N/A'}</strong>
              </div>
              <div>
                Collections Cleared:{' '}
                <strong className="font-mono">
                  {failedStatus.collectionsCleared.join(', ') || 'None'}
                </strong>
              </div>
              <div>
                Collections Failed:{' '}
                <strong className="font-mono text-[#C84B31]">
                  {failedStatus.collectionsFailed.join(', ') || 'N/A'}
                </strong>
              </div>
              <p className="text-[11px] text-[#806A56] pt-1">
                Do not blindly restart without inspecting the backup reference in{' '}
                <code>system_pre_reset_backup</code>.
              </p>
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onReturnToDashboard}
              className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
            >
              Return to Dashboard
            </button>
          </div>
        </div>
      )}

      {/* Gate 2: Re-Authentication Modal */}
      {showReauthModal && inspection && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reauth-modal-title"
        >
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-start gap-3 border-b border-[#E6D8C7] pb-3">
              <div className="w-10 h-10 rounded-2xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center shrink-0">
                <KeyRound className="w-5 h-5" />
              </div>
              <div>
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#C84B31]">
                  Security Gate 2 · Re-Authentication
                </span>
                <h3 id="reauth-modal-title" className="text-base font-bold text-[#38271C]">
                  Verify Master Admin Identity
                </h3>
              </div>
            </div>

            <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs">
              <span className="text-[#806A56] block text-[10px] font-semibold">
                Authenticated Admin Email
              </span>
              <span className="font-mono font-bold text-[#38271C]">
                {inspection.adminEmail || authCapabilities.email || viewer.email}
              </span>
            </div>

            {reauthError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl text-xs text-[#9B2C1B] flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{reauthError}</span>
              </div>
            )}

            {authCapabilities.supportsPassword ? (
              <form onSubmit={handlePasswordReauthSubmit} className="space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="admin-reauth-password"
                    className="block text-xs font-bold text-[#38271C]"
                  >
                    Current Account Password
                  </label>
                  <input
                    id="admin-reauth-password"
                    type="password"
                    value={reauthPassword}
                    onChange={(e) => setReauthPassword(e.target.value)}
                    autoComplete="current-password"
                    required
                    disabled={isReauthenticating}
                    placeholder="Enter your current Firebase Auth password"
                    className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#C84B31]"
                  />
                  <p className="text-[10px] text-[#806A56]">
                    Verified directly with Firebase Authentication. Never stored or sent to
                    Firestore.
                  </p>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={closeAndClearReauthModal}
                    disabled={isReauthenticating}
                    className="px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-xs font-bold text-[#493222] rounded-xl cursor-pointer disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isReauthenticating || !reauthPassword}
                    className="px-4 py-2 bg-[#C84B31] hover:bg-[#A63A24] disabled:opacity-40 text-xs font-bold text-white rounded-xl cursor-pointer flex items-center gap-1.5"
                  >
                    {isReauthenticating ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Verifying...</span>
                      </>
                    ) : (
                      <span>Verify Password &amp; Continue</span>
                    )}
                  </button>
                </div>
              </form>
            ) : authCapabilities.supportsGoogle ? (
              <div className="space-y-4">
                <p className="text-xs text-[#806A56] leading-relaxed">
                  Your account signs in using Google Authentication rather than an email password.
                  Complete a fresh Google sign-in confirmation for{' '}
                  <strong className="font-mono text-[#38271C]">{inspection.adminEmail}</strong> to
                  proceed.
                </p>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={closeAndClearReauthModal}
                    disabled={isReauthenticating}
                    className="px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-xs font-bold text-[#493222] rounded-xl cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleGoogleReauthSubmit}
                    disabled={isReauthenticating}
                    className="px-4 py-2 bg-[#C84B31] hover:bg-[#A63A24] text-xs font-bold text-white rounded-xl cursor-pointer flex items-center gap-1.5"
                  >
                    {isReauthenticating ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Re-Authenticating...</span>
                      </>
                    ) : (
                      <span>Re-Authenticate with Google</span>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-xs text-[#9B2C1B] leading-relaxed">
                  No active re-authentication provider could be confirmed in this session. Please
                  sign out and sign back in fresh as Master Admin before accessing System Data
                  Reset.
                </p>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={closeAndClearReauthModal}
                    className="px-4 py-2 bg-[#493222] text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
