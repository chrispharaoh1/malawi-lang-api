import type { Request, RequestHandler } from 'express';
import { maintenanceModeService } from '../../services/maintenance-mode.service.js';
import { publicService } from './public.service.js';
import type {
  CastingRequestBody,
  ContactBody,
  EstimateBody,
  FaqsQuery,
  ListQuery,
  PaymentMethodsQuery,
  PortfolioQuery,
  PricingQuery,
  QuoteRequestBody,
  StatusLabelsQuery,
  TurnaroundQuery,
  VoiceAuditionBody,
  VoicesQuery,
} from './public.schema.js';

const query = <T>(req: Request) => req.query as unknown as T;
const param = (req: Request, name: string) => (req.params as Record<string, string>)[name];

export const publicController = {
  /* ---- Catalogue and pricing ---- */
  services: (async (req, res) => {
    res.json(
      await publicService.listServices(query<ListQuery>(req), req.originalUrl, req.language),
    );
  }) satisfies RequestHandler,

  service: (async (req, res) => {
    res.json(await publicService.getService(param(req, 'code'), req.language));
  }) satisfies RequestHandler,

  languages: (async (req, res) => {
    res.json(await publicService.listLanguages(query<ListQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,

  turnarounds: (async (req, res) => {
    res.json(await publicService.listTurnarounds(query<TurnaroundQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,

  pricing: (async (req, res) => {
    res.json(await publicService.pricing(query<PricingQuery>(req).currency));
  }) satisfies RequestHandler,

  estimate: (async (req, res) => {
    res.json(await publicService.estimate(req.body as EstimateBody));
  }) satisfies RequestHandler,

  paymentMethods: (async (req, res) => {
    res.json(
      await publicService.paymentMethods(req.language, query<PaymentMethodsQuery>(req).currency),
    );
  }) satisfies RequestHandler,

  statusLabels: ((req, res) => {
    res.json(
      publicService.statusLabels(req.language, query<StatusLabelsQuery>(req).entity_type),
    );
  }) satisfies RequestHandler,

  config: (async (_req, res) => {
    res.json(await publicService.config());
  }) satisfies RequestHandler,

  /** Open during maintenance; never cached. */
  maintenance: (async (_req, res) => {
    res.json(await maintenanceModeService.publicStatus());
  }) satisfies RequestHandler,

  /* ---- Content ---- */
  page: (async (req, res) => {
    res.json(await publicService.getPage(param(req, 'slug'), req.language));
  }) satisfies RequestHandler,

  portfolio: (async (req, res) => {
    res.json(
      await publicService.listPortfolio(query<PortfolioQuery>(req), req.originalUrl, req.language),
    );
  }) satisfies RequestHandler,

  portfolioItem: (async (req, res) => {
    res.json(await publicService.getPortfolioItem(param(req, 'slug'), req.language));
  }) satisfies RequestHandler,

  voices: (async (req, res) => {
    res.json(await publicService.listVoices(query<VoicesQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,

  voice: (async (req, res) => {
    res.json(await publicService.getVoice(param(req, 'id')));
  }) satisfies RequestHandler,

  partners: (async (req, res) => {
    res.json(await publicService.listPartners(query<ListQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,

  testimonials: (async (req, res) => {
    res.json(
      await publicService.listTestimonials(query<ListQuery>(req), req.originalUrl, req.language),
    );
  }) satisfies RequestHandler,

  team: (async (req, res) => {
    res.json(await publicService.listTeam(query<ListQuery>(req), req.originalUrl, req.language));
  }) satisfies RequestHandler,

  stats: (async (req, res) => {
    res.json(await publicService.listStats(req.language));
  }) satisfies RequestHandler,

  faqs: (async (req, res) => {
    res.json(await publicService.listFaqs(query<FaqsQuery>(req), req.originalUrl, req.language));
  }) satisfies RequestHandler,

  legal: (async (req, res) => {
    res.json(await publicService.getLegal(param(req, 'type')));
  }) satisfies RequestHandler,

  /* ---- Forms ---- */
  enquiry: (async (req, res) => {
    res.status(201).json(await publicService.submitContact(req.body as ContactBody));
  }) satisfies RequestHandler,

  quoteRequest: (async (req, res) => {
    res.status(201).json(await publicService.submitQuoteRequest(req.body as QuoteRequestBody));
  }) satisfies RequestHandler,

  voiceAudition: (async (req, res) => {
    res.status(201).json(await publicService.submitVoiceAudition(req.body as VoiceAuditionBody));
  }) satisfies RequestHandler,

  upload: (async (req, res) => {
    res.status(201).json(await publicService.uploadPublicAttachment(req.file!));
  }) satisfies RequestHandler,

  castingRequest: (async (req, res) => {
    res.status(201).json(await publicService.submitCastingRequest(req.body as CastingRequestBody));
  }) satisfies RequestHandler,
};
