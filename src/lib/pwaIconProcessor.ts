/**
 * Client-side PWA Icon Pack Processor
 *
 * Transforms any uploaded logo (PNG, JPG, WebP, SVG; square or non-square;
 * transparent or opaque) into a complete, zero-crop PWA icon pack:
 * - any192 (192x192 PNG, purpose: "any")
 * - any512 (512x512 PNG, purpose: "any")
 * - maskable512 (512x512 opaque PNG, purpose: "maskable", Android 72/108 safe-zone)
 * - appleTouch180 (180x180 opaque PNG, iOS apple-touch-icon)
 */

export type PwaIconBackgroundMode = 'auto' | 'white' | 'cream' | 'espresso' | 'custom';

export const DEFAULT_PWA_MASKABLE_SAFE_SCALE = 62; // 62% of 512px = 318px (19% padding each side; fits inside Android 72/108 squircle & circle masks)
export const MIN_PWA_MASKABLE_SAFE_SCALE = 54;
export const MAX_PWA_MASKABLE_SAFE_SCALE = 72;

export const PWA_BACKGROUND_PRESETS: Record<Exclude<PwaIconBackgroundMode, 'auto' | 'custom'>, string> = {
  white: '#FFFFFF',
  cream: '#FFF9F1',
  espresso: '#493222',
};

export interface IconPlacement {
  drawX: number;
  drawY: number;
  drawWidth: number;
  drawHeight: number;
}

export interface GeneratedPwaIconVariant {
  size: number;
  dataUrl: string;
  file: File;
}

export interface GeneratedPwaIconPack {
  any192: GeneratedPwaIconVariant;
  any512: GeneratedPwaIconVariant;
  maskable512: GeneratedPwaIconVariant;
  appleTouch180: GeneratedPwaIconVariant;
  resolvedBackgroundHex: string;
  sourceHasTransparency: boolean;
  safeScalePercent: number;
}

export interface GeneratePwaIconPackOptions {
  backgroundMode?: PwaIconBackgroundMode;
  customBackgroundHex?: string;
  /** Percentage of canvas width/height occupied by the logo on the maskable icon (54–72, default 62). */
  maskableSafeScalePercent?: number;
}

/**
 * Clamps safe-zone scale percentage to Android Adaptive Icon safe bounds.
 */
export function clampMaskableSafeScale(percent?: number): number {
  const numeric = typeof percent === 'number' && Number.isFinite(percent)
    ? Math.round(percent)
    : DEFAULT_PWA_MASKABLE_SAFE_SCALE;
  return Math.max(MIN_PWA_MASKABLE_SAFE_SCALE, Math.min(MAX_PWA_MASKABLE_SAFE_SCALE, numeric));
}

/**
 * Normalizes a hex color string to uppercase `#RRGGBB`, or returns fallback.
 */
