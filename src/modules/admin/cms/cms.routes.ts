import { Router } from 'express';
import { maxJsonBytes } from '../../../middleware/body-size.js';
import { noStore } from '../../../middleware/cache-control.js';
import { singleFileUpload } from '../../../middleware/file-upload.js';
import { contentWriteLimiter } from '../../../middleware/rate-limit.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminCmsController as c } from './cms.controller.js';
import {
  createFaqBody,
  createPageBody,
  createPartnerBody,
  createPortfolioBody,
  createTeamBody,
  createTestimonialBody,
  emptyBody,
  idParams,
  itemIdParams,
  listFaqsQuery,
  listPagesQuery,
  listPortfolioQuery,
  listTeamQuery,
  listVisibleQuery,
  pageIdParams,
  patchFaqBody,
  patchPageBody,
  patchPartnerBody,
  patchPortfolioBody,
  patchSectionBody,
  patchTeamBody,
  patchTestimonialBody,
  previewQuery,
  publishBody,
  putStatsBody,
  reorderFaqsBody,
  replaceSectionsBody,
  sectionIdParams,
  unpublishBody,
} from './cms.schema.js';
import { MEDIA_MAX_BYTES } from './cms.service.js';

/**
 * API_Endpoints.md "Admin > Website content (CMS)" (Phase 1). Mounted under /admin, after
 * authenticate and requireStaff. Responses are never cached (the public endpoints are).
 * TODO(phase-2): GET /admin/cms/pages/{pageId}/versions, POST /admin/cms/versions/{versionId}/restore,
 * and the blog (GET, POST /admin/cms/blog, PATCH, POST .../publish, DELETE /admin/cms/blog/{postId}).
 */
export const adminCmsRouter = Router();

const VIEW = requirePermission('content:view');
const EDIT = requirePermission('content:edit');
const PUBLISH = requirePermission('content:publish');
/** Page bodies with sections may be large, but never more than this. */
const PAGE_BODY = maxJsonBytes(256 * 1024);
const ITEM_BODY = maxJsonBytes(64 * 1024);
const write = [contentWriteLimiter];

adminCmsRouter.use('/cms', noStore);

/* Pages */
adminCmsRouter.get('/cms/pages', VIEW, validate({ query: listPagesQuery }), c.listPages);
adminCmsRouter.post(
  '/cms/pages',
  EDIT,
  write,
  PAGE_BODY,
  validate({ body: createPageBody }),
  c.createPage,
);
adminCmsRouter.get('/cms/pages/:pageId', VIEW, validate({ params: pageIdParams }), c.getPage);
adminCmsRouter.patch(
  '/cms/pages/:pageId',
  EDIT,
  write,
  ITEM_BODY,
  validate({ params: pageIdParams, body: patchPageBody }),
  c.updatePage,
);
adminCmsRouter.put(
  '/cms/pages/:pageId/sections',
  EDIT,
  write,
  PAGE_BODY,
  validate({ params: pageIdParams, body: replaceSectionsBody }),
  c.replaceSections,
);
adminCmsRouter.patch(
  '/cms/sections/:sectionId',
  EDIT,
  write,
  PAGE_BODY,
  validate({ params: sectionIdParams, body: patchSectionBody }),
  c.updateSection,
);
adminCmsRouter.post(
  '/cms/pages/:pageId/publish',
  PUBLISH,
  write,
  validate({ params: pageIdParams, body: publishBody }),
  c.publishPage,
);
adminCmsRouter.post(
  '/cms/pages/:pageId/unpublish',
  PUBLISH,
  write,
  validate({ params: pageIdParams, body: unpublishBody }),
  c.unpublishPage,
);
// TODO(phase-2): GET /cms/pages/:pageId/versions and POST /cms/versions/:versionId/restore.
adminCmsRouter.get(
  '/cms/pages/:pageId/preview',
  VIEW,
  validate({ params: pageIdParams, query: previewQuery }),
  c.previewPage,
);
// Multipart/form-data, the file in the field "file": png, jpg, webp (5 MB) or pdf (10 MB).
adminCmsRouter.post(
  '/cms/media',
  EDIT,
  write,
  singleFileUpload({ maxBytes: MEDIA_MAX_BYTES }),
  validate({ body: emptyBody }),
  c.uploadMedia,
);

