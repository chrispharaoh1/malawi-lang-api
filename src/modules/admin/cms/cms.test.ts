import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminGet,
  adminPatch,
  adminPost,
  adminDelete,
  staffWith,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import { createFile } from '../../../../tests/helpers/public.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);
const ALL = ['content:view', 'content:edit', 'content:publish'];
let editor: SignedInUser;
let writer: SignedInUser; // edit, no publish
let viewer: SignedInUser;
let client: Client;

beforeAll(async () => {
  [editor, writer, viewer, client] = await Promise.all([
    staffWith([...ALL, 'audit:view']),
    staffWith(['content:view', 'content:edit']),
    staffWith(['content:view']),
    newClient(),
  ]);
});
afterAll(async () => {
  await prisma.$disconnect();
});

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);
const tr = (en: string, ny?: string) => (ny ? { en, ny } : { en });
const slug = () => `page-${randomUUID().slice(0, 8)}`;
const put = (user: { auth: Record<string, string> }, path: string, body: object) =>
  api.put(`/api/v1/admin${path}`).set(user.auth).send(body);
const publicPage = (s: string, lang = 'en') =>
  api.get(`/api/v1/public/pages/${s}`).set('Accept-Language', lang);

async function upload(name = 'photo.png', content: Buffer = PNG, type = 'image/png') {
  return api
    .post('/api/v1/admin/cms/media')
    .set(editor.auth)
    .attach('file', content, { filename: name, contentType: type });
}
async function image(): Promise<string> {
  const res = await upload();
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
const section = (text: string, extra: object[] = []) => ({
  section_type: 'content',
  content: {
    heading: tr(text, `${text} (ny)`),
    blocks: [{ type: 'paragraph', text: tr(`${text} body`) }, ...extra],
  },
});
async function newPage(sections: object[] = [section('Welcome')]) {
  const s = slug();
  const res = await adminPost(editor, '/cms/pages', {
    slug: s,
    title: tr('About us', 'Za ife'),
    seo: { title: tr('About') },
    sections,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: s, body: res.body as Record<string, unknown> };
}

describe('access', () => {
  it('needs staff with the content permissions', async () => {
    expectError(
      await api.get('/api/v1/admin/cms/pages').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    expectError(await adminGet(linguist, '/cms/pages'), 403, 'PERMISSION_DENIED');
    const other = await staffWith(['finance:view']);
    for (const path of [
      '/cms/pages',
      '/cms/portfolio',
      '/cms/partners',
      '/cms/faqs',
      '/cms/team',
    ]) {
      expectError(await adminGet(other, path), 403, 'PERMISSION_DENIED');
      const ok = await adminGet(viewer, path);
      expect(ok.status, path).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
    }
    expectError(
      await adminPost(viewer, '/cms/pages', { slug: slug(), title: tr('x') }),
      403,
      'PERMISSION_DENIED',
    );
    const { id } = await newPage();
    expectError(await adminPost(writer, `/cms/pages/${id}/publish`), 403, 'PERMISSION_DENIED');
    expectError(await adminPost(writer, `/cms/pages/${id}/unpublish`), 403, 'PERMISSION_DENIED');
    expectError(
      await put(viewer, '/cms/stats', { stats: [{ key: 'x_1', value: 1 }] }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await api.get(`/api/v1/admin/cms/pages/${id}/preview`).set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await adminGet(viewer, '/cms/pages/not-a-uuid'), 400, 'VALIDATION_ERROR');
    expectError(await adminGet(viewer, `/cms/pages/${randomUUID()}`), 404, 'NOT_FOUND');
  });
});

describe('pages: draft, preview, publish', () => {
  it('the public sees only what was published; preview shows the draft, never cached', async () => {
    const fileId = await image();
    const page = await newPage([
      section('Welcome', [
        { type: 'image', file_id: fileId, alt: tr('Our team', 'Gulu lathu') },
        { type: 'button', text: tr('Get a quote'), href: '/quote' },
        { type: 'link', text: tr('Email us'), href: 'mailto:hello@example.test' },
      ]),
    ]);
    expect(page.body).toMatchObject({
      status: 'draft',
      has_unpublished_changes: true,
      published_version: null,
    });
    expect(page.body.missing_translations).toEqual(
      expect.arrayContaining(['seo.title', 'sections[0].blocks[0].text']),
    );
    expectError(await publicPage(page.slug), 404, 'NOT_FOUND');

    const preview = await adminGet(viewer, `/cms/pages/${page.id}/preview?device=mobile`).set(
      'Accept-Language',
      'ny',
    );
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.headers['cache-control']).toBe('no-store');
    expect(preview.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(preview.body).toMatchObject({ preview: true, device: 'mobile', status: 'draft' });
    expect(preview.body.page.title).toBe('Za ife');
    const blocks = preview.body.page.sections[0].content.blocks as {
      type: string;
      url?: string;
      alt?: string;
    }[];
    expect(blocks[1]).toMatchObject({ type: 'image', alt: 'Gulu lathu' });
    expect(blocks[1].url).toMatch(/^http/);
    expect(blocks[0]).toMatchObject({ type: 'paragraph', text: 'Welcome body' }); // English fallback

    const published = await adminPost(editor, `/cms/pages/${page.id}/publish`, {
      note: 'First version',
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body).toMatchObject({
      version_no: 1,
      page: { status: 'published', has_unpublished_changes: false },
    });
    expect(published.body.missing_translations).toContain('seo.title');
    const live = await publicPage(page.slug, 'ny');
    expect(live.status).toBe(200);
    expect(live.headers['cache-control']).toBe('public, max-age=300');
    expect(live.body.title).toBe('Za ife');
    expect(live.body.sections[0].content.blocks[1].url).toMatch(/^http/);
    expect(await auditCount(page.id, 'page.publish')).toBe(1);

    // Edit the draft: the public page stays as published until publish is called again.
    const sectionId = (page.body.sections as { id: string }[])[0].id;
    const edit = await adminPatch(editor, `/cms/sections/${sectionId}`, {
      content: { heading: tr('Changed heading'), blocks: [] },
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body.page.has_unpublished_changes).toBe(true);
    expect(
      (await adminPatch(editor, `/cms/pages/${page.id}`, { title: tr('New title') })).status,
    ).toBe(200);
    const stillOld = await publicPage(page.slug);
    expect(stillOld.body.title).toBe('About us');
    expect(stillOld.body.sections[0].content.heading).toBe('Welcome');
    expect((await adminGet(viewer, `/cms/pages/${page.id}/preview`)).body.page.title).toBe(
      'New title',
    );

    const second = await adminPost(editor, `/cms/pages/${page.id}/publish`, {});
    expect(second.body.version_no).toBe(2);
    const updated = await publicPage(page.slug);
    expect(updated.body.title).toBe('New title');
    expect(updated.body.sections[0].content.heading).toBe('Changed heading');

    const off = await adminPost(editor, `/cms/pages/${page.id}/unpublish`, { reason: 'Outdated' });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ changed: true, page: { status: 'archived' } });
    expectError(await publicPage(page.slug), 404, 'NOT_FOUND');
    expect((await adminPost(editor, `/cms/pages/${page.id}/unpublish`, {})).body.changed).toBe(
      false,
    );
    expect(await auditCount(page.id, 'page.unpublish')).toBe(1);
  });

  it('replaces sections in one go: reorder, hide, add and remove', async () => {
    const page = await newPage([section('One'), section('Two'), section('Three')]);
    const [one, two, three] = page.body.sections as { id: string }[];
    const res = await put(editor, `/cms/pages/${page.id}/sections`, {
      sections: [
        { id: three.id, ...section('Three'), is_visible: false },
        { id: one.id, ...section('One') },
        section('Four'),
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = res.body.sections as { id: string; sort_order: number; is_visible: boolean }[];
    expect(after).toHaveLength(3);
    expect(after.map((s) => s.id).slice(0, 2)).toEqual([three.id, one.id]);
    expect(after[0]).toMatchObject({ sort_order: 1, is_visible: false });
    expect(await prisma.page_sections.count({ where: { id: two.id } })).toBe(0);
    expect(await auditCount(page.id, 'page.sections_replace')).toBe(1);

    expectError(
      await put(editor, `/cms/pages/${page.id}/sections`, {
        sections: [{ id: randomUUID(), ...section('X') }],
      }),
      422,
      'UNKNOWN_SECTION',
    );
    expectError(
      await put(editor, `/cms/pages/${page.id}/sections`, {
        sections: [
          { id: one.id, ...section('A') },
          { id: one.id, ...section('B') },
        ],
      }),
      400,
      'VALIDATION_ERROR',
    );
    const huge = Array.from({ length: 30 }, () => ({
      section_type: 'content',
      content: {
        blocks: Array.from({ length: 2 }, () => ({
          type: 'paragraph',
          text: tr('x'.repeat(4900)),
        })),
      },
    }));
    expectError(
      await put(editor, `/cms/pages/${page.id}/sections`, { sections: huge }),
      413,
      'PAYLOAD_TOO_LARGE',
    );
  });
});

describe('safe content', () => {
  it('refuses HTML, unknown block types and unsafe links', async () => {
    const page = await newPage();
    const sectionId = (page.body.sections as { id: string }[])[0].id;
    const tryBlocks = (blocks: object[]) =>
      adminPatch(editor, `/cms/sections/${sectionId}`, { content: { blocks } });
    const bad: object[] = [
      { type: 'html', html: '<b>x</b>' },
      { type: 'paragraph', text: tr('<script>alert(1)</script>') },
      { type: 'paragraph', text: tr('Fine', '<img src=x onerror=alert(1)>') },
      { type: 'link', text: tr('x'), href: 'javascript:alert(1)' },
      { type: 'link', text: tr('x'), href: 'JAVASCRIPT:alert(1)' },
      { type: 'link', text: tr('x'), href: 'data:text/html;base64,PHNjcmlwdD4=' },
      { type: 'link', text: tr('x'), href: 'http://example.test' },
      { type: 'link', text: tr('x'), href: '//evil.example' },
      { type: 'button', text: tr('x'), href: 'vbscript:msgbox' },
      { type: 'paragraph', text: tr('x'), style: 'color:red' },
      { type: 'image', file_id: randomUUID() }, // no alt text
      { type: 'heading', level: 1, text: tr('x') },
    ];
    for (const block of bad) {
      const res = await tryBlocks([block]);
      expect(res.status, JSON.stringify(block)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const good = await tryBlocks([
      { type: 'paragraph', text: tr('2 < 3 and 5 > 4 is fine') },
      { type: 'link', text: tr('Call'), href: 'tel:+265991234567' },
      { type: 'link', text: tr('Top'), href: '#top' },
      { type: 'button', text: tr('Site'), href: 'https://example.test/path?a=1' },
      { type: 'list', items: [tr('One'), tr('Two')] },
    ]);
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    expectError(
      await adminPost(editor, '/cms/pages', {
        slug: slug(),
        title: tr('x'),
        body_html: '<p>x</p>',
      }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('slugs: lowercase, unique, not reserved; a published address change needs a reason', async () => {
    for (const s of ['admin', 'api', 'login', 'dashboard', 'About-Us', 'a b', 'x', 'naïve']) {
      const res = await adminPost(editor, '/cms/pages', { slug: s, title: tr('x') });
      expect(res.status, s).toBe(400);
    }
    const page = await newPage();
    expectError(
      await adminPost(editor, '/cms/pages', { slug: page.slug, title: tr('x') }),
      409,
      'SLUG_TAKEN',
    );
    // A draft may be renamed freely.
    const draftSlug = slug();
    expect((await adminPatch(editor, `/cms/pages/${page.id}`, { slug: draftSlug })).status).toBe(
      200,
    );
    await adminPost(editor, `/cms/pages/${page.id}/publish`, {});
    const newSlug = slug();
    expectError(
      await adminPatch(editor, `/cms/pages/${page.id}`, { slug: newSlug }),
      400,
      'VALIDATION_ERROR',
    );
    const moved = await adminPatch(editor, `/cms/pages/${page.id}`, {
      slug: newSlug,
      reason: 'Shorter address',
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: page.id, action: 'page.slug_change' },
      orderBy: { id: 'desc' },
    });
    expect(audit.after_data).toMatchObject({
      old_slug: draftSlug,
      slug: newSlug,
      reason: 'Shorter address',
    });
    expect((await publicPage(newSlug)).status).toBe(200);
    expectError(await publicPage(draftSlug), 404, 'NOT_FOUND');
  });
});

describe('media', () => {
  it('accepts png, jpg, webp and pdf only, checks content and size, stores under site/', async () => {
    const res = await upload();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'asset',
      mime_type: 'image/png',
      scan_status: 'pending',
    });
    const row = await prisma.files.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.storage_key.startsWith('site/')).toBe(true);
    expect(res.body.url).toMatch(/^http/);
    expect(JSON.stringify(res.body)).not.toContain(row.storage_key);
    expect(await auditCount(res.body.id, 'cms.media.upload')).toBe(1);

    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expectError(await upload('logo.svg', svg, 'image/svg+xml'), 415, 'UNSUPPORTED_FILE_TYPE');
    expectError(await upload('logo.png', svg, 'image/png'), 415, 'FILE_CONTENT_MISMATCH');
    expectError(await upload('doc.docx', PNG, 'application/msword'), 415, 'UNSUPPORTED_FILE_TYPE');
    const pdf = await upload(
      'brochure.pdf',
      Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(32)]),
      'application/pdf',
    );
    expect(pdf.status, JSON.stringify(pdf.body)).toBe(201);
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    expectError(await upload('big.png', big), 413, 'FILE_TOO_LARGE');
    expectError(
      await api.post('/api/v1/admin/cms/media').set(viewer.auth).attach('file', PNG, 'x.png'),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('content may only use website media that passed or awaits the virus check', async () => {
    const page = await newPage();
    const sectionId = (page.body.sections as { id: string }[])[0].id;
    const withImage = (fileId: string) =>
      adminPatch(editor, `/cms/sections/${sectionId}`, {
        content: { blocks: [{ type: 'image', file_id: fileId, alt: tr('A picture') }] },
      });
    const privateFile = await createFile('image/png'); // not under site/
    const res = expectError(await withImage(privateFile.id), 422, 'MEDIA_NOT_USABLE');
    expect(res.details).toEqual({
      files: [{ file_id: privateFile.id, reason: 'not_website_media' }],
    });
    const infected = await image();
    await prisma.files.update({ where: { id: infected }, data: { scan_status: 'infected' } });
    expect(
      (
        expectError(await withImage(infected), 422, 'MEDIA_NOT_USABLE').details as {
          files: { reason: string }[];
        }
      ).files[0].reason,
    ).toBe('failed_virus_check');
    expectError(await withImage(randomUUID()), 422, 'MEDIA_NOT_USABLE');
    expect((await withImage(await image())).status).toBe(200);
  });
});

describe('portfolio', () => {
  const item = () => ({
    slug: `study-${randomUUID().slice(0, 8)}`,
    title: tr('Radio drama subtitles', 'Mawu a pa wailesi'),
    summary: tr('Subtitles for 12 episodes'),
    client_name: 'Example Radio',
    year: 2026,
  });

  it('publishing needs the client consent; edits wait for publish; delete archives', async () => {
    const created = await adminPost(editor, '/cms/portfolio', item());
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;
    const pathSlug = created.body.slug as string;
    expect(created.body).toMatchObject({ status: 'draft', consent_status: 'pending' });
    expectError(await adminPost(editor, `/cms/portfolio/${id}/publish`), 422, 'CONSENT_REQUIRED');
    expectError(
      await adminPatch(editor, `/cms/portfolio/${id}`, { consent_status: 'approved' }),
      400,
      'VALIDATION_ERROR',
    );
    const consent = await adminPatch(editor, `/cms/portfolio/${id}`, {
      consent_status: 'approved',
      consent_note: 'Signed release form, 3 March 2026, filed under legal/2026',
    });
    expect(consent.status, JSON.stringify(consent.body)).toBe(200);
    const recorded = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: id, action: 'portfolio.consent' },
    });
    expect(recorded.actor_id).toBe(editor.id);
    expect(recorded.after_data).toMatchObject({
      consent_status: 'approved',
      recorded_by: editor.id,
    });

    expectError(await adminPost(writer, `/cms/portfolio/${id}/publish`), 403, 'PERMISSION_DENIED');
    const published = await adminPost(editor, `/cms/portfolio/${id}/publish`, {});
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body).toMatchObject({ version_no: 1, item: { status: 'published' } });
    const pub = () => api.get(`/api/v1/public/portfolio/${pathSlug}`);
    expect((await pub()).body.title).toBe('Radio drama subtitles');

    await adminPatch(editor, `/cms/portfolio/${id}`, { title: tr('Renamed study') });
    expect((await pub()).body.title).toBe('Radio drama subtitles');
    await adminPost(editor, `/cms/portfolio/${id}/publish`, {});
    expect((await pub()).body.title).toBe('Renamed study');

    const cover = await image();
    expectError(
      await adminPatch(editor, `/cms/portfolio/${id}`, { cover_file_id: cover }),
      400,
      'VALIDATION_ERROR',
    );
    const withCover = await adminPatch(editor, `/cms/portfolio/${id}`, {
      cover_file_id: cover,
      body: { blocks: [], cover_alt: tr('Studio microphone') },
    });
    expect(withCover.status, JSON.stringify(withCover.body)).toBe(200);
    expect(withCover.body.cover_url).toMatch(/^http/);

    const removed = await adminDelete(editor, `/cms/portfolio/${id}`);
    expect(removed.body).toMatchObject({ deleted: false, archived: true });
    expectError(await pub(), 404, 'NOT_FOUND');
    expect(await prisma.portfolio_items.count({ where: { id } })).toBe(1);

    const draft = await adminPost(editor, '/cms/portfolio', item());
    const gone = await adminDelete(editor, `/cms/portfolio/${draft.body.id}`);
    expect(gone.body).toMatchObject({ deleted: true });
    expect(await prisma.portfolio_items.count({ where: { id: draft.body.id } })).toBe(0);
    expectError(
      await adminPost(editor, '/cms/portfolio', { ...item(), service: 'no_such' }),
      422,
      'UNKNOWN_SERVICE',
    );
  });
});

describe('partners, testimonials, team', () => {
  it('testimonials and partners need consent to be visible; delete hides what was public', async () => {
    expectError(
      await adminPost(editor, '/cms/testimonials', {
        author_name: 'Thoko',
        quote: tr('Great'),
        is_visible: true,
      }),
      422,
      'CONSENT_REQUIRED',
    );
    const shown = await adminPost(editor, '/cms/testimonials', {
      author_name: 'Thoko',
      quote: tr('Great service', 'Ntchito yabwino'),
      is_visible: true,
      consent: { user_id: client.id, note: 'Email of 2 March 2026' },
    });
    expect(shown.status, JSON.stringify(shown.body)).toBe(201);
    expect(shown.body).toMatchObject({ has_consent: true, is_visible: true });
    const record = await prisma.consent_records.findUniqueOrThrow({
      where: { id: shown.body.consent_record_id },
    });
    expect(record).toMatchObject({
      user_id: client.id,
      consent_type: 'portfolio_use',
      granted: true,
    });
    const listed = await api.get('/api/v1/public/testimonials?page_size=100');
    expect((listed.body.results as { id: string }[]).map((t) => t.id)).toContain(shown.body.id);
    const staffConsent = await adminPost(editor, '/cms/testimonials', {
      author_name: 'X',
      quote: tr('x'),
      consent: { user_id: editor.id, note: 'not a client' },
    });
    expectError(staffConsent, 422, 'INVALID_CONSENT_USER');

    const hidden = await adminDelete(editor, `/cms/testimonials/${shown.body.id}`);
    expect(hidden.body).toMatchObject({ deleted: false, hidden: true });
    const after = await api.get('/api/v1/public/testimonials?page_size=100');
    expect((after.body.results as { id: string }[]).map((t) => t.id)).not.toContain(shown.body.id);

    expectError(
      await adminPost(editor, '/cms/partners', { name: 'Acme', is_visible: true }),
      422,
      'CONSENT_REQUIRED',
    );
    expectError(
      await adminPost(editor, '/cms/partners', { name: 'Acme', website_url: 'http://acme.test' }),
      400,
      'VALIDATION_ERROR',
    );
    const partner = await adminPost(editor, '/cms/partners', {
      name: 'Acme',
      website_url: 'https://acme.test',
      consent_recorded: true,
      consent_note: 'Partnership agreement section 4',
      is_visible: true,
    });
    expect(partner.status, JSON.stringify(partner.body)).toBe(201);
    expect(partner.body.consent_at).not.toBeNull();
    // Never shown: deleted for real.
    const draft = await adminPost(editor, '/cms/partners', { name: 'Draft Ltd' });
    expect((await adminDelete(editor, `/cms/partners/${draft.body.id}`)).body).toMatchObject({
      deleted: true,
    });
    // Shown once, then hidden by an edit: still kept on delete.
    const once = await adminPatch(editor, `/cms/partners/${partner.body.id}`, {
      is_visible: false,
    });
    expect(once.status).toBe(200);
    expect((await adminDelete(editor, `/cms/partners/${partner.body.id}`)).body).toMatchObject({
      hidden: true,
    });
    expect(await prisma.partners.count({ where: { id: partner.body.id } })).toBe(1);

    const member = await adminPost(editor, '/cms/team', {
      name: 'Chikondi',
      role_title: tr('Editor', 'Mkonzi'),
    });
    expect(member.status, JSON.stringify(member.body)).toBe(201);
    expect(member.body).toMatchObject({ is_public: false, missing_translations: [] });
    expect((await adminDelete(editor, `/cms/team/${member.body.id}`)).body).toMatchObject({
      deleted: true,
    });
  });
});

describe('reading and editing single items', () => {
  it('GET /cms/pages/{id} returns the draft page with its sections', async () => {
    const page = await newPage([section('Our services')]);
    const res = await adminGet(viewer, `/cms/pages/${page.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      id: page.id,
      slug: page.slug,
      status: 'draft',
      title: { en: 'About us', ny: 'Za ife' },
    });
    expect(res.body.sections).toHaveLength(1);
    expect(res.body.sections[0]).toMatchObject({ section_type: 'content' });
  });

  it('GET /cms/testimonials lists them; PATCH edits one and is audited', async () => {
    const created = await adminPost(editor, '/cms/testimonials', {
      author_name: 'Mphatso',
      author_role: 'Producer',
      quote: tr('Fast and accurate', 'Mwachangu komanso molondola'),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const list = await adminGet(viewer, '/cms/testimonials?page_size=100');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body).toMatchObject({ count: expect.any(Number), previous: null });
    expect((list.body.results as { id: string }[]).map((t) => t.id)).toContain(created.body.id);

    const audits = await auditCount(created.body.id, 'testimonial.update');
    const patched = await adminPatch(editor, `/cms/testimonials/${created.body.id}`, {
      rating: 5,
      organisation_name: '[DEMO] Lilongwe Media Ltd',
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({
      id: created.body.id,
      rating: 5,
      organisation_name: '[DEMO] Lilongwe Media Ltd',
      author_name: 'Mphatso',
    });
    expect(await auditCount(created.body.id, 'testimonial.update')).toBe(audits + 1);
  });

  it('PATCH /cms/team/{id} edits a team member', async () => {
    const member = await adminPost(editor, '/cms/team', {
      name: 'Tiwonge',
      role_title: tr('Translator', 'Womasulira'),
    });
    expect(member.status, JSON.stringify(member.body)).toBe(201);
    const patched = await adminPatch(editor, `/cms/team/${member.body.id}`, {
      role_title: tr('Lead translator', 'Mtsogoleri wa omasulira'),
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({
      id: member.body.id,
      name: 'Tiwonge',
      role_title: { en: 'Lead translator', ny: 'Mtsogoleri wa omasulira' },
    });
  });
});

describe('faqs and stats', () => {
  it('reorders exactly the FAQs of a category in one go', async () => {
    const category = `c${randomUUID().slice(0, 8).replace(/-/g, '')}`;
    const ids: string[] = [];
    for (const q of ['First?', 'Second?', 'Third?']) {
      const res = await adminPost(editor, '/cms/faqs', {
        category,
        question: tr(q),
        answer: tr('Yes.'),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.is_published).toBe(false);
      ids.push(res.body.id as string);
    }
    const [a, b, c] = ids as [string, string, string];
    const missing = expectError(
      await put(editor, '/cms/faqs/order', { category, ids: [c, a] }),
      422,
      'FAQ_SET_MISMATCH',
    );
    expect(missing.details).toEqual({ missing: [b], unknown: [] });
    const stranger = randomUUID();
    expect(
      expectError(
        await put(editor, '/cms/faqs/order', { category, ids: [c, b, a, stranger] }),
        422,
        'FAQ_SET_MISMATCH',
      ).details,
    ).toEqual({ missing: [], unknown: [stranger] });
    expectError(
      await put(editor, '/cms/faqs/order', { category, ids: [c, c, a, b] }),
      400,
      'VALIDATION_ERROR',
    );
    const ok = await put(editor, '/cms/faqs/order', { category, ids: [c, a, b] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(
      (ok.body.results as { id: string; sort_order: number }[]).map((f) => [f.id, f.sort_order]),
    ).toEqual([
      [c, 1],
      [a, 2],
      [b, 3],
    ]);
    expect(
      await prisma.audit_logs.count({ where: { action: 'faq.reorder', actor_id: editor.id } }),
    ).toBe(1);

    await adminPatch(editor, `/cms/faqs/${a}`, { is_published: true });
    expect((await adminDelete(editor, `/cms/faqs/${a}`)).body).toMatchObject({ hidden: true });
    expect((await adminDelete(editor, `/cms/faqs/${b}`)).body).toMatchObject({ deleted: true });
  });

  it('updates headline statistics; automatic ones are refused', async () => {
    const key = `stat_${randomUUID().slice(0, 6).replace(/-/g, '')}`;
    expectError(
      await put(editor, '/cms/stats', { stats: [{ key, value: 10 }] }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await put(editor, '/cms/stats', { stats: [{ key, label: tr('X'), value: -1 }] }),
      400,
      'VALIDATION_ERROR',
    );
    const res = await put(editor, '/cms/stats', {
      stats: [{ key, label: tr('Hours', 'Maola'), value: '1250.5' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(
      (res.body.results as { key: string; value: string }[]).find((s) => s.key === key)?.value,
    ).toBe('1250.50');
    const auto = `auto_${randomUUID().slice(0, 6).replace(/-/g, '')}`;
    await prisma.site_stats.create({
      data: { stat_key: auto, label: tr('Auto'), value_number: 1, is_automatic: true },
    });
    expectError(
      await put(editor, '/cms/stats', { stats: [{ key: auto, value: 5 }] }),
      409,
      'STAT_IS_AUTOMATIC',
    );
    const pub = await api.get('/api/v1/public/stats').set('Accept-Language', 'ny');
    expect(
      (pub.body.results as { key: string; label: string }[]).find((s) => s.key === key)?.label,
    ).toBe('Maola');
  });
});

describe('lists after content exists', () => {
  // The access test lists before anything is created; these record the item fields for the
  // API reference (docs/api-reference) whatever the test database held before.
  it('lists pages, portfolio, partners, FAQs and team members with their fields', async () => {
    // One item of each with every translated field in both languages, so the recorded shape
    // never depends on rows left by earlier runs.
    await newPage();
    const made = await Promise.all([
      adminPost(editor, '/cms/portfolio', {
        slug: `study-${randomUUID().slice(0, 8)}`,
        title: tr('Radio drama subtitles', 'Mawu a pa wailesi'),
        summary: tr('Subtitles for 12 episodes', 'Mawu a magawo 12'),
        body: { blocks: [], cover_alt: tr('Studio', 'Situdiyo') },
        client_name: 'Example Radio',
        year: 2026,
      }),
      adminPost(editor, '/cms/partners', { name: `Partner ${randomUUID().slice(0, 6)}` }),
      adminPost(editor, '/cms/faqs', {
        category: 'general',
        question: tr('How long?', 'Zitenga nthawi yayitali bwanji?'),
        answer: tr('Two days.', 'Masiku awiri.'),
      }),
      adminPost(editor, '/cms/team', {
        name: 'Chisomo',
        role_title: tr('Editor', 'Mkonzi'),
        bio: tr('Edits subtitles.', 'Amakonza mawu.'),
      }),
    ]);
    for (const res of made) expect(res.status, JSON.stringify(res.body)).toBe(201);
    for (const path of [
      '/cms/pages',
      '/cms/portfolio',
      '/cms/partners',
      '/cms/faqs',
      '/cms/team',
    ]) {
      const res = await adminGet(viewer, `${path}?page_size=5`);
      expect(res.status, path).toBe(200);
      expect((res.body.results as unknown[]).length, path).toBeGreaterThan(0);
    }
  });
});
