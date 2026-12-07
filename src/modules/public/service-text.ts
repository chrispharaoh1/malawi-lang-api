import { pickText } from '../../common/localize.js';
import type { Language } from '../../middleware/language.js';

/**
 * Chichewa (ny) names and descriptions of the services. services.name and
 * services.description hold English only; for Accept-Language: ny these texts are used when
 * present, otherwise the English from the database (fallback). Every missing text is listed
 * in docs/translations-todo.md ("Service names and descriptions").
 *
 * A service added later by staff has no entry here and is always shown in English.
 */
export const SERVICE_TEXT_NY: Record<string, { name: string | null; description: string | null }> =
  {
    transcription: { name: null, description: null },
    translation: { name: null, description: null },
    subtitling: { name: null, description: null },
    voice_over: { name: null, description: null },
  };

/** The service's name and description in `language`, English (the stored text) as fallback. */
export function localizeService<T extends { code: string; name: string; description: string | null }>(
  service: T,
  language: Language,
): T {
  const ny = SERVICE_TEXT_NY[service.code];
  if (!ny) return service;
  return {
    ...service,
    name: pickText({ en: service.name, ny: ny.name }, language) ?? service.name,
    description:
      service.description === null
        ? null
        : (pickText({ en: service.description, ny: ny.description }, language) ??
          service.description),
  };
}
