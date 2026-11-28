import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Loader2,
  Move,
  RotateCcw,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
  AlertCircle,
} from 'lucide-react';
import { AdminUser, ProfileImageMetadata } from '../../data/adminData';
import { AvatarPortalContext } from '../../lib/profileImagePolicy';
import {
  CropParams,
  DecodedImageSource,
  PreparedAvatarResult,
  ProfileImageOperationState,
  computeDraggedCropOffsets,
  computeSquareCropRect,
  removeProfileImage,
  renderOptimizedAvatarBlob,
  uploadProfileImage,
  validateAndDecodeProfileImage,
} from '../../lib/profileImageService';
import { UserAvatar } from '../common/UserAvatar';

interface ProfileImageModalProps {
  isOpen: boolean;
  onClose: () => void;
  studentName?: string;
  displayName?: string;
  department?: string;
  portalContext?: AvatarPortalContext;
  initialConfirmRemove?: boolean;
  currentProfileImage?: ProfileImageMetadata | null;
  viewer: Partial<AdminUser>;
  onSaved: (metadata: ProfileImageMetadata, cleanupWarning?: string) => void;
  onRemoved: (cleanupWarning?: string) => void;
}

const PREVIEW_CANVAS_SIZE = 240;

const STAGE_LABEL_MAP: Record<ProfileImageOperationState, string> = {
  idle: '',
  validating: 'Validating image file and format...',
  preparing: 'Preparing 512×512 optimized photo...',
  uploading: 'Uploading securely to Cloudinary...',
  savingMetadata: 'Saving profile record...',
  success: 'Your profile photo has been updated successfully.',
  error: 'Update could not be completed.',
};

