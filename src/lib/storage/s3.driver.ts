import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  NotFound,
  NoSuchUpload,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type Part,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { env } from '../../config/env.js';
import { StorageError, type StorageDriver, type StoredPart } from '../storage.js';

/** RFC 6266 Content-Disposition with an ASCII fallback and a UTF-8 name. */
export function contentDisposition(
  disposition: 'inline' | 'attachment',
  filename?: string,
): string {
  if (!filename) return disposition;
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** S3 / R2 / MinIO. Credentials come only from the environment. */
export function createS3Driver(): StorageDriver {
  const client = new S3Client({
    region: env.S3_REGION ?? (env.S3_ENDPOINT ? 'auto' : 'us-east-1'),
    ...(env.S3_ENDPOINT && { endpoint: env.S3_ENDPOINT, forcePathStyle: true }),
    credentials: { accessKeyId: env.S3_ACCESS_KEY!, secretAccessKey: env.S3_SECRET_KEY! },
  });
  const Bucket = env.S3_BUCKET!;
  const ttl = (seconds?: number) => seconds ?? env.SIGNED_URL_TTL_SECONDS;

  return {
    name: 's3',

    async createMultipart(key, contentType) {
      const out = await client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: key, ContentType: contentType }),
      );
      if (!out.UploadId) throw new StorageError('FAILED', 'Storage did not return an upload id');
      return { uploadId: out.UploadId };
    },

    signPartUrl(key, uploadId, partNumber, expiresIn) {
      return getSignedUrl(
        client,
        new UploadPartCommand({ Bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
        { expiresIn: ttl(expiresIn) },
      );
    },

    async listParts(key, uploadId) {
      const parts: StoredPart[] = [];
      let marker: string | undefined;
      try {
        do {
          const out = await client.send(
            new ListPartsCommand({
              Bucket,
              Key: key,
              UploadId: uploadId,
              PartNumberMarker: marker,
            }),
          );
          for (const p of out.Parts ?? ([] as Part[])) {
            if (p.PartNumber && p.ETag) {
              parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? 0 });
            }
          }
          marker = out.IsTruncated ? out.NextPartNumberMarker : undefined;
        } while (marker);
      } catch (err) {
        if (err instanceof NoSuchUpload)
          throw new StorageError('NOT_FOUND', 'Upload not found', { cause: err });
        throw err;
      }
      return parts;
    },

    async completeMultipart(key, uploadId, parts) {
      try {
        await client.send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: {
              Parts: [...parts]
                .sort((a, b) => a.partNumber - b.partNumber)
                .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
            },
          }),
        );
      } catch (err) {
        if (err instanceof NoSuchUpload)
          throw new StorageError('NOT_FOUND', 'Upload not found', { cause: err });
        const name = (err as { name?: string }).name;
        if (name === 'InvalidPart' || name === 'InvalidPartOrder' || name === 'EntityTooSmall') {
          throw new StorageError('INVALID_PART', 'One or more parts are missing or invalid', {
            cause: err,
          });
        }
        throw err;
      }
    },

    async abortMultipart(key, uploadId) {
      try {
        await client.send(
          new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId }),
        );
      } catch (err) {
        if (!(err instanceof NoSuchUpload)) throw err;
      }
    },

    async putObject(key, body, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }),
      );
    },

    signDownloadUrl(key, options = {}) {
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket,
          Key: key,
          ResponseContentDisposition: contentDisposition(
            options.disposition ?? 'attachment',
            options.filename,
          ),
          ...(options.contentType && { ResponseContentType: options.contentType }),
        }),
        { expiresIn: ttl(options.expiresIn) },
      );
    },

    async headObject(key) {
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { size: out.ContentLength ?? 0, contentType: out.ContentType ?? null };
      } catch (err) {
        if (err instanceof NotFound || (err as { name?: string }).name === 'NotFound') return null;
        throw err;
      }
    },

    async deleteObject(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },

    async getObjectStream(key) {
      try {
        const result = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return result.Body instanceof Readable ? result.Body : null;
      } catch (err) {
        if (err instanceof NotFound || (err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    },

    localPath() {
      return Promise.resolve(null);
    },
  };
}
