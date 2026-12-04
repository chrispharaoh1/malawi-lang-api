/**
 * DEVELOPMENT ONLY: stands in for S3 when STORAGE_DRIVER=local. Mounted by app.ts only when
 * the local driver is used and NODE_ENV is not production. Every request needs a token
 * signed by the local driver (see signStorageToken); no sign-in is used.
 *
 *   PUT /dev-storage/part?token=...    upload one part (raw body); returns its ETag
 *   GET /dev-storage/object?token=...  download a stored file (supports Range)
 */
import { Router, type Request, type Response } from 'express';
import { AppError } from '../../common/errors.js';
import { contentDisposition } from '../../lib/storage/s3.driver.js';
import {
  openObjectStream,
  readObject,
  verifyStorageToken,
  writePart,
} from '../../lib/storage/local.driver.js';
import { StorageError } from '../../lib/storage.js';

export const devStorageRouter = Router();

/** S3's largest part. */
const MAX_PART_BYTES = 5 * 1024 ** 3;

const invalidToken = () =>
  new AppError(403, 'INVALID_SIGNATURE', 'This link is invalid or has expired');

function token(req: Request) {
  const value = typeof req.query.token === 'string' ? req.query.token : '';
  return verifyStorageToken(value);
}

/** Allows <audio>/<video> and fetch() from the website's origin (helmet sets same-origin). */
function allowCrossOrigin(res: Response) {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'private, no-store');
}

devStorageRouter.put('/part', async (req, res) => {
  const t = token(req);
  if (!t || t.op !== 'put-part') throw invalidToken();
  allowCrossOrigin(res);
  try {
    const etag = await writePart(t.uploadId, t.partNumber, req, MAX_PART_BYTES);
    res.setHeader('ETag', etag);
    res.status(200).end();
  } catch (err) {
    if (err instanceof StorageError && err.code === 'NOT_FOUND') {
      throw new AppError(404, 'NOT_FOUND', 'Upload not found');
    }
    if (err instanceof StorageError && err.code === 'INVALID_PART') {
      throw new AppError(413, 'FILE_TOO_LARGE', err.message);
    }
    throw err;
  }
});

/** Parses "bytes=a-b", "bytes=a-" or "bytes=-n". Null = no/ignored header; 'invalid' = 416. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

devStorageRouter.get('/object', async (req, res) => {
  const t = token(req);
  if (!t || t.op !== 'get') throw invalidToken();
  const object = await readObject(t.key);
  if (!object) throw new AppError(404, 'NOT_FOUND', 'File not found');

  allowCrossOrigin(res);
  res.setHeader('Content-Type', t.contentType ?? object.contentType);
  res.setHeader('Content-Disposition', contentDisposition(t.disposition, t.filename));
  res.setHeader('Accept-Ranges', 'bytes');

  const range = parseRange(req.get('Range'), object.size);
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${object.size}`);
    res.status(416).end();
    return;
  }
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${object.size}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
  } else {
    res.status(200);
    res.setHeader('Content-Length', String(object.size));
  }
  await new Promise<void>((resolveDone, reject) => {
    const stream = openObjectStream(object.path, range ?? undefined);
    stream.on('error', reject);
    res.on('close', () => {
      stream.destroy();
      resolveDone();
    });
    stream.pipe(res);
  });
});