/* Portfolio */
adminCmsRouter.get(
  '/cms/portfolio',
  VIEW,
  validate({ query: listPortfolioQuery }),
  c.listPortfolio,
);
adminCmsRouter.post(
  '/cms/portfolio',
  EDIT,
  write,
  PAGE_BODY,
  validate({ body: createPortfolioBody }),
  c.createPortfolio,
);
adminCmsRouter.patch(
  '/cms/portfolio/:itemId',
  EDIT,
  write,
  PAGE_BODY,
  validate({ params: itemIdParams, body: patchPortfolioBody }),
  c.updatePortfolio,
);
adminCmsRouter.post(
  '/cms/portfolio/:itemId/publish',
  PUBLISH,
  write,
  validate({ params: itemIdParams, body: publishBody }),
  c.publishPortfolio,
);
adminCmsRouter.delete(
  '/cms/portfolio/:itemId',
  EDIT,
  write,
  validate({ params: itemIdParams }),
  c.deletePortfolio,
);

/* Partners, testimonials, team */
const crud = (
  path: string,
  schemas: {
    list: typeof listVisibleQuery | typeof listTeamQuery;
    create: Parameters<typeof validate>[0]['body'];
    patch: Parameters<typeof validate>[0]['body'];
  },
  handlers: {
    list: typeof c.listPartners;
    create: typeof c.createPartner;
    update: typeof c.updatePartner;
    remove: typeof c.deletePartner;
  },
) => {
  adminCmsRouter.get(path, VIEW, validate({ query: schemas.list }), handlers.list);
  adminCmsRouter.post(
    path,
    EDIT,
    write,
    ITEM_BODY,
    validate({ body: schemas.create }),
    handlers.create,
  );
  adminCmsRouter.patch(
    `${path}/:id`,
    EDIT,
    write,
    ITEM_BODY,
    validate({ params: idParams, body: schemas.patch }),
    handlers.update,
  );
  adminCmsRouter.delete(
    `${path}/:id`,
    EDIT,
    write,
    validate({ params: idParams }),
    handlers.remove,
  );
};
crud(
  '/cms/partners',
  { list: listVisibleQuery, create: createPartnerBody, patch: patchPartnerBody },
  {
    list: c.listPartners,
    create: c.createPartner,
    update: c.updatePartner,
    remove: c.deletePartner,
  },
);
crud(
  '/cms/testimonials',
  { list: listVisibleQuery, create: createTestimonialBody, patch: patchTestimonialBody },
  {
    list: c.listTestimonials,
    create: c.createTestimonial,
    update: c.updateTestimonial,
    remove: c.deleteTestimonial,
  },
);

/* FAQs: /faqs/order before /faqs/:id */
adminCmsRouter.get('/cms/faqs', VIEW, validate({ query: listFaqsQuery }), c.listFaqs);
adminCmsRouter.post(
  '/cms/faqs',
  EDIT,
  write,
  ITEM_BODY,
  validate({ body: createFaqBody }),
  c.createFaq,
);
adminCmsRouter.put(
  '/cms/faqs/order',
  EDIT,
  write,
  ITEM_BODY,
  validate({ body: reorderFaqsBody }),
  c.reorderFaqs,
);
adminCmsRouter.patch(
  '/cms/faqs/:id',
  EDIT,
  write,
  ITEM_BODY,
  validate({ params: idParams, body: patchFaqBody }),
  c.updateFaq,
);
adminCmsRouter.delete('/cms/faqs/:id', EDIT, write, validate({ params: idParams }), c.deleteFaq);

// TODO(phase-2): blog posts (GET, POST /cms/blog; PATCH, DELETE /cms/blog/:postId; publish).

crud(
  '/cms/team',
  { list: listTeamQuery, create: createTeamBody, patch: patchTeamBody },
  {
    list: c.listTeam,
    create: c.createTeamMember,
    update: c.updateTeamMember,
    remove: c.deleteTeamMember,
  },
);

/* Headline statistics */
adminCmsRouter.put(
  '/cms/stats',
  EDIT,
  write,
  ITEM_BODY,
  validate({ body: putStatsBody }),
  c.putStats,
);
