/**
 * Google Drive Backup and Sync Service
 * Allows backing up teaching materials and student assignments to Google Drive using client OAuth access tokens.
 */

export interface GoogleDriveUploadResult {
  success: boolean;
  fileId?: string;
  webViewLink?: string;
  error?: string;
}

export async function uploadJsonToGoogleDrive(
  fileName: string,
  dataObject: Record<string, any>,
  accessToken: string
): Promise<GoogleDriveUploadResult> {
  if (!accessToken) {
    return { success: false, error: 'Google Drive access token is required. Please authenticate via Google Workspace.' };
  }

  try {
    const fileContent = JSON.stringify(dataObject, null, 2);
    const metadata = {
      name: fileName,
      mimeType: 'application/json',
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([fileContent], { type: 'application/json' }));

    const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      body: form,
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      return {
        success: false,
        error: errJson?.error?.message || `Google Drive upload failed (HTTP ${res.status}).`,
      };
    }

    const data = await res.json();
    return {
      success: true,
      fileId: data.id,
      webViewLink: data.webViewLink,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Network error while communicating with Google Drive.',
    };
  }
}

export async function listGoogleDriveBackups(accessToken: string): Promise<Array<{ id: string; name: string; webViewLink?: string }>> {
  if (!accessToken) return [];
  try {
    const q = encodeURIComponent("mimeType='application/json' and name contains 'AWKUM_ClassHub'");
    const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,webViewLink)`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.files) ? data.files : [];
  } catch {
    return [];
  }
}
