import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Move,
  RotateCcw,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  CropParams,
  DecodedImageSource,
  computeDraggedCropOffsets,
  computeSquareCropRect,
  renderOptimizedAvatarBlob,
  validateAndDecodeProfileImage,
} from '../../lib/profileImageService';
import { uploadTeamMemberWebpImage } from '../../lib/teamMemberImageService';

interface TeamMemberImageModalProps {
  isOpen: boolean;
  memberName: string;
  onClose: () => void;
  onUploaded: (secureUrl: string, stats: { bytes: number }) => void;
}

const PREVIEW_CANVAS_SIZE = 240;

export const TeamMemberImageModal: React.FC<TeamMemberImageModalProps> = ({
  isOpen,
  memberName,
  onClose,
  onUploaded,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragStartRef = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(
    null
  );
  const selectionSeqRef = useRef<number>(0);

  const [decoded, setDecoded] = useState<DecodedImageSource | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<string>('');
  const [crop, setCrop] = useState<CropParams>({ zoom: 1, offsetX: 0, offsetY: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isValidatingFile, setIsValidatingFile] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (decoded) {
        decoded.cleanup();
      }
    };
  }, [decoded]);

  useEffect(() => {
    if (!isOpen) {
      dragStartRef.current = null;
      setIsDragging(false);
      setErrorMsg(null);
      setIsValidatingFile(false);
      setIsUploading(false);
      setSelectedFileName('');
      setCrop({ zoom: 1, offsetX: 0, offsetY: 0 });
      setDecoded((prev) => {
        if (prev) prev.cleanup();
        return null;
      });
    }
  }, [isOpen]);

  useEffect(() => {
    if (!decoded || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = PREVIEW_CANVAS_SIZE * dpr;
    canvas.height = PREVIEW_CANVAS_SIZE * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#EFE3D3';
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

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const seq = ++selectionSeqRef.current;
    setErrorMsg(null);
    setIsValidatingFile(true);

    try {
      const nextDecoded = await validateAndDecodeProfileImage(file);
      if (seq !== selectionSeqRef.current) {
        nextDecoded.cleanup();
        return;
      }
      setDecoded((prev) => {
        if (prev) prev.cleanup();
        return nextDecoded;
      });
      setSelectedFileName(file.name);
      setCrop({ zoom: 1, offsetX: 0, offsetY: 0 });
    } catch (err) {
      if (seq === selectionSeqRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to read selected image.');
      }
    } finally {
      if (seq === selectionSeqRef.current) {
        setIsValidatingFile(false);
      }
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!decoded || isUploading) return;
    e.currentTarget.setPointerCapture(e.pointerId);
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
    if (!start || !decoded) return;
    const nextOffsets = computeDraggedCropOffsets(
      start,
      e.clientX,
      e.clientY,
      PREVIEW_CANVAS_SIZE
    );
    setCrop((prev) => ({
      ...prev,
      offsetX: nextOffsets.offsetX,
      offsetY: nextOffsets.offsetY,
    }));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragStartRef.current) {
      dragStartRef.current = null;
      setIsDragging(false);
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
  };

  const handleCompressAndSave = async () => {
    if (!decoded || isUploading) return;
    setErrorMsg(null);
    setIsUploading(true);

    try {
      const prepared = await renderOptimizedAvatarBlob(decoded, crop);
      if (prepared.format !== 'webp' || prepared.contentType !== 'image/webp') {
        throw new Error('Your browser could not encode WebP format. Please use Chrome, Edge, or Safari 16+.');
      }
      const uploaded = await uploadTeamMemberWebpImage(prepared.blob, memberName || 'team_member');
      onUploaded(uploaded.secureUrl, { bytes: uploaded.bytes });
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to compress and upload portrait.'
      );
    } finally {
      setIsUploading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Upload & Adjust Portrait for ${memberName || 'Team Member'}`}
      className="fixed inset-0 z-50 bg-[#1E140E]/75 backdrop-blur-xs p-4 flex items-center justify-center"
      onClick={() => {
        if (!isUploading) onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-[#E6D8C7] flex items-center justify-between gap-3 bg-[#F8F0E5]">
          <div className="min-w-0">
            <h3 className="font-serif font-bold text-base text-[#38271C] truncate">
              Upload &amp; Adjust Team Portrait
            </h3>
            <p className="text-[11px] text-[#806A56] truncate">
              {memberName.trim() || 'New Team Member'} · Compressed to .webp
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isUploading}
            aria-label="Close team portrait adjuster"
            className="min-w-[40px] min-h-[40px] rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#38271C] flex items-center justify-center cursor-pointer disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={(e) => void handleFileChange(e)}
            className="hidden"
          />

          {/* Interactive Square Portrait Frame matching Lead Developer rounded-3xl geometry */}
          <div className="flex flex-col items-center gap-3">
            {decoded ? (
              <>
                <div className="relative w-60 h-60 rounded-3xl overflow-hidden bg-[#EFE3D3] border-2 border-[#D8C7B4] shadow-xs select-none">
                  <canvas
                    ref={canvasRef}
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerUp}
                    className={`w-full h-full touch-none ${
                      isDragging ? 'cursor-grabbing' : 'cursor-grab'
                    }`}
                  />
                  <span className="pointer-events-none absolute bottom-2.5 left-1/2 -translate-x-1/2 px-2.5 py-1 rounded-lg bg-[#38271C]/80 text-[#FFF9F1] text-[10px] font-semibold inline-flex items-center gap-1 whitespace-nowrap">
                    <Move className="w-3 h-3" />
                    <span>Drag to reposition</span>
                  </span>
                </div>

                {/* Zoom & Reset Controls */}
                <div className="w-full space-y-2 bg-white border border-[#E6D8C7] rounded-2xl p-3">
                  <div className="flex items-center justify-between text-[11px] font-bold text-[#38271C]">
                    <span>Zoom &amp; Crop Framing</span>
                    <span className="font-mono tabular-nums text-[#668064]">
                      {crop.zoom.toFixed(2)}×
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setCrop((c) => ({ ...c, zoom: Math.max(1, Number((c.zoom - 0.15).toFixed(2))) }))
                      }
                      aria-label="Zoom out"
                      className="p-1.5 rounded-lg border border-[#E6D8C7] text-[#493222] hover:bg-[#F8F0E5] cursor-pointer"
                    >
                      <ZoomOut className="w-3.5 h-3.5" />
                    </button>
                    <input
                      type="range"
                      min={1}
                      max={3}
                      step={0.05}
                      value={crop.zoom}
                      onChange={(e) =>
                        setCrop((c) => ({ ...c, zoom: parseFloat(e.target.value) || 1 }))
                      }
                      aria-label="Portrait zoom level"
                      className="flex-1 accent-[#493222] cursor-pointer"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setCrop((c) => ({ ...c, zoom: Math.min(3, Number((c.zoom + 0.15).toFixed(2))) }))
                      }
                      aria-label="Zoom in"
                      className="p-1.5 rounded-lg border border-[#E6D8C7] text-[#493222] hover:bg-[#F8F0E5] cursor-pointer"
                    >
                      <ZoomIn className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setCrop({ zoom: 1, offsetX: 0, offsetY: 0 })}
                      aria-label="Reset portrait crop"
                      title="Reset framing"
                      className="p-1.5 rounded-lg border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C] hover:bg-[#F8F0E5] cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isValidatingFile}
                className="w-60 h-60 rounded-3xl border-2 border-dashed border-[#CBB49B] bg-[#F8F0E5] hover:bg-[#EFE3D3] flex flex-col items-center justify-center gap-2.5 p-5 text-center transition-colors cursor-pointer"
              >
                {isValidatingFile ? (
                  <Loader2 className="w-7 h-7 animate-spin text-[#493222]" />
                ) : (
                  <div className="w-12 h-12 rounded-2xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shadow-xs">
                    <Upload className="w-5 h-5" />
                  </div>
                )}
                <div className="space-y-1">
                  <span className="text-xs font-bold text-[#38271C] block">
                    {isValidatingFile ? 'Reading Image...' : 'Select Team Portrait'}
                  </span>
                  <span className="text-[11px] text-[#806A56] block leading-snug">
                    JPG, PNG, or WebP · Auto-compressed cleanly to .webp
                  </span>
                </div>
              </button>
            )}
          </div>

          {selectedFileName && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white border border-[#E6D8C7] text-[11px]">
              <span className="text-[#38271C] font-medium truncate">{selectedFileName}</span>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploading}
                className="font-bold text-[#493222] hover:underline shrink-0 cursor-pointer"
              >
                Choose Another
              </button>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2.5 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={isUploading}
              className="min-h-[42px] px-4 py-2 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] cursor-pointer disabled:opacity-45"
            >
              Cancel
            </button>

            <button
              type="button"
              onClick={() => void handleCompressAndSave()}
              disabled={!decoded || isUploading || isValidatingFile}
              className="min-h-[42px] flex-1 px-4 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors shadow-xs cursor-pointer disabled:opacity-45"
            >
              {isUploading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Compressing &amp; Uploading .webp...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Compress &amp; Save .webp</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
