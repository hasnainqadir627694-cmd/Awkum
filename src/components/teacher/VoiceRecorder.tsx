import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Mic,
  Square,
  Trash2,
  RotateCcw,
  AlertCircle,
  CheckCircle2,
  Radio,
  ExternalLink,
} from 'lucide-react';
import { VoiceInstructionPlayer } from '../common/VoiceInstructionPlayer';
import {
  acquireMicrophoneStream,
  classifyMicrophoneError,
  detectMicrophonePolicyAllowed,
  formatRecordingTime,
  isEmbeddedInIframe,
  MicrophoneErrorDiagnosis,
  queryMicrophonePermissionState,
  selectSupportedAudioMimeType,
} from '../../lib/voiceRecorderUtils';

interface VoiceRecorderProps {
  onAudioReady: (audioBlob: Blob | null, durationSeconds: number, durationFormatted: string) => void;
  initialAudioUrl?: string;
  disabled?: boolean;
}

export const VoiceRecorder: React.FC<VoiceRecorderProps> = ({
  onAudioReady,
  initialAudioUrl,
  disabled = false,
}) => {
  const [isRecording, setIsRecording] = useState(false);
  const [isRequestingMic, setIsRequestingMic] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string | null>(initialAudioUrl || null);
  const [errorDiagnosis, setErrorDiagnosis] = useState<MicrophoneErrorDiagnosis | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const holdStartTimestampRef = useRef<number>(0);
  const isHoldingRef = useRef<boolean>(false);
  const isRequestingMicRef = useRef<boolean>(false);
  const cancelledBeforeReadyRef = useRef<boolean>(false);
  const recordingStartAtRef = useRef<number>(0);
  const recordingSecondsRef = useRef<number>(0);
  const activeStreamRef = useRef<MediaStream | null>(null);
  const audioUrlRef = useRef<string | null>(initialAudioUrl || null);
  const MAX_SECONDS = 180; // 3 minutes max

  const revokeBlobUrlIfOwned = useCallback((url: string | null) => {
    if (url && url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revocation errors
      }
    }
  }, []);

  const releaseActiveStream = useCallback(() => {
    if (activeStreamRef.current) {
      activeStreamRef.current.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // Ignore track stop errors
        }
      });
      activeStreamRef.current = null;
    }
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore stop errors on unmount
        }
      }
      releaseActiveStream();
      revokeBlobUrlIfOwned(audioUrlRef.current);
    };
  }, [releaseActiveStream, revokeBlobUrlIfOwned]);

  const stopRecording = useCallback(() => {
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    isHoldingRef.current = false;

    if (isRequestingMicRef.current) {
      cancelledBeforeReadyRef.current = true;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore stop errors
      }
    }
    setIsRecording(false);
  }, []);

  const startRecording = useCallback(async () => {
    if (disabled || isRecording || isRequestingMicRef.current) return;

    setErrorDiagnosis(null);
    cancelledBeforeReadyRef.current = false;

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      const policyAllowed = detectMicrophonePolicyAllowed();
      setErrorDiagnosis(
        classifyMicrophoneError({
          errName: policyAllowed === false ? 'SecurityError' : 'NotSupportedError',
          errMessage:
            policyAllowed === false
              ? 'Disallowed by permissions policy.'
              : 'Voice recording is not supported in this browser. Please use Chrome, Edge, or Firefox.',
          isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
          policyAllowed,
          inIframe: isEmbeddedInIframe(),
        })
      );
      return;
    }

    if (typeof MediaRecorder === 'undefined') {
      setErrorDiagnosis({
        code: 'unsupported',
        message:
          'Audio recording (MediaRecorder) is unavailable in this browser. Please update or switch to Chrome, Edge, or Firefox.',
        canOpenStandalone: false,
      });
      return;
    }

    isRequestingMicRef.current = true;
    setIsRequestingMic(true);

    try {
      const stream = await acquireMicrophoneStream(navigator.mediaDevices);

      // If user released hold/cancelled while the permission prompt or mic open was in progress
      if (cancelledBeforeReadyRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      activeStreamRef.current = stream;
      audioChunksRef.current = [];

      const mimeType = selectSupportedAudioMimeType(
        typeof MediaRecorder.isTypeSupported === 'function'
          ? (candidate) => MediaRecorder.isTypeSupported(candidate)
          : undefined
      );

      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRecorderRef.current = recorder;

      // Clear any prior preview audio only once the new recorder is ready
      if (audioUrlRef.current) {
        revokeBlobUrlIfOwned(audioUrlRef.current);
        audioUrlRef.current = null;
        setAudioUrl(null);
      }

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = () => {
        const audioBlob = new Blob(audioChunksRef.current, {
          type: mimeType || recorder.mimeType || 'audio/webm',
        });
        const elapsedSec = Math.max(
          1,
          recordingSecondsRef.current ||
            Math.round((Date.now() - recordingStartAtRef.current) / 1000)
        );
        const formatted = formatRecordingTime(elapsedSec);
        const url = URL.createObjectURL(audioBlob);

        revokeBlobUrlIfOwned(audioUrlRef.current);
        audioUrlRef.current = url;
        recordingSecondsRef.current = elapsedSec;
        setRecordingSeconds(elapsedSec);
        setAudioUrl(url);
        onAudioReady(audioBlob, elapsedSec, formatted);

        releaseActiveStream();
      };

      recorder.start(200); // 200ms slices
      recordingStartAtRef.current = Date.now();
      recordingSecondsRef.current = 0;
      setRecordingSeconds(0);
      setIsRecording(true);

      timerIntervalRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordingStartAtRef.current) / 1000);
        const clamped = Math.min(elapsed, MAX_SECONDS);
        recordingSecondsRef.current = clamped;
        setRecordingSeconds(clamped);

        if (clamped >= MAX_SECONDS) {
          stopRecording();
        }
      }, 250);
    } catch (err: any) {
      console.warn('[Voice Recorder] Microphone access issue:', err?.name, err?.message || err);
      releaseActiveStream();

      const [policyAllowed, permissionState] = await Promise.all([
        Promise.resolve(detectMicrophonePolicyAllowed()),
        queryMicrophonePermissionState(),
      ]);

      setErrorDiagnosis(
        classifyMicrophoneError({
          errName: err?.name,
          errMessage: err?.message || String(err || ''),
          isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
          policyAllowed,
          permissionState,
          inIframe: isEmbeddedInIframe(),
        })
      );
    } finally {
      isRequestingMicRef.current = false;
      setIsRequestingMic(false);
    }
  }, [
    disabled,
    isRecording,
    onAudioReady,
    releaseActiveStream,
    revokeBlobUrlIfOwned,
    stopRecording,
  ]);

  const discardAudio = useCallback(() => {
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    isHoldingRef.current = false;
    cancelledBeforeReadyRef.current = true;

    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      try {
        // Prevent onstop from resurrecting discarded audio
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore stop errors
      }
    }
    releaseActiveStream();
    revokeBlobUrlIfOwned(audioUrlRef.current);
    audioUrlRef.current = null;
    recordingSecondsRef.current = 0;

    setIsRecording(false);
    setAudioUrl(null);
    setRecordingSeconds(0);
    setErrorDiagnosis(null);
    onAudioReady(null, 0, '0:00');
  }, [onAudioReady, releaseActiveStream, revokeBlobUrlIfOwned]);

  // WhatsApp-Style Hold to Record handlers
  const handlePointerDown = () => {
    if (disabled || audioUrl || isRecording || isRequestingMicRef.current) return;
    holdStartTimestampRef.current = Date.now();
    isHoldingRef.current = true;
    void startRecording();
  };

  const handlePointerUp = () => {
    const wasHolding = isHoldingRef.current;
    isHoldingRef.current = false;

    if (!isRecording) {
      return;
    }
    // If hold was short (< 400ms), let recording continue so tap works as toggle
    const duration = Date.now() - holdStartTimestampRef.current;
    if (duration > 400 && wasHolding) {
      stopRecording();
    }
  };

  const handlePointerCancel = () => {
    isHoldingRef.current = false;
  };

  return (
    <div className="space-y-3">
      {/* Error Message */}
      {errorDiagnosis && (
        <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-2xl flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="space-y-1.5 min-w-0">
              <span className="leading-relaxed block">{errorDiagnosis.message}</span>
              <div className="flex items-center gap-3 flex-wrap">
                <button
                  type="button"
                  onClick={() => void startRecording()}
                  disabled={disabled || isRequestingMic}
                  className="text-[11px] font-bold text-[#493222] hover:underline cursor-pointer disabled:opacity-50"
                >
                  Try Again
                </button>
                {errorDiagnosis.canOpenStandalone && typeof window !== 'undefined' && (
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-bold text-[#493222] hover:underline"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Open App in New Tab</span>
                  </a>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setErrorDiagnosis(null)}
            className="text-[11px] font-bold text-[#806A56] hover:text-[#38271C] underline shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* State 1: Active Live Recording (WhatsApp Style) */}
      {isRecording ? (
        <div className="p-4 bg-gradient-to-r from-[#FDE8E4] to-[#FFF3E8] border-2 border-[#C84B31]/40 rounded-2xl shadow-sm flex flex-col sm:flex-row items-center justify-between gap-4 animate-in fade-in">
          {/* Pulsing indicator and waveform simulation */}
          <div className="flex items-center gap-3 w-full sm:w-auto">
            <div className="relative flex h-4 w-4 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-4 w-4 bg-red-600"></span>
            </div>

            <div className="flex flex-col">
              <span className="text-xs font-extrabold text-[#C84B31] flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 animate-pulse" />
                <span>Recording Spoken Voice Instructions</span>
              </span>
              <span className="text-xs font-mono font-bold text-[#493222] tabular-nums">
                {formatRecordingTime(recordingSeconds)} / {formatRecordingTime(MAX_SECONDS)}
              </span>
            </div>

            {/* Visualizer Wave Bars */}
            <div className="flex items-center gap-1 ml-auto sm:ml-4 h-6">
              {[40, 70, 100, 60, 85, 45, 90, 65, 30, 80].map((h, i) => (
                <span
                  key={i}
                  className="w-1 bg-[#C84B31] rounded-full animate-pulse"
                  style={{
                    height: `${Math.max(20, (h * ((recordingSeconds % 3) + 1)) / 3)}%`,
                    animationDuration: `${0.4 + (i % 4) * 0.15}s`,
                  }}
                />
              ))}
            </div>
          </div>

          {/* Action buttons */}
          <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
            <button
              type="button"
              onClick={discardAudio}
              className="px-3 py-2 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#806A56] hover:text-[#C84B31] text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Cancel</span>
            </button>
            <button
              type="button"
              onClick={stopRecording}
              className="px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] text-white text-xs font-bold rounded-xl flex items-center gap-2 transition-all cursor-pointer shadow-xs active:scale-95"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Stop & Listen</span>
            </button>
          </div>
        </div>
      ) : audioUrl ? (
        /* State 2: Voice Note Recorded & Ready for Review */
        <div className="space-y-3 p-4 bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-[#668064] flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-[#668064]" />
              <span>Voice Note Recorded Successfully</span>
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void startRecording()}
                disabled={disabled || isRequestingMic}
                className="px-2.5 py-1 text-[11px] font-bold text-[#493222] hover:bg-[#F8F0E5] rounded-lg transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-50"
                title="Discard and record fresh voice note"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Re-record</span>
              </button>
              <button
                type="button"
                onClick={discardAudio}
                disabled={disabled}
                className="px-2.5 py-1 text-[11px] font-bold text-[#C84B31] hover:bg-[#FDE8E4] rounded-lg transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-50"
                title="Remove voice note"
              >
                <Trash2 className="w-3 h-3" />
                <span>Discard</span>
              </button>
            </div>
          </div>

          {/* Interactive Player with Scrubber */}
          <VoiceInstructionPlayer
            audioUrl={audioUrl}
            durationFormatted={formatRecordingTime(recordingSeconds)}
            title="Spoken Assignment Instructions Preview"
            compact={false}
          />
        </div>
      ) : (
        /* State 3: Ready to Record (WhatsApp Style: Hold or Tap) */
        <div className="relative">
          <div
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            className={`w-full p-4.5 bg-[#FFFDF9] hover:bg-[#FFF9F1] border-2 border-dashed border-[#D8C7B4] hover:border-[#493222] rounded-2xl transition-all cursor-pointer group select-none flex items-center justify-between gap-3 ${
              disabled || isRequestingMic ? 'opacity-60 pointer-events-none' : ''
            }`}
          >
            <div className="flex items-center gap-3.5">
              <div className="w-11 h-11 rounded-2xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shadow-xs group-hover:scale-105 group-active:scale-95 transition-transform shrink-0">
                <Mic className="w-5 h-5" />
              </div>
              <div>
                <span className="text-sm font-bold text-[#38271C] block group-hover:text-[#493222]">
                  {isRequestingMic
                    ? 'Connecting Microphone...'
                    : 'Hold or Tap to Record Spoken Instructions'}
                </span>
                <span className="text-xs text-[#806A56] block">
                  Speak instructions directly on the spot (up to 3 min).
                </span>
              </div>
            </div>

            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onPointerCancel={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                void startRecording();
              }}
              disabled={disabled || isRequestingMic}
              className="px-3.5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl flex items-center gap-1.5 shadow-2xs transition-all shrink-0 cursor-pointer active:scale-95 disabled:opacity-50"
            >
              <Mic className="w-3.5 h-3.5" />
              <span>{isRequestingMic ? 'Starting...' : 'Tap to Record'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
