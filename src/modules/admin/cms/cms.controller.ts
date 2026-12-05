import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import type { ReceivedFile } from '../../../services/small-file.service.js';
import { adminCmsItemsService as items } from './cms.items.service.js';
import type {
  CreateFaqBody,
  CreatePageBody,
  CreatePartnerBody,
  CreatePortfolioBody,
  CreateTeamBody,
  CreateTestimonialBody,
  ListFaqsQuery,
  ListPagesQuery,
  ListPortfolioQuery,
  ListTeamQuery,
  ListVisibleQuery,
  PatchFaqBody,
  PatchPageBody,
  PatchPartnerBody,
  PatchPortfolioBody,
  PatchSectionBody,
  PatchTeamBody,
  PatchTestimonialBody,
  PreviewQuery,
  PublishBody,
  PutStatsBody,
  ReorderFaqsBody,
  ReplaceSectionsBody,
  UnpublishBody,
} from './cms.schema.js';
import { adminCmsService as pages } from './cms.service.js';

type Params = { pageId: string; sectionId: string; itemId: string; id: string };
const p = (req: Request) => req.params as Params;
const query = <T>(req: Request) => req.query as unknown as T;
const body = <T>(req: Request) => req.body as T;
const handler = (fn: RequestHandler) => fn;

export const adminCmsController = {
  /* Pages */
  listPages: handler(async (req, res) => {
    res.json(await pages.listPages(query<ListPagesQuery>(req), req.originalUrl));
  }),
  createPage: handler(async (req, res) => {
    res
      .status(201)
      .json(await pages.createPage(requireUser(req), body<CreatePageBody>(req), auditContext(req)));
  }),
  getPage: handler(async (req, res) => {
    res.json(await pages.getPage(p(req).pageId));
  }),
  updatePage: handler(async (req, res) => {
    res.json(
      await pages.updatePage(
        requireUser(req),
        p(req).pageId,
        body<PatchPageBody>(req),
        auditContext(req),
      ),
    );
  }),
  replaceSections: handler(async (req, res) => {
    res.json(
      await pages.replaceSections(
        requireUser(req),
        p(req).pageId,
        body<ReplaceSectionsBody>(req),
        auditContext(req),
      ),
    );
  }),
  updateSection: handler(async (req, res) => {
    res.json(
      await pages.updateSection(
        requireUser(req),
        p(req).sectionId,
        body<PatchSectionBody>(req),
        auditContext(req),
      ),
    );
  }),
  publishPage: handler(async (req, res) => {
    res.json(
      await pages.publishPage(
        requireUser(req),
        p(req).pageId,
        body<PublishBody>(req),
        auditContext(req),
      ),
    );
  }),
  unpublishPage: handler(async (req, res) => {
    res.json(
      await pages.unpublishPage(
        requireUser(req),
        p(req).pageId,
        body<UnpublishBody>(req),
        auditContext(req),
      ),
    );
  }),
  previewPage: handler(async (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.json(await pages.previewPage(p(req).pageId, query<PreviewQuery>(req), req.language));
  }),
  uploadMedia: handler(async (req, res) => {
    res
      .status(201)
      .json(await pages.uploadMedia(requireUser(req), req.file as ReceivedFile, auditContext(req)));
  }),

  /* Portfolio */
  listPortfolio: handler(async (req, res) => {
    res.json(await items.listPortfolio(query<ListPortfolioQuery>(req), req.originalUrl));
  }),
  createPortfolio: handler(async (req, res) => {
    res
      .status(201)
      .json(
        await items.createPortfolio(
          requireUser(req),
          body<CreatePortfolioBody>(req),
          auditContext(req),
        ),
      );
  }),
  updatePortfolio: handler(async (req, res) => {
    res.json(
      await items.updatePortfolio(
        requireUser(req),
        p(req).itemId,
        body<PatchPortfolioBody>(req),
        auditContext(req),
      ),
    );
  }),
  publishPortfolio: handler(async (req, res) => {
    res.json(
      await items.publishPortfolio(
        requireUser(req),
        p(req).itemId,
        body<PublishBody>(req),
        auditContext(req),
      ),
    );
  }),
  deletePortfolio: handler(async (req, res) => {
    res.json(await items.deletePortfolio(p(req).itemId, auditContext(req)));
  }),

  /* Partners */
  listPartners: handler(async (req, res) => {
    res.json(await items.listPartners(query<ListVisibleQuery>(req), req.originalUrl));
  }),
  createPartner: handler(async (req, res) => {
    res
      .status(201)
      .json(
        await items.savePartner(
          requireUser(req),
          null,
          body<CreatePartnerBody>(req),
          auditContext(req),
        ),
      );
  }),
  updatePartner: handler(async (req, res) => {
    res.json(
      await items.savePartner(
        requireUser(req),
        p(req).id,
        body<PatchPartnerBody>(req),
        auditContext(req),
      ),
    );
  }),
  deletePartner: handler(async (req, res) => {
    res.json(await items.deletePartner(p(req).id, auditContext(req)));
  }),

  /* Testimonials */
  listTestimonials: handler(async (req, res) => {
    res.json(await items.listTestimonials(query<ListVisibleQuery>(req), req.originalUrl));
  }),
  createTestimonial: handler(async (req, res) => {
    res
      .status(201)
      .json(
        await items.saveTestimonial(
          requireUser(req),
          null,
          body<CreateTestimonialBody>(req),
          auditContext(req),
        ),
      );
  }),
  updateTestimonial: handler(async (req, res) => {
    res.json(
      await items.saveTestimonial(
        requireUser(req),
        p(req).id,
        body<PatchTestimonialBody>(req),
        auditContext(req),
      ),
    );
  }),
  deleteTestimonial: handler(async (req, res) => {
    res.json(await items.deleteTestimonial(p(req).id, auditContext(req)));
  }),

  /* Team */
  listTeam: handler(async (req, res) => {
    res.json(await items.listTeam(query<ListTeamQuery>(req), req.originalUrl));
  }),
  createTeamMember: handler(async (req, res) => {
    res
      .status(201)
      .json(await items.saveTeamMember(null, body<CreateTeamBody>(req), auditContext(req)));
  }),
  updateTeamMember: handler(async (req, res) => {
    res.json(await items.saveTeamMember(p(req).id, body<PatchTeamBody>(req), auditContext(req)));
  }),
  deleteTeamMember: handler(async (req, res) => {
    res.json(await items.deleteTeamMember(p(req).id, auditContext(req)));
  }),

  /* FAQs */
  listFaqs: handler(async (req, res) => {
    res.json(await items.listFaqs(query<ListFaqsQuery>(req), req.originalUrl));
  }),
  createFaq: handler(async (req, res) => {
    res.status(201).json(await items.saveFaq(null, body<CreateFaqBody>(req), auditContext(req)));
  }),
  updateFaq: handler(async (req, res) => {
    res.json(await items.saveFaq(p(req).id, body<PatchFaqBody>(req), auditContext(req)));
  }),
  reorderFaqs: handler(async (req, res) => {
    res.json(await items.reorderFaqs(body<ReorderFaqsBody>(req), auditContext(req)));
  }),
  deleteFaq: handler(async (req, res) => {
    res.json(await items.deleteFaq(p(req).id, auditContext(req)));
  }),

  /* Stats */
  putStats: handler(async (req, res) => {
    res.json(await items.putStats(body<PutStatsBody>(req), auditContext(req)));
  }),
};
