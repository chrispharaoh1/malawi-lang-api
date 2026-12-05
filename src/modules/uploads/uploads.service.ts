import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import type { AuthUser } from '../../common/types.js';
import type { Scope } from '../../config/permissions.js';
import { env } from '../../config/env.js';
import { normaliseMime } from '../../config/file-types.js';
import { StorageError, displayFileName, storage, storageKeys } from '../../lib/storage.js';
import { assertAllowedFileType, assertFileSize } from '../../services/file-rules.service.js';
import { queueFileProcessing } from '../../services/file-processing.service.js';
import { staffProjectWhere as staffScope } from '../../services/admin-scope.js';
import { scopeWhere } from '../../services/permission.service.js';
import { toFileResponse } from '../files/files.mapper.js';
import { uploadsRepository, type UploadFileRow } from './uploads.repository.js';
import {
  CLIENT_UPLOAD_KINDS,
  MAX_PARTS,
  type CompleteUploadBody,
  type PartUrlsBody,
  type StartUploadBody,
  type UploadState,
} from './uploads.schema.js';

const MIB = 1024 * 1024;
/** S3's smallest part (except the last one). */
const MIN_PART_SIZE = 5 * MIB;
/** How many signed part URLs the start response includes. */
const FIRST_URLS = 10;

/**
 * Part size: UPLOAD_PART_SIZE_MB (at least 5 MB), raised in whole MB so the file needs at
 * most 9,000 parts.
 */
export function choosePartSize(sizeBytes: number): { partSize: number; partCount: number } {
  const configured = Math.max(env.UPLOAD_PART_SIZE_MB * MIB, MIN_PART_SIZE);
  const needed = Math.ceil(Math.ceil(sizeBytes / MAX_PARTS) / MIB) * MIB;
  const partSize = Math.max(configured, needed);
  return { partSize, partCount: Math.max(1, Math.ceil(sizeBytes / partSize)) };
}

function uploadState(file: UploadFileRow): UploadState | null {
  const flags = file.quality_flags;
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return null;
  const state = (flags as Record<string, unknown>).upload;
  return state && typeof state === 'object' ? (state as UploadState) : null;
}

/** quality_flags without the "upload" key. */
function flagsWithoutUpload(file: UploadFileRow): Prisma.InputJsonObject {
  const flags =
    file.quality_flags &&
    typeof file.quality_flags === 'object' &&
    !Array.isArray(file.quality_flags)
      ? { ...(file.quality_flags as Record<string, Prisma.InputJsonValue>) }
      : {};
  delete flags.upload;
  return flags;
}

async function signParts(file: UploadFileRow, state: UploadState, partNumbers: number[]) {
  return Promise.all(
    partNumbers.map(async (n) => ({
      part_number: n,
      url: await storage().signPartUrl(file.storage_key, state.storage_upload_id, n),
    })),
  );
}

const notUploading = (file: UploadFileRow) =>
  new AppError(409, 'UPLOAD_NOT_IN_PROGRESS', `This upload is already ${file.upload_status}`, {
    upload_status: file.upload_status,
  });

/** The caller's own upload that is still in progress, with its storage state. */
async function loadOpenUpload(user: AuthUser, uploadId: string) {
  const file = await uploadsRepository.findOwnUpload(uploadId, user.id);
  if (!file) throw new NotFoundError('Upload not found');
  const state = uploadState(file);
  if (file.upload_status !== 'uploading' || !state) throw notUploading(file);
  return { file, state };
}

