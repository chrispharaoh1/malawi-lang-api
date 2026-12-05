import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import type { EstimateBody } from '../../public/public.schema.js';
import type {
  CreateExchangeRateBody,
  CreateModifierBody,
  CreatePriceRuleBody,
  CreateTurnaroundBody,
  ListCatalogueQuery,
  ListExchangeRatesQuery,
  ListModifiersQuery,
  ListPriceRulesQuery,
  ListTurnaroundQuery,
  PatchLanguageBody,
  PatchModifierBody,
  PatchPriceRuleBody,
  PatchServiceBody,
  PatchTurnaroundBody,
  ReplaceServiceLanguagesBody,
} from './pricing.schema.js';
import { adminPricingService as service } from './pricing.service.js';

const params = (req: Request) =>
  req.params as { serviceId: string; languageId: string; id: string; ruleId: string };
const query = <T>(req: Request) => req.query as unknown as T;

export const adminPricingController = {
  listServices: (async (req, res) => {
    res.json(await service.listServices(query<ListCatalogueQuery>(req)));
  }) satisfies RequestHandler,
  updateService: (async (req, res) => {
    res.json(
      await service.updateService(
        params(req).serviceId,
        req.body as PatchServiceBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  replaceServiceLanguages: (async (req, res) => {
    res.json(
      await service.replaceServiceLanguages(
        params(req).serviceId,
        req.body as ReplaceServiceLanguagesBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  listLanguages: (async (req, res) => {
    res.json(await service.listLanguages(query<ListCatalogueQuery>(req)));
  }) satisfies RequestHandler,
  updateLanguage: (async (req, res) => {
    res.json(
      await service.updateLanguage(
        params(req).languageId,
        req.body as PatchLanguageBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  listTurnarounds: (async (req, res) => {
    res.json(await service.listTurnarounds(query<ListTurnaroundQuery>(req)));
  }) satisfies RequestHandler,
  createTurnaround: (async (req, res) => {
    res
      .status(201)
      .json(await service.createTurnaround(req.body as CreateTurnaroundBody, auditContext(req)));
  }) satisfies RequestHandler,
  updateTurnaround: (async (req, res) => {
    res.json(
      await service.updateTurnaround(
        params(req).id,
        req.body as PatchTurnaroundBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  listRules: (async (req, res) => {
    res.json(await service.listRules(query<ListPriceRulesQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,
  createRule: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.createRule(
          requireUser(req),
          req.body as CreatePriceRuleBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
  updateRule: (async (req, res) => {
    res.json(
      await service.updateRule(
        params(req).ruleId,
        req.body as PatchPriceRuleBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  deactivateRule: (async (req, res) => {
    res.json(await service.deactivateRule(params(req).ruleId, auditContext(req)));
  }) satisfies RequestHandler,

  listModifiers: (async (req, res) => {
    res.json(await service.listModifiers(query<ListModifiersQuery>(req)));
  }) satisfies RequestHandler,
  createModifier: (async (req, res) => {
    res
      .status(201)
      .json(await service.createModifier(req.body as CreateModifierBody, auditContext(req)));
  }) satisfies RequestHandler,
  updateModifier: (async (req, res) => {
    res.json(
      await service.updateModifier(
        params(req).id,
        req.body as PatchModifierBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  test: (async (req, res) => {
    res.json(await service.test(req.body as EstimateBody));
  }) satisfies RequestHandler,

  listRates: (async (req, res) => {
    res.json(await service.listRates(query<ListExchangeRatesQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,
  createRate: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.createRate(
          requireUser(req),
          req.body as CreateExchangeRateBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
};
