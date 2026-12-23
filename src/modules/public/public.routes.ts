import { Router, type RequestHandler } from 'express';
import type { z } from 'zod';
import { CACHE_SECONDS, cacheFor, noStore } from '../../middleware/cache-control.js';
import { verifyCaptcha } from '../../middleware/captcha.js';
import { honeypot } from '../../middleware/honeypot.js';
import { env } from '../../config/env.js';
import { singleFileUpload } from '../../middleware/file-upload.js';
import { publicFormLimiter, publicUploadLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { publicController as c } from './public.controller.js';
import {
  castingRequestBody,
  codeParams,
  contactBody,
  estimateBody,
  faqsQuery,
  idParams,
  legalParams,
  listQuery,
  paymentMethodsQuery,
  portfolioQuery,
  pricingQuery,
  publicUploadFields,
  quoteRequestBody,
  slugParams,
  statusLabelsQuery,
  turnaroundQuery,
  voiceAuditionBody,
  voicesQuery,
} from './public.schema.js';

/** API_Endpoints.md "Public Website" (Phase 1). Mounted at /api/v1/public. No sign-in. */
export const publicRouter = Router();

const content = cacheFor(CACHE_SECONDS.content);
const pricing = cacheFor(CACHE_SECONDS.pricing);

/* ---- Catalogue and pricing ---- */
publicRouter.get('/services', content, validate({ query: listQuery }), c.services);
publicRouter.get('/services/:code', content, validate({ params: codeParams }), c.service);
publicRouter.get('/languages', content, validate({ query: listQuery }), c.languages);
publicRouter.get(
  '/turnaround-options',
  pricing,
  validate({ query: turnaroundQuery }),
  c.turnarounds,
);
publicRouter.get('/pricing', pricing, validate({ query: pricingQuery }), c.pricing);
publicRouter.post('/estimates', noStore, validate({ body: estimateBody }), c.estimate);
publicRouter.get(
  '/payment-methods',
  pricing,
  validate({ query: paymentMethodsQuery }),
  c.paymentMethods,
);
publicRouter.get('/config', content, c.config);
// Maintenance status: polled by the website, so cheap and never cached.
publicRouter.get('/maintenance', noStore, c.maintenance);
publicRouter.get('/status-labels', content, validate({ query: statusLabelsQuery }), c.statusLabels);

/* ---- Showcase content ---- */
publicRouter.get('/pages/:slug', content, validate({ params: slugParams }), c.page);
publicRouter.get('/portfolio', content, validate({ query: portfolioQuery }), c.portfolio);
publicRouter.get('/portfolio/:slug', content, validate({ params: slugParams }), c.portfolioItem);
publicRouter.get('/voices', content, validate({ query: voicesQuery }), c.voices);
publicRouter.get('/voices/:id', content, validate({ params: idParams }), c.voice);
publicRouter.get('/partners', content, validate({ query: listQuery }), c.partners);
publicRouter.get('/testimonials', content, validate({ query: listQuery }), c.testimonials);
publicRouter.get('/team', content, validate({ query: listQuery }), c.team);
publicRouter.get('/stats', content, c.stats);
publicRouter.get('/faqs', content, validate({ query: faqsQuery }), c.faqs);
publicRouter.get('/legal/:type', content, validate({ params: legalParams }), c.legal);
// TODO(phase-2): GET /blog, GET /blog/:slug, GET /search.

/* ---- Forms: rate limit, validate, honeypot, CAPTCHA, save ---- */
function form(path: string, schema: z.ZodType, enquiryType: string, handler: RequestHandler) {
  publicRouter.post(
    path,
    noStore,
    publicFormLimiter,
    validate({ body: schema }),
    honeypot({ enquiryType }),
    verifyCaptcha(),
    handler,
  );
}
form('/enquiries', contactBody, 'contact', c.enquiry);
form('/quote-requests', quoteRequestBody, 'quote', c.quoteRequest);
form('/voice-auditions', voiceAuditionBody, 'voice_audition', c.voiceAudition);
form('/casting-requests', castingRequestBody, 'casting', c.castingRequest);

/* ---- Small attachment for the forms (multipart/form-data, field "file") ---- */
publicRouter.post(
  '/uploads',
  noStore,
  publicUploadLimiter,
  singleFileUpload({ maxBytes: env.PUBLIC_UPLOAD_MAX_MB * 1024 * 1024 }),
  validate({ body: publicUploadFields }),
  verifyCaptcha(),
  c.upload,
);

// TODO(phase-2): POST /join-requests, /newsletter/subscribe, /newsletter/unsubscribe.
