import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import { FIRST, createFile, languageId, nonce } from '../../../tests/helpers/public.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);
const ny = { 'Accept-Language': 'ny' };
const tr = (en: string, nyText: string) => ({ en, ny: nyText });

afterAll(async () => {
  await prisma.$disconnect();
});

describe('GET /public/pages/{slug}', () => {
  const slug = `test-page-${nonce()}`;
  const draftSlug = `test-draft-${nonce()}`;

  beforeAll(async () => {
    await prisma.site_pages.create({
      data: {
        slug,
        page_type: 'landing',
        title: tr('Welcome', 'Takulandirani'),
        seo: { description: tr('Language services', 'Ntchito za zilankhulo') },
        status: 'published',
        published_at: new Date(),
        page_sections: {
          create: [
            {
              section_type: 'stats',
              sort_order: 2,
              content: { heading: tr('Numbers', 'Ziwerengero') },
            },
            {
              section_type: 'hero',
              sort_order: 1,
              content: { en: { heading: 'Hello' }, ny: { heading: 'Moni' } },
            },
            { section_type: 'hidden', sort_order: 0, is_visible: false, content: {} },
          ],
        },
      },
    });
    await prisma.site_pages.create({
      data: { slug: draftSlug, title: tr('Draft', 'Draft'), status: 'draft' },
    });
  });

  it('returns visible sections in order, in the requested language', async () => {
    const en = await api.get(`/api/v1/public/pages/${slug}`);
    expect(en.status).toBe(200);
    expect(en.headers['cache-control']).toBe('public, max-age=300');
    expect(en.body).toMatchObject({ title: 'Welcome', seo: { description: 'Language services' } });
    expect((en.body.sections as { section_type: string }[]).map((s) => s.section_type)).toEqual([
      'hero',
      'stats',
    ]);
    expect(en.body.sections[0].content).toEqual({ heading: 'Hello' });

    const inNy = await api.get(`/api/v1/public/pages/${slug}`).set(ny);
    expect(inNy.body.title).toBe('Takulandirani');
    expect(inNy.body.sections[0].content).toEqual({ heading: 'Moni' });
    expect(inNy.body.sections[1].content).toEqual({ heading: 'Ziwerengero' });
  });

  it('falls back to English when the Chichewa text is missing', async () => {
    const fallbackSlug = `test-fallback-${nonce()}`;
    await prisma.site_pages.create({
      data: { slug: fallbackSlug, title: { en: 'Only English' }, status: 'published' },
    });
    expect((await api.get(`/api/v1/public/pages/${fallbackSlug}`).set(ny)).body.title).toBe(
      'Only English',
    );
  });

  it('404 for drafts and unknown pages; 400 for a bad slug', async () => {
    expectError(await api.get(`/api/v1/public/pages/${draftSlug}`), 404, 'NOT_FOUND');
    expectError(await api.get('/api/v1/public/pages/no-such-page-xyz'), 404, 'NOT_FOUND');
    expectError(await api.get('/api/v1/public/pages/bad_slug!'), 400, 'VALIDATION_ERROR');
  });
});

describe('GET /public/portfolio', () => {
  const sector = `sector-${nonce()}`;
  const slugs = {
    approved: `pf-approved-${nonce()}`,
    anonymised: `pf-anon-${nonce()}`,
    pending: `pf-pending-${nonce()}`,
    draft: `pf-draft-${nonce()}`,
  };

  beforeAll(async () => {
    const translation = await prisma.services.findUniqueOrThrow({ where: { code: 'translation' } });
    const base = {
      sector,
      title: tr('Case study', 'Nkhani'),
      service_id: translation.id,
      client_name: 'Acme Radio',
    };
    await prisma.portfolio_items.create({
      data: {
        ...base,
        slug: slugs.approved,
        status: 'published',
        consent_status: 'approved',
        languages: ['en', 'ny'],
        is_featured: true,
        body: { intro: tr('Intro', 'Mawu oyamba') },
        portfolio_item_media: {
          create: [
            { file_id: (await createFile('image/png')).id, caption: tr('Cover', 'Chithunzi') },
          ],
        },
      },
    });
    await prisma.portfolio_items.create({
      data: {
        ...base,
        slug: slugs.anonymised,
        status: 'published',
        consent_status: 'anonymised',
        languages: ['ny'],
      },
    });
    await prisma.portfolio_items.create({
      data: { ...base, slug: slugs.pending, status: 'published', consent_status: 'pending' },
    });
    await prisma.portfolio_items.create({
      data: { ...base, slug: slugs.draft, status: 'draft', consent_status: 'approved' },
    });
  });

  it('lists only published items with client consent; anonymised hides the client', async () => {
    const res = await api.get(`/api/v1/public/portfolio?sector=${sector}`);
    expect(res.status).toBe(200);
    const items = res.body.results as { slug: string; client_name: string | null }[];
    expect(items.map((i) => i.slug).sort()).toEqual([slugs.anonymised, slugs.approved].sort());
    expect(items.find((i) => i.slug === slugs.approved)!.client_name).toBe('Acme Radio');
    expect(items.find((i) => i.slug === slugs.anonymised)!.client_name).toBeNull();
  });

  it('filters by service and language', async () => {
    const english = await api.get(`/api/v1/public/portfolio?sector=${sector}&language=en`);
    expect((english.body.results as { slug: string }[]).map((i) => i.slug)).toEqual([
      slugs.approved,
    ]);
    const other = await api.get(`/api/v1/public/portfolio?sector=${sector}&service=voice_over`);
    expect(other.body.results).toEqual([]);
  });

  it('one case study with media and related items; hidden ones are 404', async () => {
    const res = await api.get(`/api/v1/public/portfolio/${slugs.approved}`).set(ny);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'Nkhani', body: { intro: 'Mawu oyamba' } });
    expect(res.body.media).toEqual([
      expect.objectContaining({ caption: 'Chithunzi', mime_type: 'image/png', url: null }),
    ]);
    expect((res.body.related as { slug: string }[]).map((r) => r.slug)).toContain(slugs.anonymised);
    expect(JSON.stringify(res.body)).not.toContain('consent');

    expectError(await api.get(`/api/v1/public/portfolio/${slugs.pending}`), 404, 'NOT_FOUND');
    expectError(await api.get(`/api/v1/public/portfolio/${slugs.draft}`), 404, 'NOT_FOUND');
  });
});

