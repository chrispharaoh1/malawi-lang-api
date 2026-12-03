import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../src/app.js';
import type { TokenResponse } from '../../src/modules/auth/auth.schema.js';

/** Unique per call, so tests never clash and never need to delete data. */
export const uniqueEmail = () => `t-${randomUUID()}@example.test`;
export const uniquePhone = () => `+26599${String(randomInt(0, 10_000_000)).padStart(7, '0')}`;

export const PASSWORD = 'correct-horse-battery';

export function registrationBody(overrides: Record<string, unknown> = {}) {
  return {
    full_name: 'Test Client',
    email: uniqueEmail(),
    password: PASSWORD,
    terms_version: '2026-01',
    accept_terms: true,
    accept_privacy: true,
    ...overrides,
  };
}

/** Registers a client and returns the token response plus the email used. */
export async function registerClient(
  overrides: Record<string, unknown> = {},
): Promise<TokenResponse & { email: string }> {
  const body = registrationBody(overrides);
  const res = await request(app).post('/api/v1/auth/register').send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { ...(res.body as TokenResponse), email: body.email };
}

export function login(identity: { email?: string; phone?: string }, password = PASSWORD) {
  return request(app)
    .post('/api/v1/auth/login')
    .send({ ...identity, password });
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Asserts the standard error shape and returns the error object. */
export function expectError(
  res: request.Response,
  status: number,
  code: string,
): { code: string; message: string; details: unknown; request_id: string } {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  const body = res.body as {
    error: { code: string; message: string; details: unknown; request_id: string };
  };
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(res.headers['x-request-id']);
  expect(typeof body.error.message).toBe('string');
  return body.error;
}
