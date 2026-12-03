import jwt from 'jsonwebtoken';
import { AppError, UnauthorizedError } from '../../common/errors.js';
import { generateToken, hmacToken } from '../../common/crypto.js';
import { env } from '../../config/env.js';

const ISSUER = 'malawi-lang-api';
const AUDIENCE = 'malawi-lang-api';
const ALGORITHM = 'HS256';

const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 } as const;

/** "15m" -> 900. The format is checked by env.ts. */
export function parseDuration(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) throw new Error(`Invalid duration "${value}"`);
  return Number(match[1]) * UNIT_SECONDS[match[2] as keyof typeof UNIT_SECONDS];
}

export const ACCESS_TOKEN_SECONDS = parseDuration(env.ACCESS_TOKEN_TTL);

export interface AccessClaims {
  /** User id. */
  sub: string;
  /** Session id (user_sessions.id). */
  sid: string;
  roles: string[];
}

/** Kinds of opaque token we hash before storing. Matches auth_tokens.token_type plus refresh. */
export type TokenPurpose = 'refresh' | 'verify_email' | 'reset_password' | 'invite';

export const tokenService = {
  signAccessToken(claims: AccessClaims): { token: string; expiresIn: number } {
    const token = jwt.sign({ sid: claims.sid, roles: claims.roles }, env.JWT_ACCESS_SECRET, {
      algorithm: ALGORITHM,
      subject: claims.sub,
      issuer: ISSUER,
      audience: AUDIENCE,
      expiresIn: ACCESS_TOKEN_SECONDS,
    });
    return { token, expiresIn: ACCESS_TOKEN_SECONDS };
  },

  /** Verifies signature, expiry, issuer and audience. Throws 401 on any problem. */
  verifyAccessToken(token: string): AccessClaims {
    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(token, env.JWT_ACCESS_SECRET, {
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        audience: AUDIENCE,
      });
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw new AppError(401, 'TOKEN_EXPIRED', 'The access token has expired');
      }
      throw new UnauthorizedError('The access token is not valid');
    }

    if (
      typeof payload === 'string' ||
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      !Array.isArray(payload.roles)
    ) {
      throw new UnauthorizedError('The access token is not valid');
    }
    return {
      sub: payload.sub,
      sid: payload.sid,
      roles: (payload.roles as unknown[]).filter((r): r is string => typeof r === 'string'),
    };
  },

  /** A new random opaque token (64 characters). Give it to the client; store only its hash. */
  generateOpaqueToken(): string {
    return generateToken(48);
  },

  /** The value stored in user_sessions.refresh_token_hash / auth_tokens.token_hash. */
  hash(purpose: TokenPurpose, token: string): string {
    return hmacToken(env.JWT_REFRESH_SECRET, purpose, token);
  },

  refreshTokenExpiry(from = new Date()): Date {
    return new Date(from.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  },
};