describe('GET /public/voices', () => {
  const tone = `tone${nonce()}`;
  let visible: string;
  let noSamples: string;
  let notPublic: string;

  beforeAll(async () => {
    const nyId = await languageId('ny');
    const create = async (data: {
      isPublic: boolean;
      consent: boolean;
      withSample: boolean;
      gender: string;
    }) => {
      const artist = await prisma.voice_artists.create({
        data: {
          display_name: `Voice ${nonce()}`,
          gender: data.gender,
          age_range: 'adult',
          languages: ['ny'],
          tone_tags: [tone],
          bio: 'Warm Malawian voice',
          is_public: data.isPublic,
          public_consent_at: data.consent ? new Date() : null,
          sort_order: FIRST,
        },
      });
      if (data.withSample) {
        await prisma.voice_samples.create({
          data: {
            voice_artist_id: artist.id,
            file_id: (await createFile()).id,
            title: 'Radio advert',
            language_id: nyId,
            tone: 'warm',
            use_case: 'radio',
            duration_seconds: '30.5',
          },
        });
      }
      return artist.id;
    };
    visible = await create({ isPublic: true, consent: true, withSample: true, gender: 'female' });
    noSamples = await create({
      isPublic: true,
      consent: true,
      withSample: false,
      gender: 'female',
    });
    notPublic = await create({
      isPublic: false,
      consent: true,
      withSample: true,
      gender: 'female',
    });
  });

  it('lists only published artists with samples; filters work', async () => {
    const res = await api.get(`/api/v1/public/voices?tone=${tone}`);
    expect(res.status).toBe(200);
    expect((res.body.results as { id: string }[]).map((v) => v.id)).toEqual([visible]);
    expect(res.body.results[0]).toMatchObject({ sample_count: 1, languages: ['ny'] });

    const filtered = await api.get(
      `/api/v1/public/voices?tone=${tone}&language=ny&gender=Female&age=adult&use=radio`,
    );
    expect((filtered.body.results as { id: string }[]).map((v) => v.id)).toEqual([visible]);
    const none = await api.get(`/api/v1/public/voices?tone=${tone}&use=television`);
    expect(none.body.results).toEqual([]);
  });

  it('one artist with samples; unpublished ones are 404', async () => {
    const res = await api.get(`/api/v1/public/voices/${visible}`);
    expect(res.status).toBe(200);
    expect(res.body.samples).toEqual([
      expect.objectContaining({
        title: 'Radio advert',
        language: 'ny',
        duration_seconds: 30.5,
        url: null,
      }),
    ]);
    expect(res.body).not.toHaveProperty('user_id');
    expectError(await api.get(`/api/v1/public/voices/${noSamples}`), 404, 'NOT_FOUND');
    expectError(await api.get(`/api/v1/public/voices/${notPublic}`), 404, 'NOT_FOUND');
    expectError(await api.get('/api/v1/public/voices/not-a-uuid'), 400, 'VALIDATION_ERROR');
  });
});