export function normalizeHexColor(value?: string, fallback = '#FFFFFF'): string {
  const trimmed = String(value || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return fallback;
}

/**
 * Computes aspect-ratio-preserving `contain` placement centered inside a square canvas
 * of `targetSize x targetSize` within a `safeZoneRatio` (0.1..1.0) box.
 * Never stretches and never crops any side of the uploaded logo.
 */
export function computeIconPlacement(
  sourceWidth: number,
  sourceHeight: number,
  targetSize: number,
  safeZoneRatio: number
): IconPlacement {
  const sw = Math.max(1, Number(sourceWidth) || 1);
  const sh = Math.max(1, Number(sourceHeight) || 1);
  const size = Math.max(1, Math.round(Number(targetSize) || 512));
  const ratio = Math.max(0.1, Math.min(1, Number(safeZoneRatio) || 0.62));

  const maxBox = size * ratio;
  const scale = Math.min(maxBox / sw, maxBox / sh);
  const drawWidth = Math.max(1, Math.round(sw * scale));
  const drawHeight = Math.max(1, Math.round(sh * scale));
  const drawX = Math.round((size - drawWidth) / 2);
  const drawY = Math.round((size - drawHeight) / 2);

  return { drawX, drawY, drawWidth, drawHeight };
}

/**
 * Inspects edge/corner RGBA pixels of an image to determine:
 * - whether the image has transparent corners/edges
 * - whether the outer perimeter has a uniform opaque background color (e.g. a colored square badge)
 */
export function detectEdgeBackgroundColor(
  rgbaData: Uint8ClampedArray,
  width: number,
  height: number
): { hasTransparency: boolean; uniformEdgeHex: string | null } {
  if (!rgbaData || width <= 0 || height <= 0 || rgbaData.length < width * height * 4) {
    return { hasTransparency: true, uniformEdgeHex: null };
  }

  const samples: Array<[number, number, number, number]> = [];
  const sampleCoords: Array<[number, number]> = [];

  const stepX = Math.max(1, Math.floor(width / 12));
  const stepY = Math.max(1, Math.floor(height / 12));

  for (let x = 0; x < width; x += stepX) {
    sampleCoords.push([x, 0]);
    sampleCoords.push([x, height - 1]);
  }
  for (let y = 0; y < height; y += stepY) {
    sampleCoords.push([0, y]);
    sampleCoords.push([width - 1, y]);
  }
  // Ensure all 4 corners are included
  sampleCoords.push([0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]);

  let transparentCount = 0;
  for (const [x, y] of sampleCoords) {
    const idx = (y * width + x) * 4;
    const r = rgbaData[idx];
    const g = rgbaData[idx + 1];
    const b = rgbaData[idx + 2];
    const a = rgbaData[idx + 3];
    if (a < 240) {
      transparentCount += 1;
    } else {
      samples.push([r, g, b, a]);
    }
  }

  const hasTransparency = transparentCount > 0;
  if (hasTransparency || samples.length === 0) {
    return { hasTransparency: true, uniformEdgeHex: null };
  }

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (const [r, g, b] of samples) {
    sumR += r;
    sumG += g;
    sumB += b;
  }
  const avgR = Math.round(sumR / samples.length);
  const avgG = Math.round(sumG / samples.length);
  const avgB = Math.round(sumB / samples.length);

  // Confirm at least 80% of edge pixels are within close Euclidean distance of the average
  let matching = 0;
  for (const [r, g, b] of samples) {
    const dist = Math.hypot(r - avgR, g - avgG, b - avgB);
    if (dist <= 28) {
      matching += 1;
    }
  }

  if (matching / samples.length < 0.8) {
    return { hasTransparency: false, uniformEdgeHex: null };
  }

  const toHex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  return {
    hasTransparency: false,
    uniformEdgeHex: `#${toHex(avgR)}${toHex(avgG)}${toHex(avgB)}`,
  };
}

/**
 * Resolves the opaque launcher plate background hex based on user preference and edge analysis.
 */
export function resolveMaskableBackgroundHex(
  mode: PwaIconBackgroundMode,
  edgeAnalysis: { hasTransparency: boolean; uniformEdgeHex: string | null },
  customBackgroundHex?: string
): string {
  if (mode === 'white') return PWA_BACKGROUND_PRESETS.white;
  if (mode === 'cream') return PWA_BACKGROUND_PRESETS.cream;
  if (mode === 'espresso') return PWA_BACKGROUND_PRESETS.espresso;
  if (mode === 'custom') return normalizeHexColor(customBackgroundHex, '#FFFFFF');
  // 'auto': seamlessly extend uniform opaque edge color, otherwise clean crisp white
  return edgeAnalysis.uniformEdgeHex || '#FFFFFF';
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unable to decode image for PWA icon processing.'));
    img.src = src;
  });
}

function dataUrlToPngFile(dataUrl: string, fileName: string): File {
  const parts = dataUrl.split(',');
  const byteString = atob(parts[1] || '');
  const bytes = new Uint8Array(byteString.length);
  for (let i = 0; i < byteString.length; i += 1) {
    bytes[i] = byteString.charCodeAt(i);
  }
  return new File([bytes], fileName, { type: 'image/png' });
}

