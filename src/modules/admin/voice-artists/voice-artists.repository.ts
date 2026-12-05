import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const fileBrief = {
  select: {
    id: true,
    original_name: true,
    mime_type: true,
    size_bytes: true,
    storage_key: true,
    scan_status: true,
    upload_status: true,
    deleted_at: true,
  },
} as const;

export const sampleSelect = {
  id: true,
  voice_artist_id: true,
  file_id: true,
  title: true,
  tone: true,
  use_case: true,
  duration_seconds: true,
  is_public: true,
  sort_order: true,
  created_at: true,
  languages: { select: { code: true, name: true } },
  files: fileBrief,
} satisfies Prisma.voice_samplesSelect;
export type SampleRow = Prisma.voice_samplesGetPayload<{ select: typeof sampleSelect }>;

export const artistSelect = {
  id: true,
  display_name: true,
  gender: true,
  age_range: true,
  accent: true,
  languages: true,
  tone_tags: true,
  bio: true,
  photo_file_id: true,
  is_public: true,
  public_consent_at: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
  deleted_at: true,
  user_id: true,
  users: { select: { id: true, full_name: true, email: true } },
  voice_samples: { select: sampleSelect, orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }] },
  _count: { select: { voice_lines: true } },
} satisfies Prisma.voice_artistsSelect;
export type ArtistRow = Prisma.voice_artistsGetPayload<{ select: typeof artistSelect }>;

export const voiceArtistsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 20_000 });
  },

  async list(args: {
    where: Prisma.voice_artistsWhereInput;
    orderBy: Prisma.voice_artistsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await Promise.all([
      prisma.voice_artists.findMany({ ...args, select: artistSelect }),
      prisma.voice_artists.count({ where: args.where }),
    ]);
    return { rows, total };
  },

  find(id: string, db: Db = prisma) {
    return db.voice_artists.findUnique({ where: { id }, select: artistSelect });
  },

  async lock(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM voice_artists WHERE id = ${id}::uuid FOR UPDATE`;
    return rows.length === 1;
  },

  create(tx: Tx, data: Prisma.voice_artistsUncheckedCreateInput) {
    return tx.voice_artists.create({ data, select: { id: true } });
  },

  update(tx: Tx, id: string, data: Prisma.voice_artistsUncheckedUpdateInput) {
    return tx.voice_artists.update({ where: { id }, data: { ...data, updated_at: new Date() } });
  },

  findUser(id: string) {
    return prisma.users.findFirst({
      where: { id, deleted_at: null },
      select: { id: true, user_type: true, status: true },
    });
  },

  /** Another active artist already linked to this user. */
  otherArtistOfUser(userId: string, exceptId: string | null) {
    return prisma.voice_artists.findFirst({
      where: { user_id: userId, deleted_at: null, ...(exceptId && { id: { not: exceptId } }) },
      select: { id: true },
    });
  },

  async knownLanguageCodes(codes: readonly string[]): Promise<Set<string>> {
    const rows = await prisma.languages.findMany({
      where: { code: { in: [...codes] } },
      select: { code: true },
    });
    return new Set(rows.map((r) => r.code));
  },

  languageId(code: string) {
    return prisma.languages.findUnique({ where: { code }, select: { id: true } });
  },

  /** consent_records is append-only: insert only. */
  insertConsent(
    tx: Tx,
    data: { userId: string; granted: boolean; evidence: Prisma.InputJsonValue },
  ) {
    return tx.consent_records.create({
      data: {
        user_id: data.userId,
        consent_type: 'voice_licence',
        granted: data.granted,
        evidence: data.evidence,
      },
      select: { id: true },
    });
  },

  createSample(tx: Tx, data: Prisma.voice_samplesUncheckedCreateInput) {
    return tx.voice_samples.create({ data, select: sampleSelect });
  },

  findSample(id: string, db: Db = prisma) {
    return db.voice_samples.findUnique({ where: { id }, select: sampleSelect });
  },

  updateSample(tx: Tx, id: string, data: Prisma.voice_samplesUncheckedUpdateInput) {
    return tx.voice_samples.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: sampleSelect,
    });
  },

  deleteSample(tx: Tx, id: string) {
    return tx.voice_samples.delete({ where: { id } });
  },

  setFileDuration(fileId: string, seconds: number) {
    return prisma.files.update({
      where: { id: fileId },
      data: { duration_seconds: seconds.toFixed(2), updated_at: new Date() },
    });
  },

  /** The file is kept (history) but no longer served. */
  retireFile(fileId: string, db: Db = prisma) {
    return db.files.update({
      where: { id: fileId },
      data: { deleted_at: new Date(), updated_at: new Date() },
    });
  },
};
