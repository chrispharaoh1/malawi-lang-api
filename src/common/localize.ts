import { DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES, type Language } from '../middleware/language.js';

/*
 * Website text is stored in jsonb as translations: { "en": "Hello", "ny": "Moni" }.
 * These helpers pick the text for the request's language (req.language), falling back to
 * English and then to any language that has a value.
 */

const LANGUAGE_KEYS = new Set<string>(SUPPORTED_LANGUAGES);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** True for { en: ..., ny: ... }: a non-empty object whose keys are all language codes. */
export function isTranslationObject(value: unknown): value is Partial<Record<Language, unknown>> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => LANGUAGE_KEYS.has(key));
}

const hasValue = (value: unknown) => value !== undefined && value !== null && value !== '';

/** The value for `language`, else English, else the first language with a value. */
function pick(translations: Record<string, unknown>, language: Language): unknown {
  if (hasValue(translations[language])) return translations[language];
  if (hasValue(translations[DEFAULT_LANGUAGE])) return translations[DEFAULT_LANGUAGE];
  return Object.values(translations).find(hasValue) ?? null;
}

/**
 * Text from a translations value. A plain string is returned as it is (untranslated
 * content); anything that is not text gives null.
 */
export function pickText(value: unknown, language: Language): string | null {
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) return null;
  const chosen = pick(value, language);
  return typeof chosen === 'string' ? chosen : null;
}

/**
 * Localises a whole jsonb structure (page section content, SEO): every translation object
 * inside it, at any depth, is replaced by the value for `language`. Both
 * { title: { en, ny } } and { en: { title }, ny: { title } } work.
 */
export function localizeDeep(value: unknown, language: Language): unknown {
  if (Array.isArray(value)) return value.map((item) => localizeDeep(item, language));
  if (!isPlainObject(value)) return value;
  if (isTranslationObject(value)) return localizeDeep(pick(value, language), language);
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, localizeDeep(inner, language)]),
  );
}
