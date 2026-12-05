/**
 * File storage behind one interface. Two drivers:
 *  - s3:    AWS SDK v3; works with AWS S3, Cloudflare R2 and MinIO (S3_ENDPOINT).
 *  - local: development only. Files live under LOCAL_STORAGE_DIR and the API itself serves
 *           HMAC-signed, expiring URLs (/dev-storage/part and /dev-storage/object).
 *
 * Large files never pass through the API: browsers upload parts straight to the signed
 * part URLs and download from signed URLs.
 */
import type { Readable } from 'node:stream';
import { env } from '../config/env.js';
import { createLocalDriver } from './storage/local.driver.js';
import { createS3Driver } from './storage/s3.driver.js';

export interface StoredPart {
  partNumber: number;
  etag: string;
  size: number;
}

export interface DownloadUrlOptions {
  /** Seconds until the URL stops working. Default SIGNED_URL_TTL_SECONDS. */
  expiresIn?: number;
  /** File name the browser should use. */
  filename?: string;
  /** "attachment" downloads, "inline" plays or shows in the browser. */
  disposition?: 'inline' | 'attachment';
  contentType?: string;
}

export interface StorageDriver {
  readonly name: 'local' | 's3';
  /** Starts a multipart upload; returns the storage upload id. */
  createMultipart(key: string, contentType: string): Promise<{ uploadId: string }>;
  /** A URL the browser PUTs one part to. */
  signPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresIn?: number,
  ): Promise<string>;
  /** Parts received so far (used to resume). */
  listParts(key: string, uploadId: string): Promise<StoredPart[]>;
  completeMultipart(
    key: string,
    uploadId: string,
    parts: readonly { partNumber: number; etag: string }[],
  ): Promise<void>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
  /** Small files only (public attachments, avatars). */
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
  signDownloadUrl(key: string, options?: DownloadUrlOptions): Promise<string>;
  /** Size and type of a stored object, or null if it does not exist. */
  headObject(key: string): Promise<{ size: number; contentType: string | null } | null>;
  deleteObject(key: string): Promise<void>;
  /** Streams a stored object (background jobs: checksum, media analysis); null if missing. */
  getObjectStream(key: string): Promise<Readable | null>;
  /** The object's path on this machine (local driver only), else null. */
  localPath(key: string): Promise<string | null>;
}

/** Storage error the API turns into a clear response (e.g. the multipart upload is gone). */
export class StorageError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'INVALID_PART' | 'FAILED',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'StorageError';
  }
}

/* ------------------------------------------------------------------------- */
/* Names and keys                                                            */
/* ------------------------------------------------------------------------- */

const MAX_NAME_LENGTH = 120;

/**
 * A file name that is safe to keep and to put in a storage key: no folders, no control
 * characters, only letters, digits, dot, dash and underscore, at most 120 characters with
 * the extension kept. Never trust the client's name as it is.
 */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .normalize('NFKD')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '');
  if (!cleaned) return 'file';
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && cleaned.length - dot <= 11 ? cleaned.slice(dot) : '';
  return cleaned.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
}

/**
 * The name shown to people (files.original_name, varchar 255): folders and control
 * characters removed, trimmed, at most 255 characters with the extension kept.
 */
export function displayFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (base.length <= 255) return base;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 && base.length - dot <= 11 ? base.slice(dot) : '';
  return base.slice(0, 255 - ext.length) + ext;
}

export const storageKeys = {
  project: (projectId: string, fileId: string, name: string) =>
    `projects/${projectId}/${fileId}/${safeFileName(name)}`,
  public: (fileId: string, name: string) => `public/${fileId}/${safeFileName(name)}`,
  /** Website media uploaded by staff (CMS, voice samples): the only prefix ever served publicly. */
  site: (fileId: string, name: string) => `site/${fileId}/${safeFileName(name)}`,
  /** Frozen invoice PDFs (never public, never in a project file list). */
  invoice: (invoiceId: string, fileId: string, name: string) =>
    `invoices/${invoiceId}/${fileId}/${safeFileName(name)}`,
  avatar: (userId: string, fileId: string, name: string) =>
    `avatars/${userId}/${fileId}/${safeFileName(name)}`,
};

/* ------------------------------------------------------------------------- */
/* Driver selection                                                          */
/* ------------------------------------------------------------------------- */

let driver: StorageDriver | null = null;

/** The configured driver (created on first use). */
export function storage(): StorageDriver {
  driver ??= env.STORAGE_DRIVER === 's3' ? createS3Driver() : createLocalDriver();
  return driver;
}

/** Tests only: replace the driver (e.g. with a mock). Pass null to go back to the configured one. */
export function setStorageDriverForTests(replacement: StorageDriver | null): void {
  driver = replacement;
}

/** Whether the /dev-storage routes are mounted (local driver, never in production). */
export const devStorageEnabled = env.STORAGE_DRIVER === 'local' && env.NODE_ENV !== 'production';
