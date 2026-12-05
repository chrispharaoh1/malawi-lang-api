import { Router } from 'express';
import { noStore } from '../../../middleware/cache-control.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { estimateBody } from '../../public/public.schema.js';
import { adminPricingController as c } from './pricing.controller.js';
import {
  createExchangeRateBody,
  createModifierBody,
  createPriceRuleBody,
  createTurnaroundBody,
  idParams,
  languageIdParams,
  listCatalogueQuery,
  listExchangeRatesQuery,
  listModifiersQuery,
  listPriceRulesQuery,
  listTurnaroundQuery,
  patchLanguageBody,
  patchModifierBody,
  patchPriceRuleBody,
  patchServiceBody,
  patchTurnaroundBody,
  replaceServiceLanguagesBody,
  ruleIdParams,
  serviceIdParams,
} from './pricing.schema.js';

/**
 * API_Endpoints.md "Admin > Pricing, services and languages" (Phase 1). Mounted under /admin,
 * after authenticate and requireStaff.
 * TODO(phase-2): POST /services, PUT /services/{id}/options-schema, POST /languages,
 * tax rates, promo codes and bundles.
 */
export const adminPricingRouter = Router();

const VIEW = requirePermission('pricing:view');
const EDIT = requirePermission('pricing:edit');

adminPricingRouter.use(
  [
    '/services',
    '/languages',
    '/turnaround-options',
    '/price-rules',
    '/price-modifiers',
    '/pricing',
    '/exchange-rates',
  ],
  noStore,
);

adminPricingRouter.get('/services', VIEW, validate({ query: listCatalogueQuery }), c.listServices);
adminPricingRouter.patch(
  '/services/:serviceId',
  EDIT,
  validate({ params: serviceIdParams, body: patchServiceBody }),
  c.updateService,
);
adminPricingRouter.put(
  '/services/:serviceId/languages',
  EDIT,
  validate({ params: serviceIdParams, body: replaceServiceLanguagesBody }),
  c.replaceServiceLanguages,
);

adminPricingRouter.get(
  '/languages',
  VIEW,
  validate({ query: listCatalogueQuery }),
  c.listLanguages,
);
adminPricingRouter.patch(
  '/languages/:languageId',
  EDIT,
  validate({ params: languageIdParams, body: patchLanguageBody }),
  c.updateLanguage,
);

adminPricingRouter.get(
  '/turnaround-options',
  VIEW,
  validate({ query: listTurnaroundQuery }),
  c.listTurnarounds,
);
adminPricingRouter.post(
  '/turnaround-options',
  EDIT,
  validate({ body: createTurnaroundBody }),
  c.createTurnaround,
);
adminPricingRouter.patch(
  '/turnaround-options/:id',
  EDIT,
  validate({ params: idParams, body: patchTurnaroundBody }),
  c.updateTurnaround,
);

adminPricingRouter.get('/price-rules', VIEW, validate({ query: listPriceRulesQuery }), c.listRules);
adminPricingRouter.post(
  '/price-rules',
  EDIT,
  validate({ body: createPriceRuleBody }),
  c.createRule,
);
adminPricingRouter.patch(
  '/price-rules/:ruleId',
  EDIT,
  validate({ params: ruleIdParams, body: patchPriceRuleBody }),
  c.updateRule,
);
adminPricingRouter.delete(
  '/price-rules/:ruleId',
  EDIT,
  validate({ params: ruleIdParams }),
  c.deactivateRule,
);

adminPricingRouter.get(
  '/price-modifiers',
  VIEW,
  validate({ query: listModifiersQuery }),
  c.listModifiers,
);
adminPricingRouter.post(
  '/price-modifiers',
  EDIT,
  validate({ body: createModifierBody }),
  c.createModifier,
);
adminPricingRouter.patch(
  '/price-modifiers/:id',
  EDIT,
  validate({ params: idParams, body: patchModifierBody }),
  c.updateModifier,
);

// Same body schema and the same service function as POST /public/estimates.
adminPricingRouter.post('/pricing/test', VIEW, validate({ body: estimateBody }), c.test);

adminPricingRouter.get(
  '/exchange-rates',
  VIEW,
  validate({ query: listExchangeRatesQuery }),
  c.listRates,
);
adminPricingRouter.post(
  '/exchange-rates',
  EDIT,
  validate({ body: createExchangeRateBody }),
  c.createRate,
);
