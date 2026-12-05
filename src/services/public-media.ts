import { env } from '../config/env.js';
import { storage } from '../lib/storage.js';

/*
 * Links to website media (CMS images and documents, voice samples, partner logos, team
 * photos). Only files stored under the "site/" prefix (uploaded by staff through the CMS or
 * voice-artist endpoints) ever get a link: anything else (client uploads, public form
 * attachments under "public/", deliverables) gives null, so a private object can never be exposed through
 * public content by mistake. Files that failed the virus check also give null.
 */

export const PUBLIC_PREFIX = 'site/';
/** Signed fallback when PUBLIC_MEDIA_BASE_URL is not set (S3 allows at most 7 days). */
export const PUBLIC_LINK_SECONDS = 7 * 24 * 3600;

export interface PublicFile {
  id: string;
  storage_key: string;
  scan_status: string;
  upload_status: string;
  deleted_at: Date | null;
}

export const isPublicFile = (file: PublicFile) =>
  file.storage_key.startsWith(PUBLIC_PREFIX) &&
  file.deleted_at === null &&
  file.upload_status === 'complete' &&
  file.scan_status !== 'infected' &&
  file.scan_status !== 'failed';

export async function publicMediaUrl(file: PublicFile | null | undefined): Promise<string | null> {
  if (!file || !isPublicFile(file)) return null;
  if (env.PUBLIC_MEDIA_BASE_URL) {
    const base = env.PUBLIC_MEDIA_BASE_URL.replace(/\/+$/, '');
    return `${base}/${file.storage_key.split('/').map(encodeURIComponent).join('/')}`;
  }
  return storage().signDownloadUrl(file.storage_key, {
    expiresIn: PUBLIC_LINK_SECONDS,
    disposition: 'inline',
  });
}

/** id -> url (null when the file may not be shown). */
export async function publicMediaUrls(
  files: readonly PublicFile[],
): Promise<Map<string, string | null>> {
  const entries = await Promise.all(
    files.map(async (f) => [f.id, await publicMediaUrl(f)] as const),
  );
  return new Map(entries);
}
