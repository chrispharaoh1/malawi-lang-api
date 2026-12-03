import type { RequestHandler } from 'express';

export const SUPPORTED_LANGUAGES = ['en', 'ny'] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];
export const DEFAULT_LANGUAGE: Language = 'en';

const isSupported = (value: string): value is Language =>
  (SUPPORTED_LANGUAGES as readonly string[]).includes(value);

/** Picks en or ny from an Accept-Language header, honouring q-values. Defaults to en. */
export function parseAcceptLanguage(header: string | undefined): Language {
  if (!header) return DEFAULT_LANGUAGE;

  const preferences = header
    .split(',')
    .map((part) => {
      const [tag = '', ...params] = part.trim().split(';');
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const quality = qParam ? Number(qParam.slice(2)) : 1;
      return { language: tag.trim().toLowerCase().split('-')[0] ?? '', quality };
    })
    .filter((p) => Number.isFinite(p.quality) && p.quality > 0)
    .sort((a, b) => b.quality - a.quality);

  for (const { language } of preferences) {
    if (isSupported(language)) return language;
  }
  return DEFAULT_LANGUAGE;
}

export const language: RequestHandler = (req, res, next) => {
  req.language = parseAcceptLanguage(req.get('Accept-Language'));
  res.setHeader('Content-Language', req.language);
  res.vary('Accept-Language');
  next();
};
