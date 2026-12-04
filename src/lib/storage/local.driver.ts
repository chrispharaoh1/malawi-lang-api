/**
 * Local storage driver: DEVELOPMENT ONLY. Files are kept under LOCAL_STORAGE_DIR:
 *   objects/<key>                      the stored files
 *   meta/<key>.json                    content type of each object
 *   multipart/<uploadId>/meta.json     key and content type of an upload in progress
 *   multipart/<uploadId>/<n>.part      received parts
 * Upload and download URLs point at the API's own /dev-storage routes and carry an
 * HMAC-signed, expiring token (see signStorageToken).
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { safeEqual } from '../../common/crypto.js';
import { env } from '../../config/env.js';
import { StorageError, type StorageDriver, type StoredPart } from '../storage.js';

/* ------------------------------------------------------------------------- */
/* Signed tokens                                                             */
/* ------------------------------------------------------------------------- */

export type StorageToken =
  | { op: 'put-part'; uploadId: string; partNumber: number; exp: number }
  | {
      op: 'get';
      key: string;
      exp: number;
      filename?: string;
      disposition: 'inline' | 'attachment';
      contentType?: string;
    };

const signature = (payload: string) =>
  createHmac('sha256', env.STORAGE_SIGNING_SECRET ?? '')
    .update(`dev-storage:${payload}`)
    .digest('base64url');

/** "<payload>.<signature>", payload = base64url JSON with an expiry (Unix seconds). */
export function signStorageToken(token: StorageToken): string {
  const payload = Buffer.from(JSON.stringify(token)).toString('base64url');
  return `${payload}.${signature(payload)}`;
}

