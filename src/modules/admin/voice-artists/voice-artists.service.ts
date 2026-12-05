import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { mediaProbe } from '../../../lib/media-probe.js';
import { logger } from '../../../lib/logger.js';
import { storage, storageKeys } from '../../../lib/storage.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { extensionOf, matchesSignature } from '../../../services/file-signature.js';
import { isPublicFile, publicMediaUrl } from '../../../services/public-media.js';
import { storeSmallFile, type ReceivedFile } from '../../../services/small-file.service.js';
import { assertWebsiteMedia, mediaUrls } from '../cms/cms.service.js';
import {
  voiceArtistsRepository as repo,
  type ArtistRow,
  type SampleRow,
} from './voice-artists.repository.js';
import type {
  CreateArtistBody,
  ListArtistsQuery,
  PatchArtistBody,
  PublishArtistBody,
  SampleFields,
} from './voice-artists.schema.js';

/*
 * Voice artists (API_Endpoints.md "Admin > Users, linguists and voice artists").
 *
 * The public voice library (GET /public/voices) shows an artist only when all hold:
 * published (is_public), consent to show the voice recorded (public_consent_at), active (not
 * deactivated) and at least one public sample whose file is usable. Only display_name is ever
 * shown publicly; the linked account's real name stays staff-only. Consent is recorded through
 * PATCH (public_consent); for an artist linked to an account a voice_licence consent record is
 * also appended (consent_records is append-only).
 *
 * Artists are never deleted (voice jobs and voice_lines may reference them): PATCH active false
 * deactivates and unpublishes.
 */

export const SAMPLE_EXTENSIONS = ['mp3', 'wav', 'm4a'] as const;
export const SAMPLE_MAX_BYTES = 20 * 1024 * 1024;
export const SAMPLE_MAX_SECONDS = 180;

const notFound = () => new NotFoundError('Voice artist not found');
const consentRequired = () =>
  new AppError(
    422,
    'CONSENT_REQUIRED',
    "Record the artist's consent to show their voice publicly first (PATCH public_consent)",
  );
const inactive = () =>
  new AppError(409, 'ARTIST_INACTIVE', 'This voice artist is deactivated; reactivate them first');

const sampleUsable = (s: SampleRow) => s.is_public && isPublicFile({ ...s.files });

async function toSample(s: SampleRow) {
  return {
    id: s.id,
    title: s.title,
    language: s.languages ? { code: s.languages.code, name: s.languages.name } : null,
    tone: s.tone,
    use_case: s.use_case,
    duration_seconds: s.duration_seconds?.toNumber() ?? null,
    is_public: s.is_public,
    sort_order: s.sort_order,
    file: {
      id: s.files.id,
      original_name: s.files.original_name,
      mime_type: s.files.mime_type,
      size_bytes: Number(s.files.size_bytes),
      scan_status: s.files.scan_status,
    },
    url: await publicMediaUrl(s.files),
    created_at: s.created_at,
  };
}