describe('partners, testimonials, team, stats, faqs, legal', () => {
  it('partners: only visible ones with consent', async () => {
    const shown = await prisma.partners.create({
      data: {
        name: `Partner ${nonce()}`,
        is_visible: true,
        consent_at: new Date(),
        sort_order: FIRST,
      },
    });
    const noConsent = await prisma.partners.create({
      data: { name: `Partner ${nonce()}`, is_visible: true, sort_order: FIRST },
    });
    const hidden = await prisma.partners.create({
      data: { name: `Partner ${nonce()}`, consent_at: new Date(), sort_order: FIRST },
    });
    const ids = (
      (await api.get('/api/v1/public/partners?page_size=100')).body.results as { id: string }[]
    ).map((p) => p.id);
    expect(ids).toContain(shown.id);
    expect(ids).not.toContain(noConsent.id);
    expect(ids).not.toContain(hidden.id);
  });

  it('testimonials: visible and consented only, quote in the requested language', async () => {
    // Consent through a case study the client approved.
    const study = await prisma.portfolio_items.create({
      data: {
        slug: `consented-${randomUUID()}`,
        title: tr('Study', 'Study'),
        consent_status: 'approved',
      },
    });
    const unconsented = await prisma.testimonials.create({
      data: { author_name: 'No consent', quote: tr('x', 'x'), is_visible: true, sort_order: FIRST },
    });
    const shown = await prisma.testimonials.create({
      data: {
        portfolio_item_id: study.id,
        author_name: 'A. Banda',
        quote: tr('Great work', 'Ntchito yabwino'),
        rating: 5,
        is_visible: true,
        sort_order: FIRST,
      },
    });
    const hidden = await prisma.testimonials.create({
      data: { author_name: 'Hidden', quote: tr('x', 'x'), sort_order: FIRST },
    });
    const res = await api.get('/api/v1/public/testimonials?page_size=100').set(ny);
    const results = res.body.results as { id: string; quote: string }[];
    expect(results.find((t) => t.id === shown.id)?.quote).toBe('Ntchito yabwino');
    expect(results.some((t) => t.id === hidden.id)).toBe(false);
    expect(results.some((t) => t.id === unconsented.id)).toBe(false);
  });

  it('team: public members only', async () => {
    const shown = await prisma.team_members.create({
      data: { name: 'T. Phiri', role_title: tr('Editor', 'Mkonzi'), sort_order: FIRST },
    });
    const hidden = await prisma.team_members.create({
      data: { name: 'Private', role_title: tr('x', 'x'), is_public: false, sort_order: FIRST },
    });
    const results = (await api.get('/api/v1/public/team?page_size=100').set(ny)).body.results as {
      id: string;
      role_title: string;
    }[];
    expect(results.find((m) => m.id === shown.id)?.role_title).toBe('Mkonzi');
    expect(results.some((m) => m.id === hidden.id)).toBe(false);
  });

  it('stats: label localised, value as a number', async () => {
    const key = `test_${nonce()}`;
    await prisma.site_stats.create({
      data: { stat_key: key, label: tr('Hours transcribed', 'Maola'), value_number: '1250.5' },
    });
    const res = await api.get('/api/v1/public/stats').set(ny);
    expect((res.body.results as { key: string }[]).find((s) => s.key === key)).toMatchObject({
      label: 'Maola',
      value: 1250.5,
    });
  });

  it('faqs: published only, filtered by category', async () => {
    const category = `cat${nonce()}`;
    const shown = await prisma.faqs.create({
      data: { category, question: tr('How?', 'Bwanji?'), answer: tr('Like this', 'Chonchi') },
    });
    await prisma.faqs.create({
      data: { category, question: tr('Hidden', 'x'), answer: tr('x', 'x'), is_published: false },
    });
    const res = await api.get(`/api/v1/public/faqs?category=${category}`).set(ny);
    expect(res.body.results).toEqual([
      { id: shown.id, category, question: 'Bwanji?', answer: 'Chonchi' },
    ]);
  });

  it('legal: the current version in effect; future and old versions are not served', async () => {
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    const yesterday = new Date(today.getTime() - 86_400_000);
    const nextYear = new Date(today.getTime() + 365 * 86_400_000);
    const current = `v${nonce()}`;
    await prisma.legal_documents.create({
      data: {
        doc_type: 'cookies',
        version: current,
        body: 'Cookie text',
        effective_from: yesterday,
        is_current: true,
      },
    });
    await prisma.legal_documents.create({
      data: {
        doc_type: 'cookies',
        version: `old${nonce()}`,
        body: 'Old',
        effective_from: yesterday,
        is_current: false,
      },
    });
    await prisma.legal_documents.create({
      data: {
        doc_type: 'cookies',
        version: `future${nonce()}`,
        body: 'Future',
        effective_from: nextYear,
        is_current: true,
      },
    });

    const res = await api.get('/api/v1/public/legal/cookie');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ type: 'cookies', version: current, body: 'Cookie text' });
    expectError(await api.get('/api/v1/public/legal/contract'), 400, 'VALIDATION_ERROR');
  });
});
