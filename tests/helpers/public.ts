import { randomInt, randomUUID } from 'node:crypto';
import { prisma } from '../../src/lib/prisma.js';

/** A short unique suffix for codes, slugs and names created by a test. */
export const nonce = () => randomUUID().replace(/-/g, '').slice(0, 10);

/** A fresh client IP per request, so the public form rate limit only hits when a test wants it. */
export const testIp = () => `10.${randomInt(0, 255)}.${randomInt(0, 255)}.${randomInt(1, 254)}`;

/** Sorts before anything already in the test database, so new rows land on page 1. */
export const FIRST = -2_000_000_000 + randomInt(0, 1_000_000);

export async function languageId(code: string): Promise<string> {
  return (await prisma.languages.findUniqueOrThrow({ where: { code }, select: { id: true } })).id;
}

/** A new active service (unique code) for tests that must not depend on shared data. */
export async function createService(
  overrides: { unit?: string; isActive?: boolean; optionsSchema?: object } = {},
) {
  const code = `t_${nonce()}`;
  return prisma.services.create({
    data: {
      code,
      name: `Test service ${code}`,
      description: 'Created by tests',
      unit: overrides.unit ?? 'audio_minute',
      is_active: overrides.isActive ?? true,
      options_schema: overrides.optionsSchema ?? {},
      sort_order: FIRST,
    },
    select: { id: true, code: true },
  });
}

export async function addLanguagePair(serviceId: string, source: string, target: string | null) {
  await prisma.service_languages.create({
    data: {
      service_id: serviceId,
      source_language_id: await languageId(source),
      target_language_id: target ? await languageId(target) : null,
    },
  });
}

export async function addPriceRule(input: {
  serviceId: string;
  currency: 'MWK' | 'USD';
  unitPrice: string;
  minCharge?: string;
  source?: string;
  target?: string;
  isActive?: boolean;
}) {
  await prisma.price_rules.create({
    data: {
      service_id: input.serviceId,
      currency: input.currency,
      unit_price: input.unitPrice,
      min_charge: input.minCharge ?? '0',
      source_language_id: input.source ? await languageId(input.source) : null,
      target_language_id: input.target ? await languageId(input.target) : null,
      effective_from: new Date('2020-01-01T00:00:00Z'),
      is_active: input.isActive ?? true,
    },
  });
}

/** A file row (no real object in storage) for samples, media and covers. */
export async function createFile(mimeType = 'audio/mpeg') {
  const key = `tests/${randomUUID()}`;
  return prisma.files.create({
    data: {
      kind: 'asset',
      original_name: 'sample.mp3',
      storage_key: key,
      mime_type: mimeType,
      size_bytes: 1024,
      checksum_sha256: randomUUID().replace(/-/g, '').padEnd(64, '0'),
      upload_status: 'complete',
      scan_status: 'clean',
    },
    select: { id: true },
  });
}
