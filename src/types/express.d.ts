import type { AuthUser } from '../common/types.js';
import type { Language } from '../middleware/language.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by the request-id middleware. */
      requestId: string;
      /** Set by the language middleware from Accept-Language. */
      language: Language;
      /** Set by the authenticate middleware; undefined on public routes. */
      user?: AuthUser;
    }
  }
}

export {};
