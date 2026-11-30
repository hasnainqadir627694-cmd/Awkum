import React, { useEffect, useRef, useState } from 'react';
import {
  Mail,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Send,
  Clock,
  ShieldAlert,
} from 'lucide-react';
import {
  onAuthStateChanged,
  reload,
  sendEmailVerification,
  User as FirebaseAuthUser,
} from 'firebase/auth';
import { auth } from '../../lib/firebase';
import type { AdminUser } from '../../data/adminData';
import {
  MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS,
  MASTER_ADMIN_VERIFICATION_MESSAGES,
  formatVerificationCooldownMessage,
  refreshMasterAdminEmailVerificationStatus,
  resolveMasterAdminVerificationViewState,
  sendMasterAdminVerificationEmail,
} from '../../lib/masterAdminEmailVerification';

interface MasterAdminEmailVerificationCardProps {
  currentUser?: AdminUser;
}

export const MasterAdminEmailVerificationCard: React.FC<
  MasterAdminEmailVerificationCardProps
> = ({ currentUser }) => {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseAuthUser | null>(
    () => auth?.currentUser ?? null
  );
  const [isEmailVerified, setIsEmailVerified] = useState<boolean>(() =>
    Boolean(auth?.currentUser?.emailVerified)
  );
  const [isSending, setIsSending] = useState(false);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);
  const [justVerifiedMessage, setJustVerifiedMessage] = useState<string | null>(null);

  const lastSentAtMsRef = useRef<number | null>(null);

  useEffect(() => {
    if (!auth) return;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setIsEmailVerified(Boolean(user?.emailVerified));
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setTimeout(() => {
      setCooldownSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [cooldownSeconds]);

  const effectiveFirebaseUser = firebaseUser
    ? {
        uid: firebaseUser.uid,
        email: firebaseUser.email,
        emailVerified: isEmailVerified,
      }
    : null;

  const viewState = resolveMasterAdminVerificationViewState(
    currentUser,
    effectiveFirebaseUser
  );

  if (viewState === 'hidden' || !firebaseUser?.email) {
    return null;
  }

  const handleSendVerificationEmail = async () => {
    if (isSending || isCheckingStatus || cooldownSeconds > 0) return;
    const activeUser = auth?.currentUser ?? firebaseUser;
    if (!activeUser) return;

    setIsSending(true);
    setFeedback({
      type: 'info',
      text: MASTER_ADMIN_VERIFICATION_MESSAGES.sending,
    });

    try {
      const result = await sendMasterAdminVerificationEmail({
        currentUser,
        firebaseUser: activeUser,
        sendEmailVerificationFn: (user) => sendEmailVerification(user),
        lastSentAtMs: lastSentAtMsRef.current,
        cooldownSeconds: MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS,
      });

      if (result.sentAtMs) {
        lastSentAtMsRef.current = result.sentAtMs;
      }
      if (result.cooldownRemainingSeconds > 0) {
        setCooldownSeconds(result.cooldownRemainingSeconds);
      }

      if (result.status === 'already_verified') {
        setIsEmailVerified(true);
        setFeedback(null);
      } else if (result.ok && result.status === 'sent') {
        setFeedback({
          type: 'success',
          text: result.message,
        });
      } else {
        setFeedback({
          type: 'error',
          text: result.message,
        });
      }
    } finally {
      setIsSending(false);
    }
  };

  const handleCheckVerifiedStatus = async () => {
    if (isCheckingStatus || isSending) return;
    const activeUser = auth?.currentUser ?? firebaseUser;
    if (!activeUser) return;

    setIsCheckingStatus(true);
    setFeedback(null);

    try {
      const result = await refreshMasterAdminEmailVerificationStatus({
        currentUser,
        firebaseUser: activeUser,
        reloadFn: (user) => reload(user),
      });

      setFirebaseUser(activeUser);
      setIsEmailVerified(result.emailVerified);

      if (result.ok && result.emailVerified) {
        setJustVerifiedMessage(result.message);
        setFeedback(null);
        setCooldownSeconds(0);
      } else if (result.ok && !result.emailVerified) {
        setFeedback({
          type: 'info',
          text: result.message,
        });
      } else {
        setFeedback({
          type: 'error',
          text: result.message,
        });
      }
    } finally {
      setIsCheckingStatus(false);
    }
  };

  return (
    <section
      aria-label="Email Verification"
      className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E6D8C7]">
        <div className="flex items-center gap-2.5">
          <div
            className={`p-2 rounded-xl border shrink-0 ${
              viewState === 'verified'
                ? 'bg-[#EAF2E9] border-[#668064]/30 text-[#668064]'
                : 'bg-[#FDF2F0] border-[#C84B31]/30 text-[#C84B31]'
            }`}
          >
            {viewState === 'verified' ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <ShieldAlert className="w-4 h-4" />
            )}
          </div>
          <div>
            <h2 className="text-sm font-bold text-[#38271C]">Email Verification</h2>
            <p className="text-xs text-[#806A56] mt-0.5">
              Firebase Authentication verification status for your Master Admin account
            </p>
          </div>
        </div>

        {viewState === 'verified' ? (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#EAF2E9] text-[#668064] text-xs font-bold rounded-full self-start sm:self-center">
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>Email Verified</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#FDF2F0] border border-[#C84B31]/30 text-[#C84B31] text-xs font-bold rounded-full self-start sm:self-center">
            <AlertCircle className="w-3.5 h-3.5" />
            <span>Status: Email Not Verified</span>
          </span>
        )}
      </div>

      {viewState === 'verified' ? (
        <div className="space-y-3">
          {justVerifiedMessage && (
            <div
              role="status"
              className="p-3.5 bg-[#EAF2E9] border border-[#668064]/35 rounded-2xl flex items-start gap-2.5 text-xs font-semibold text-[#385336]"
            >
              <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
              <span>{justVerifiedMessage}</span>
            </div>
          )}

          <div className="p-4 bg-[#EAF2E9]/70 border border-[#668064]/30 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
              <div>
                <p className="text-xs font-bold text-[#38271C]">
                  {MASTER_ADMIN_VERIFICATION_MESSAGES.verifiedStatus}
                </p>
                <p className="text-xs font-mono text-[#668064] break-all mt-0.5">
                  {firebaseUser.email}
                </p>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="p-4 bg-[#FDF2F0]/80 border border-[#C84B31]/25 rounded-2xl space-y-1.5">
            <p className="text-xs font-bold text-[#C84B31]">
              {MASTER_ADMIN_VERIFICATION_MESSAGES.initialUnverified}
            </p>
            <p className="text-xs text-[#38271C] leading-relaxed">
              {MASTER_ADMIN_VERIFICATION_MESSAGES.unverifiedDescription}
            </p>
          </div>

          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <Mail className="w-4 h-4 text-[#493222] shrink-0" />
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold text-[#806A56]">
                  Authenticated Administrator Email
                </span>
                <span className="block font-mono text-xs font-bold text-[#38271C] break-all select-all mt-0.5">
                  {firebaseUser.email}
                </span>
              </div>
            </div>
            <span className="px-2.5 py-0.5 bg-[#F8F0E5] border border-[#E6D8C7] text-[#806A56] text-[10px] font-bold rounded-lg self-start sm:self-center shrink-0">
              Read-Only
            </span>
          </div>

          {feedback && (
            <div
              role={feedback.type === 'error' ? 'alert' : 'status'}
              className={`p-3.5 rounded-2xl text-xs flex items-start gap-2.5 border ${
                feedback.type === 'success'
                  ? 'bg-[#EAF2E9] border-[#668064]/30 text-[#385336]'
                  : feedback.type === 'error'
                    ? 'bg-[#FDF2F0] border-[#C84B31]/30 text-[#C84B31]'
                    : 'bg-[#F8F0E5] border-[#E6D8C7] text-[#38271C]'
              }`}
            >
              {feedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
              ) : feedback.type === 'error' ? (
                <AlertCircle className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
              ) : (
                <Clock className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
              )}
              <span className="leading-relaxed">{feedback.text}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <button
              type="button"
              onClick={handleSendVerificationEmail}
              disabled={isSending || isCheckingStatus || cooldownSeconds > 0}
              className="px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {isSending ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>{MASTER_ADMIN_VERIFICATION_MESSAGES.sending}</span>
                </>
              ) : (
                <>
                  <Send className="w-3.5 h-3.5" />
                  <span>Send Verification Email</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleCheckVerifiedStatus}
              disabled={isCheckingStatus || isSending}
              className="px-4 py-2.5 bg-[#F8F0E5] hover:bg-[#EFE2D0] border border-[#E6D8C7] text-xs font-bold text-[#493222] rounded-xl inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isCheckingStatus ? 'animate-spin' : ''}`}
              />
              <span>
                {isCheckingStatus
                  ? 'Checking Verification Status...'
                  : "I've Verified My Email"}
              </span>
            </button>

            {cooldownSeconds > 0 && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#806A56]">
                <Clock className="w-3.5 h-3.5 shrink-0" />
                <span>{formatVerificationCooldownMessage(cooldownSeconds)}</span>
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
