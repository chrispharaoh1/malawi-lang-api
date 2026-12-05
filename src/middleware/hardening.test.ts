import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { corsOrigins } from '../config/env.js';
import { errorHandler } from './error-handler.js';
import { requestId } from './request-id.js';
import { jsonDepth, MAX_JSON_DEPTH } from './json-depth.js';
import { createRateLimiter } from './rate-limit.js';

const api = request(app);

function nested(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let i = 0; i < depth; i += 1) value = { a: value };
  return value;
}

describe('security headers and CORS', () => {
  it('sends helmet headers and no X-Powered-By', async () => {
    const res = await api.get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows only the configured origins', async () => {
    const allowed = await api.get('/health').set('Origin', corsOrigins[0]);
    expect(allowed.headers['access-control-allow-origin']).toBe(corsOrigins[0]);
    const other = await api.get('/health').set('Origin', 'https://evil.example.net');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('body limits', () => {
  it('auth bodies over 16 KB are 413', async () => {
    const res = await api
      .post('/api/v1/auth/login')
      .send({ email: 'a@example.com', password: 'x'.repeat(20 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('public bodies over 64 KB are 413', async () => {
    const res = await api.post('/api/v1/public/enquiries').send({ message: 'x'.repeat(70 * 1024) });
    expect(res.status).toBe(413);
  });

  it('other bodies over 1 MB are 413', async () => {
    const res = await api.post('/api/v1/projects').send({ title: 'x'.repeat(1024 * 1024 + 10) });
    expect(res.status).toBe(413);
  });

  it(`JSON nested deeper than ${MAX_JSON_DEPTH} levels is 400 JSON_TOO_DEEP`, async () => {
    expect(jsonDepth(nested(3))).toBe(3);
    const res = await api.post('/api/v1/auth/login').send(nested(MAX_JSON_DEPTH + 5) as object);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('JSON_TOO_DEEP');
  });
});

describe('rate limits', () => {
  function limited(perAccount: boolean) {
    const mini = express();
    mini.set('trust proxy', 1);
    mini.use(express.json());
    mini.post(
      '/x',
      createRateLimiter({ limit: 2, windowMs: 60_000, perAccount, enabledInTests: true }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    mini.use(errorHandler);
    return request(mini);
  }

  it('per account: one email is limited from any IP, other emails are not', async () => {
    const mini = limited(true);
    const send = (email: string, ip: string) =>
      mini.post('/x').set('X-Forwarded-For', ip).send({ email });
    expect((await send('Victim@example.com', '10.0.0.1')).status).toBe(200);
    expect((await send('victim@example.com', '10.0.0.2')).status).toBe(200);
    const blocked = await send('victim@example.com', '10.0.0.3');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect((await send('other@example.com', '10.0.0.3')).status).toBe(200);
  });

  it('per IP: the client address comes from the trusted proxy header', async () => {
    const mini = limited(false);
    const send = (ip: string) => mini.post('/x').set('X-Forwarded-For', ip).send({});
    expect((await send('10.1.0.1')).status).toBe(200);
    expect((await send('10.1.0.1')).status).toBe(200);
    expect((await send('10.1.0.1')).status).toBe(429);
    expect((await send('10.1.0.2')).status).toBe(200);
  });
});

describe('error handler', () => {
  it('500s never show the stack, SQL or the original message outside development', async () => {
    const mini = express();
    mini.use(requestId);
    mini.get('/boom', () => {
      throw new Error('relation "users" does not exist: SELECT password_hash FROM users');
    });
    mini.use(errorHandler);
    const res = await request(mini).get('/boom').set('X-Request-Id', 'req-test-500');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        details: null,
        request_id: 'req-test-500',
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/SELECT|password|at .*\.ts/);
  });
});