function renderVariantToPng(
  img: HTMLImageElement,
  targetSize: number,
  safeZoneRatio: number,
  fillBackgroundHex: string | null,
  fileName: string
): GeneratedPwaIconVariant {
  const canvas = document.createElement('canvas');
  canvas.width = targetSize;
  canvas.height = targetSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Browser canvas 2D context is unavailable.');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (fillBackgroundHex) {
    ctx.fillStyle = fillBackgroundHex;
    ctx.fillRect(0, 0, targetSize, targetSize);
  } else {
    ctx.clearRect(0, 0, targetSize, targetSize);
  }

  const naturalWidth = img.naturalWidth || img.width || targetSize;
  const naturalHeight = img.naturalHeight || img.height || targetSize;
  const placement = computeIconPlacement(naturalWidth, naturalHeight, targetSize, safeZoneRatio);
  ctx.drawImage(img, placement.drawX, placement.drawY, placement.drawWidth, placement.drawHeight);

  const dataUrl = canvas.toDataURL('image/png');
  return {
    size: targetSize,
    dataUrl,
    file: dataUrlToPngFile(dataUrl, fileName),
  };
}

/**
 * Generates all 4 pixel-exact PWA icon PNG variants (192 any, 512 any, 512 maskable, 180 apple-touch)
 * from a File or image URL in the browser.
 */
export async function generatePwaIconPack(
  source: File | string,
  options: GeneratePwaIconPackOptions = {}
): Promise<GeneratedPwaIconPack> {
  const mode: PwaIconBackgroundMode = options.backgroundMode || 'auto';
  const safeScalePercent = clampMaskableSafeScale(options.maskableSafeScalePercent);

  let objectUrlToRevoke: string | null = null;
  let imageSrc = '';
  if (typeof source === 'string') {
    imageSrc = source;
  } else {
    objectUrlToRevoke = URL.createObjectURL(source);
    imageSrc = objectUrlToRevoke;
  }

  try {
    const img = await loadImageElement(imageSrc);

    // Sample edges on a small 96x96 probe canvas
    let edgeAnalysis: { hasTransparency: boolean; uniformEdgeHex: string | null } = {
      hasTransparency: true,
      uniformEdgeHex: null,
    };
    try {
      const probeCanvas = document.createElement('canvas');
      const probeSize = 96;
      probeCanvas.width = probeSize;
      probeCanvas.height = probeSize;
      const probeCtx = probeCanvas.getContext('2d');
      if (probeCtx) {
        probeCtx.clearRect(0, 0, probeSize, probeSize);
        probeCtx.drawImage(img, 0, 0, probeSize, probeSize);
        const imageData = probeCtx.getImageData(0, 0, probeSize, probeSize);
        edgeAnalysis = detectEdgeBackgroundColor(imageData.data, probeSize, probeSize);
      }
    } catch {
      // Cross-origin tainted canvas fallback: default cleanly to white opaque plate
      edgeAnalysis = { hasTransparency: true, uniformEdgeHex: null };
    }

    const resolvedBackgroundHex = resolveMaskableBackgroundHex(
      mode,
      edgeAnalysis,
      options.customBackgroundHex
    );

    // For `any` icons: keep transparent when the logo has transparency (unless admin picked an explicit solid plate),
    // otherwise extend uniform edge color so non-square logos never get odd letterbox stripes.
    const anyBgHex =
      mode === 'white' || mode === 'cream' || mode === 'espresso' || mode === 'custom'
        ? resolvedBackgroundHex
        : edgeAnalysis.hasTransparency
          ? null
          : edgeAnalysis.uniformEdgeHex;

    const any192 = renderVariantToPng(img, 192, 0.88, anyBgHex, 'pwa-any-192x192.png');
    const any512 = renderVariantToPng(img, 512, 0.88, anyBgHex, 'pwa-any-512x512.png');
    const maskable512 = renderVariantToPng(
      img,
      512,
      safeScalePercent / 100,
      resolvedBackgroundHex,
      'pwa-maskable-512x512.png'
    );
    const appleTouch180 = renderVariantToPng(
      img,
      180,
      0.8,
      resolvedBackgroundHex,
      'apple-touch-icon-180x180.png'
    );

    return {
      any192,
      any512,
      maskable512,
      appleTouch180,
      resolvedBackgroundHex,
      sourceHasTransparency: edgeAnalysis.hasTransparency,
      safeScalePercent,
    };
  } finally {
    if (objectUrlToRevoke) {
      URL.revokeObjectURL(objectUrlToRevoke);
    }
  }
}
