import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import {
  BackgroundUploadNotice,
  subscribeToBackgroundUploadNotices,
} from '../../lib/profileImageService';

const AUTO_DISMISS_MS = 4500;

export const ProfileImageToastHost: React.FC = () => {
  const [notice, setNotice] = useState<BackgroundUploadNotice | null>(null);

  useEffect(() => {
    let dismissTimer: ReturnType<typeof setTimeout> | null = null;

    const unsubscribe = subscribeToBackgroundUploadNotices((nextNotice) => {
      if (dismissTimer) {
        clearTimeout(dismissTimer);
      }
      setNotice(nextNotice);
      dismissTimer = setTimeout(() => {
        setNotice((current) => (current?.id === nextNotice.id ? null : current));
      }, AUTO_DISMISS_MS);
    });

    return () => {
      unsubscribe();
      if (dismissTimer) {
        clearTimeout(dismissTimer);
      }
    };
  }, []);

  if (!notice) return null;

  const isError = notice.status === 'error';

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 sm:bottom-6 right-4 left-4 sm:left-auto sm:max-w-sm z-[120] pointer-events-none flex justify-end"
    >
      <div
        className={`pointer-events-auto w-full sm:w-auto flex items-start gap-2.5 px-4 py-3 rounded-2xl border shadow-lg backdrop-blur-md transition-all ${
          isError
            ? 'bg-[#FFF9F1] border-[#C84B31]/40 text-[#9E2A2B]'
            : 'bg-[#FFF9F1] border-[#668064]/45 text-[#38271C]'
        }`}
      >
        {isError ? (
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
        ) : (
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#668064]" />
        )}
        <span className="text-xs font-semibold leading-snug flex-1">{notice.message}</span>
        <button
          type="button"
          onClick={() => setNotice(null)}
          aria-label="Dismiss notification"
          className="p-0.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#F3E9DD] transition-colors cursor-pointer shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