/** The token's contents, or null if it is forged, malformed or expired. */
export function verifyStorageToken(value: string, now = Date.now()): StorageToken | null {
  if (!env.STORAGE_SIGNING_SECRET) return null;
  const [payload, sig, extra] = value.split('.');
  if (!payload || !sig || extra !== undefined || !safeEqual(sig, signature(payload))) return null;
  try {
    const token = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as StorageToken;
    return typeof token.exp === 'number' && token.exp * 1000 > now ? token : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* Paths                                                                     */
/* ------------------------------------------------------------------------- */

const root = () => resolve(env.LOCAL_STORAGE_DIR);

/** Resolves a path under the storage root, refusing anything that would escape it. */
function inside(...parts: string[]): string {
  const base = root();
  const path = resolve(base, ...parts);
  if (path !== base && !path.startsWith(base + sep)) {
    throw new StorageError('FAILED', 'Invalid storage path');
  }
  return path;
}

const objectPath = (key: string) => inside('objects', key);
const metaPath = (key: string) => inside('meta', `${key}.json`);
const uploadDir = (uploadId: string) => {
  if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw new StorageError('NOT_FOUND', 'Upload not found');
  return inside('multipart', uploadId);
};
const partPath = (uploadId: string, partNumber: number) =>
  join(uploadDir(uploadId), `${partNumber}.part`);

const md5 = (data: Buffer) => `"${createHash('md5').update(data).digest('hex')}"`;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeObjectMeta(key: string, contentType: string) {
  await mkdir(dirname(metaPath(key)), { recursive: true });
  await writeFile(metaPath(key), JSON.stringify({ contentType }));
}

/* ------------------------------------------------------------------------- */
/* Helpers used by the /dev-storage routes                                   */
/* ------------------------------------------------------------------------- */

/** Stores one part from a stream; returns its ETag (quoted MD5, as S3 does). */
export async function writePart(
  uploadId: string,
  partNumber: number,
  body: AsyncIterable<Buffer>,
  maxBytes: number,
): Promise<string> {
  const dir = uploadDir(uploadId);
  if (!(await exists(join(dir, 'meta.json'))))
    throw new StorageError('NOT_FOUND', 'Upload not found');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw new StorageError('INVALID_PART', 'Part is too large');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  const tmp = `${partPath(uploadId, partNumber)}.${randomUUID()}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, partPath(uploadId, partNumber));
  return md5(data);
}

/** A stored object for download, with optional byte range. */
export async function readObject(key: string): Promise<{
  path: string;
  size: number;
  contentType: string;
} | null> {
  const path = objectPath(key);
  try {
    const info = await stat(path);
    let contentType = 'application/octet-stream';
    try {
      contentType = (JSON.parse(await readFile(metaPath(key), 'utf8')) as { contentType: string })
        .contentType;
    } catch {
      /* no meta: default type */
    }
    return { path, size: info.size, contentType };
  } catch {
    return null;
  }
}

export const openObjectStream = (path: string, range?: { start: number; end: number }) =>
  createReadStream(path, range);

/* ------------------------------------------------------------------------- */
/* Driver                                                                    */
/* ------------------------------------------------------------------------- */

export function createLocalDriver(): StorageDriver {
  const apiBase = () => (env.PUBLIC_API_URL ?? `http://localhost:${env.PORT}`).replace(/\/$/, '');
  const expiry = (seconds?: number) =>
    Math.floor(Date.now() / 1000) + (seconds ?? env.SIGNED_URL_TTL_SECONDS);

  async function readUploadMeta(uploadId: string): Promise<{ key: string; contentType: string }> {
    try {
      return JSON.parse(await readFile(join(uploadDir(uploadId), 'meta.json'), 'utf8')) as {
        key: string;
        contentType: string;
      };
    } catch {
      throw new StorageError('NOT_FOUND', 'Upload not found');
    }
  }

  async function listParts(_key: string, uploadId: string): Promise<StoredPart[]> {
    await readUploadMeta(uploadId);
    const names = await readdir(uploadDir(uploadId));
    const parts: StoredPart[] = [];
    for (const name of names) {
      const match = /^(\d+)\.part$/.exec(name);
      if (!match) continue;
      const data = await readFile(join(uploadDir(uploadId), name));
      parts.push({ partNumber: Number(match[1]), etag: md5(data), size: data.length });
    }
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  return {
    name: 'local',

    async createMultipart(key, contentType) {
      const uploadId = randomUUID();
      await mkdir(uploadDir(uploadId), { recursive: true });
      await writeFile(join(uploadDir(uploadId), 'meta.json'), JSON.stringify({ key, contentType }));
      return { uploadId };
    },

    signPartUrl(_key, uploadId, partNumber, expiresIn) {
      const token = signStorageToken({
        op: 'put-part',
        uploadId,
        partNumber,
        exp: expiry(expiresIn),
      });
      return Promise.resolve(`${apiBase()}/dev-storage/part?token=${token}`);
    },

    listParts,

    async completeMultipart(key, uploadId, parts) {
      const meta = await readUploadMeta(uploadId);
      if (meta.key !== key) throw new StorageError('NOT_FOUND', 'Upload not found');
      const stored = new Map((await listParts(key, uploadId)).map((p) => [p.partNumber, p]));
      const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      for (const part of ordered) {
        const found = stored.get(part.partNumber);
        if (!found || found.etag.replace(/"/g, '') !== part.etag.replace(/"/g, '')) {
          throw new StorageError(
            'INVALID_PART',
            `Part ${part.partNumber} is missing or its ETag does not match`,
          );
        }
      }
      const data = Buffer.concat(
        await Promise.all(ordered.map((p) => readFile(partPath(uploadId, p.partNumber)))),
      );
      await mkdir(dirname(objectPath(key)), { recursive: true });
      await writeFile(objectPath(key), data);
      await writeObjectMeta(key, meta.contentType);
      await rm(uploadDir(uploadId), { recursive: true, force: true });
    },

    async abortMultipart(_key, uploadId) {
      await rm(uploadDir(uploadId), { recursive: true, force: true });
    },

    async putObject(key, body, contentType) {
      await mkdir(dirname(objectPath(key)), { recursive: true });
      await writeFile(objectPath(key), body);
      await writeObjectMeta(key, contentType);
    },

    signDownloadUrl(key, options = {}) {
      const token = signStorageToken({
        op: 'get',
        key,
        exp: expiry(options.expiresIn),
        disposition: options.disposition ?? 'attachment',
        ...(options.filename && { filename: options.filename }),
        ...(options.contentType && { contentType: options.contentType }),
      });
      return Promise.resolve(`${apiBase()}/dev-storage/object?token=${token}`);
    },

    async headObject(key) {
      const object = await readObject(key);
      return object ? { size: object.size, contentType: object.contentType } : null;
    },

    async deleteObject(key) {
      await rm(objectPath(key), { force: true });
      await rm(metaPath(key), { force: true });
    },

    async getObjectStream(key) {
      const object = await readObject(key);
      return object ? openObjectStream(object.path) : null;
    },

    async localPath(key) {
      const object = await readObject(key);
      return object?.path ?? null;
    },
  };
}