export const uploadsService = {
  /** Validates, creates the files row and starts the multipart upload. */
  /**
   * Starts an upload. Clients reach projects through ownership (scope own/org); staff reach
   * the projects in their staff scope (assigned to them, or all). POST /admin/projects/{id}/files
   * passes `staffProjectWhere` for the project it already checked.
   */
  async start(
    user: AuthUser,
    scope: Scope,
    body: StartUploadBody,
    staffProjectWhere?: Prisma.projectsWhereInput,
  ) {
    if (body.kind === 'deliverable' && user.userType !== 'staff') {
      throw new ValidationError('The request is not valid', {
        issues: [
          {
            path: 'kind',
            message: `Use one of: ${CLIENT_UPLOAD_KINDS.join(', ')}`,
          },
        ],
      });
    }
    const type = assertAllowedFileType(body.file_name, body.mime_type);
    await assertFileSize(body.size_bytes);

    const project = await uploadsRepository.findUploadableProject(
      body.project_id,
      staffProjectWhere ??
        (user.userType === 'staff'
          ? staffScope(user, scope)
          : scopeWhere(user, scope, { ownerField: 'client_user_id', orgField: 'organisation_id' })),
    );
    if (!project) throw new NotFoundError('Project not found or not open for uploads');

    const fileId = randomUUID();
    const name = displayFileName(body.file_name);
    const key = storageKeys.project(project.id, fileId, name);
    const mimeType = normaliseMime(body.mime_type);
    const { partSize, partCount } = choosePartSize(body.size_bytes);

    const { uploadId } = await storage().createMultipart(key, mimeType);
    const state: UploadState = {
      storage_upload_id: uploadId,
      part_size: partSize,
      part_count: partCount,
      started_at: new Date().toISOString(),
    };
    let file: UploadFileRow;
    try {
      file = await uploadsRepository.createFile({
        id: fileId,
        projectId: project.id,
        uploadedBy: user.id,
        kind: body.kind,
        originalName: name,
        storageKey: key,
        mimeType,
        sizeBytes: body.size_bytes,
        // TODO: compute the SHA-256 in a background job when the browser does not send one.
        checksum: body.checksum_sha256 ?? 'pending',
        uploadStatus: 'uploading',
        qualityFlags: { upload: { ...state } },
      });
    } catch (err) {
      await storage()
        .abortMultipart(key, uploadId)
        .catch(() => undefined);
      throw err;
    }

    const first = Array.from({ length: Math.min(partCount, FIRST_URLS) }, (_, i) => i + 1);
    return {
      upload_id: file.id,
      file_id: file.id,
      file_name: name,
      file_type: type.extension,
      size_bytes: body.size_bytes,
      part_size: partSize,
      part_count: partCount,
      url_expires_in: env.SIGNED_URL_TTL_SECONDS,
      parts: await signParts(file, state, first),
    };
  },

  /** Progress: which parts storage has received, so the browser can resume. */
  async status(user: AuthUser, uploadId: string) {
    const file = await uploadsRepository.findOwnUpload(uploadId, user.id);
    if (!file) throw new NotFoundError('Upload not found');
    const state = uploadState(file);
    const base = {
      upload_id: file.id,
      file_id: file.id,
      file_name: file.original_name,
      size_bytes: Number(file.size_bytes),
      status: file.upload_status,
    };
    if (file.upload_status !== 'uploading' || !state) {
      return { ...base, part_size: null, part_count: null, received_parts: [], missing_parts: [] };
    }
    let received: { partNumber: number; etag: string; size: number }[];
    try {
      received = await storage().listParts(file.storage_key, state.storage_upload_id);
    } catch (err) {
      if (err instanceof StorageError && err.code === 'NOT_FOUND') received = [];
      else throw err;
    }
    const have = new Set(received.map((p) => p.partNumber));
    const missing: number[] = [];
    for (let n = 1; n <= state.part_count; n++) if (!have.has(n)) missing.push(n);
    return {
      ...base,
      part_size: state.part_size,
      part_count: state.part_count,
      received_bytes: received.reduce((total, p) => total + p.size, 0),
      received_parts: received.map((p) => ({
        part_number: p.partNumber,
        etag: p.etag,
        size: p.size,
      })),
      missing_parts: missing,
    };
  },

  async partUrls(user: AuthUser, uploadId: string, body: PartUrlsBody) {
    const { file, state } = await loadOpenUpload(user, uploadId);
    const outOfRange = body.part_numbers.filter((n) => n > state.part_count);
    if (outOfRange.length) {
      throw new ValidationError('The request is not valid', {
        issues: [
          {
            path: 'part_numbers',
            code: 'too_big',
            message: `This upload has ${state.part_count} parts`,
          },
        ],
      });
    }
    return {
      upload_id: file.id,
      url_expires_in: env.SIGNED_URL_TTL_SECONDS,
      parts: await signParts(
        file,
        state,
        [...body.part_numbers].sort((a, b) => a - b),
      ),
    };
  },

  /** Finishes the upload, checks the stored size and starts processing. */
  async complete(user: AuthUser, uploadId: string, body: CompleteUploadBody) {
    const { file, state } = await loadOpenUpload(user, uploadId);

    const numbers = new Set(body.parts.map((p) => p.part_number));
    const missing: number[] = [];
    for (let n = 1; n <= state.part_count; n++) if (!numbers.has(n)) missing.push(n);
    if (missing.length || body.parts.length !== state.part_count) {
      throw new ValidationError('Send every part of the upload', {
        issues: [
          {
            path: 'parts',
            code: 'invalid_value',
            message: `Expected parts 1 to ${state.part_count}`,
          },
        ],
        missing_parts: missing.slice(0, 100),
      });
    }

    try {
      await storage().completeMultipart(
        file.storage_key,
        state.storage_upload_id,
        body.parts.map((p) => ({ partNumber: p.part_number, etag: p.etag })),
      );
    } catch (err) {
      if (err instanceof StorageError && err.code === 'INVALID_PART') {
        throw new AppError(400, 'UPLOAD_PARTS_INVALID', err.message);
      }
      if (err instanceof StorageError && err.code === 'NOT_FOUND') {
        await uploadsRepository.finishUpload(file.id, 'failed', flagsWithoutUpload(file));
        throw new AppError(409, 'UPLOAD_EXPIRED', 'This upload no longer exists; start it again');
      }
      throw err;
    }

    const stored = await storage().headObject(file.storage_key);
    if (!stored || stored.size !== Number(file.size_bytes)) {
      await storage()
        .deleteObject(file.storage_key)
        .catch(() => undefined);
      await uploadsRepository.finishUpload(file.id, 'failed', flagsWithoutUpload(file));
      throw new AppError(
        422,
        'UPLOAD_SIZE_MISMATCH',
        'The uploaded file is not the size that was declared; upload it again',
        { expected_bytes: Number(file.size_bytes), received_bytes: stored?.size ?? 0 },
      );
    }

    if (!(await uploadsRepository.finishUpload(file.id, 'complete', flagsWithoutUpload(file)))) {
      throw new AppError(
        409,
        'UPLOAD_NOT_IN_PROGRESS',
        'This upload was already finished or aborted',
      );
    }
    // Scan, analysis, preview and checksum run later as background jobs (stub for now).
    queueFileProcessing(file.id);
    return toFileResponse((await uploadsRepository.findFile(file.id))!);
  },

  async abort(user: AuthUser, uploadId: string): Promise<void> {
    const { file, state } = await loadOpenUpload(user, uploadId);
    await storage().abortMultipart(file.storage_key, state.storage_upload_id);
    await uploadsRepository.finishUpload(file.id, 'failed', flagsWithoutUpload(file));
  },
};

/** Uploads left "uploading" for longer than this are abandoned. */
export const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

/**
 * Housekeeping: aborts multipart uploads that stayed "uploading" for over 24 hours (frees the
 * stored parts) and marks their files "failed". Safe to run twice. Returns the count.
 */
export async function cleanupStaleUploads(now = Date.now()): Promise<number> {
  let count = 0;
  for (const file of await uploadsRepository.findStaleUploads(new Date(now - STALE_UPLOAD_MS))) {
    const state = uploadState(file);
    if (state?.storage_upload_id) {
      await storage()
        .abortMultipart(file.storage_key, state.storage_upload_id)
        .catch(() => undefined); // already gone: nothing to free
    }
    if (await uploadsRepository.markUploadFailed(file.id)) count += 1;
  }
  return count;
}
