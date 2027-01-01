import { apiFetch as fetch } from './apiFetch';
import { auth } from './firebase';
import {
  TEAM_MEMBER_UPLOAD_FOLDER,
  isApprovedCloudinaryUrl,
} from './developerProfilePolicy';

export interface TeamMemberWebpUploadResult {
  secureUrl: string;
  publicId: string;
  format: 'webp';
  bytes: number;
}

export interface TeamMemberUploadDeps {
  getIdTokenFn?: () => Promise<string>;
  fetchFn?: typeof fetch;
}

function sanitizeTeamUploadSlug(name: string): string {
  const cleaned = (name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'team_member';
}

async function blobToDataUri(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
          resolve(reader.result);
        } else {
          reject(new Error('Failed to encode WebP portrait payload.'));
        }
      };
      reader.onerror = () => reject(new Error('Failed to read prepared WebP portrait.'));
      reader.readAsDataURL(blob);
    });
  }

  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const mime = blob.type || 'image/webp';
  return `data:${mime};base64,${btoa(binary)}`;
}

/**
 * Validates a prepared high-quality WebP portrait blob and uploads it through
 * the Master Admin-protected /api/upload proxy into Cloudinary CDN.
 */
export async function uploadTeamMemberWebpImage(
  blob: Blob,
  memberName: string,
  deps?: TeamMemberUploadDeps
): Promise<TeamMemberWebpUploadResult> {
  if (!blob || blob.size <= 0) {
    throw new Error('Prepared image is empty. Please choose another photo.');
  }
  if (blob.type !== 'image/webp') {
    throw new Error('Team member images must be compressed to WebP (.webp) format before upload.');
  }
  if (blob.size > 1024 * 1024) {
    throw new Error('Compressed WebP image exceeds 1 MB limit. Try zooming or selecting another image.');
  }

  const getToken =
    deps?.getIdTokenFn ||
    (async () => {
      const user = auth.currentUser;
      if (!user) {
        throw new Error('Master Admin sign-in is required to upload team member portraits.');
      }
      return user.getIdToken();
    });

  const token = await getToken();
  if (!token) {
    throw new Error('Unable to authenticate Master Admin session.');
  }

  const dataUri = await blobToDataUri(blob);
  const fetchImpl = deps?.fetchFn || fetch;
  const fileName = `${sanitizeTeamUploadSlug(memberName)}_${Date.now()}.webp`;

  const response = await fetchImpl('/api/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      fileData: dataUri,
      fileName,
      folder: TEAM_MEMBER_UPLOAD_FOLDER,
    }),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    secureUrl?: string;
    url?: string;
    publicId?: string;
    format?: string;
    bytes?: number;
    error?: string;
  };

  if (!response.ok || !payload.success) {
    throw new Error(
      payload.error || `Team portrait upload failed with HTTP ${response.status}.`
    );
  }

  const candidateUrl = String(payload.secureUrl || payload.url || '').trim();
  if (!isApprovedCloudinaryUrl(candidateUrl)) {
    throw new Error('Server returned an unapproved or invalid Cloudinary portrait URL.');
  }

  return {
    secureUrl: candidateUrl,
    publicId: String(payload.publicId || ''),
    format: 'webp',
    bytes: Number(payload.bytes || blob.size),
  };
}
