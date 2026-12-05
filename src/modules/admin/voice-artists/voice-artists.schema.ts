import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { plainText } from '../cms/cms.blocks.js';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const boolQuery = z.preprocess(
  emptyToUndefined,
  z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
);
const code = (max: number) =>
  z
    .string()
    .trim()
    .regex(/^[a-z0-9_]+$/, 'Use a code')
    .max(max);

export const artistIdParams = z.object({ id: z.uuid('Not a valid voice artist id') });
export const sampleParams = artistIdParams.extend({ sampleId: z.uuid('Not a valid sample id') });

export const listArtistsQuery = pageQuerySchema
  .extend({
    published: boolQuery,
    /** active (default), inactive or all. */
    status: z.preprocess(emptyToUndefined, z.enum(['active', 'inactive', 'all']).default('active')),
    sort: sortParam(
      ['sort_order', 'display_name', 'created_at', 'updated_at'] as const,
      'sort_order',
    ),
  })
  .strict();
export type ListArtistsQuery = z.infer<typeof listArtistsQuery>;

const artistFields = {
  /** The name shown publicly: a stage name unless the artist agreed to show their own. */
  display_name: plainText(100),
  gender: z.enum(['female', 'male', 'other']).nullable(),
  age_range: plainText(12).nullable(),
  accent: plainText(60).nullable(),
  languages: z.array(code(8)).max(10),
  tone_tags: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9][a-z0-9 _-]{0,29}$/, 'Use a short tag'),
    )
    .max(20),
  bio: plainText(2000).nullable(),
  photo_file_id: z.uuid().nullable(),
  /** Optional link to the artist's linguist account. */
  user_id: z.uuid().nullable(),
  sort_order: z.number().int().min(-1_000_000).max(1_000_000),
};

export const createArtistBody = z
  .object(artistFields)
  .partial()
  .required({ display_name: true })
  .strict();
export type CreateArtistBody = z.infer<typeof createArtistBody>;

export const patchArtistBody = z
  .object({
    ...artistFields,
    /** Records (granted true) or withdraws consent to show the voice publicly. */
    public_consent: z.object({ granted: z.boolean(), note: plainText(1000, 3) }).strict(),
    /** false deactivates the artist (never deleted); true reactivates. */
    active: z.boolean(),
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Send at least one field to change' });
export type PatchArtistBody = z.infer<typeof patchArtistBody>;

/** Form fields sent with the audio file (multipart/form-data). */
export const sampleFields = z
  .object({
    title: plainText(120),
    language: z.preprocess(emptyToUndefined, code(8).optional()),
    tone: z.preprocess(emptyToUndefined, plainText(40).optional()),
    use_case: z.preprocess(emptyToUndefined, plainText(40).optional()),
    is_public: z.preprocess(
      emptyToUndefined,
      z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
    ),
  })
  .strict();
export type SampleFields = z.infer<typeof sampleFields>;

export const publishArtistBody = z.object({ published: z.boolean().default(true) }).strict();
export type PublishArtistBody = z.infer<typeof publishArtistBody>;
