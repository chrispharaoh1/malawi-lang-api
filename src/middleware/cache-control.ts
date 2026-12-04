import type { RequestHandler } from 'express';

/** Cache lifetimes for public GET responses (seconds). */
export const CACHE_SECONDS = {
  /** Website content, catalogue and settings. */
  content: 300,
  /** Prices, turnaround multipliers and payment methods change more often. */
  pricing: 60,
} as const;

/**
 * Sets "Cache-Control: public, max-age=N" so browsers and the CDN can cache public GET
 * responses. Responses already vary by Accept-Language (set by the language middleware).
 * Error responses are not cached.
 */
export function cacheFor(seconds: number): RequestHandler {
  return (_req, res, next) => {
    res.setHeader('Cache-Control', `public, max-age=${seconds}`);
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      if (res.statusCode >= 400) res.setHeader('Cache-Control', 'no-store');
      return json(body);
    };
    next();
  };
}

/** For POSTs and personalised responses. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