export const ProfileImageModal: React.FC<ProfileImageModalProps> = ({
  isOpen,
  onClose,
  studentName,
  displayName,
  department,
  portalContext = 'student_portal',
  initialConfirmRemove = false,
  currentProfileImage,
  viewer,
  onSaved,
  onRemoved,
}) => {
  const effectiveName = displayName || studentName || viewer.name || 'User';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragStartRef = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);

  // Strict concurrency & single-submission guards
  const operationLockRef = useRef<boolean>(false);
  const activeOpIdRef = useRef<number>(0);
  const selectionSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const preparedCacheRef = useRef<{
    key: string;
    result: PreparedAvatarResult;
  } | null>(null);

  const [decoded, setDecoded] = useState<DecodedImageSource | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<string>('');
  const [crop, setCrop] = useState<CropParams>({ zoom: 1, offsetX: 0, offsetY: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const [operationState, setOperationState] = useState<ProfileImageOperationState>('idle');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [isRemoving, setIsRemoving] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState<string>('');

  // Cleanup decoded bitmap/objectURL whenever replaced or unmounted
  useEffect(() => {
    return () => {
      if (decoded) {
        decoded.cleanup();
      }
    };
  }, [decoded]);

  // Reset modal transient state & abort any pending upload on close
  useEffect(() => {
    if (!isOpen) {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      operationLockRef.current = false;
      activeOpIdRef.current += 1;
      preparedCacheRef.current = null;

      dragStartRef.current = null;
      setIsDragging(false);
      if (decoded) {
        decoded.cleanup();
      }
      setDecoded(null);
      setSelectedFileName('');
      setCrop({ zoom: 1, offsetX: 0, offsetY: 0 });
      setOperationState('idle');
      setIsRemoving(false);
      setConfirmRemoveOpen(false);
      setUploadProgress(0);
      setErrorMsg(null);
      setStatusAnnouncement('');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    } else if (initialConfirmRemove && currentProfileImage?.publicId) {
      setConfirmRemoveOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialConfirmRemove]);

  const isSaving =
    operationState === 'validating' ||
    operationState === 'preparing' ||
    operationState === 'uploading' ||
    operationState === 'savingMetadata';
  const isBusy = isSaving || isRemoving;

  // Escape key dismissal when idle
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isBusy, onClose]);

  // Paint live square preview canvas whenever decoded image or crop changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !decoded) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, PREVIEW_CANVAS_SIZE, PREVIEW_CANVAS_SIZE);
    ctx.fillStyle = '#FFF9F1';
    ctx.fillRect(0, 0, PREVIEW_CANVAS_SIZE, PREVIEW_CANVAS_SIZE);

    const { sx, sy, sSize } = computeSquareCropRect(decoded.width, decoded.height, crop);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      decoded.source,
      sx,
      sy,
      sSize,
      sSize,
      0,
      0,
      PREVIEW_CANVAS_SIZE,
      PREVIEW_CANVAS_SIZE
    );
  }, [decoded, crop]);

  if (!isOpen) return null;

  const handleFilePicked = async (file: File | undefined | null) => {
    if (!file || operationLockRef.current) return;
    setErrorMsg(null);
    setConfirmRemoveOpen(false);
    setOperationState('validating');
    setUploadProgress(0);
    setStatusAnnouncement(STAGE_LABEL_MAP.validating);

    try {
      const nextDecoded = await validateAndDecodeProfileImage(file);
      selectionSeqRef.current += 1;
      preparedCacheRef.current = null;
      if (decoded) {
        decoded.cleanup();
      }
      setDecoded(nextDecoded);
      setSelectedFileName(file.name);
      setCrop({ zoom: 1, offsetX: 0, offsetY: 0 });
      setOperationState('idle');
      setStatusAnnouncement('Photo loaded. Drag to position and adjust zoom before saving.');
    } catch (err: any) {
      setOperationState('error');
      setErrorMsg(err?.message || 'Image could not be prepared. Please select another image.');
      setStatusAnnouncement(err?.message || 'Image validation failed.');
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!decoded || isBusy) return;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {}
    setIsDragging(true);
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      offsetX: crop.offsetX,
      offsetY: crop.offsetY,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const start = dragStartRef.current;
    if (!isDragging || !start || !decoded) return;
    const { offsetX, offsetY } = computeDraggedCropOffsets(
      start,
      e.clientX,
      e.clientY,
      PREVIEW_CANVAS_SIZE
    );
    setCrop((prev) => ({
      ...prev,
      offsetX,
      offsetY,
    }));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    dragStartRef.current = null;
    if (!isDragging) return;
    setIsDragging(false);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {}
  };

  const handleCancelUpload = () => {
    abortControllerRef.current?.abort();
  };

  const handleSave = async () => {
    if (!decoded || isBusy || operationLockRef.current) return;

    operationLockRef.current = true;
    const opId = ++activeOpIdRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setOperationState('preparing');
    setUploadProgress(5);
    setErrorMsg(null);
    setStatusAnnouncement(STAGE_LABEL_MAP.preparing);

    try {
      // Compress once per selected image + crop configuration and reuse on retry
      const cropKey = `${selectionSeqRef.current}:${crop.zoom.toFixed(2)}:${crop.offsetX.toFixed(3)}:${crop.offsetY.toFixed(3)}`;
      let prepared: PreparedAvatarResult;
      if (preparedCacheRef.current && preparedCacheRef.current.key === cropKey) {
        prepared = preparedCacheRef.current.result;
      } else {
        prepared = await renderOptimizedAvatarBlob(decoded, crop);
        if (activeOpIdRef.current !== opId) return;
        preparedCacheRef.current = { key: cropKey, result: prepared };
      }

      setUploadProgress(15);

      const res = await uploadProfileImage(prepared, viewer.uid || '', {
        previousProfileImage: currentProfileImage,
        portalContext,
        displayName: effectiveName,
        department: department || viewer.department,
        signal: controller.signal,
        onStateChange: (nextState) => {
          if (activeOpIdRef.current !== opId) return;
          setOperationState(nextState);
          if (STAGE_LABEL_MAP[nextState]) {
            setStatusAnnouncement(STAGE_LABEL_MAP[nextState]);
          }
        },
        onProgress: (pct) => {
          if (activeOpIdRef.current !== opId) return;
          setUploadProgress(Math.max(15, pct));
        },
      });

      if (activeOpIdRef.current !== opId) return;

      if (!res.success || !res.metadata) {
        if (res.aborted) {
          setOperationState('idle');
          setUploadProgress(0);
          setStatusAnnouncement('Upload cancelled.');
        } else {
          setOperationState('error');
          setErrorMsg(res.error || 'Failed to save profile photo.');
          setStatusAnnouncement(res.error || 'Failed to save profile photo.');
        }
        return;
      }

      setOperationState('success');
      setUploadProgress(100);
      setStatusAnnouncement(STAGE_LABEL_MAP.success);
      onSaved(res.metadata, res.cleanupWarning);
      onClose();
    } catch (err: any) {
      if (activeOpIdRef.current !== opId) return;
      if (err?.name === 'AbortError') {
        setOperationState('idle');
        setUploadProgress(0);
        setStatusAnnouncement('Upload cancelled.');
      } else {
        const msg = err?.message || 'Unexpected error while saving profile photo.';
        setOperationState('error');
        setErrorMsg(msg);
        setStatusAnnouncement(msg);
      }
    } finally {
      if (activeOpIdRef.current === opId) {
        operationLockRef.current = false;
        abortControllerRef.current = null;
      }
    }
  };

  const handleConfirmRemove = async () => {
    if (isBusy || operationLockRef.current) return;
    operationLockRef.current = true;
    setIsRemoving(true);
    setErrorMsg(null);
    setStatusAnnouncement('Removing profile photo...');

    try {
      const res = await removeProfileImage({
        previousProfileImage: currentProfileImage,
        portalContext,
        displayName: effectiveName,
      });

      if (!res.success) {
        setErrorMsg(res.error || 'Could not remove profile photo.');
        setStatusAnnouncement(res.error || 'Could not remove profile photo.');
        return;
      }

      setStatusAnnouncement('Profile photo removed. Default initials avatar restored.');
      onRemoved(res.cleanupWarning);
      onClose();
    } catch (err: any) {
      const msg = err?.message || 'Could not remove profile photo.';
      setErrorMsg(msg);
      setStatusAnnouncement(msg);
    } finally {
      operationLockRef.current = false;
      setIsRemoving(false);
    }
  };

  const hasExistingPhoto = Boolean(currentProfileImage?.publicId);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-[#38271C]/55 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="profile-image-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) onClose();
      }}
    >
      <div className="w-full sm:max-w-md bg-[#FFF9F1] border border-[#E8D8C8] rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 bg-[#EFE3D3]/60 border-b border-[#E8D8C8] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shrink-0">
              <Camera className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3
                id="profile-image-modal-title"
                className="text-sm font-bold text-[#38271C] truncate"
              >
                {hasExistingPhoto ? 'Update Profile Photo' : 'Add Profile Photo'}
              </h3>
              <p className="text-[11px] text-[#806A56] truncate">
                {portalContext === 'teacher_portal'
                  ? 'Visible to students in your scheduled classes and authorized AWKUM staff'
                  : 'Visible only to you and authorized AWKUM staff'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={isBusy}
            aria-label="Close photo editor"
            className="w-8 h-8 rounded-full bg-[#FFF9F1] border border-[#E6D8C7] text-[#5C493A] hover:text-[#38271C] flex items-center justify-center disabled:opacity-40 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4">
          <div className="sr-only" aria-live="polite">
            {statusAnnouncement}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => handleFilePicked(e.target.files?.[0])}
          />

          {/* Error Banner */}
          {errorMsg && (
            <div className="p-3 rounded-2xl bg-[#C84B31]/10 border border-[#C84B31]/25 flex items-start gap-2.5 text-xs text-[#A3361F] font-medium">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Editor / Preview Area */}
          {decoded ? (
            <div className="space-y-4">
              <div className="flex flex-col items-center">
                <div className="relative rounded-2xl overflow-hidden border-2 border-[#493222]/25 shadow-md bg-[#F8F0E5]">
                  <canvas
                    ref={canvasRef}
                    width={PREVIEW_CANVAS_SIZE}
                    height={PREVIEW_CANVAS_SIZE}
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerUp}
                    className={`w-[220px] h-[220px] sm:w-[240px] sm:h-[240px] touch-none select-none ${
                      isDragging ? 'cursor-grabbing' : 'cursor-grab'
                    }`}
                  />
                  {/* Circular framing guide overlay */}
                  <div
                    className="pointer-events-none absolute inset-0 rounded-full border-2 border-dashed border-[#FFF9F1]/85 shadow-[0_0_0_999px_rgba(56,39,28,0.22)]"
                    aria-hidden="true"
                  />
                </div>
                <p className="mt-2 flex items-center gap-1.5 text-[11px] font-medium text-[#806A56]">
                  <Move className="w-3.5 h-3.5" />
                  Drag photo to center · Normalized to 512×512 WebP
                </p>
                {selectedFileName && (
                  <p className="text-[10px] text-[#806A56]/80 truncate max-w-[260px]">
                    {selectedFileName}
                  </p>
                )}
              </div>

              {/* Zoom & Reset Controls */}
              <div className="p-3 rounded-2xl bg-[#F8F0E5] border border-[#E8D8C8] space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-[#493222]">
                    Zoom ({crop.zoom.toFixed(1)}×)
                  </span>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setCrop({ zoom: 1, offsetX: 0, offsetY: 0 })}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#5C493A] hover:text-[#38271C] disabled:opacity-40 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset
                  </button>
                </div>

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={isBusy || crop.zoom <= 1}
                    aria-label="Zoom out"
                    onClick={() =>
                      setCrop((prev) => ({ ...prev, zoom: Math.max(1, +(prev.zoom - 0.15).toFixed(2)) }))
                    }
                    className="p-1.5 rounded-lg bg-[#FFF9F1] border border-[#E6D8C7] text-[#493222] disabled:opacity-40 cursor-pointer"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="range"
                    min={1}
                    max={3}
                    step={0.05}
                    value={crop.zoom}
                    disabled={isBusy}
                    aria-label="Photo zoom level"
                    onChange={(e) =>
                      setCrop((prev) => ({ ...prev, zoom: parseFloat(e.target.value) || 1 }))
                    }
                    className="flex-1 accent-[#493222] cursor-pointer"
                  />
                  <button
                    type="button"
                    disabled={isBusy || crop.zoom >= 3}
                    aria-label="Zoom in"
                    onClick={() =>
                      setCrop((prev) => ({ ...prev, zoom: Math.min(3, +(prev.zoom + 0.15).toFixed(2)) }))
                    }
                    className="p-1.5 rounded-lg bg-[#FFF9F1] border border-[#E6D8C7] text-[#493222] disabled:opacity-40 cursor-pointer"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Upload Progress */}
              {isSaving && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-[#493222]">
                    <span>{STAGE_LABEL_MAP[operationState]}</span>
                    <span>{uploadProgress}%</span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-[#EFE3D3] overflow-hidden">
                    <div
                      className="h-full bg-[#668064] transition-all duration-200 rounded-full"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {/* Current Avatar Card */}
              <div className="p-4 rounded-2xl bg-[#F8F0E5] border border-[#E8D8C8] flex items-center gap-4">
                <UserAvatar
                  name={effectiveName}
                  target={{
                    uid: viewer.uid,
                    id: viewer.id,
                    email: viewer.email,
                    role: portalContext === 'teacher_portal' ? 'teacher' : viewer.role,
                    roles: viewer.roles,
                    teacherStatus: viewer.teacherStatus,
                    assignedClass: viewer.assignedClass,
                    profileImage: currentProfileImage ?? null,
                  }}
                  viewer={viewer}
                  portalContext={portalContext}
                  size="lg"
                  tone="dark"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-bold text-[#38271C] truncate">{effectiveName}</p>
                  <p className="text-xs text-[#6B5A48]">
                    {hasExistingPhoto
                      ? 'Active private Cloudinary photo'
                      : 'Using default AWKUM initials avatar'}
                  </p>
                  <p className="text-[11px] text-[#806A56]">
                    JPEG, PNG, or WebP · Max 5 MB · Saved as 512×512 private asset
                  </p>
                </div>
              </div>

              {/* Pick / Replace Button */}
              <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="w-full py-3.5 px-4 rounded-2xl border-2 border-dashed border-[#493222]/30 hover:border-[#493222]/60 bg-[#F8F0E5]/70 hover:bg-[#EFE3D3]/60 text-[#38271C] flex items-center justify-center gap-2.5 text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-4 h-4 text-[#493222]" />
                {hasExistingPhoto ? 'Choose Replacement Photo' : 'Choose Photo from Device'}
              </button>

              {/* Remove Existing Photo Flow */}
              {hasExistingPhoto && !confirmRemoveOpen && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmRemoveOpen(true)}
                  className="w-full py-2.5 px-4 rounded-xl border border-[#C84B31]/30 bg-[#C84B31]/5 hover:bg-[#C84B31]/10 text-[#C84B31] flex items-center justify-center gap-2 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Remove Current Photo
                </button>
              )}

              {hasExistingPhoto && confirmRemoveOpen && (
                <div className="p-3.5 rounded-2xl bg-[#C84B31]/8 border border-[#C84B31]/25 space-y-2.5">
                  <p className="text-xs font-semibold text-[#38271C]">
                    Remove your profile photo?
                  </p>
                  <p className="text-[11px] text-[#6B5A48]">
                    Your profile will return to your default initials avatar across all ClassHub portals.
                  </p>
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmRemoveOpen(false)}
                      className="px-3 py-1.5 rounded-xl bg-[#FFF9F1] border border-[#E6D8C7] text-xs font-semibold text-[#5C493A] cursor-pointer disabled:opacity-50"
                    >
                      Keep Photo
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={handleConfirmRemove}
                      className="px-3.5 py-1.5 rounded-xl bg-[#C84B31] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {isRemoving ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          Removing...
                        </>
                      ) : (
                        <>
                          <Trash2 className="w-3.5 h-3.5" />
                          Confirm Remove
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-[#EFE3D3]/45 border-t border-[#E8D8C8] flex items-center justify-between gap-2.5">
          {decoded ? (
            <>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="px-3 py-2 rounded-xl bg-[#FFF9F1] border border-[#E6D8C7] text-xs font-semibold text-[#493222] hover:bg-[#EFE3D3]/60 cursor-pointer disabled:opacity-50"
              >
                Choose Other
              </button>
              <div className="flex items-center gap-2">
                {operationState === 'uploading' ? (
                  <button
                    type="button"
                    onClick={handleCancelUpload}
                    className="px-3.5 py-2 rounded-xl bg-[#FFF9F1] border border-[#C84B31]/30 text-xs font-semibold text-[#C84B31] hover:bg-[#C84B31]/10 cursor-pointer"
                  >
                    Cancel Upload
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      if (decoded) decoded.cleanup();
                      preparedCacheRef.current = null;
                      setDecoded(null);
                      setErrorMsg(null);
                      setOperationState('idle');
                      setUploadProgress(0);
                    }}
                    className="px-3.5 py-2 rounded-xl bg-[#FFF9F1] border border-[#E6D8C7] text-xs font-semibold text-[#5C493A] cursor-pointer disabled:opacity-50"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleSave}
                  className="px-4 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-sm"
                >
                  {isSaving ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      {operationState === 'preparing'
                        ? 'Preparing...'
                        : operationState === 'savingMetadata'
                        ? 'Saving...'
                        : 'Uploading...'}
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {operationState === 'error' ? 'Retry Save' : 'Save Photo'}
                    </>
                  )}
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              disabled={isBusy}
              onClick={onClose}
              className="ml-auto px-4 py-2 rounded-xl bg-[#FFF9F1] border border-[#E6D8C7] text-xs font-semibold text-[#493222] hover:bg-[#EFE3D3]/60 cursor-pointer disabled:opacity-50"
            >
              Done
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
