/**
 * Verifies Google ID tokens without an extra package: the token is an RS256 JWT signed by
 * one of Google's published certificates. We check signature, audience (our client id),
 * issuer and expiry with jsonwebtoken. Certificates are cached as Google's headers allow.
 */
import jwt from 'jsonwebtoken';
import { AppError, UnauthorizedError } from '../../common/errors.js';
import { env } from '../../config/env.js';

const CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';
const ISSUERS: [string, ...string[]] = ['accounts.google.com', 'https://accounts.google.com'];

export interface GoogleIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

async function getCertificates(): Promise<Record<string, string>> {
  if (certCache && certCache.expiresAt > Date.now()) return certCache.certs;

  let response: Response;
  try {
    response = await fetch(CERTS_URL, { signal: AbortSignal.timeout(5000) });
  } catch {
    throw new AppError(503, 'GOOGLE_UNAVAILABLE', 'Google sign-in is temporarily unavailable');
  }
  if (!response.ok) {
    throw new AppError(503, 'GOOGLE_UNAVAILABLE', 'Google sign-in is temporarily unavailable');
  }
  const certs = (await response.json()) as Record<string, string>;
  const maxAge = /max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1];
  certCache = { certs, expiresAt: Date.now() + (maxAge ? Number(maxAge) * 1000 : 3_600_000) };
  return certs;
}

export const googleService = {
  isConfigured(): boolean {
    return Boolean(env.GOOGLE_CLIENT_ID);
  },

  async verifyIdToken(idToken: string): Promise<GoogleIdentity> {
    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId) {
      throw new AppError(
        503,
        'PROVIDER_NOT_CONFIGURED',
        'Google sign-in is not configured on this server (GOOGLE_CLIENT_ID is not set)',
        { provider: 'google' },
      );
    }

    const invalid = () => new UnauthorizedError('The Google sign-in token is not valid');
    const decoded = jwt.decode(idToken, { complete: true });
    const kid = decoded?.header.kid;
    if (!kid) throw invalid();

    const certificate = (await getCertificates())[kid];
    if (!certificate) throw invalid();

    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(idToken, certificate, {
        algorithms: ['RS256'],
        audience: clientId,
        issuer: ISSUERS,
      });
    } catch {
      throw invalid();
    }
    if (typeof payload === 'string' || typeof payload.sub !== 'string') throw invalid();

    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
    return {
      sub: payload.sub,
      email,
      emailVerified: payload.email_verified === true || payload.email_verified === 'true',
      name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 150) : null,
    };
  },
};