async function toArtist(row: ArtistRow) {
  const urls = await mediaUrls([row.photo_file_id]);
  const active = row.deleted_at === null;
  return {
    id: row.id,
    display_name: row.display_name,
    gender: row.gender,
    age_range: row.age_range,
    accent: row.accent,
    languages: row.languages,
    tone_tags: row.tone_tags,
    bio: row.bio,
    photo_file_id: row.photo_file_id,
    photo_url: row.photo_file_id ? (urls.get(row.photo_file_id) ?? null) : null,
    /** Staff only: the linked linguist account (never shown publicly). */
    user: row.users,
    is_public: row.is_public,
    public_consent_at: row.public_consent_at,
    active,
    deactivated_at: row.deleted_at,
    listed_publicly:
      row.is_public &&
      row.public_consent_at !== null &&
      active &&
      row.voice_samples.some(sampleUsable),
    voice_line_count: row._count.voice_lines,
    sort_order: row.sort_order,
    samples: await Promise.all(row.voice_samples.map(toSample)),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function load(id: string) {
  const row = await repo.find(id);
  if (!row) throw notFound();
  return row;
}

async function detail(id: string) {
  return toArtist(await load(id));
}

/** Snapshot for the audit log (no file links). */
const auditView = (row: ArtistRow) => ({
  display_name: row.display_name,
  gender: row.gender,
  age_range: row.age_range,
  accent: row.accent,
  languages: row.languages,
  tone_tags: row.tone_tags,
  bio: row.bio,
  photo_file_id: row.photo_file_id,
  user_id: row.user_id,
  is_public: row.is_public,
  public_consent_at: row.public_consent_at,
  deleted_at: row.deleted_at,
  sort_order: row.sort_order,
});

async function checkReferences(body: CreateArtistBody | PatchArtistBody, artistId: string | null) {
  if (body.languages?.length) {
    const known = await repo.knownLanguageCodes(body.languages);
    const unknown = body.languages.filter((c) => !known.has(c));
    if (unknown.length > 0) {
      throw new AppError(422, 'UNKNOWN_LANGUAGE', 'Unknown language codes', { languages: unknown });
    }
  }
  await assertWebsiteMedia([body.photo_file_id]);
  if (body.user_id) {
    const user = await repo.findUser(body.user_id);
    if (!user || user.user_type !== 'linguist') {
      throw new AppError(422, 'INVALID_USER', 'Link a linguist account (or leave user_id empty)');
    }
    if (await repo.otherArtistOfUser(body.user_id, artistId)) {
      throw new AppError(
        409,
        'USER_ALREADY_LINKED',
        'This account is already linked to another voice artist',
      );
    }
  }
}

function fields(
  body: CreateArtistBody | PatchArtistBody,
): Prisma.voice_artistsUncheckedUpdateInput {
  // Assignments (not conditional spreads), so tsc checks every column name.
  const data: Prisma.voice_artistsUncheckedUpdateInput = {};
  if (body.display_name !== undefined) data.display_name = body.display_name;
  if (body.gender !== undefined) data.gender = body.gender;
  if (body.age_range !== undefined) data.age_range = body.age_range;
  if (body.accent !== undefined) data.accent = body.accent;
  if (body.languages !== undefined) data.languages = [...new Set(body.languages)];
  if (body.tone_tags !== undefined) data.tone_tags = [...new Set(body.tone_tags)];
  if (body.bio !== undefined) data.bio = body.bio;
  if (body.photo_file_id !== undefined) data.photo_file_id = body.photo_file_id;
  if (body.user_id !== undefined) data.user_id = body.user_id;
  if (body.sort_order !== undefined) data.sort_order = body.sort_order;
  return data;
}

/** Duration in seconds with ffprobe, or null when it cannot be measured. */
async function measure(storageKey: string): Promise<number | null> {
  try {
    const source =
      (await storage().localPath(storageKey)) ??
      (await storage().signDownloadUrl(storageKey, { expiresIn: 900 }));
    const info = await mediaProbe().probe(source);
    return info?.durationSeconds ?? null;
  } catch (err) {
    logger.warn(
      { event: 'voice_sample.probe_failed', error: (err as Error).message.slice(0, 200) },
      'Could not measure a voice sample',
    );
    return null;
  }
}

export const adminVoiceArtistsService = {
  async list(query: ListArtistsQuery, url: string) {
    const where: Prisma.voice_artistsWhereInput = {
      ...(query.status === 'active' && { deleted_at: null }),
      ...(query.status === 'inactive' && { deleted_at: { not: null } }),
      ...(query.published !== undefined && { is_public: query.published }),
      ...(query.q && {
        OR: [
          { display_name: { contains: query.q, mode: 'insensitive' } },
          { accent: { contains: query.q, mode: 'insensitive' } },
        ],
      }),
    };
    const { rows, total } = await repo.list({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(await Promise.all(rows.map(toArtist)), total, query, url);
  },

  async create(body: CreateArtistBody, context: AuditContext) {
    await checkReferences(body, null);
    const id = await repo.transaction(async (tx) => {
      const created = await repo.create(tx, {
        ...(fields(body) as Prisma.voice_artistsUncheckedCreateInput),
        display_name: body.display_name,
        is_public: false,
      });
      const row = (await repo.find(created.id, tx))!;
      await auditService.log({
        action: 'voice_artist.create',
        entityType: 'voice_artist',
        entityId: created.id,
        after: auditView(row),
        context,
        tx,
      });
      return created.id;
    });
    return detail(id);
  },

  async update(user: AuthUser, id: string, body: PatchArtistBody, context: AuditContext) {
    await load(id);
    await checkReferences(body, id);
    await repo.transaction(async (tx) => {
      await repo.lock(tx, id);
      const before = (await repo.find(id, tx))!;
      const data = fields(body);
      const consent = body.public_consent;
      if (consent?.granted === true) data.public_consent_at = new Date();
      if (consent?.granted === false) {
        data.public_consent_at = null;
        data.is_public = false;
      }
      if (body.active === false && before.deleted_at === null) {
        data.deleted_at = new Date();
        data.is_public = false;
      }
      if (body.active === true) data.deleted_at = null;
      await repo.update(tx, id, data);
      const after = (await repo.find(id, tx))!;
      await auditService.log({
        action: 'voice_artist.update',
        entityType: 'voice_artist',
        entityId: id,
        before: auditView(before),
        after: auditView(after),
        context,
        tx,
      });
      if (consent) {
        const userId = after.user_id;
        const record = userId
          ? await repo.insertConsent(tx, {
              userId,
              granted: consent.granted,
              evidence: {
                recorded_by: user.id,
                note: consent.note,
                voice_artist_id: id,
                scope: 'public_voice_samples',
              },
            })
          : null;
        await auditService.log({
          action: consent.granted ? 'voice_artist.consent' : 'voice_artist.consent_withdrawn',
          entityType: 'voice_artist',
          entityId: id,
          before: { public_consent_at: before.public_consent_at },
          after: {
            public_consent_at: after.public_consent_at,
            note: consent.note,
            recorded_by: user.id,
            consent_record_id: record?.id ?? null,
          },
          context,
          tx,
        });
      }
      if (body.active !== undefined && (before.deleted_at === null) !== body.active) {
        await auditService.log({
          action: body.active ? 'voice_artist.reactivate' : 'voice_artist.deactivate',
          entityType: 'voice_artist',
          entityId: id,
          before: { deleted_at: before.deleted_at, is_public: before.is_public },
          after: { deleted_at: after.deleted_at, is_public: after.is_public },
          context,
          tx,
        });
      }
    });
    return detail(id);
  },

  /**
   * POST .../samples: mp3, wav or m4a up to 20 MB and 3 minutes, stored as website media
   * (site/ prefix, files.kind "recording"). Making it public needs the artist's consent and a
   * measured duration.
   */
  async addSample(
    artistId: string,
    file: ReceivedFile,
    input: SampleFields,
    context: AuditContext,
    uploadedBy: string,
  ) {
    const artist = await load(artistId);
    if (artist.deleted_at) throw inactive();
    if (input.is_public && !artist.public_consent_at) throw consentRequired();
    const extension = extensionOf(file.originalname);
    if (!(SAMPLE_EXTENSIONS as readonly string[]).includes(extension)) {
      throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'Upload an mp3, wav or m4a file', {
        extension: extension || null,
        allowed_extensions: [...SAMPLE_EXTENSIONS],
      });
    }
    if (!matchesSignature(extension, file.buffer)) {
      throw new AppError(
        415,
        'FILE_CONTENT_MISMATCH',
        `The file content is not a real .${extension} file`,
        { extension },
      );
    }
    const languageId = input.language ? (await repo.languageId(input.language))?.id : null;
    if (input.language && !languageId) {
      throw new AppError(422, 'UNKNOWN_LANGUAGE', `Unknown language "${input.language}"`);
    }
    const stored = await storeSmallFile({
      file,
      allowed: ['audio'],
      maxBytes: SAMPLE_MAX_BYTES,
      kind: 'recording',
      projectId: null,
      uploadedBy,
      keyFor: storageKeys.site,
    });
    const key = storageKeys.site(stored.id, stored.name);
    const seconds = await measure(key);
    if (seconds !== null) await repo.setFileDuration(stored.id, seconds);
    if (seconds !== null && seconds > SAMPLE_MAX_SECONDS) {
      await repo.retireFile(stored.id);
      await storage().deleteObject(key);
      throw new AppError(422, 'SAMPLE_TOO_LONG', 'A sample may be at most 3 minutes long', {
        max_seconds: SAMPLE_MAX_SECONDS,
        seconds: Math.round(seconds),
      });
    }
    if (input.is_public && seconds === null) {
      // Nothing is kept: a public sample must have a known length.
      await repo.retireFile(stored.id);
      await storage().deleteObject(key);
      throw new AppError(
        409,
        'DURATION_UNKNOWN',
        'The length of the sample could not be measured, so it cannot be public. Upload it with is_public false, or try again later',
      );
    }
    const sample = await repo.transaction(async (tx) => {
      const row = await repo.createSample(tx, {
        voice_artist_id: artistId,
        file_id: stored.id,
        title: input.title,
        language_id: languageId ?? null,
        tone: input.tone ?? null,
        use_case: input.use_case ?? null,
        duration_seconds: seconds !== null ? seconds.toFixed(2) : null,
        is_public: input.is_public,
        sort_order: artist.voice_samples.length + 1,
      });
      await auditService.log({
        action: 'voice_sample.create',
        entityType: 'voice_sample',
        entityId: row.id,
        after: {
          voice_artist_id: artistId,
          file_id: stored.id,
          title: row.title,
          is_public: row.is_public,
          duration_seconds: seconds,
        },
        context,
        tx,
      });
      return row;
    });
    return { sample: await toSample(sample), artist: await detail(artistId) };
  },

  /** A public sample is unpublished first (audited), then removed; its file is retired. */
  async removeSample(artistId: string, sampleId: string, context: AuditContext) {
    const sample = await repo.findSample(sampleId);
    if (!sample || sample.voice_artist_id !== artistId) {
      throw new NotFoundError('Sample not found');
    }
    const wasPublic = sample.is_public;
    await repo.transaction(async (tx) => {
      if (wasPublic) {
        await repo.updateSample(tx, sampleId, { is_public: false });
        await auditService.log({
          action: 'voice_sample.unpublish',
          entityType: 'voice_sample',
          entityId: sampleId,
          before: { is_public: true },
          after: { is_public: false, reason: 'removed' },
          context,
          tx,
        });
      }
      await repo.deleteSample(tx, sampleId);
      await repo.retireFile(sample.file_id, tx);
      await auditService.log({
        action: 'voice_sample.delete',
        entityType: 'voice_sample',
        entityId: sampleId,
        before: {
          voice_artist_id: artistId,
          file_id: sample.file_id,
          title: sample.title,
          is_public: wasPublic,
        },
        after: null,
        context,
        tx,
      });
    });
    const artist = await detail(artistId);
    return { deleted: true, unpublished: wasPublic, artist };
  },

  /** Lists (published true) or removes (false) the artist from the public voice library. */
  async publish(id: string, body: PublishArtistBody, context: AuditContext) {
    const row = await load(id);
    if (body.published) {
      if (row.deleted_at) throw inactive();
      if (!row.public_consent_at) throw consentRequired();
      if (!row.voice_samples.some(sampleUsable)) {
        throw new AppError(
          422,
          'NO_PUBLIC_SAMPLE',
          'Add at least one public sample before publishing the artist',
        );
      }
    }
    if (row.is_public !== body.published) {
      await repo.transaction(async (tx) => {
        await repo.update(tx, id, { is_public: body.published });
        await auditService.log({
          action: body.published ? 'voice_artist.publish' : 'voice_artist.unpublish',
          entityType: 'voice_artist',
          entityId: id,
          before: { is_public: row.is_public },
          after: { is_public: body.published, public_consent_at: row.public_consent_at },
          context,
          tx,
        });
      });
    }
    return { artist: await detail(id), changed: row.is_public !== body.published };
  },
};
